import { expect, test } from "bun:test";
import type { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { QuestionIndex } from "../src/server/modules/agent/question-index.js";
import { workerMessageNoteMetadata } from "../src/shared/worker-message.js";
import { answersMetadata } from "../src/shared/questions.js";
import { AgentStore as Store } from "../src/server/modules/agent/agent-store.js";
import { freshAgentEnv } from "./helpers/fixtures.js";

function ask(store: AgentStore, threadId: string, id: string, question: string, toolName = "questions") {
  return store.appendMessage({
    threadId, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: `call_${id}`, toolName, result: { asked: true, questionId: id, question, options: [] } }
  });
}

function say(store: AgentStore, threadId: string, text: string, metadata?: Record<string, unknown>) {
  return store.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text, ...(metadata ? { metadata } : {}) } });
}

const ids = (store: AgentStore, threadId: string) => store.openQuestions(threadId).map((q) => q.id);

test("only a message that names its question answers it: typed words, a note, a report, a spoken line or a mark of nothing close none", () => {
  const env = freshAgentEnv("md-q-named-");
  const store = env.agentStore;
  const t = store.createManagerThread("Release");
  ask(store, t.id, "q_1", "Push?");
  ask(store, t.id, "q_2", "Tag?");
  say(store, t.id, "Go on");
  store.appendMessage({
    threadId: t.id, role: "user", source: "worker-message",
    content: { type: "text", text: "The user wrote to your worker…", metadata: workerMessageNoteMetadata({ workerId: "f1", workerName: "evict", by: "user", text: "Push it.", attachments: 0 }) }
  });
  store.appendMessage({ threadId: t.id, role: "user", source: "worker-report", content: { type: "text", text: "[Worker report] …" } });
  store.appendMessage({ threadId: t.id, role: "assistant", source: "voice", content: { type: "assistant", text: "Shall I?" } });
  for (const answers of ["a string", 7, { id: "q_1" }, true, null, [], [{ question: "no id" }, 7]]) say(store, t.id, "Yes", { answers });
  expect(ids(store, t.id)).toEqual(["q_1", "q_2"]);
  expect(new Store(env.store.db).openQuestions(t.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  say(store, t.id, "Push now", answersMetadata([{ id: "q_1", question: "Push?" }]));
  expect(ids(store, t.id)).toEqual(["q_2"]);
  expect(new Store(env.store.db).openQuestions(t.id).map((q) => q.id)).toEqual(["q_2"]);
});

test("it reads only what came after its last look", () => {
  const env = freshAgentEnv("md-q-mark-");
  const store = env.agentStore;
  const t = store.createManagerThread("Release");
  const seen: number[] = [];
  const index = new QuestionIndex({
    lastSeq: (id) => store.lastSeq(id),
    uncommitted: () => false,
    questionRowsAfter: (id, seq) => { seen.push(seq); return store.questionRowsAfter(id, seq); }
  });
  const first = ask(store, t.id, "q_1", "Push?");
  expect(index.open(t.id).map((q) => q.id)).toEqual(["q_1"]);
  const second = ask(store, t.id, "q_2", "Tag?");
  expect(index.open(t.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  // Calling open() again when lastSeq has not moved skips questionRowsAfter altogether.
  expect(index.open(t.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  expect(seen).toStrictEqual([0, first.seq]);
  // The rows of ordinary work (a turn's replies and tool results, by far
  // the most of a conversation) are passed over once, not on every look.
  store.appendMessage({ threadId: t.id, role: "assistant", source: "self", content: { type: "assistant", text: "Running the tests." } });
  const output = store.appendMessage({ threadId: t.id, role: "tool", source: "self", content: { type: "tool_result", toolCallId: "c9", toolName: "bash", result: "ok" } });
  expect(index.open(t.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  expect(index.open(t.id).map((q) => q.id)).toEqual(["q_1", "q_2"]);
  expect(seen.slice(2)).toStrictEqual([second.seq]);
  // A later message starts past the ordinary-work rows, never re-reading them.
  ask(store, t.id, "q_3", "Deploy?");
  expect(index.open(t.id).map((q) => q.id)).toEqual(["q_1", "q_2", "q_3"]);
  expect(seen.slice(3)).toStrictEqual([output.seq]);
});
