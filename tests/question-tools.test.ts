import { expect, test } from "bun:test";
import { buildQuestionTools } from "../src/server/modules/agent/tools/question-tools.js";
import type { OpenQuestion } from "../src/shared/questions.js";
import { toolContext } from "./helpers/typed.js";

function setup(open: OpenQuestion[] = []) {
  const asked: Array<{ threadId: string; question: OpenQuestion }> = [];
  const tools = buildQuestionTools({
    openQuestions: () => open,
    onAsked: (threadId, question) => asked.push({ threadId, question })
  });
  const byName = (name: string) => tools.find((t) => t.name === name)!;
  /** As the dispatcher calls a tool: the arguments through its schema first. */
  const call = async (args: unknown, threadId = "thr_1") => {
    const tool = byName("questions");
    return tool.handler(tool.parameters.parse(args), toolContext({ threadId })) as Promise<{ questionId: string } & Record<string, unknown>>;
  };
  return { tools, byName, call, asked };
}

test("asking returns at once with a short id, and gives back what was asked", async () => {
  const { call, asked } = setup();
  const options = [{ label: "Push now", description: "The tests pass." }, { label: "Hold it" }];
  const first = await call({ action: "ask", question: "  Push the branch?  ", options });
  expect(first).toEqual({ asked: true, questionId: first.questionId, question: "Push the branch?", options });
  expect(first.questionId).toMatch(/^q_[a-z0-9]{6}$/);
  const second = await call({ action: "ask", question: "Tag it too?" });
  expect(second).toEqual({ asked: true, questionId: second.questionId, question: "Tag it too?", options: [] });
  expect(second.questionId).not.toBe(first.questionId);
  // Whoever follows this conversation is told at once.
  expect(asked.map((a) => [a.threadId, a.question.id, a.question.question, a.question.options.length])).toStrictEqual([
    ["thr_1", first.questionId, "Push the branch?", 2],
    ["thr_1", second.questionId, "Tag it too?", 0]
  ]);
});

test("what cannot be shown as a question or withdrawn is refused before anything is acted on", () => {
  const { byName } = setup();
  const params = byName("questions").parameters;
  const two = [{ label: "Yes" }, { label: "No" }];
  const cases: Array<[string, unknown, boolean]> = [
    ["a plain question", { action: "ask", question: "Push?" }, true],
    ["two options", { action: "ask", question: "Push?", options: two }, true],
    // A model that fills every field sends an empty list or null for "none".
    ["an empty list of options", { action: "ask", question: "Push?", options: [] }, true],
    ["null options and null questionId", { action: "ask", question: "Push?", options: null, questionId: null }, true],
    ["four options", { action: "ask", question: "Push?", options: [...two, { label: "Later" }, { label: "Never" }] }, true],
    ["a question at the limit", { action: "ask", question: "x".repeat(2000) }, true],
    ["a label and a description at their limits", { action: "ask", question: "Push?", options: [{ label: "x".repeat(80), description: "y".repeat(200) }, { label: "No" }] }, true],
    ["valid withdraw", { action: "withdraw", questionId: "q_abc123" }, true],
    ["valid withdraw with null unused fields", { action: "withdraw", questionId: "q_abc123", question: null, options: null }, true],
    ["no question", { action: "ask", question: "   " }, false],
    ["missing question on ask", { action: "ask" }, false],
    ["questionId on ask", { action: "ask", question: "Push?", questionId: "q_abc123" }, false],
    ["missing questionId on withdraw", { action: "withdraw" }, false],
    ["blank questionId on withdraw", { action: "withdraw", questionId: "   " }, false],
    ["question on withdraw", { action: "withdraw", questionId: "q_abc123", question: "Push?" }, false],
    ["options on withdraw", { action: "withdraw", questionId: "q_abc123", options: two }, false],
    ["a question over the limit", { action: "ask", question: "x".repeat(2001) }, false],
    ["one option", { action: "ask", question: "Push?", options: [{ label: "Yes" }] }, false],
    ["five options", { action: "ask", question: "Push?", options: [...two, { label: "a" }, { label: "b" }, { label: "c" }] }, false],
    ["an empty label", { action: "ask", question: "Push?", options: [{ label: " " }, { label: "No" }] }, false],
    ["a label over the limit", { action: "ask", question: "Push?", options: [{ label: "x".repeat(81) }, { label: "No" }] }, false],
    ["a label of two lines", { action: "ask", question: "Push?", options: [{ label: "Yes\nplease" }, { label: "No" }] }, false],
    ["a description over the limit", { action: "ask", question: "Push?", options: [{ label: "Yes", description: "y".repeat(201) }, { label: "No" }] }, false],
    ["the same label twice", { action: "ask", question: "Push?", options: [{ label: "Yes" }, { label: "yes " }] }, false],
    ["a field it does not have", { action: "ask", question: "Push?", urgent: true }, false]
  ];
  for (const [name, args, ok] of cases) expect([name, params.safeParse(args).success]).toEqual([name, ok]);
});
