import { expect, test } from "bun:test";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { startSpokenUpdateSource } from "../src/server/modules/voice/spoken-updates.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import type { WaitingEntryDto } from "../src/shared/api/thread-status.js";

const row = (fields: Partial<WaitingEntryDto> & Pick<WaitingEntryDto, "kind" | "waiting">): WaitingEntryDto => ({
  key: `${fields.kind}:${fields.workerId ?? fields.threadId ?? "agent"}:${fields.waiting}`,
  threadId: null, threadTitle: null, workerId: null, workerName: null, text: "", place: null, ...fields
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
