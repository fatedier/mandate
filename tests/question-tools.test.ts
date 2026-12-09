import { expect, test } from "bun:test";
import { buildQuestionTools } from "../src/server/modules/agent/tools/question-tools.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import type { OpenQuestion } from "../src/shared/questions.js";
import { toolContext } from "./helpers/typed.js";

const QUESTIONS_DESCRIPTION = [
  "Put a decision to the user (`ask`), or take back a question you no longer need answered (`withdraw`).",
  "",
  "- `ask`: ask the user a question. It is shown above their composer until they answer, and it is marked as waiting on them. The call returns at once and does not end your turn; the answer comes as an ordinary message from the user, in this turn if you are still working, otherwise it wakes you. Ask only what is theirs to decide and you cannot settle from what they have said or saved: what you can decide, decide, and say what you assumed. One question per call, in a sentence or two that can be answered without reading anything else. When the likely answers are few, give two to four as `options`, the one you recommend first; the user can always type something else. After asking, do what does not depend on the answer, then stop. Do nothing that depends on it, and never treat your own guess as their answer.",
  "- `withdraw`: take back a question you asked and no longer need answered, because the work settled it or it stopped mattering. Give its `questionId`. The user's answer closes a question by itself; this is only for one nobody needs to answer any more."
].join("\n");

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

test("the unified questions tool, by name, with the words the model is given", () => {
  const { tools, byName } = setup();
  expect(tools.map((t) => t.name)).toEqual(["questions"]);
  expect(byName("questions").description).toBe(QUESTIONS_DESCRIPTION);
});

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

test("dispatcher marks invalid action arguments as isError so repeat-failure stops still trigger", async () => {
  const registry = new ToolRegistry();
  for (const tool of buildQuestionTools({ openQuestions: () => [] })) registry.register(tool);
  const dispatcher = new ToolDispatcher(registry);
  const askErr = await dispatcher.dispatch({ toolCallId: "c1", toolName: "questions", args: { action: "ask" } }, toolContext({ threadId: "thr_1" }));
  expect(askErr.isError).toBe(true);
  const withdrawErr = await dispatcher.dispatch({ toolCallId: "c2", toolName: "questions", args: { action: "withdraw" } }, toolContext({ threadId: "thr_1" }));
  expect(withdrawErr.isError).toBe(true);
});

test("a question is taken back by its id, and only one that is open in this conversation", async () => {
  const open: OpenQuestion[] = [{ id: "q_abc123", question: "Push?", options: [], askedAt: "2026-01-12T14:00:00.000Z" }];
  const seen: string[] = [];
  const tools = buildQuestionTools({ openQuestions: (threadId) => { seen.push(threadId); return open; } });
  const questions = tools.find((t) => t.name === "questions")!;
  const run = (questionId: string) => questions.handler(questions.parameters.parse({ action: "withdraw", questionId }), toolContext({ threadId: "thr_7" }));
  expect(await run("q_abc123")).toEqual({ withdrawn: true, questionId: "q_abc123" });
  expect(await run("q_zzz999")).toEqual({ error: "not an open question of this conversation: q_zzz999" });
  expect(seen).toStrictEqual(["thr_7", "thr_7"]);
});

test("a question taken back is said so to whoever follows the conversation; one that is not open is not", async () => {
  const open: OpenQuestion[] = [{ id: "q_abc123", question: "Push?", options: [], askedAt: "2026-01-12T14:00:00.000Z" }];
  const withdrawn: unknown[] = [];
  const tools = buildQuestionTools({ openQuestions: () => open, onWithdrawn: (threadId, question) => withdrawn.push([threadId, question]) });
  const questions = tools.find((t) => t.name === "questions")!;
  await questions.handler(questions.parameters.parse({ action: "withdraw", questionId: "q_zzz999" }), toolContext({ threadId: "thr_7" }));
  expect(withdrawn).toStrictEqual([]);
  await questions.handler(questions.parameters.parse({ action: "withdraw", questionId: "q_abc123" }), toolContext({ threadId: "thr_7" }));
  expect(withdrawn).toStrictEqual([["thr_7", open[0]]]);
});

test("the question is Markdown, drawn as the agent's replies are, with literal paths and commands in backticks", () => {
  const { byName } = setup();
  const shape = (byName("questions").parameters as unknown as { shape: Record<string, { description?: string }> }).shape;
  expect(shape.question!.description).toBe("The question as the user will read it, in their language. Markdown, drawn as your replies are: put paths, commands and patterns in backticks.");
});
