import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { resetBackgroundTasksStore } from "../helpers/subagent-client.js";
import { reducedMotion } from "../helpers/motion.js";
import { PersonalAgentPage } from "@/routes/personal/PersonalAgentPage";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useAgentChatStore } from "@/store/agent-chat";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { resetAgentPageStore } from "@/store/agent-page";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import type { PersonalAgentDto } from "@shared/api/personal-agent";

beforeEach(() => { reducedMotion(); });
afterEach(() => {
  runCleanups();
  usePersonalAgentStore.setState({ agent: null, handoffs: new Map() });
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map(), wholeHeld: new Map() });
  resetBackgroundTasksStore();
  resetAgentPageStore();
  useAgentPageUi.setState({ open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat", tabs: [], active: "page", history: false, historyPlace: null, recent: [] });
  localStorage.removeItem("mandate.agent-page.v1");
});

const at = "2026-11-04T09:00:00.000Z";
const messages = Array.from({ length: 8 }, (_, i) => i % 2 === 0
  ? { id: `m${i + 1}`, threadId: "thr_g", seq: i + 1, role: "user", source: "user", sourceThreadId: null, wakeId: null, createdAt: at, content: { type: "text", text: `Question ${i + 1}` } }
  : { id: `m${i + 1}`, threadId: "thr_g", seq: i + 1, role: "assistant", source: "self", sourceThreadId: null, wakeId: `w${i + 1}`, createdAt: at, content: { type: "assistant", text: `Answer ${i + 1}` } });
const agent = (): PersonalAgentDto => ({ threadId: "thr_g", name: "Juno", named: true, unread: false, voiceConfigured: true, lastVisibleSeq: 8, seenSeq: 8, questions: [] });

async function open() {
  mockFetch((call) => {
    if (call.url.includes("/api/agents/threads/thr_g/commands")) return jsonResponse({ commands: [] });
    if (call.url.includes("/api/agents/threads/thr_g/tasks")) return jsonResponse({ tasks: [] });
    if (call.url.includes("/api/agents/personal/handoffs")) return jsonResponse({ handoffs: [] });
    if (call.url.includes("/api/agents/threads/thr_g")) return jsonResponse({ thread: { id: "thr_g" }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null });
    return jsonResponse({});
  });
  usePersonalAgentStore.getState().setAgent(agent());
  const view = await mountAsync(
    <PaneHeaderSlotsProvider>
      <PaneHeaderActionsSlot />
      <PersonalAgentPage />
    </PaneHeaderSlotsProvider>,
    { path: "/agent" }
  );
  await settleUntil(() => useAgentChatStore.getState().threadsByScope.get("personal:thr_g")?.loaded === true, "the conversation loaded");
  await settle(20);
  return view;
}

const tabLabels = (host: HTMLElement) => [...host.querySelectorAll('[aria-label="Page tabs"] [role="tab"]')].map((t) => t.textContent?.trim() ?? "");
const historyList = (host: HTMLElement) => host.querySelector('[data-slot="history-tab"]');
const historyButton = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>('[data-slot="pane-actions"] button')].find((b) => b.textContent === "History");
/** History as the agent's ⋯ offers it, at every width. */
async function historyItem(host: HTMLElement): Promise<HTMLElement | undefined> {
  const menu = host.querySelector<HTMLButtonElement>('[aria-label="Agent actions"]')!;
  await act(async () => { menu.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
  await settle(10);
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent === "History");
}

test("History opens from the agent's ⋯ beside the page, read only, and closes with ×", async () => {
  const host = (await open()).host;
  expect(tabLabels(host)).toEqual(["Page"]);
  // Not a button of the header: an item of its ⋯.
  expect(historyButton(host) === undefined).toBe(true);
  const item = (await historyItem(host))!;
  await act(async () => { item.click(); });
  await settle(20);
  expect(tabLabels(host)[1]).toContain("History");
  const list = historyList(host)!;
  expect(list.textContent).toContain("Answer 8");
  // Read only: no composer of its own, no retry.
  expect(list.querySelector("textarea") === null).toBe(true);
  expect(useAgentChatStore.getState().wholeHeld.get("personal:thr_g")).toBe(1);
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Close History"]')!.click(); });
  await settle(10);
  expect(tabLabels(host)).toEqual(["Page"]);
  expect(Boolean(historyList(host))).toBe(false);
  // Let go: its conversation is trimmed as usual again.
  expect(useAgentChatStore.getState().wholeHeld.has("personal:thr_g")).toBe(false);
});

test("setHistoryPlace updates the in-memory scroll place without writing localStorage", () => {
  useAgentPageUi.getState().openHistory(null);
  const originalSetItem = localStorage.setItem.bind(localStorage);
  let writes = 0;
  localStorage.setItem = ((...args: Parameters<typeof localStorage.setItem>) => {
    writes += 1;
    return originalSetItem(...args);
  }) as typeof localStorage.setItem;
  try {
    useAgentPageUi.getState().setHistoryPlace({ messageId: "m4", offset: -12 });
    useAgentPageUi.getState().setHistoryPlace({ messageId: "m5", offset: 0 });
    expect(writes).toBe(0);
  } finally {
    localStorage.setItem = originalSetItem;
  }
});
