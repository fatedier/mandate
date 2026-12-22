import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { resetBackgroundTasksStore } from "../helpers/subagent-client.js";
import { PersonalAgentPage } from "@/routes/personal/PersonalAgentPage";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useAgentChatStore, type AgentContextUsage } from "@/store/agent-chat";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import { useBackgroundTasksStore } from "@/store/background-tasks";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { resetAgentPageStore } from "@/store/agent-page";
import { reducedMotion } from "../helpers/motion.js";
import { resetCanvasTitles } from "@/store/canvas-titles";
import { useTerminalsStore } from "@/store/terminals";

// The layout at once: how the side moves is split-row.test.tsx's.
beforeEach(() => { reducedMotion(); });

/** What the server lists as the personal agent's background tasks. */
let personalTasks: BackgroundTaskDto[] = [];
/** What its conversation holds, and the canvases the server has. */
let chatMessages: unknown[] = [];
const canvasDocs = new Map<string, Record<string, unknown>>();

afterEach(() => {
  runCleanups();
  usePersonalAgentStore.setState({ agent: null, handoffs: new Map() });
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  resetBackgroundTasksStore();
  personalTasks = [];
  chatMessages = [];
  canvasDocs.clear();
  resetCanvasTitles();
  resetAgentPageStore();
  useTerminalsStore.setState({ sessions: null, pins: [], status: "idle", error: null, latest: 0, applied: 0, listApplied: 0 });
  useAgentPageUi.setState({ open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat", tabs: [], active: "page", fileLines: {}, pagePath: "index.html" });
  localStorage.removeItem("mandate.agent-page.v1");
});

const agent = (over: Partial<PersonalAgentDto>): PersonalAgentDto => ({ threadId: "thr_g", name: "", named: false, unread: false, voiceConfigured: true, lastVisibleSeq: 0, seenSeq: 0, questions: [], ...over });

/** `threadGate`: the thread page answers only once it resolves; `contextUsage`:
 *  what the conversation's last call measured. */
function serve(calls: Array<{ url: string; body: unknown }>, threadGate?: Promise<void>, contextUsage: AgentContextUsage | null = null) {
  let saved: string | null = null;
  mockFetch((call) => {
    const body = call.init?.body ? JSON.parse(String(call.init.body)) : null;
    calls.push({ url: call.url, body });
    // Its conversation's commands: none listed as blocked; /compact taken.
    if (call.url.includes("/api/agents/threads/thr_g/commands")) {
      return call.init?.method === "POST" ? jsonResponse({ taken: true, message: null }) : jsonResponse({ commands: [] });
    }
    if (call.url.includes("/api/settings/config")) {
      saved = body.agent.personalAgentName;
      return jsonResponse({ ok: true, agent: { personalAgentName: saved } });
    }
    // The agent as the server holds it: named once a name was saved.
    if (call.url.endsWith("/api/agents/personal")) return jsonResponse({ agent: agent(saved ? { name: saved, named: true } : {}) });
    if (call.url.includes("/api/agents/personal/handoffs")) return jsonResponse({ handoffs: [] });
    // The server answers with the same agent, now read.
    if (call.url.includes("/api/agents/personal/seen")) return jsonResponse({ agent: { ...usePersonalAgentStore.getState().agent!, unread: false } });
    if (call.url.includes("/api/agents/threads/thr_g/tasks")) return jsonResponse({ tasks: personalTasks });
    const titles = /\/api\/canvases\/titles\?ids=([^&]*)/.exec(call.url);
    if (titles) {
      return jsonResponse({ canvases: decodeURIComponent(titles[1]!).split(",").flatMap((id) => {
        const doc = canvasDocs.get(id);
        return doc ? [{ id, title: doc.title, kind: doc.kind }] : [];
      }) });
    }
    const doc = /\/api\/canvas\/([A-Za-z0-9_-]+)$/.exec(call.url);
    if (doc) return canvasDocs.has(doc[1]!) ? jsonResponse({ canvas: canvasDocs.get(doc[1]!) }) : jsonResponse({ error: "canvas not found" }, 404);
    if (call.url.includes("/api/agents/threads/thr_g")) {
      const page = () => jsonResponse({ thread: { id: "thr_g" }, messages: chatMessages, hasMore: false, contextUsage, activeWake: null, readAt: null });
      return threadGate ? threadGate.then(page) : page();
    }
    return jsonResponse({});
  });
}

test("unnamed: the guide previews the name as typed; a blank Start saves Mandate and opens the conversation", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  serve(calls);
  usePersonalAgentStore.getState().setAgent(agent({}));
  const { host } = await mountAsync(<PersonalAgentPage />, { path: "/agent" });
  await settleUntil(() => (host.textContent ?? "").includes("Hi, I'm Mandate."), "onboarding rendered");
  expect(host.textContent).toContain("Hi, I'm Mandate.");
  expect(host.textContent).toContain("Your personal agent coordinates threads, workers, tasks, and notes.");
  expect(host.querySelector("ol") === null).toBe(true);
  const input = host.querySelector<HTMLInputElement>("#personal-agent-name")!;
  await typeInto(input, "Friday");
  expect(host.textContent).toContain("Hi, I'm Friday.");
  await typeInto(input, "   ");
  await act(async () => { host.querySelector<HTMLButtonElement>('[data-slot="personal-agent-start"]')!.click(); });
  await settleUntil(() => calls.some((c) => c.url.includes("/api/settings/config")), "the name was saved");
  expect(calls.find((c) => c.url.includes("/api/settings/config"))!.body).toStrictEqual({ agent: { personalAgentName: "Mandate" } });
  // The header title is a portal into the shell; the empty state is the page's own.
  await settleUntil(() => (host.textContent ?? "").includes("Ask what's going on, or start something new."), "the conversation opened");
  expect(host.textContent).not.toContain("What should I be called?");
});

test("the page reads the cards it shows on open and again when the event stream comes back, and asks for nothing by moment", async () => {
  const sentAt = "2026-10-05T10:00:00.000Z";
  const sent = { id: "hof_1", kind: "worker", state: "delivered", text: "x", spoken: false, workerId: "wkr_1", workerName: "release",
    ownerThreadTitle: "Docs overhaul", threadId: "thr_w", threadTitle: null, newThreadTitle: null, reply: null, reason: null, stop: null,
    createdAt: sentAt, updatedAt: sentAt, repliedAt: null };
  let reconnected = false;
  const reads: string[] = [];
  mockFetch((call) => {
    if (call.url.includes("/api/agents/personal/handoffs")) {
      reads.push(call.url);
      return jsonResponse({ handoffs: [reconnected ? { ...sent, state: "failed", stop: "archived", reason: "the worker was archived", updatedAt: "2026-10-05T10:05:00.000Z" } : sent] });
    }
    if (call.url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({ thread: { id: "thr_g" }, hasMore: false, contextUsage: null, activeWake: null, readAt: null, messages: [
        { id: "m1", threadId: "thr_g", seq: 1, role: "assistant", source: "self", sourceThreadId: null, wakeId: "w1", createdAt: sentAt,
          content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "c1", toolName: "message_worker", args: {} }] } },
        { id: "m2", threadId: "thr_g", seq: 2, role: "tool", source: "self", sourceThreadId: null, wakeId: "w1", createdAt: sentAt,
          content: { type: "tool_result", toolCallId: "c1", toolName: "message_worker", result: { handoff: sent } } }
      ] });
    }
    return jsonResponse({});
  });
  usePersonalAgentStore.getState().setAgent(agent({ name: "Jarvis", named: true }));
  const { host } = await mountAsync(<PersonalAgentPage />, { path: "/agent" });
  const card = () => host.querySelector('[data-slot="handoff-card"]');
  await settleUntil(() => card() !== null, "the card shows");
  // It reads exactly the handoffs its transcript shows.
  await settleUntil(() => reads.length === 1, "the shown handoffs were read");
  // A change published while the stream was down is not sent again: it reads them again.
  reconnected = true;
  await act(async () => { window.dispatchEvent(new CustomEvent("mandate:sse-open")); });
  await settleUntil(() => card()!.querySelector('[data-slot="handoff-reason"]')?.textContent === "the worker was archived", "the missed change shows on the card");
  expect(reads).toStrictEqual(["/api/agents/personal/handoffs?ids=hof_1", "/api/agents/personal/handoffs?ids=hof_1"]);
  // What comes back is a message in the conversation now: no row is built from a handoff.
  expect(host.querySelector('[data-slot="handoff-outcome"]') === null).toBe(true);
});

/** The page under a header's actions slot, as the shell draws it. */
async function withHeader(contextUsage: AgentContextUsage | null, calls: Array<{ url: string; body: unknown }> = []) {
  serve(calls, undefined, contextUsage);
  usePersonalAgentStore.getState().setAgent(agent({ name: "Jarvis", named: true }));
  const { host } = await mountAsync(
    <PaneHeaderSlotsProvider>
      <PaneHeaderActionsSlot />
      <PersonalAgentPage />
    </PaneHeaderSlotsProvider>,
    { path: "/agent" }
  );
  await settleUntil(() => useAgentChatStore.getState().threadsByScope.get("personal:thr_g")?.loaded === true, "the conversation loaded");
  return host.querySelector<HTMLElement>('[data-slot="pane-actions"]')!;
}

/** Opens the personal agent's ⋯ and reads its items. */
async function agentMenu(actions: HTMLElement) {
  await act(async () => {
    actions.querySelector<HTMLElement>('[aria-label="Agent actions"]')!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

// The personal agent's ⋯ is a thread's: Compact now always, and its background tasks
// first once it has started one.
test("The personal agent's ⋯ compacts its conversation, and lists its background tasks once it has started one", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const actions = await withHeader(null, calls);
  await settleUntil(() => useBackgroundTasksStore.getState().byThread.has("thr_g"), "its tasks were read");
  const items = await agentMenu(actions);
  expect(items.map((n) => n.textContent)).toEqual(["History", "New side chat", "Compact now"]);
  await act(async () => {
    items.find((n) => n.textContent === "Compact now")!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  await settleUntil(() => calls.some((c) => c.url.endsWith("/api/agents/threads/thr_g/commands") && (c.body as { text?: string } | null)?.text === "/compact"), "/compact sent");
  // Its first task, as the event stream brings it.
  act(() => useBackgroundTasksStore.getState().apply({
    id: "task_g1", kind: "subagent", parentThreadId: "thr_g", childThreadId: "thr_c_g1", type: "general", title: "Weekly summary",
    status: "running", stoppedBy: null, error: null,
    createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: null, seq: 2, exitCode: null, command: null, outputPath: null
  }));
  const withTasks = await agentMenu(actions);
  expect(withTasks.map((n) => n.textContent)).toEqual(["History", "New side chat", "Background tasks", "Compact now"]);
  await act(async () => {
    withTasks.find((n) => n.textContent === "Background tasks")!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"]') !== null, "the list opened");
  expect(document.querySelector('[data-slot="background-tasks-popover"] [data-slot="background-tasks-counts"]')?.textContent).toBe("1 running");
});

// ── The page beside the chat ─────────────────────────────────────────────
// happy-dom lays nothing out: the row is told its width (as the split row's
// own tests do).
function measuredAs(width: number) {
  const proto = window.HTMLElement.prototype;
  const rect = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true, writable: true,
    value: () => ({ x: 0, y: 0, left: 0, top: 0, width, height: 600, right: width, bottom: 600, toJSON: () => ({}) }) as DOMRect
  });
  onCleanup(() => {
    if (rect) Object.defineProperty(proto, "getBoundingClientRect", rect); else delete (proto as unknown as Record<string, unknown>).getBoundingClientRect;
  });
}

let here = "";
let pageStep = false;
let go: (to: number) => void = () => {};
function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  here = location.pathname;
  pageStep = (location.state as { agentPage?: boolean } | null)?.agentPage === true;
  go = (to) => { void navigate(to); };
  return null;
}

async function renderSplit({ width = 0, phone = false }: { width?: number; phone?: boolean } = {}) {
  if (phone) onCleanup(fakePhoneWidth());
  if (width) measuredAs(width);
  serve([]);
  usePersonalAgentStore.getState().setAgent(agent({ name: "Juno", named: true }));
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/home", "/agent"]}>
      <PaneHeaderSlotsProvider>
        <Where />
        <PaneHeaderActionsSlot />
        <PersonalAgentPage />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settleUntil(() => host.querySelector('[data-slot="agent-chat"]') !== null, "the split row");
  return host;
}
const chatShown = (host: HTMLElement) => !host.querySelector('[data-slot="agent-chat"]')!.className.split(/\s+/).includes("hidden");
const pageShown = (host: HTMLElement) => host.querySelector('[data-slot="agent-page"]') !== null;
const pageHasRow = (host: HTMLElement) => host.querySelector('[data-slot="agent-page"]')!.className.split(/\s+/).includes("flex-1");
const buttonIn = (root: ParentNode, label: string) =>
  Array.from(root.querySelectorAll<HTMLButtonElement>("button, [role='tab']")).find((b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);
const saved = () => (JSON.parse(localStorage.getItem("mandate.agent-page.v1") ?? "{}") as { state?: Record<string, unknown> }).state;

test("the page sits beside the chat and its open state, size and full screen are remembered", async () => {
  const host = await renderSplit({ width: 1200 });
  expect([chatShown(host), pageShown(host), pageHasRow(host)]).toEqual([true, true, false]);
  expect(host.querySelector('[data-slot="agent-page"]')!.getAttribute("aria-label")).toBe("Page");
  await act(async () => { buttonIn(host, "Maximize panel")!.click(); });
  expect([chatShown(host), pageHasRow(host)]).toEqual([false, true]);
  expect(saved()).toMatchObject({ open: true, maximized: true, ratio: 0.5, tabs: [], active: "page", fileLines: {}, pagePath: "index.html" });
  await act(async () => { buttonIn(host, "Restore panel")!.click(); });
  const separator = host.querySelector<HTMLElement>('[role="separator"]')!;
  expect(separator.getAttribute("aria-label")).toBe("Resize page");
  await act(async () => { separator.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })); });
  expect(saved()!.ratio).toBeGreaterThan(0.5);
  expect(saved()!.maximized).toBe(false);
});

test("the right pane's Hide panel button closes the side and restores Panel in the chat header to reopen it", async () => {
  const host = await renderSplit({ width: 1200 });
  const actions = host.querySelector<HTMLElement>('[data-slot="pane-actions"]')!;
  const toggle = () => actions.querySelector<HTMLButtonElement>('[data-slot="panel-toggle"]');
  // Open on wide desktop: no duplicate Panel toggle in the chat header; right pane owns Hide panel.
  expect(toggle() === null).toBe(true);
  const hideBtn = host.querySelector<HTMLButtonElement>('[data-slot="agent-page"] button[aria-label="Hide panel"]')!;
  expect(hideBtn !== null).toBe(true);
  await act(async () => { hideBtn.click(); });
  expect([chatShown(host), pageShown(host)]).toEqual([true, false]);
  expect(saved()!.open).toBe(false);
  expect([toggle()!.textContent, toggle()!.getAttribute("aria-label"), toggle()!.getAttribute("aria-pressed")]).toEqual(["Panel", "Show panel", "false"]);
  await act(async () => { toggle()!.click(); });
  expect([chatShown(host), pageShown(host)]).toEqual([true, true]);
  expect(saved()!.open).toBe(true);
  expect(toggle() === null).toBe(true);
});

test("a narrow row switches between Chat and Panel, a phone too; on a phone Back returns to Chat", async () => {
  const host = await renderSplit({ width: 600 });
  const actions = host.querySelector<HTMLElement>('[data-slot="pane-actions"]')!;
  expect([chatShown(host), pageShown(host)]).toEqual([true, false]);
  const tabs = () => Array.from(actions.querySelectorAll<HTMLElement>('[role="tab"]')).map((tab) => `${tab.textContent}:${tab.getAttribute("aria-selected")}`);
  // The side holds canvas tabs too on a desktop.
  expect(tabs()).toEqual(["Chat:true", "Panel:false"]);
  await act(async () => { buttonIn(actions, "Panel")!.click(); });
  expect([chatShown(host), pageShown(host), pageHasRow(host), tabs()]).toEqual([false, true, true, ["Chat:false", "Panel:true"]]);
  // Not a phone: no step in the history.
  expect(pageStep).toBe(false);
  await act(async () => { buttonIn(actions, "Chat")!.click(); });
  expect([chatShown(host), pageShown(host)]).toEqual([true, false]);
  runCleanups();
  reducedMotion();
  useAgentPageUi.setState({ narrow: false, narrowView: "chat" });

  const phone = await renderSplit({ width: 390, phone: true });
  const phoneActions = phone.querySelector<HTMLElement>('[data-slot="pane-actions"]')!;
  // The same word: a phone's side holds Tasks, threads and replies beside the page.
  expect(Array.from(phoneActions.querySelectorAll('[role="tab"]')).map((tab) => tab.textContent)).toEqual(["Chat", "Panel"]);
  await act(async () => { buttonIn(phoneActions, "Panel")!.click(); });
  await settleUntil(() => pageStep, "the page's step");
  expect([chatShown(phone), pageShown(phone), here]).toEqual([false, true, "/agent"]);
  // Its tab row, with the + (canvases open full screen on a phone, so none
  // of theirs); no Hide page: the bar's Chat goes back.
  expect(phone.querySelector('[aria-label="Page tabs"]') !== null).toBe(true);
  expect(phone.querySelector('[data-slot="agent-page"] [aria-label^="Open a thread beside"]') !== null).toBe(true);
  expect(buttonIn(phone.querySelector('[data-slot="agent-page"]')!, "Hide page") === undefined).toBe(true);
  await act(async () => { go(-1); });
  await settleUntil(() => chatShown(phone), "back on the chat");
  expect([pageShown(phone), pageStep, here]).toEqual([false, false, "/agent"]);
});

// ── Canvases beside the chat ─────────────────────────────────────────────
const CANVAS = "cnv_RelNotes001";

test("a canvas in the personal agent's chat opens as a tab beside it; Page stays the first tab, kept while the canvas shows", async () => {
  canvasDocs.set(CANVAS, {
    id: CANVAS, title: "Release report", kind: "report", html: "<p>Release report</p>", contentRevision: 1,
    scope: "worker", scopeId: "w1", projectId: null, projectName: null, projectSlug: null, workerId: null, workerName: null, workerSlug: null,
    threadId: "thr_w", createdAt: "2026-10-28T08:00:00.000Z", updatedAt: "2026-10-28T09:16:00.000Z"
  });
  chatMessages = [{
    id: "m1", threadId: "thr_g", seq: 1, role: "assistant", source: "self", sourceThreadId: null, wakeId: "wk", createdAt: "2026-10-28T09:20:00.000Z",
    content: { type: "assistant", text: `The release report is out: [read it](/canvas/${CANVAS}).` }
  }];
  const host = await renderSplit({ width: 1200 });
  await settleUntil(() => host.querySelector(`[data-slot="agent-chat"] a[href="/canvas/${CANVAS}"]`) !== null, "the link");
  const page = host.querySelector('[data-slot="agent-page-body"]')!;
  await act(async () => { host.querySelector<HTMLElement>(`[data-slot="agent-chat"] a[href="/canvas/${CANVAS}"]`)!.click(); });
  await settle();
  const tab = host.querySelector(`[data-slot="agent-page"] [data-canvas-tab="${CANVAS}"]`)!;
  expect(tab.getAttribute("aria-selected")).toBe("true");
  expect(here).toBe("/agent");
  // The page is kept, hidden, as it was.
  expect(host.querySelector('[data-slot="agent-page-body"]') === page).toBe(true);
  expect(page.className.split(/\s+/)).toContain("hidden");
  await act(async () => { buttonIn(host.querySelector('[data-slot="agent-page"]')!, "Page")!.click(); });
  expect(page.className.split(/\s+/)).not.toContain("hidden");
});

// A notice lights no dot, but once on screen it is read to, so a later
// reply's New line goes below it.
test("a notice on screen is marked read though it lit no dot, once", async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  serve(calls);
  usePersonalAgentStore.getState().setAgent(agent({ name: "Jarvis", named: true, unread: false, lastVisibleSeq: 5, seenSeq: 4 }));
  await mountAsync(<PersonalAgentPage />, { path: "/agent" });
  const seen = () => calls.filter((c) => c.url.includes("/api/agents/personal/seen"));
  await settleUntil(() => seen().length > 0, "marked seen");
  await settle();
  expect(seen().map((c) => c.body)).toStrictEqual([{ seq: 5 }]);
  expect(usePersonalAgentStore.getState().agent?.seenSeq).toBe(5);
});

test("The personal agent's ⋯ menu constrains width for long pinned terminal titles on phone", async () => {
  onCleanup(fakePhoneWidth());
  const longTitle = "env HTTPS_PROXY=http://127.0.0.1:7897 HTTP_PROXY=http://127.0.0.1:7897 agy";
  const sessions = [{
    name: "work",
    ownership: "unmanaged" as const,
    projectId: null,
    projectName: null,
    windows: [{
      windowId: "@1",
      index: 0,
      name: "main",
      active: true,
      panes: [{
        paneId: "%84",
        index: 0,
        pid: 11735,
        currentCommand: "agy",
        currentPath: "/tmp/project",
        title: longTitle,
        active: true
      }]
    }]
  }];
  const pins = [{ paneId: "%84", pid: 11735, pinnedAt: "2026-12-18T00:00:00Z" }];
  useTerminalsStore.setState({ sessions, pins, status: "ready", error: null });
  mockFetch((call) => {
    if (call.url.endsWith("/api/terminals")) return jsonResponse({ sessions, pins });
    if (call.url.includes("/api/agents/threads/thr_g/commands")) return jsonResponse({ commands: [] });
    if (call.url.includes("/api/agents/personal/handoffs")) return jsonResponse({ handoffs: [] });
    if (call.url.includes("/api/agents/threads/thr_g/tasks")) return jsonResponse({ tasks: [] });
    if (call.url.includes("/api/agents/threads/thr_g")) {
      return jsonResponse({ thread: { id: "thr_g" }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
    }
    return jsonResponse({});
  });
  usePersonalAgentStore.getState().setAgent(agent({ name: "Jarvis", named: true }));
  const { host } = await mountAsync(
    <PaneHeaderSlotsProvider>
      <PaneHeaderActionsSlot />
      <PersonalAgentPage />
    </PaneHeaderSlotsProvider>,
    { path: "/agent" }
  );
  await settleUntil(() => useAgentChatStore.getState().threadsByScope.get("personal:thr_g")?.loaded === true, "the conversation loaded");
  const actions = host.querySelector<HTMLElement>('[data-slot="pane-actions"]')!;
  const items = await agentMenu(actions);
  const content = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
  expect(content.className).toContain("max-w-[min(16rem,calc(100vw-2rem))]");
  const terminalItem = items.find((i) => i.textContent?.includes(longTitle))!;
  expect(terminalItem !== undefined).toBe(true);
  const label = terminalItem.querySelector<HTMLElement>("span")!;
  expect(label.getAttribute("title")).toBe(longTitle);
  expect(label.className).toContain("truncate");
});
