import { expect, test } from "bun:test";
import { groupToolRuns } from "@/routes/window/chat/group-tool-runs";
import { toolResultsOf, transcriptItems, type TranscriptRow } from "@/routes/window/chat/transcript-rows";
import { callsShownAsEndings, turnEndings, type TurnEnding } from "@/routes/window/chat/turn-endings";
import type { AgentMessage } from "@/store/agent-chat";

// A turn can finish without a word: the agent tidied up and had nothing to
// add. Until now nothing on the page said such a turn was over. Its last row
// was a folded run of tool calls, which is also what a turn still working
// looks like. A turn that said nothing now has an ending: the sentence the
// agent gave when it closed its follow-up of the thread's workers, or, with no
// such sentence, the plain fact that it finished.

const at = (second: number) => `2026-10-12T10:04:${String(second).padStart(2, "0")}.000Z`;
const base = { threadId: "thr-1", sourceThreadId: null } as const;
type Call = { id: string; name: string; args?: Record<string, unknown> };
const step = (seq: number, wakeId: string, text: string, calls: Call[] = [], startedAt: string | null = at(0)): AgentMessage => ({
  ...base, id: `a${seq}`, seq, role: "assistant", source: "self", wakeId, wakeStartedAt: startedAt, createdAt: at(seq),
  content: { type: "assistant", text, toolCalls: calls.map((c) => ({ toolCallId: c.id, toolName: c.name, args: c.args ?? {} })) }
} as AgentMessage);
const result = (seq: number, wakeId: string, callId: string, name: string, isError = false): AgentMessage => ({
  ...base, id: `t${seq}`, seq, role: "tool", source: "self", wakeId, createdAt: at(seq),
  content: { type: "tool_result", toolCallId: callId, toolName: name, result: isError ? null : { ok: true }, isError }
} as AgentMessage);
const failure = (seq: number, wakeId: string): AgentMessage => ({
  ...base, id: `f${seq}`, seq, role: "system", source: "self", wakeId, createdAt: at(seq),
  content: { type: "wake_failure", status: "error", message: "The provider answered 500." }
} as unknown as AgentMessage);
const closes = (id: string, reason: unknown): Call => ({ id, name: "end_sweep", args: { reason } });

/** The endings of a transcript, read as the list builds its rows. */
function endingsOf(messages: AgentMessage[], over: { activeWakeId?: string | null; loadedFrom?: string | null; interrupted?: string[]; draws?: (row: TranscriptRow) => boolean; window?: number } = {}) {
  const { renderItems } = transcriptItems(messages, new Map(), false);
  // The list draws the last rows first; every loaded row is still known.
  const rows: TranscriptRow[] = groupToolRuns(over.window ? renderItems.slice(-over.window) : renderItems);
  const turnStarts = new Map<string, string>();
  for (const m of messages) if (m.wakeId && m.wakeStartedAt) turnStarts.set(m.wakeId, m.wakeStartedAt);
  const found = turnEndings(rows, {
    loaded: renderItems,
    loadedFrom: over.loadedFrom ?? null,
    turnStarts,
    liveWakeIds: new Set(over.activeWakeId ? [over.activeWakeId] : []),
    interruptedWakeIds: new Set(over.interrupted ?? []),
    results: toolResultsOf(messages),
    draws: over.draws ?? (() => true),
    reasonOf: (m) => m.wakeReason ?? null
  });
  return { rows, found, left: [...callsShownAsEndings(found)], list: [...found].map(([row, ending]) => [row.kind === "msg" ? row.message.id : "pending", ending] as [string, TurnEnding]) };
}

/** A worker's reply woke the manager; it read the plan, closed the item, and ended its follow-up. */
const tidiedUp = (reason: unknown = "The rewrite is finished and nothing is waiting on a worker."): AgentMessage[] => [
  step(1, "w1", "", [{ id: "c1", name: "read_plan" }]),
  result(2, "w1", "c1", "read_plan"),
  step(3, "w1", "", [{ id: "c2", name: "dismiss_work_item" }, { id: "c3", name: "memory_update" }]),
  result(4, "w1", "c2", "dismiss_work_item"),
  result(5, "w1", "c3", "memory_update"),
  step(6, "w1", "", [closes("c4", reason)]),
  result(7, "w1", "c4", "end_sweep"),
  step(8, "w1", "")
];

test("a stopped turn that had closed its follow-up is interrupted all the same, and the call stays in its run", () => {
  const { list, left } = endingsOf(tidiedUp(), { interrupted: ["w1"] });
  expect(list).toEqual([["a1", { kind: "interrupted", at: at(8) }]]);
  expect(left).toStrictEqual([]);
});

/** A worker's message to its manager: what woke the manager's next turn. */
const workerReply = (seq: number, id = `r${seq}`): AgentMessage => ({
  ...base, id, seq, role: "user", source: "worker-message", wakeId: null, createdAt: at(seq),
  content: { type: "text", text: "Single-file checks are done; all pass." }
} as AgentMessage);
/** The one empty step a turn woken by mail leaves when it has nothing to add. */
const quietStep = (seq: number, wakeId: string, reason: AgentMessage["wakeReason"] = "user"): AgentMessage =>
  ({ ...step(seq, wakeId, "", [], at(seq - 1)), wakeReason: reason });
/** What the model is told at a turn's start; never drawn. */
const context = (seq: number, wakeId: string): AgentMessage => ({
  ...base, id: `x${seq}`, seq, role: "user", source: "runtime-context", wakeId, createdAt: at(seq),
  content: { type: "text", text: "Runtime context" }
} as AgentMessage);

test("a turn that drew nothing gets no line while it runs, after it failed, or when its start may not be loaded", () => {
  const quiet = [workerReply(1), context(2, "w1"), quietStep(3, "w1")];
  expect(endingsOf(quiet, { activeWakeId: "w1" }).list).toEqual([]);
  expect(endingsOf([...quiet, failure(4, "w1")]).list).toEqual([]);
  // Older messages remain and the turn does not say when it began.
  expect(endingsOf([workerReply(1), { ...quietStep(2, "w1"), wakeStartedAt: null }], { loadedFrom: at(1) }).list).toEqual([]);
});
