import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { ChatMessageList } from "../../src/client/routes/window/chat/ChatMessageList.js";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "../../src/client/store/agent-chat.js";
import { workerMessageReplyMetadata } from "../../src/shared/worker-message.js";
import { renderAlarmMessage } from "../../src/server/modules/agent/agent-alarm-manager.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settleUntil } from "../helpers/mount.js";

// A row's own time: it was a title on the whole row, which the
// browser popped over whatever was being read. Now the row shows its clock on
// hover in the gap above it, and only that small time names the full date;
// the dividers' times do too.

beforeEach(() => { setSystemTime(new Date("2026-10-09T11:10:00.000Z")); });
afterEach(() => {
  runCleanups();
  setSystemTime();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const row = (seq: number, at: string, m: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">): AgentMessage => ({
  id: `m${seq}`, threadId: "t1", seq, source: "self", sourceThreadId: null, wakeId: "w1", createdAt: at, ...m
} as AgentMessage);

// A reply streams in deltas, each redrawing the list: a row or a divider whose
// time did not change must not format it again (40 rows formatted 120 Intl
// formatters per delta, about 100ms at 300 rows). Six minutes apart, every
// row opens with a pause divider. The user's bubbles, a worker's replies and
// alarms' cause lines: each kind of row draws its time its own way.
test("a streaming delta formats no row's or divider's time again", async () => {
  const many = Array.from({ length: 40 }, (_, i) => {
    const at = new Date(Date.parse("2026-10-09T06:00:00.000Z") + i * 6 * 60_000).toISOString();
    if (i % 3 === 1) {
      return row(i + 1, at, { role: "user", source: "worker-message", wakeId: null, content: { type: "text", text: `Report ${i + 1}`, metadata: workerMessageReplyMetadata({ workerId: "f1", workerName: "Issue 72" }) } });
    }
    if (i % 3 === 2) {
      return row(i + 1, at, { role: "user", source: "alarm", wakeId: null, content: { type: "text", text: renderAlarmMessage({ id: `alm_${i}`, thread_id: "t1", fire_at: at, note: `Check ${i + 1}`, status: "fired", created_at: at, fired_at: at }, "UTC") } });
    }
    return row(i + 1, at, { role: "user", source: "user", wakeId: null, content: { type: "text", text: `Message ${i + 1}` } });
  });
  const thread: ThreadState = { ...newThreadState(), threadId: "t1", loaded: true, messages: many, oldestSeqLoaded: 1 };
  const { rerender } = await mountAsync(<ChatMessageList thread={thread} onLoadOlder={async () => {}} onRetryFailed={() => {}} />);
  // The list draws its rows over a few frames.
  await settleUntil(() => document.querySelectorAll('[role="separator"]').length > 30, "the rows and their dividers drawn");
  const Original = Intl.DateTimeFormat;
  let made = 0;
  Intl.DateTimeFormat = new Proxy(Original, {
    construct(target, args) { made++; return Reflect.construct(target, args); },
    apply(target, self, args) { made++; return Reflect.apply(target, self, args); }
  });
  try {
    useAgentChatStore.getState().onMessagePatch({ threadId: "t1", wakeId: "w9", offset: 0, deltaText: "Partial" });
    rerender(<ChatMessageList thread={{ ...thread }} onLoadOlder={async () => {}} onRetryFailed={() => {}} />);
  } finally {
    Intl.DateTimeFormat = Original;
  }
  expect(document.querySelectorAll('[role="separator"]').length).toBeGreaterThan(30);
  expect(made).toBeLessThan(10);
});
