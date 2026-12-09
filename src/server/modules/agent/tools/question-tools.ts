import { randomInt } from "node:crypto";
import { z } from "zod";
import {
  QUESTIONS_TOOL,
  type OpenQuestion, type QuestionOption
} from "../../../../shared/questions.js";
import type { ToolDefinition } from "../tool-registry.js";
import { questionsParams } from "./question-tools-schema.js";

const QUESTIONS_DESCRIPTION = [
  "Put a decision to the user (`ask`), or take back a question you no longer need answered (`withdraw`).",
  "",
  "- `ask`: ask the user a question. It is shown above their composer until they answer, and it is marked as waiting on them. The call returns at once and does not end your turn; the answer comes as an ordinary message from the user, in this turn if you are still working, otherwise it wakes you. Ask only what is theirs to decide and you cannot settle from what they have said or saved: what you can decide, decide, and say what you assumed. One question per call, in a sentence or two that can be answered without reading anything else. When the likely answers are few, give two to four as `options`, the one you recommend first; the user can always type something else. After asking, do what does not depend on the answer, then stop. Do nothing that depends on it, and never treat your own guess as their answer.",
  "- `withdraw`: take back a question you asked and no longer need answered, because the work settled it or it stopped mattering. Give its `questionId`. The user's answer closes a question by itself; this is only for one nobody needs to answer any more."
].join("\n");

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** Short enough for a model to copy back when it takes a question back. */
function newQuestionId(): string {
  return `q_${Array.from({ length: 6 }, () => ID_ALPHABET[randomInt(ID_ALPHABET.length)]).join("")}`;
}

interface QuestionToolDeps {
  /** The questions open in a conversation now. */
  openQuestions: (threadId: string) => OpenQuestion[];
  /** A question was asked: whoever follows this conversation hears of it now. */
  onAsked?: (threadId: string, question: OpenQuestion) => void;
  /** A question was taken back: whoever heard of it hears that too. */
  onWithdrawn?: (threadId: string, question: OpenQuestion) => void;
}

type AskResult = { asked: true; questionId: string; question: string; options: QuestionOption[] };
type WithdrawResult = { withdrawn: true; questionId: string } | { error: string };

/** How a manager or the personal agent asks the user. A question is its tool
 *  result and nothing else (shared/questions.ts): the result carries what was
 *  asked, so the conversation's rows alone say what is open. */
export function buildQuestionTools(deps: QuestionToolDeps): ToolDefinition[] {
  const questions: ToolDefinition<z.infer<typeof questionsParams>, AskResult | WithdrawResult> = {
    name: QUESTIONS_TOOL,
    description: QUESTIONS_DESCRIPTION,
    parameters: questionsParams,
    handler: async (input, ctx) => {
      if (input.action === "ask") {
        if (!input.question) throw new Error("`ask` needs `question`");
        const asked: OpenQuestion = {
          id: newQuestionId(),
          question: input.question,
          options: (input.options ?? []).map((o) => (o.description ? { label: o.label, description: o.description } : { label: o.label })),
          askedAt: new Date().toISOString()
        };
        deps.onAsked?.(ctx.threadId, asked);
        return { asked: true, questionId: asked.id, question: asked.question, options: asked.options };
      }
      if (!input.questionId) throw new Error("`withdraw` needs `questionId`");
      const question = deps.openQuestions(ctx.threadId).find((q) => q.id === input.questionId);
      if (!question) return { error: `not an open question of this conversation: ${input.questionId}` };
      deps.onWithdrawn?.(ctx.threadId, question);
      return { withdrawn: true, questionId: input.questionId };
    }
  };
  return [questions] as ToolDefinition[];
}
