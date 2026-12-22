import { afterEach, beforeEach, setSystemTime, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { useBackgroundTasksStore } from "@/store/background-tasks";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settleUntil } from "../helpers/mount.js";
import { backgroundTask, resetBackgroundTasksStore, subagentPage } from "../helpers/subagent-client.js";

// The strip above the composer shows the conversation's subagents in every
// conversation that can start one: a manager thread, a worker's, the personal agent's.

beforeEach(() => { setSystemTime(new Date("2026-10-18T09:01:13.000Z")); });
afterEach(() => {
  runCleanups();
  setSystemTime();
  document.body.innerHTML = "";
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  resetBackgroundTasksStore();
});

const page = (threadId: string) => ({ thread: { id: threadId }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });

/** One conversation's server: its tasks, its commands, its subagent's page, and its own page. */
function serve(threadId: string, tasks: BackgroundTaskDto[], childThreadId: string): FetchCall[] {
  return mockFetch(({ url }) => {
    if (url.endsWith(`/api/agents/threads/${threadId}/tasks`)) return jsonResponse({ tasks });
    if (url.endsWith("/commands")) return jsonResponse({ commands: [] });
    if (url.includes(`/api/agents/threads/${childThreadId}`)) return jsonResponse(subagentPage(childThreadId, "on"));
    return jsonResponse(page(threadId));
  });
}
async function render(scope: AgentChatScope, readOnlyNote?: string) {
  const { host } = await mountAsync(<MemoryRouter><ChatConversation scope={scope} readOnlyNote={readOnlyNote} /></MemoryRouter>);
  return host;
}
const row = (host: ParentNode) => host.querySelector('[data-slot="task-strip-open"] [data-slot="worker-strip-text"]')?.textContent ?? null;

const escape = () => act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });

// Closed by Esc as the strip changes its shape, focus goes on: to the row
// that replaced the one it opened from, or to the composer once none is left.
test("Esc closing what is open as the strip changes its shape gives focus to the row that replaced its own, or to the composer", async () => {
  const a = backgroundTask({ id: "task_a", parentThreadId: "thr_m_s8", childThreadId: "thr_child_s8", title: "0.72 release notes" });
  const b = backgroundTask({ id: "task_b", parentThreadId: "thr_m_s8", childThreadId: "thr_child_s8b", title: "API changes", createdAt: "2026-10-18T09:01:00.000Z", startedAt: "2026-10-18T09:01:01.000Z" });
  serve("thr_m_s8", [a], "thr_child_s8");
  const host = await render({ type: "manager", threadId: "thr_m_s8" });
  await settleUntil(() => row(host) !== null, "the strip row");
  // A's steps open on its row; B starts; Esc in A's steps: the two fold.
  await act(async () => { host.querySelector<HTMLElement>('[data-slot="task-strip-open"]')!.click(); });
  await settleUntil(() => document.querySelector('[data-slot="task-steps-popover"]') !== null, "its steps open");
  act(() => { useBackgroundTasksStore.getState().apply(b); });
  const inSteps = document.querySelector<HTMLElement>('[data-slot="task-steps-popover"] [data-slot="task-stop"]')!;
  act(() => inSteps.focus());
  await act(async () => {
    inSteps.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settleUntil(() => document.activeElement?.getAttribute("data-slot") === "task-strip-group", "focus on the folded row");
  // The folded row's list; both end while it is open; Esc: nothing is left on the strip.
  await act(async () => { host.querySelector<HTMLElement>('[data-slot="task-strip-group"]')!.click(); });
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"] [data-slot="background-task-row"]') !== null, "the list open");
  act(() => { useBackgroundTasksStore.getState().apply({ ...a, status: "finished", seq: 9, finishedAt: "2026-10-18T09:01:10.000Z" }); });
  act(() => { useBackgroundTasksStore.getState().apply({ ...b, status: "finished", seq: 9, finishedAt: "2026-10-18T09:01:11.000Z" }); });
  const inList = document.querySelector<HTMLElement>('[data-slot="background-tasks-popover"] [data-slot="background-task-row"]')!;
  act(() => inList.focus());
  await act(async () => {
    inList.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settleUntil(() => host.querySelector('[data-slot="worker-strip"]') === null, "the strip gone");
  await settleUntil(() => document.activeElement?.tagName === "TEXTAREA", "focus on the composer");
});

test("on a phone, a sheet closed by Esc as the strip changes its shape gives focus to the row that replaced its own", async () => {
  onCleanup(fakePhoneWidth(390));
  const a = backgroundTask({ id: "task_a", parentThreadId: "thr_m_s9", childThreadId: "thr_child_s9", title: "0.72 release notes" });
  const b = backgroundTask({ id: "task_b", parentThreadId: "thr_m_s9", childThreadId: "thr_child_s9b", title: "API changes", createdAt: "2026-10-18T09:01:00.000Z", startedAt: "2026-10-18T09:01:01.000Z" });
  serve("thr_m_s9", [a], "thr_child_s9");
  const host = await render({ type: "manager", threadId: "thr_m_s9" });
  await settleUntil(() => host.querySelector('[data-slot="task-strip-open"]') !== null, "the strip row");
  const openSheet = (slot: string) => document.querySelector(`[data-slot="${slot}"]:not([data-state="closed"])`) !== null;
  // A's steps in the sheet; B starts; Esc: the two fold.
  await act(async () => { host.querySelector<HTMLElement>('[data-slot="task-strip-open"]')!.click(); });
  await settleUntil(() => openSheet("task-steps-sheet"), "its steps in the sheet");
  act(() => { useBackgroundTasksStore.getState().apply(b); });
  escape();
  await settleUntil(() => document.activeElement?.getAttribute("data-slot") === "task-strip-group", "focus on the folded row");
  // The list in the sheet; one ends; Esc: the one left is its own row.
  await act(async () => { host.querySelector<HTMLElement>('[data-slot="task-strip-group"]')!.click(); });
  await settleUntil(() => openSheet("background-tasks-sheet"), "the list in the sheet");
  act(() => { useBackgroundTasksStore.getState().apply({ ...a, status: "finished", seq: 9, finishedAt: "2026-10-18T09:01:10.000Z" }); });
  escape();
  await settleUntil(() => document.activeElement?.getAttribute("data-slot") === "task-strip-open", "focus on the row left");
});
