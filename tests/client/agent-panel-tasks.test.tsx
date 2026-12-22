import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { AgentPagePane } from "@/routes/personal/page/AgentPagePane";
import { useOpenTask } from "@/routes/task-board/task-open";
import { resetAgentPageStore } from "@/store/agent-page";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useTaskBoardStore } from "@/store/task-board";
import { useThreadTabsStore } from "@/store/thread-tabs";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useClosedTabsStore } from "@/store/closed-tabs";
import { TASKS_TAB } from "@/lib/panel-tabs";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { mountAsync, settleUntil, typeInto } from "../helpers/mount.js";
import { taskDetailDto, taskDto } from "../helpers/client-builders.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

// Tasks in the personal agent's panel: the Tasks tab (the board), opened
// from +; and each task in a tab of its own, opened from the board or by any
// task link outside the Tasks page. All closed like a thread tab and kept
// with the others.

const UI = { open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat" as const, tabs: [], active: "page", fileLines: {}, history: false, recent: [], tasksView: { query: "", showCancelled: false } };
afterEach(() => {
  runCleanups();
  resetAgentPageStore();
  resetTaskBoardStore();
  useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
  useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
  threadTabsServed = [];
  useAgentPageUi.setState(UI);
  useClosedTabsStore.setState({ byPanel: {} });
});

/** The threads open beside the agent, as the server lists them. */
let threadTabsServed: Array<{ threadId: string; createdAt: string }> = [];

function serve() {
  mockFetch((call) => {
    const path = new URL(call.url, "http://x").pathname;
    if (path === "/api/agent-page") return jsonResponse({ latest: null, write: null });
    if (path === "/api/agents/personal/thread-tabs") return jsonResponse({ tabs: threadTabsServed });
    if (path === "/api/agents/threads/thr_g/reply-tabs") return jsonResponse({ tabs: [] });
    if (path === "/api/agent-page/sources") return jsonResponse({ sources: [] });
    const task = path.match(/^\/api\/task-board\/tasks\/(tsk_[^/]+)$/);
    if (task) return jsonResponse({ task: taskDetailDto(task[1]!, { title: "Prices from one source" }) });
    if (path === "/api/task-board/tasks") return jsonResponse({ tasks: [] });
    return jsonResponse({}, 404);
  });
  act(() => { useTaskBoardStore.getState().replaceAll([taskDto("tsk_a", { title: "Prices from one source", status: "progress" }), taskDto("tsk_b", { title: "Docs overhaul" })]); });
}

const tasksTab = (host: ParentNode) => host.querySelector<HTMLElement>('[data-tasks-tab][role="tab"]');
const taskTab = (host: ParentNode, id: string) => host.querySelector<HTMLElement>(`[data-task-tab="${id}"][role="tab"]`);
const taskTabs = (host: ParentNode) => [...host.querySelectorAll<HTMLElement>('[data-task-tab][role="tab"]')].map((tab) => `${tab.getAttribute("data-task-tab")}:${tab.getAttribute("aria-selected")}`);
const shownTask = (host: ParentNode) => host.querySelector('[data-slot="task-detail"]')?.getAttribute("data-task-id") ?? null;
/** The Tasks tab's board drawn: gone while another tab shows, with whatever it had open. */
const boardShown = (host: ParentNode) => host.querySelector('[data-slot="tasks-panel"] [data-slot="task-column"]') !== null;
const has = (host: ParentNode, selector: string) => host.querySelector(selector) !== null;
const button = (root: ParentNode, label: string) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label);

/** A link to a task, as a chip or a tag opens it from here. */
function Opener({ id }: { id: string }) {
  const open = useOpenTask();
  return <button type="button" onClick={() => open(id)}>open {id}</button>;
}

test("a task link opens that task in a tab of its own; asked for again, the same tab", async () => {
  serve();
  const host = (await mountAsync(<><AgentPagePane name="Juno" threadId="thr_g" /><Opener id="tsk_a" /><Opener id="tsk_b" /></>, { path: "/agent" })).host;
  await act(async () => { button(host, "open tsk_a")!.click(); });
  // Its own tab, named by the task with its status; the Tasks tab is not opened for it.
  expect(taskTabs(host)).toEqual(["tsk_a:true"]);
  expect(taskTab(host, "tsk_a")!.textContent).toContain("Prices from one source");
  expect(taskTab(host, "tsk_a")!.querySelector('[data-slot="task-status-icon"]')?.getAttribute("data-status")).toBe("progress");
  expect(tasksTab(host) === null).toBe(true);
  await settleUntil(() => shownTask(host) === "tsk_a", "the task shown in its tab");
  // Another task: a second tab beside the first.
  await act(async () => { button(host, "open tsk_b")!.click(); });
  expect(taskTabs(host)).toEqual(["tsk_a:false", "tsk_b:true"]);
  await settleUntil(() => shownTask(host) === "tsk_b", "the other task shown");
  // The first again: its tab, not a third.
  await act(async () => { button(host, "open tsk_a")!.click(); });
  expect(taskTabs(host)).toEqual(["tsk_a:true", "tsk_b:false"]);
});

test("the board keeps its search while a task opened from it is read in its own tab", async () => {
  serve();
  act(() => { useAgentPageUi.setState({ tabs: [TASKS_TAB], active: TASKS_TAB }); });
  const host = (await mountAsync(<AgentPagePane name="Juno" threadId="thr_g" />, { path: "/agent" })).host;
  const search = () => host.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
  const cards = () => [...host.querySelectorAll<HTMLElement>('[data-slot="tasks-panel"] [data-slot="task-card"]')].map((c) => c.querySelector('[data-slot="task-title"]')?.textContent ?? c.textContent);
  await typeInto(search() as unknown as HTMLTextAreaElement, "Docs");
  expect(cards().length).toBe(1);
  await act(async () => { host.querySelector<HTMLElement>('[data-slot="tasks-panel"] [data-slot="task-card"]')!.click(); });
  expect(useAgentPageUi.getState().active).toBe("task:tsk_b");
  expect(boardShown(host)).toBe(false);
  // Back on Tasks, by its tab or by closing the task's: the search as it was left.
  await act(async () => { taskTab(host, "tsk_b")!.querySelector<HTMLElement>('[aria-label^="Close"]')!.click(); });
  expect(useAgentPageUi.getState().active).toBe(TASKS_TAB);
  expect([boardShown(host), search().value, cards().length]).toEqual([true, "Docs", 1]);
  // The Tasks tab closed and opened again starts over.
  await act(async () => { tasksTab(host)!.querySelector<HTMLElement>('[aria-label="Close Tasks"]')!.click(); });
  act(() => { useAgentPageUi.getState().openTasks(); });
  expect([search().value, cards().length]).toEqual(["", 2]);
});

// Several tasks deleted at once (all the Done ones, or while the page was
// shut): their tabs close in one pass, and the one in sight goes back to a
// tab that is still there.
test("two tasks deleted together take both tabs, back to the tab before them", async () => {
  serve();
  act(() => { useAgentPageUi.setState({ tabs: [TASKS_TAB, "task:tsk_gone1", "task:tsk_gone2"], active: "task:tsk_gone2", recent: [] }); });
  const host = (await mountAsync(<AgentPagePane name="Juno" threadId="thr_g" />, { path: "/agent" })).host;
  await settleUntil(() => useAgentPageUi.getState().tabs.length === 1, "both tabs closed");
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: [TASKS_TAB], active: TASKS_TAB });
  expect(tasksTab(host)?.getAttribute("aria-selected")).toBe("true");
});

test("the Tasks tab and the tasks' tabs persist across reloads with the other tabs", async () => {
  localStorage.setItem("mandate.agent-page.v1", JSON.stringify({ state: { open: true, maximized: false, ratio: 0.5, tabs: [TASKS_TAB, "task:tsk_a", "canvas:cnv_aaaaaaaaaaa", "bogus", "task:"], active: "task:tsk_a", fileLines: {} }, version: 0 }));
  await act(async () => { await useAgentPageUi.persist.rehydrate(); });
  expect(useAgentPageUi.getState().tabs).toEqual([TASKS_TAB, "task:tsk_a", "canvas:cnv_aaaaaaaaaaa"]);
  expect(useAgentPageUi.getState().active).toBe("task:tsk_a");
  localStorage.removeItem("mandate.agent-page.v1");
});

// An unsent comment and a description being edited survive the tab going
// and coming back.
test("a comment being written and a description being edited outlive switching tabs", async () => {
  serve();
  act(() => { useAgentPageUi.setState({ tabs: ["task:tsk_a"], active: "task:tsk_a" }); });
  const host = (await mountAsync(<AgentPagePane name="Juno" threadId="thr_g" />, { path: "/agent" })).host;
  await settleUntil(() => has(host, '[data-slot="task-stream"]'), "the task's stream");
  await typeInto(host.querySelector<HTMLTextAreaElement>('[data-slot="task-comments"] textarea')!, "Half a thought");
  await act(async () => { button(host, "Add a description…")!.click(); });
  await typeInto(host.querySelector<HTMLTextAreaElement>('[data-slot="task-description-input"]')!, "Draft brief");
  act(() => { useAgentPageUi.getState().setActive("page"); });
  expect(has(host, '[data-slot="task-detail"]')).toBe(false);
  act(() => { useAgentPageUi.getState().setActive("task:tsk_a"); });
  await settleUntil(() => has(host, '[data-slot="task-comments"] textarea'), "the task back");
  expect(host.querySelector<HTMLTextAreaElement>('[data-slot="task-comments"] textarea')!.value).toBe("Half a thought");
  expect(host.querySelector<HTMLTextAreaElement>('[data-slot="task-description-input"]')?.value).toBe("Draft brief");
  // Kept for the page's life, so a later test would find them: let go of both.
  await typeInto(host.querySelector<HTMLTextAreaElement>('[data-slot="task-comments"] textarea')!, "");
  await act(async () => { button(host, "Cancel")!.click(); });
});

// ── A phone ──────────────────────────────────────────────────────────────
// The Tasks tab is a phone's too: its List and Due, in the agent's panel. A
// task chosen there opens as every task does on a phone, full screen.

const listRow = (host: ParentNode, title: string) => [...host.querySelectorAll<HTMLElement>('[data-slot="tasks-panel"] [data-slot="task-row"]')].find((row) => row.textContent?.includes(title));

test("on a phone a task chosen in the Tasks tab opens full screen, not in a tab; Back finds the Tasks tab as it was", async () => {
  onCleanup(fakePhoneWidth());
  serve();
  act(() => { useAgentPageUi.setState({ tabs: [TASKS_TAB], active: TASKS_TAB }); });
  let at = "";
  let inApp = false;
  let back: () => void = () => {};
  function Where() {
    const location = useLocation();
    const navigate = useNavigate();
    at = location.pathname;
    inApp = (location.state as { openedInApp?: boolean } | null)?.openedInApp === true;
    back = () => { void navigate(-1); };
    return null;
  }
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/agent"]}>
      <Where />
      <Routes>
        <Route path="/agent" element={<AgentPagePane name="Juno" threadId="thr_g" />} />
        <Route path="*" element={null} />
      </Routes>
    </MemoryRouter>
  );
  await act(async () => { listRow(host, "Docs overhaul")!.click(); });
  // The task's own address, marked as opened from inside the app (its Back
  // comes back here); no tab of its own in the panel.
  expect([at, inApp]).toEqual(["/tasks/tsk_b", true]);
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: [TASKS_TAB], active: TASKS_TAB });
  await act(async () => { back(); });
  await settleUntil(() => at === "/agent", "back on the agent's page");
  expect([tasksTab(host)?.getAttribute("aria-selected"), listRow(host, "Docs overhaul") !== undefined]).toEqual(["true", true]);
});
