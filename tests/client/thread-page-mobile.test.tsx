import { afterEach, expect, test } from "bun:test";
import { act, StrictMode, type ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { ThreadPage } from "@/routes/threads/ThreadPage";
import { TopBar } from "@/shell/TopBar";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useAgentChatStore } from "@/store/agent-chat";
import { useProjectsStore } from "@/store/projects";
import { useWorkItemsStore } from "@/store/work-items";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { emptyPlan } from "@shared/api/plans";
import { useWorkerPanelStore } from "@/store/worker-panel";
import type { WorkItemDto } from "@shared/api/work-items";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
import { clientWorker, clientProject, managerThreadDto } from "../helpers/client-builders.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

const at = "2026-09-27T00:00:00.000Z";
let url = "";
/** What the thread's transcript holds, as the server answers it. */
let transcript: unknown[] = [];

afterEach(() => {
  // Unmount before the stores the page reads are reset under it.
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useProjectsStore.getState().setProjectsState([]);
    useWorkItemsStore.setState({ items: new Map() });
    useWorkerPanelStore.setState({ byThread: {}, maximized: null, sheet: "closed" });
    useWorkerPlansStore.setState({ plans: new Map() });
  });
  resetTaskBoardStore();
  transcript = [];
});

const thread = managerThreadDto("thr_a", { title: "project-1 3.21 release" });
const w1 = clientWorker("w1");
const project = clientProject("p1", { workers: [w1] });
const item: WorkItemDto = {
  id: "wi-w1", workerId: "w1", projectId: "p1", title: "w1",
  lastActivityAt: at, createdAt: at, updatedAt: at, failedAt: null, failedMessage: null, failedKind: null
};

let step = false;
let go: (to: string | number) => void = () => {};
function Where() {
  const location = useLocation();
  const navigate = useNavigate();
  url = location.pathname + location.search;
  // Whether this entry is the sheet's step in the history.
  step = (location.state as { workerSheet?: boolean } | null)?.workerSheet === true;
  go = (to) => (typeof to === "number" ? navigate(to) : navigate(to));
  return null;
}

/** The thread, reached from Home: Back from it has somewhere to go. */
async function render(
  path: string | { pathname: string; state: unknown } = "/threads/thr_a",
  { phone = true, strict = false, panel }: { phone?: boolean; strict?: boolean; panel?: ReturnType<typeof useWorkerPanelStore.getState>["byThread"] } = {}
) {
  // As main.tsx mounts the app in development: effects run, are undone, and run again.
  const Mode = strict ? StrictMode : ({ children }: { children: ReactNode }) => <>{children}</>;
  // A step is always on top of its thread's own entry: that is what added it.
  const entries = typeof path === "string" ? ["/home", path] : ["/home", path.pathname, path];
  if (phone) onCleanup(fakePhoneWidth());
  mockFetch((call) => {
    if (call.url.includes("/canvases")) return Response.json({ canvases: [] });
    // The thread's background tasks: none.
    if (call.url.endsWith("/tasks")) return Response.json({ tasks: [] });
    if (call.url.includes("/workers?archived=1")) return Response.json({ workers: [] });
    return Response.json({ thread: { id: "thr_a" }, messages: transcript, hasMore: false });
  });
  act(() => {
    // Other suites leave panel state behind; this one starts clean.
    useWorkerPanelStore.setState({ byThread: panel ?? {}, maximized: null, sheet: "closed" });
    useManagerThreadsStore.getState().replaceAll([thread]);
    useProjectsStore.getState().setProjectsState([project]);
    useWorkItemsStore.getState().upsert(item);
    // w1 asks: a question in its plan, and no flag.
    useWorkerPlansStore.getState().upsert({ ...emptyPlan("w1"), openQuestions: ["Keep the old flag as an alias?"], updatedAt: at }, "fetch");
  });
  const { host } = await mountAsync(
    <Mode>
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <PaneHeaderSlotsProvider>
        <TopBar />
        <Routes>
          <Route path="/home" element={<p data-testid="home">home</p>} />
          <Route path="/threads/:threadId" element={<ThreadPage />} />
        </Routes>
        <Where />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
    </Mode>
  );
  await settle();
  return host;
}

const sheet = () => document.querySelector<HTMLElement>('[data-slot="worker-sheet"]');
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
/** The top bar's Panel button, pressed: the sheet opens on the Workers list. */
const openWorkers = async (el: HTMLElement) => {
  await act(async () => { el.querySelector<HTMLButtonElement>('button[aria-label="Panel"]')!.click(); });
  await settle(); await tick();
};

test("phone: picking an open worker's tab in a half-height sheet brings it to full", async () => {
  await render("/threads/thr_a?worker=w1");
  expect(sheet()?.getAttribute("data-expanded")).toBe("true");
  // Pulled down to half, back on the Workers tab.
  act(() => {
    useWorkerPanelStore.getState().setSheet("half");
    useWorkerPanelStore.getState().setActive("thr_a", "workers");
  });
  expect(sheet()?.getAttribute("data-expanded")).toBe("false");
  const tab = sheet()!.querySelector<HTMLElement>('[data-worker-tab="w1"]')!;
  await act(async () => { tab.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(sheet()?.getAttribute("data-expanded")).toBe("true");
});

// ── Back closes the sheet first ─────────────────────────────
// The sheet was not a step in the history: with it open, the phone's Back
// left the thread. Opening it now adds a step for the same address, Back
// takes that step and the sheet closes, and a sheet closed any other way
// takes its step back itself, so no Back is left that does nothing.

// vaul keeps a closing sheet in the document for its slide out, which never
// ends without layout: closed is what the sheet says, not its absence.
const sheetShown = () => sheet() !== null && sheet()!.getAttribute("data-state") !== "closed";
const back = async () => { await act(async () => { go(-1); }); await settle(); await tick(); };

test("phone: a sheet closed with its Close takes its step back, so one Back leaves the thread", async () => {
  const el = await render();
  await openWorkers(el);
  expect(step).toBe(true);
  const close = sheet()!.querySelector<HTMLButtonElement>('[data-slot="worker-panel-sheet"] button[aria-label="Close"]')!;
  await act(async () => { close.click(); });
  await settle(); await tick();
  expect(sheetShown()).toBe(false);
  expect({ url, step }).toEqual({ url: "/threads/thr_a", step: false });
  await back();
  expect(url).toBe("/home");
});

// main.tsx mounts the app in StrictMode: on mount React runs every effect,
// undoes it and runs it again. Arriving on a step (a reload, Back from another
// page) must come out the same: the sheet open, the entry still there.
test("phone, StrictMode: arriving on a step opens the sheet and keeps the entry", async () => {
  await render({ pathname: "/threads/thr_a", state: { workerSheet: true } }, { strict: true });
  await tick();
  expect({ url, step }).toEqual({ url: "/threads/thr_a", step: true });
  expect(sheetShown()).toBe(true);
  // Nothing remembered of this thread's panel (a fresh page): the list, at half.
  expect(sheet()?.getAttribute("data-expanded")).toBe("false");
  await back();
  expect(sheetShown()).toBe(false);
  expect({ url, step }).toEqual({ url: "/threads/thr_a", step: false });
});

// On a phone a canvas opens full screen, over the page, as before: it never
// becomes a tab in the sheet.
const CANVAS = "cnv_RelNotes001";

// A worker the thread no longer has (gone from its archive too) says so in its
// tab; its Close tab follows the sheet's rule as the ✕ does.
test("phone: a missing worker's Close tab opens its neighbour in the sheet, past canvas tabs it does not show", async () => {
  const el = await render();
  act(() => {
    useWorkerPanelStore.setState({ byThread: { thr_a: { open: true, tabs: ["w1", `canvas:${CANVAS}`, "w9"], active: "w9", workerTab: {} } } });
  });
  await openWorkers(el);
  await settleUntil(() => [...sheet()!.querySelectorAll("button")].some((b) => b.textContent === "Close tab"), "the missing worker's note");
  await act(async () => { [...sheet()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Close tab")!.click(); });
  await settle();
  expect(sheet()!.querySelector('[data-worker-tab="w1"]')?.getAttribute("aria-selected")).toBe("true");
});

// A phone has no room for label chips beside the title: they stand in a row
// under it, and the thread's menu opens the sheet that edits them.
const phoneLabels = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('[data-slot="phone-labels-row"] [data-slot="thread-label"]')].map((n) => n.textContent?.trim());
async function openMenu() {
  const trigger = document.querySelector<HTMLElement>('[aria-label="Thread actions"]')!;
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}
const labelsSheetTitle = () => document.querySelector('[data-slot="thread-labels-sheet"] h2')?.textContent ?? null;

test("phone: an archived thread's menu has Labels… too, and its labels stand under the title", async () => {
  onCleanup(fakePhoneWidth());
  mockFetch(({ url }) => (url.endsWith("/tasks") ? Response.json({ tasks: [] }) : Response.json({ thread: { id: "thr_old" }, messages: [], hasMore: false })));
  act(() => {
    useManagerThreadsStore.getState().replaceAll([thread]);
    useManagerThreadsStore.setState({
      archived: [{ id: "thr_old", title: "project-1 cache expiry", archivedAt: "2026-10-13T09:00:00.000Z", lastActivityAt: "2026-10-13T09:00:00.000Z", workers: 0, canvases: 0, labels: [{ name: "voice", by: "agent" }], projects: [] }],
      archivedLoaded: true
    });
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/threads/thr_old"]}>
      <PaneHeaderSlotsProvider>
        <TopBar />
        <Routes><Route path="/threads/:threadId" element={<ThreadPage />} /></Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  expect(phoneLabels(host)).toEqual(["voice"]);
  const items = await openMenu();
  expect(items.map((n) => n.textContent)).toEqual(["Bookmark", "Labels…", "Delete permanently…"]);
  await act(async () => { items.find((n) => n.textContent === "Labels…")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => labelsSheetTitle() !== null, "the Labels sheet");
  expect(labelsSheetTitle()).toBe("Labels");
});

/** Esc with the Labels sheet open. vaul keeps a closing sheet in the document
 *  for a slide out that never ends without layout: closed is what it says. */
async function escapeLabelsSheet() {
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
  await settleUntil(() => document.querySelector('[data-slot="thread-labels-sheet"]')?.getAttribute("data-state") !== "open", "the Labels sheet closed");
}
const focusedLabel = () => document.activeElement?.getAttribute("aria-label") ?? null;

test("phone: closing the Labels sheet gives focus back to the thread's menu button", async () => {
  await render();
  const items = await openMenu();
  await act(async () => { items.find((n) => n.textContent === "Labels…")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => labelsSheetTitle() !== null, "the Labels sheet");
  await escapeLabelsSheet();
  await settleUntil(() => focusedLabel() === "Thread actions", "focus back on the thread's menu button");
});
