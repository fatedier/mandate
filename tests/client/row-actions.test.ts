import { expect, test } from "bun:test";
import type { AgentMessage } from "@/store/agent-chat";
import { rowActions, unansweredOwnMessages, type TranscriptFacts } from "@/routes/window/chat/row-actions";
import type { TranscriptRow } from "@/routes/window/chat/transcript-rows";
import { agentMessage } from "../helpers/typed.js";

// Which rows' action lines name their message for Open in panel: a turn's
// last reply, when Copy has the whole turn; nothing else.

const row = (message: AgentMessage): TranscriptRow => ({ kind: "msg", message });

const stored = (rows: readonly TranscriptRow[]): AgentMessage[] => rows.flatMap((r) => (r.kind === "msg" ? [r.message] : []));

function facts(rows: TranscriptRow[], over: Partial<TranscriptFacts> = {}): TranscriptFacts {
  return {
    loaded: rows,
    // As the list gives it: over the stored messages, with whether a turn runs.
    unanswered: unansweredOwnMessages(stored(rows), (over.activeWakeId ?? null) !== null),
    loadedFrom: null,
    turnStarts: new Map(),
    activeWakeId: null,
    workedFor: new Map(),
    endings: new Map(),
    isUserBubble: (r) => r.kind === "msg" && r.message.role === "user",
    ...over
  };
}

// A message of the owner's that the agent has not answered names itself for
// Delete: one they typed, with no reply and no tool call after it before the
// next message that came in, and no turn still running after the last one.
const at = (minute: number) => `2026-10-29T12:${String(minute).padStart(2, "0")}:00.000Z`;
const deletes = (rows: TranscriptRow[], over: Partial<TranscriptFacts> = {}) => {
  const actions = rowActions(rows, facts(rows, over));
  return rows.map((r) => actions.get(r)?.deleteId ?? null);
};

test("not a message sent for the owner, an answer picked for a question, one that cleared what a worker's plan asked, a side chat handed over, or one still on its way", () => {
  const relayed = row(agentMessage({ id: "u1", createdAt: at(0), content: { type: "text", text: "Build it.", relay: { by: "personal", spoken: false, handoffId: "hof_1", name: "Juno" } } }));
  const answer = row(agentMessage({ id: "u2", createdAt: at(1), content: { type: "text", text: "Yes.", metadata: { answers: [{ id: "q_1", question: "Ship it?" }] } } }));
  const handed = row(agentMessage({ id: "u3", createdAt: at(2), content: { type: "text", text: "From a side chat.", sideChat: { note: "Carry this on." } as never } }));
  const pending: TranscriptRow = { kind: "pending", pending: { localId: "local_1", content: "On its way", status: "sending", createdAt: at(3) } as never };
  const cleared = row(agentMessage({ id: "u4", createdAt: at(4), content: { type: "text", text: "Push it.", metadata: { questionsCleared: ["Push now?"] } } }));
  const rows = [relayed, answer, handed, pending, cleared];
  expect(deletes(rows, { isUserBubble: () => true })).toEqual([null, null, null, null, null]);
});
