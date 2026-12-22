import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ChatMessageList } from "../../src/client/routes/window/chat/ChatMessageList.js";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "../../src/client/store/agent-chat.js";
import { threadNoticeMetadata, type ThreadNotice } from "../../src/shared/thread-notice.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";

// Notices from one thread that come one after another, while the personal
// agent says nothing between them, are one line: the latest, and how many.

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const row = (seq: number, m: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">): AgentMessage => ({
  id: `m${seq}`, threadId: "g", seq, source: "self", sourceThreadId: null, wakeId: null,
  createdAt: `2026-11-17T10:${String(seq).padStart(2, "0")}:00.000Z`, ...m
} as AgentMessage);
const base: ThreadNotice = { handoffIds: [], kind: "thread", targetThreadId: "thr_a", workerId: null, title: "Docs overhaul", stop: "stopped", reason: null, verdict: "result", after: true };
const notice = (seq: number, over: Partial<ThreadNotice> = {}) => {
  const n = { ...base, ...over };
  return row(seq, { role: "user", source: "thread-notice", sourceThreadId: n.targetThreadId, content: { type: "text", text: "[Thread notice] …", metadata: threadNoticeMetadata(n) } });
};
const memberRows = (host: HTMLElement) => [...host.querySelectorAll('[data-slot="notice-run-member"]')];
// Older notices loaded above an open run join it; it stays open.
test("a run opened stays open as older notices of it load above", async () => {
  const state = (messages: AgentMessage[]): ThreadState => ({ ...newThreadState(), threadId: "g", loaded: true, oldestSeqLoaded: messages[0]!.seq, hasMoreOlder: true, messages });
  const { host, rerender } = await mountAsync(<ChatMessageList thread={state([notice(3), notice(4, { verdict: "decision" })])} onLoadOlder={async () => {}} />, { path: "/agent" });
  await settle();
  const rows = () => memberRows(host).length;
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="notice-run-toggle"]')!.click(); });
  expect(rows()).toBe(2);
  rerender(<ChatMessageList thread={state([notice(2), notice(3), notice(4, { verdict: "decision" })])} onLoadOlder={async () => {}} />);
  await settle();
  expect(rows()).toBe(3);
  // Closed, it is closed whole.
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="notice-run-toggle"]')!.click(); });
  expect(rows()).toBe(0);
});
