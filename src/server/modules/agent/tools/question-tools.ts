import { randomInt } from "node:crypto";
import { z } from "zod";
import {
  QUESTIONS_TOOL,
  type OpenQuestion, type QuestionOption
} from "../../../../shared/questions.js";
import type { ToolDefinition } from "../tool-registry.js";
import { questionsParams } from "./question-tools-schema.js";

const QUESTIONS_DESCRIPTION = [
  "Put a decision to the user (`ask`) or withdraw one (`withdraw`).",
  "- `ask`: shows above the user's composer and marks waiting on them (returns immediately; answer arrives as a user message). Ask only what is theirs to decide, one concise question per call, with 2-4 `options` (recommended first) when choices are bounded. Do not proceed on anything depending on the answer or treat your guess as their answer.",
  "- `withdraw`: cancel an open `questionId` no longer needed (answering closes it automatically)."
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
