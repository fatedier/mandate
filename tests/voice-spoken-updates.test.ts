import { expect, test } from "bun:test";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { startSpokenUpdateSource } from "../src/server/modules/voice/spoken-updates.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import type { WaitingEntryDto } from "../src/shared/api/thread-status.js";

const row = (fields: Partial<WaitingEntryDto> & Pick<WaitingEntryDto, "kind" | "waiting">): WaitingEntryDto => ({
  key: `${fields.kind}:${fields.workerId ?? fields.threadId ?? "agent"}:${fields.waiting}`,
  threadId: null, threadTitle: null, workerId: null, workerName: null, text: "", place: null, ...fields
});

function source(listedAtStart: WaitingEntryDto[] = []) {
  const sse = new AgentSseEmitter();
  let listed = listedAtStart;
  /** What the personal agent said at the end of each turn a notice or an alarm started, by wake. */
  const agentSaid = new Map<string, Array<{ key: string; text: string }>>();
  const start = startSpokenUpdateSource({
    sse,
    waiting: () => listed,
    personalThreadId: () => "g1",
    saidAfter: (query) => ("wakeId" in query ? agentSaid.get(query.wakeId) ?? [] : [])
  });
  /** The server lists `waiting` now. */
  const list = (waiting: WaitingEntryDto[]) => {
    listed = waiting;
    sse.emit(SSE_EVENTS.threadStatus, { threads: [], waiting });
  };
  return { sse, start, list, agentSaid };
}

test("the update source says what the agent said after a notice once, and each new Home row once; nothing after it stops", () => {
  const { sse, start, list, agentSaid } = source();
  agentSaid.set("w1", [{ key: "said:w1", text: "The search timeout is fixed." }]);
  const said: string[] = [];
  const stop = start((text) => said.push(text));
  const ended = (threadId: string, wakeId: string) => sse.emit(SSE_EVENTS.agentWakeFinished, { threadId, wakeId, status: "finished" });
  // Were this wake asked about, it would have something to say: it must not be.
  agentSaid.set("w9", [{ key: "said:w9", text: "words from another conversation" }]);
  ended("g1", "w1");
  ended("g1", "w1"); // told again
  ended("thr_other", "w9"); // another conversation's turn
  const broke = row({ kind: "thread", waiting: "failed", threadId: "t1", threadTitle: "Build docs", text: "boom" });
  const decide = row({ kind: "thread", waiting: "decision", threadId: "t2", threadTitle: "Pick a plan", text: "x" });
  const asks = row({ kind: "worker", waiting: "input", threadId: "t3", threadTitle: "Release", workerId: "f1", workerName: "fisher", text: "Tag it?" });
  // The personal agent's own question is its own to say.
  const agentAsks = row({ kind: "agent", waiting: "input", text: "Now?" });
  list([broke]);
  list([broke, decide, asks, agentAsks]);
  list([broke, decide, asks, agentAsks]);
  list([row({ kind: "thread", waiting: "result", threadId: "t4", threadTitle: "Docs", text: "done" })]);
  expect(said).toStrictEqual([
    "The search timeout is fixed.", "Build docs: failed.", "Pick a plan: decision needed.", "Release: needs you.", "Docs: result to read."
  ]);
  stop();
  agentSaid.set("w2", [{ key: "said:w2", text: "one more sentence" }]);
  ended("g1", "w2");
  list([broke]);
  expect(said).toHaveLength(5);
});

test("what the agent said is clipped to what can be listened to", () => {
  const { sse, start, agentSaid } = source();
  agentSaid.set("w1", [{ key: "said:w1", text: "x".repeat(400) }]);
  const said: string[] = [];
  start((text) => said.push(text));
  sse.emit(SSE_EVENTS.agentWakeFinished, { threadId: "g1", wakeId: "w1", status: "finished" });
  expect(said.map((text) => [text.length, text.endsWith("…")])).toStrictEqual([[300, true]]);
});

test("a row already listed when the session opens is not announced, until it leaves and comes back", () => {
  const stuck = row({ kind: "thread", waiting: "stopped", threadId: "m1", threadTitle: "PR reviews", text: "it kept repeating" });
  const { start, list } = source([stuck]);
  const said: string[] = [];
  start((text) => said.push(text));
  list([stuck]); // marked seen, renamed …
  expect(said).toStrictEqual([]);
  list([]);
  list([stuck]);
  expect(said).toStrictEqual(["PR reviews: stopped."]);
});

test("a second Personal ask_user question announces even when an older Personal question was already open", () => {
  const sse = new AgentSseEmitter();
  let openQs = [{ id: "q_old", question: "Old unanswered question?" }];
  const oldRow = row({ kind: "agent", waiting: "input", text: "Old unanswered question?" });
  const start = startSpokenUpdateSource({
    sse,
    waiting: () => [oldRow],
    personalThreadId: () => "g1",
    announceAgentPauses: true,
    shouldAnnounceAgentPauses: () => true,
    openAgentQuestions: () => openQs
  });
  const said: string[] = [];
  const stop = start((text) => said.push(text));

  // Existing question is not re-announced on initial snapshot
  sse.emit(SSE_EVENTS.threadStatus, { threads: [], waiting: [oldRow] });
  expect(said).toStrictEqual([]);

  // Handoff adds a second ask_user question under the same Home waiting key
  openQs = [
    { id: "q_old", question: "Old unanswered question?" },
    { id: "q_new", question: "Should I send it to Alex?" }
  ];
  sse.emit(SSE_EVENTS.threadStatus, {
    threads: [],
    waiting: [row({ kind: "agent", waiting: "input", text: "Old unanswered question? (+1 more)" })]
  });
  expect(said).toStrictEqual(["The personal agent has a question waiting for you on screen: Should I send it to Alex?"]);
  stop();
});
