import { afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { THREAD_ROW_LONG_PRESS_MS, ThreadsNavSection } from "@/shell/ThreadsNavSection";
import { MobileNav } from "@/shell/MobileNav";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useProjectsStore, type ProjectWorker, type Project } from "@/store/projects";
import { useWorkItemsStore } from "@/store/work-items";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { emptyPlan } from "@shared/api/plans";
import { useMonitorActivityStore } from "@/store/monitor-activity";
import { useWakeActivityStore } from "@/store/wake-activity";
import type { ManagerThreadDto } from "@shared/api/agents";
import { mockFetch } from "../helpers/fetch.js";
import type { WorkItemDto } from "@shared/api/work-items";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";
import { clientWorker, clientProject, managerThreadDto } from "../helpers/client-builders.js";
import { useThreadStatusStore } from "@/store/thread-status";
import type { ThreadDot } from "@shared/thread-dot";
import type { WaitingEntryDto } from "@shared/api/thread-status";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useThreadTabsStore } from "@/store/thread-tabs";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { setComposerMentionAvailability } from "@/routes/window/chat/composer-mention-request";
const at = "2026-09-27T00:00:00.000Z";

afterEach(() => {
  // Unmount before the stores the threads list reads are reset under it.
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
    useProjectsStore.getState().setProjectsState([]);
    useWorkItemsStore.setState({ items: new Map() });
    useWorkerPlansStore.setState({ plans: new Map() });
    useMonitorActivityStore.setState({ waitingByThread: new Map(), listRevision: null });
    useWakeActivityStore.setState({ activeByWorkerId: new Map() });
    useThreadStatusStore.getState().replace({ threads: [], waiting: [] });
    useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
    useAgentPageUi.setState({ open: true, narrowView: "chat", active: "page" });
  });
});

/** The states the server worked out, and what it lists, as its snapshot sends them. */
function states(byThread: Record<string, ThreadDot>, waiting: WaitingEntryDto[] = []) {
  act(() => useThreadStatusStore.getState().replace({
    threads: Object.entries(byThread).map(([threadId, state]) => ({ threadId, state })), waiting
  }));
}

const listed = (fields: Partial<WaitingEntryDto> & Pick<WaitingEntryDto, "kind" | "waiting">): WaitingEntryDto => ({
  key: `${fields.kind}:${fields.workerId ?? fields.threadId ?? "agent"}:${fields.waiting}`,
  threadId: null, threadTitle: null, workerId: null, workerName: null, text: "", place: null, ...fields
});
const parserAsks = listed({ kind: "worker", waiting: "input", threadId: "A", threadTitle: "Thread A", workerId: "parser", workerName: "parser", text: "Keep the old flag as an alias?" });

const thread = (id: string, patch: Partial<ManagerThreadDto> = {}) => managerThreadDto(id, { title: `Thread ${id}`, ...patch });

function worker(id: string, ownerThreadId: string | null): ProjectWorker {
  return clientWorker(id, { ownerThreadId });
}

function project(workers: ProjectWorker[]): Project {
  return clientProject("p1", { workers });
}

function workItem(workerId: string): WorkItemDto {
  return {
    id: `wi-${workerId}`, workerId, projectId: "p1", title: workerId,
    lastActivityAt: at, createdAt: at, updatedAt: at,
    failedAt: null, failedMessage: null, failedKind: null
  };
}

/** A worker asks: a question in its plan, and no flag. */
function asks(workerId: string) {
  useWorkerPlansStore.getState().upsert({ ...emptyPlan(workerId), openQuestions: ["Keep the old flag as an alias?"], updatedAt: at }, "fetch");
}

/** A's worker asked and the whole thread rests, so A waits on the user; B is the newest and unread; C is idle and old. */
function seed() {
  act(() => {
    useManagerThreadsStore.getState().replaceAll([
      thread("A", { lastActivityAt: "2026-09-27T08:00:00.000Z" }),
      thread("B", { lastActivityAt: "2026-09-27T12:00:00.000Z", lastVisibleSeq: 9, seenSeq: 3 }),
      thread("C", { lastActivityAt: "2026-09-27T07:00:00.000Z" })
    ]);
    useProjectsStore.getState().setProjectsState([project([worker("parser", "A"), worker("docs", "C")])]);
    useWorkItemsStore.getState().upsert(workItem("parser"));
    asks("parser");
  });
  states({ A: "needs_you", B: "idle", C: "idle" }, [parserAsks]);
}

let pathname = "";
function LocationSpy() {
  pathname = useLocation().pathname;
  return null;
}

/** What a mark draws: each shape, its geometry and what fills or strokes it. */
function shapes(mark: Element) {
  return [...(mark.querySelector("svg")?.children ?? [])].map((shape) => ({
    tag: shape.tagName.toLowerCase(),
    r: shape.getAttribute("r"),
    d: shape.getAttribute("d"),
    fill: shape.getAttribute("fill"),
    stroke: shape.getAttribute("stroke"),
    dash: shape.getAttribute("stroke-dasharray")
  }));
}
const SOLID_DOT = [{ tag: "circle", r: "3", d: null, fill: "currentColor", stroke: null, dash: null }];

function render(node: React.ReactNode, at = "/projects") {
  return mount(<MemoryRouter initialEntries={[at]}>{node}<LocationSpy /></MemoryRouter>).host;
}

// Each open thread's row has the thread page's ⋯ menu at its end, beside the
// link rather than in it; Open beside opens the thread in the personal agent's panel
// and goes there, closing the phone's drawer first.
test("a thread row's menu is the thread's own; Open beside opens it beside the personal agent and goes there", async () => {
  seed();
  const posted: unknown[] = [];
  mockFetch(({ url, method, init }) => {
    if (url.endsWith("/api/agents/personal/thread-tabs") && method === "POST") {
      posted.push(JSON.parse(String(init!.body)));
      return Response.json({ tabs: [{ threadId: "B", createdAt: at }] });
    }
    return Response.json({ commands: [] });
  });
  let left = 0;
  const el = render(<ThreadsNavSection onNavigate={() => { left += 1; }} />);
  const trigger = el.querySelector<HTMLElement>('[aria-label="Actions for Thread B"]')!;
  expect(trigger.closest("a") === null).toBe(true);
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((n) => n.textContent)).toEqual(["Bookmark", "Open beside Personal agent", "Rename", "Mark as long-lived", "Archive thread"]);
  expect([pathname, left]).toEqual(["/projects", 0]);
  await act(async () => { items.find((n) => n.textContent === "Open beside Personal agent")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect([posted, pathname, left, useAgentPageUi.getState().active]).toEqual([[{ threadId: "B" }], "/agent", 1, "thread:B"]);
});

// Watching: the manager and its workers all sleep, but one
// waits on a monitor (Codex in a pane, CI) and will wake by itself. It read
// as idle, like a thread that has stopped. A grey clock: waiting on a time or
// a condition, nothing running. A turn running reads working: the green dot
// that breathes wherever the app shows something running (a blue one sat
// 0.07 from the review dot, OKLab; the turning arc that replaced it spun out
// of step from row to row).
test("a thread whose worker or manager waits on a monitor, with nothing running, is watching: a grey clock; running, a breathing green dot", () => {
  act(() => {
    useManagerThreadsStore.getState().replaceAll([
      thread("A", { lastActivityAt: "2026-09-27T08:00:00.000Z" }),
      thread("B", { lastActivityAt: "2026-09-27T12:00:00.000Z" }),
      thread("C", { lastActivityAt: "2026-09-27T07:00:00.000Z" })
    ]);
    useProjectsStore.getState().setProjectsState([project([worker("parser", "A"), worker("docs", "C")])]);
  });
  // A's worker waits on its Codex pane, B's manager on a CI command.
  states({ A: "watching", B: "watching", C: "idle" });
  const el = render(<ThreadsNavSection />);
  const dot = (title: string) => el.querySelector<HTMLElement>(`[data-thread-title="${title}"] [role="img"]`)!;
  for (const title of ["Thread A", "Thread B"]) {
    expect(dot(title).getAttribute("aria-label")).toBe("state: watching");
    expect(dot(title).getAttribute("data-mark")).toBe("clock");
    // A face and its hands, stroked, nothing filled.
    expect(shapes(dot(title))).toEqual([
      { tag: "circle", r: "3.1", d: null, fill: "none", stroke: "currentColor", dash: null },
      { tag: "path", r: null, d: "M4 2.3V4.1l1.3 0.8", fill: "none", stroke: "currentColor", dash: null }
    ]);
    expect(dot(title).querySelector("svg")!.getAttribute("class")).toContain("text-faint");
    // Every mark sits in the same 16px sidebar icon slot, so thread titles align with nav labels.
    expect(dot(title).className.split(/\s+/)).toContain("size-4");
  }
  expect(dot("Thread C").getAttribute("aria-label")).toBe("state: idle");
  expect(dot("Thread C").querySelector("svg") === null).toBe(true);
  expect(dot("Thread C").className.split(/\s+/)).toContain("size-4");
  // Its worker running a turn reads working again.
  states({ A: "working", B: "watching", C: "idle" });
  expect(dot("Thread A").getAttribute("aria-label")).toBe("state: working");
  expect(dot("Thread A").getAttribute("data-mark")).toBe("pulse");
  // The asking dots' shape, in the running green, breathing.
  expect(shapes(dot("Thread A"))).toEqual(SOLID_DOT);
  const classes = dot("Thread A").querySelector("svg")!.getAttribute("class")!.split(/\s+/);
  expect(classes).toEqual(expect.arrayContaining(["animate-working", "text-live"]));
  expect(classes.includes("text-phase-working")).toBe(false);
});

/** The phone's closed menu button. */
const menuButton = (el: HTMLElement) => el.querySelector<HTMLElement>('[aria-label="Open navigation"]')!;

test("opening a row menu by keyboard focuses the first item, and cancelling Rename keeps focus trapped inside the drawer", async () => {
  seed();
  const host = render(
    <div>
      <button type="button" data-slot="bg-control">Background</button>
      <MobileNav />
    </div>,
    "/agent"
  );
  await act(async () => {
    menuButton(host).click();
    await new Promise((r) => setTimeout(r, 0));
  });
  const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
  const trigger = sheet.querySelector<HTMLButtonElement>('[aria-label="Actions for Thread B"]')!;
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  // Keyboard activation mounts the lazy Radix menu and focuses the first item directly.
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(sheet.getAttribute("data-state")).toBe("open");
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((n) => n.textContent)).toContain("Rename");
  expect(document.activeElement === items[0]).toBe(true);

  // Choosing Rename opens RenameDialog without dismissing the drawer that hosts it.
  await act(async () => {
    items.find((n) => n.textContent === "Rename")!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(sheet.getAttribute("data-state")).toBe("open");
  expect(document.querySelector<HTMLInputElement>("#thread-rename")?.value).toBe("Thread B");

  // Cancelling RenameDialog keeps focus trapped inside the drawer rather than
  // letting focus escape to background controls.
  await act(async () => {
    const cancel = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Cancel")!;
    cancel.click();
    // Radix FocusScope pops the unmounted dialog off its stack on setTimeout(0).
    await new Promise((r) => setTimeout(r, 20));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="bg-control"]')!.focus();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(sheet.contains(document.activeElement)).toBe(true);
});

test("dismissing the mobile drawer via the backdrop restores focus to Open navigation", async () => {
  seed();
  const host = render(<MobileNav />, "/agent");
  const openNav = menuButton(host);
  await act(async () => {
    openNav.focus();
    openNav.click();
    await new Promise((r) => setTimeout(r, 20));
  });
  const overlay = document.querySelector<HTMLElement>('[data-slot="sheet-overlay"]')!;
  await act(async () => {
    overlay.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    overlay.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, button: 0, pointerType: "mouse" }));
    overlay.click();
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(document.querySelector('[data-slot="sheet-content"]') === null).toBe(true);
  expect(document.activeElement === openNav).toBe(true);
});

test("choosing Mention from a row menu in the mobile drawer leaves no stale aria-hidden on background controls", async () => {
  seed();
  act(() => {
    usePersonalAgentStore.setState({
      agent: {
        threadId: "thr_personal",
        name: "Personal agent",
        named: true,
        unread: false,
        lastVisibleSeq: 0,
        seenSeq: 0,
        questions: [],
        secretRequests: 0,
        voiceConfigured: false
      }
    });
    setComposerMentionAvailability("personal:thr_personal", true);
  });
  onCleanup(() => {
    act(() => {
      setComposerMentionAvailability("personal:thr_personal", null);
      usePersonalAgentStore.setState({ agent: null });
    });
  });

  const host = render(
    <div>
      <button type="button" data-slot="bg-control">Background</button>
      <MobileNav />
    </div>,
    "/agent"
  );
  await act(async () => {
    menuButton(host).click();
    await new Promise((r) => setTimeout(r, 20));
  });
  const trigger = document.querySelector<HTMLButtonElement>('[data-slot="sheet-content"] [aria-label="Actions for Thread B"]')!;
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 20));
  });
  const mentionItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent === "Mention")!;
  await act(async () => {
    mentionItem.click();
    await new Promise((r) => setTimeout(r, 30));
  });
  expect(document.querySelector('[data-slot="sheet-content"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="bg-control"]')!.closest('[aria-hidden="true"]') === null).toBe(true);
  expect(menuButton(host).closest('[aria-hidden="true"]') === null).toBe(true);
});

test("touch long-press cancels on drag, scroll, or early release, and mouse hold never triggers long-press", async () => {
  seed();
  const el = render(<ThreadsNavSection />, "/projects");
  const rowLink = el.querySelector<HTMLButtonElement>('[data-thread-title="Thread B"]')!;

  jest.useFakeTimers();
  onCleanup(() => { jest.useRealTimers(); });

  // Moving beyond 10px cancels long-press.
  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 40, clientY: 100 }));
    rowLink.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, pointerId: 1, pointerType: "touch", clientX: 40, clientY: 118 }));
    jest.advanceTimersByTime(THREAD_ROW_LONG_PRESS_MS + 50);
  });
  expect(document.querySelector('[role="menu"]') === null).toBe(true);

  // Scrolling an unrelated container (e.g. a streaming transcript behind the mobile
  // drawer) must NOT cancel a stationary long-press on the thread row.
  const unrelatedScroller = document.createElement("div");
  document.body.appendChild(unrelatedScroller);
  onCleanup(() => unrelatedScroller.remove());
  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerId: 20, pointerType: "touch", clientX: 40, clientY: 100 }));
    unrelatedScroller.dispatchEvent(new window.Event("scroll", { bubbles: false }));
    jest.advanceTimersByTime(THREAD_ROW_LONG_PRESS_MS);
  });
  expect(document.querySelector('[role="menu"]') === null).toBe(false);
  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerId: 20, pointerType: "touch", clientX: 40, clientY: 100 }));
    document.querySelector<HTMLElement>('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    jest.advanceTimersByTime(50);
  });
  expect(document.querySelector('[role="menu"]') === null).toBe(true);

  // Scrolling an ancestor of the row cancels long-press.
  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerId: 2, pointerType: "touch", clientX: 40, clientY: 100 }));
    el.dispatchEvent(new window.Event("scroll", { bubbles: false }));
    jest.advanceTimersByTime(THREAD_ROW_LONG_PRESS_MS + 50);
  });
  expect(document.querySelector('[role="menu"]') === null).toBe(true);

  // Mouse press-and-hold does not trigger touch long-press.
  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerId: 3, pointerType: "mouse", clientX: 40, clientY: 100 }));
    jest.advanceTimersByTime(THREAD_ROW_LONG_PRESS_MS + 50);
  });
  expect(document.querySelector('[role="menu"]') === null).toBe(true);

  // A quick tap navigates normally.
  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerId: 4, pointerType: "touch", clientX: 40, clientY: 100 }));
    jest.advanceTimersByTime(100);
    rowLink.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerId: 4, pointerType: "touch", clientX: 40, clientY: 100 }));
    rowLink.click();
  });
  expect(document.querySelector('[role="menu"]') === null).toBe(true);
  expect(pathname).toBe("/threads/B");
});

test("right-clicking a focused lazy ⋯ button in the mobile drawer preserves drawer focus containment after Rename is cancelled", async () => {
  seed();
  const host = render(
    <div>
      <button type="button" data-slot="bg-control">Background</button>
      <MobileNav />
    </div>,
    "/projects"
  );
  await act(async () => {
    menuButton(host).click();
    await new Promise((r) => setTimeout(r, 20));
  });
  const sheet = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
  const trigger = sheet.querySelector<HTMLButtonElement>('[aria-label="Actions for Thread B"]')!;

  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 180, clientY: 220 }));
    await new Promise((r) => setTimeout(r, 20));
  });
  const renameItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent === "Rename")!;
  expect(renameItem).toBeDefined();
  await act(async () => {
    renameItem.click();
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(document.querySelector<HTMLInputElement>("#thread-rename")?.value).toBe("Thread B");

  await act(async () => {
    const cancel = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Cancel")!;
    cancel.click();
    await new Promise((r) => setTimeout(r, 30));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="bg-control"]')!.focus();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(sheet.getAttribute("data-state")).toBe("open");
  expect(sheet.contains(document.activeElement)).toBe(true);

  // Even after the row menu has already mounted and switched between ⋯ and right-click,
  // right-clicking the focused button and cancelling Rename preserves the same mounted button
  // and keeps drawer focus containment intact.
  const mountedTrigger = sheet.querySelector<HTMLButtonElement>('[aria-label="Actions for Thread B"]')!;
  await act(async () => {
    mountedTrigger.focus();
    mountedTrigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 20));
  });
  await act(async () => {
    document.querySelector<HTMLElement>('[role="menu"]')!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(document.activeElement === mountedTrigger).toBe(true);
  await act(async () => {
    mountedTrigger.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 170, clientY: 230 }));
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(sheet.querySelector<HTMLButtonElement>('[aria-label="Actions for Thread B"]') === mountedTrigger).toBe(true);
  await act(async () => {
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent === "Rename")!.click();
    await new Promise((r) => setTimeout(r, 20));
  });
  await act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Cancel")!.click();
    await new Promise((r) => setTimeout(r, 30));
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-slot="bg-control"]')!.focus();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(sheet.getAttribute("data-state")).toBe("open");
  expect(sheet.contains(document.activeElement)).toBe(true);
});

test("sidebar keeps existing sort order for long-lived threads, renders the ∞ icon, and toggles via row menu", async () => {
  const patches: Array<{ url: string; body: Record<string, unknown> }> = [];
  mockFetch(({ url, method, init }) => {
    if (method === "PATCH") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      patches.push({ url, body });
      const id = url.split("/").pop()!;
      const cur = useManagerThreadsStore.getState().threads.get(id)!;
      return Response.json({ thread: { ...cur, ...body } });
    }
    return Response.json({});
  });
  act(() => {
    useManagerThreadsStore.getState().replaceAll([
      thread("A", { title: "Alpha", lastActivityAt: "2026-09-27T01:00:00Z", longLived: true }),
      thread("B", { title: "Beta", lastActivityAt: "2026-09-27T03:00:00Z", longLived: false }),
      thread("C", { title: "Gamma", lastActivityAt: "2026-09-27T02:00:00Z", longLived: false })
    ]);
  });
  const host = render(<ThreadsNavSection animateReorder={false} />);
  const titles = [...host.querySelectorAll<HTMLElement>("[data-thread-title]")].map((n) => n.getAttribute("data-thread-title"));
  // Option C: ordering stays strictly by activity (Beta, Gamma, Alpha) even though Alpha is long-lived.
  expect(titles).toEqual(["Beta", "Gamma", "Alpha"]);

  const alphaRow = host.querySelector<HTMLElement>('[data-thread-title="Alpha"]')!;
  const betaRow = host.querySelector<HTMLElement>('[data-thread-title="Beta"]')!;
  expect(alphaRow.querySelector('[data-slot="thread-long-lived"]') !== null).toBe(true);
  expect(betaRow.querySelector('[data-slot="thread-long-lived"]') === null).toBe(true);

  // Row menu toggles Beta to long-lived.
  const trigger = host.querySelector<HTMLButtonElement>('[aria-label="Actions for Beta"]')!;
  await act(async () => {
    trigger.click();
    await new Promise((r) => setTimeout(r, 10));
  });
  const markItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) => n.textContent?.trim() === "Mark as long-lived");
  expect(markItem !== undefined).toBe(true);
  await act(async () => {
    markItem!.click();
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(patches).toEqual([{ url: "/api/agents/manager/threads/B", body: { longLived: true } }]);
  expect(useManagerThreadsStore.getState().threads.get("B")?.longLived).toBe(true);
  expect(host.querySelector<HTMLElement>('[data-thread-title="Beta"] [data-slot="thread-long-lived"]') !== null).toBe(true);
});

test("viewing a decision or result thread clears its mark without re-sorting the sidebar list", () => {
  act(() => {
    useManagerThreadsStore.getState().replaceAll([
      thread("A", { title: "Alpha", lastActivityAt: "2026-09-27T10:00:00Z", lastVisibleSeq: 5, seenSeq: 2 }),
      thread("B", { title: "Beta", lastActivityAt: "2026-09-27T12:00:00Z", lastVisibleSeq: 3, seenSeq: 3 }),
      thread("C", { title: "Gamma", lastActivityAt: "2026-09-27T08:00:00Z", lastVisibleSeq: 4, seenSeq: 1 })
    ]);
  });
  states({ A: "decision", B: "idle", C: "result" });
  const host = render(<ThreadsNavSection animateReorder={false} />);
  const order = () => [...host.querySelectorAll<HTMLElement>("[data-thread-title]")].map((n) => n.getAttribute("data-thread-title"));
  expect(order()).toEqual(["Beta", "Alpha", "Gamma"]);

  // Clicking Alpha clears its decision verdict and unseen state, without moving its row.
  act(() => {
    useManagerThreadsStore.getState().upsert(thread("A", { title: "Alpha", lastActivityAt: "2026-09-27T10:00:00Z", lastVisibleSeq: 5, seenSeq: 5 }));
  });
  states({ A: "idle", B: "idle", C: "result" });
  expect(order()).toEqual(["Beta", "Alpha", "Gamma"]);
});

test("touch long-press keeps suppressing trailing native selectstart and contextmenu past timer fire and pointercancel, without blocking inputs", async () => {
  seed();
  const host = render(<MobileNav />, "/projects");
  await act(async () => {
    menuButton(host).click();
    await new Promise((r) => setTimeout(r, 20));
  });
  const nav = document.querySelector<HTMLElement>('[data-slot="app-nav"]')!;
  expect(nav.className).toContain("select-none");
  expect(nav.className).toContain("[-webkit-touch-callout:none]");

  const rowLink = nav.querySelector<HTMLButtonElement>('[data-thread-title="Thread B"]')!;
  jest.useFakeTimers();
  onCleanup(() => { jest.useRealTimers(); });

  await act(async () => {
    rowLink.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerId: 31, pointerType: "touch", clientX: 60, clientY: 140 }));
    jest.advanceTimersByTime(THREAD_ROW_LONG_PRESS_MS);
  });
  expect(document.querySelector('[role="menu"]') !== null).toBe(true);

  // Even after the timer fired and Android/iOS emits pointercancel while the finger
  // is still down, trailing native selectstart and contextmenu on document.body must
  // still be prevented so the OS Copy/Paste callout cannot appear.
  act(() => {
    window.dispatchEvent(new window.PointerEvent("pointercancel", { bubbles: true, pointerId: 31, pointerType: "touch" }));
  });
  const trailingSelect = new window.Event("selectstart", { bubbles: true, cancelable: true });
  document.body.dispatchEvent(trailingSelect);
  expect(trailingSelect.defaultPrevented).toBe(true);

  const trailingCtx = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  document.body.dispatchEvent(trailingCtx);
  expect(trailingCtx.defaultPrevented).toBe(true);

  // Editable text inputs are never blocked even while the guard is active.
  const input = document.createElement("input");
  document.body.appendChild(input);
  onCleanup(() => input.remove());
  const inputSelect = new window.Event("selectstart", { bubbles: true, cancelable: true });
  input.dispatchEvent(inputSelect);
  expect(inputSelect.defaultPrevented).toBe(false);

  // Finger lift starts the post-release tail, then releases cleanly.
  act(() => {
    window.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerId: 31, pointerType: "touch" }));
    jest.advanceTimersByTime(400);
  });
  const afterReleaseSelect = new window.Event("selectstart", { bubbles: true, cancelable: true });
  document.body.dispatchEvent(afterReleaseSelect);
  expect(afterReleaseSelect.defaultPrevented).toBe(false);
});
