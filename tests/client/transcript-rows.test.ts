import { describe, expect, test } from "bun:test";
import type { AgentMessage, PendingMessage } from "@/store/agent-chat";
import { runOpenKey } from "@/routes/window/chat/tool-run-summary";
import {
  datedRows,
  dividerSeedFor,
  foldOpenKey,
  openFoldPausesFollow,
  openRunPausesFollow,
  sideChatSummaryOpenKey,
  transcriptItems,
  type DatedRow,
  type TranscriptItem
} from "@/routes/window/chat/transcript-rows";
import { agentMessage } from "../helpers/typed.js";

// The transcript's rows as data: the same rules the list draws, without a DOM
// or the 200ms render-window release the list tests wait for.

const user = (id: string, createdAt: string, over: Partial<AgentMessage> = {}) =>
  agentMessage({ id, createdAt, content: { type: "text", text: id }, ...over });
const reply = (id: string, createdAt: string, wakeId: string, toolCallIds: string[] = []) =>
  agentMessage({
    id, createdAt, role: "assistant", source: "self", wakeId,
    content: { type: "assistant", text: id, toolCalls: toolCallIds.map((toolCallId) => ({ toolCallId, toolName: "bash", args: {} })) }
  });
const pending = (localId: string, status: PendingMessage["status"], messageId?: string): PendingMessage =>
  ({ localId, content: localId, status, createdAt: "2026-10-04T10:30:00.000Z", ...(messageId ? { messageId } : {}) });
const asItems = (messages: AgentMessage[]): TranscriptItem[] => messages.map((message) => ({ kind: "msg", message }));
const idOf = (item: TranscriptItem) => item.kind === "msg" ? item.message.id : item.pending.localId;
const shape = (rows: DatedRow[]) => rows.map((row) => row.kind === "item" ? idOf(row.item) : `${row.kind}:${row.key}`);

describe("transcriptItems", () => {
  const messages = [
    user("u1", "2026-10-04T10:00:00.000Z"),
    reply("a1", "2026-10-04T10:01:00.000Z", "w1", ["call-1"]),
    agentMessage({ id: "t1", role: "tool", source: "self", createdAt: "2026-10-04T10:01:30.000Z", content: { type: "tool_result", toolCallId: "call-1", toolName: "bash", result: "ok" } }),
    user("ctx", "2026-10-04T10:02:00.000Z", { source: "runtime-context" }),
    user("u2", "2026-10-04T10:03:00.000Z")
  ];
  const sends = new Map([
    ["p1", pending("p1", "queued")],
    ["p2", pending("p2", "sent", "u2")],
    ["p3", pending("p3", "sending")]
  ]);

  test("a sent message already in the thread is drawn once; queued ones can be left out and counted", () => {
    const { renderItems, hiddenQueuedCount } = transcriptItems(messages, sends, true);
    expect(renderItems.map(idOf)).toEqual(["u1", "a1", "u2", "p3"]);
    expect(hiddenQueuedCount).toBe(1);
  });
});

describe("datedRows", () => {
  test("rows above the render window decide the first drawn row's divider", () => {
    const all = asItems([user("u1", "2026-10-04T10:00:00.000Z"), user("u2", "2026-10-04T10:02:00.000Z")]);
    // Only u2 is drawn: u1, above the window, already opened the day.
    expect(shape(datedRows(all.slice(1), dividerSeedFor(all, 1)))).toEqual(["u2"]);
  });
});

describe("openRunPausesFollow", () => {
  const rows = asItems([reply("a1", "2026-10-04T10:01:00.000Z", "w1", ["call-1"])]);
  test("a run open on screen pauses following; on a phone, or with only a mark left, nothing does", () => {
    expect(openRunPausesFollow(rows, new Set([runOpenKey("call-1")]), false)).toBe(true);
    expect(openRunPausesFollow(rows, new Set([runOpenKey("call-1")]), true)).toBe(false);
    expect(openRunPausesFollow(rows, new Set([runOpenKey("call-gone")]), false)).toBe(false);
    expect(openRunPausesFollow(rows, new Set(), false)).toBe(false);
  });
});

// A manager's long message in a worker's chat is folded until opened.
describe("a long message from the manager", () => {
  test("a side chat's summary opened holds the reader's place too; a short one never folds, so its mark holds nothing", () => {
    const summary = (id: string, text: string) => user(id, "2026-11-05T10:00:00.000Z", { content: { type: "text", text: "[Side chat] …", sideChat: { note: "", summary: text, file: "/f.md" } } });
    const rows = asItems([summary("s1", "- a\n- b\n- c\n- d"), summary("s2", "- a")]);
    expect(openFoldPausesFollow(rows, new Set([sideChatSummaryOpenKey("s1")]))).toBe(true);
    expect(openFoldPausesFollow(rows, new Set([sideChatSummaryOpenKey("s2")]))).toBe(false);
    expect(openFoldPausesFollow(rows, new Set([foldOpenKey("s1")]))).toBe(false);
  });
});
