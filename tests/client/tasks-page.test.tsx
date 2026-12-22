import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { TasksPage } from "@/routes/task-board/TasksPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useTaskBoardStore } from "@/store/task-board";
import { resetTaskBoardStore } from "../helpers/task-board.js";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useConfirmStore } from "@/components/confirm-action";
import type { TaskDto } from "@shared/api/task-board";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { taskDto } from "../helpers/client-builders.js";

// The Tasks page: the board (the default), List and Due, search, New task,
// Delete all Done and Recently deleted.

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  act(() => {
    usePersonalAgentStore.setState({ agent: null });
    useConfirmStore.setState({ pending: null, resolver: null, returnFocus: null });
  });
});

/** A day `offset` days from today, as the board writes it (local time). */
function day(offset: number): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

function render(tasks: TaskDto[], answer: (call: FetchCall) => Response = () => jsonResponse({ tasks: [] }), at = "/tasks"): { host: HTMLElement; calls: FetchCall[] } {
  const calls = mockFetch((call) => answer(call));
  act(() => {
    useTaskBoardStore.getState().replaceAll(tasks);
    usePersonalAgentStore.setState({ agent: { threadId: "thr_g", name: "Juno", named: true, unread: false, voiceConfigured: false, lastVisibleSeq: 0, questions: [] } as never });
  });
  const host = mount(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/tasks" element={<TasksPage />} />
        <Route path="/tasks/:taskId" element={<TasksPage />} />
      </Routes>
    </MemoryRouter>
  ).host;
  return { host, calls };
}

const card = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-slot="task-card"][data-task-id="${id}"]`);
const has = (host: ParentNode, selector: string) => host.querySelector(selector) !== null;
const button = (el: ParentNode, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
const click = (el: HTMLElement) => act(() => { el.click(); });
const press = async (el: HTMLElement) => {
  await act(async () => {
    el.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
};
const menuItem = (name: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.trim() === name);
const bodyOf = (call: FetchCall) => JSON.parse(String(call.init?.body ?? "null")) as unknown;

const five = () => [
  taskDto("tsk_a", { title: "Bill bakery orders weekly", status: "todo" }),
  taskDto("tsk_b", { title: "Prices from one source", status: "progress" }),
  taskDto("tsk_c", { title: "Docs overhaul", status: "review", result: "Rewrote the guide." }),
  taskDto("tsk_d", { title: "Ship 3.21", status: "done" }),
  taskDto("tsk_e", { title: "Old idea", status: "cancelled" })
];

test("dragging a card to In review patches its status", async () => {
  const { host, calls } = render(five(), (call) => (call.method === "PATCH" ? jsonResponse({ task: taskDto("tsk_a", { status: "review" }) }) : jsonResponse({ tasks: [] })));
  const review = host.querySelector<HTMLElement>('[data-slot="task-column"][data-status="review"]')!;
  await act(async () => {
    card(host, "tsk_a")!.dispatchEvent(new CustomEvent("dragstart", { bubbles: true }));
    review.dispatchEvent(new CustomEvent("dragover", { bubbles: true, cancelable: true }));
    review.dispatchEvent(new CustomEvent("drop", { bubbles: true, cancelable: true }));
  });
  await settleUntil(() => calls.some((c) => c.method === "PATCH"), "the status patch");
  const patch = calls.find((c) => c.method === "PATCH")!;
  expect(patch.url).toEndWith("/api/task-board/tasks/tsk_a");
  expect(bodyOf(patch)).toEqual({ status: "review" });
  // Dropped on its own column: nothing is asked.
  await act(async () => {
    card(host, "tsk_b")!.dispatchEvent(new CustomEvent("dragstart", { bubbles: true }));
    host.querySelector('[data-slot="task-column"][data-status="progress"]')!.dispatchEvent(new CustomEvent("drop", { bubbles: true, cancelable: true }));
  });
  await settle(5);
  expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
});

// The latest finished first in Done (and Cancelled); the open columns by
// due date, the soonest first, those with none after, the oldest first.
test("a column's order: Done the latest finished first, the others by due date, then the oldest", () => {
  const at = (h: number) => new Date(Date.UTC(2026, 10, 1, h)).toISOString();
  const { host } = render([
    taskDto("tsk_d1", { status: "done", createdAt: at(1), statusAt: at(5) }),
    taskDto("tsk_d2", { status: "done", createdAt: at(2), statusAt: at(9) }),
    taskDto("tsk_d3", { status: "done", createdAt: at(3), statusAt: at(7) }),
    taskDto("tsk_t1", { status: "todo", createdAt: at(1) }),
    taskDto("tsk_t2", { status: "todo", createdAt: at(2), dueDate: day(5) }),
    taskDto("tsk_t3", { status: "todo", createdAt: at(3), dueDate: day(1), dueTime: "15:00" }),
    taskDto("tsk_t4", { status: "todo", createdAt: at(4), dueDate: day(1), dueTime: "09:00" }),
    taskDto("tsk_t5", { status: "todo", createdAt: at(0) })
  ]);
  const order = (status: string) => [...host.querySelectorAll(`[data-slot="task-column"][data-status="${status}"] [data-slot="task-card"]`)].map((c) => c.getAttribute("data-task-id"));
  expect([order("done"), order("todo")]).toEqual([["tsk_d2", "tsk_d3", "tsk_d1"], ["tsk_t4", "tsk_t3", "tsk_t2", "tsk_t5", "tsk_t1"]]);
  // The list orders its groups the same way.
  click(button(host, "List")!);
  const rows = (group: string) => [...host.querySelectorAll(`[data-slot="task-group"][data-group="${group}"] [data-slot="task-row"]`)].map((r) => r.getAttribute("data-task-id"));
  expect(rows("todo")).toEqual(["tsk_t4", "tsk_t3", "tsk_t2", "tsk_t5", "tsk_t1"]);
  click(host.querySelector<HTMLButtonElement>('[data-slot="task-group"][data-group="done"] [data-slot="task-group-toggle"]')!);
  expect(rows("done")).toEqual(["tsk_d2", "tsk_d3", "tsk_d1"]);
});

// A card's "⋯" holds the task's actions, as its own page's does: its status
// and its due date (each a submenu) change there and then, with no drag and
// without opening it; Rename and Ask open it ready for them; Delete asks.
const actionsOf = (el: Element) => el.querySelector<HTMLElement>('[data-slot="task-actions"]')!;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((m) => m.textContent?.trim());
const patchAnswer = (call: FetchCall) => (call.method === "PATCH" ? jsonResponse({ task: taskDto("tsk_a", { status: "review" }) }) : jsonResponse({ tasks: [] }));

test("a card's ⋯ holds the task's actions: Status and Due change it there and then, the task not opened", async () => {
  const { host, calls } = render(five(), patchAnswer);
  const actions = actionsOf(card(host, "tsk_a")!);
  expect(actions.getAttribute("aria-label")).toBe("Task actions");
  await press(actions);
  expect(items()).toEqual(["Status", "Due", "Bookmark", "Rename", "Ask Juno", "Delete task"]);
  await act(async () => { menuItem("Status")!.click(); });
  expect(items().slice(6)).toEqual(["Backlog", "Todo", "In progress", "In review", "Done", "Cancelled"]);
  await act(async () => { menuItem("In review")!.click(); });
  await settleUntil(() => calls.some((c) => c.method === "PATCH"), "the status patch");
  expect(bodyOf(calls.find((c) => c.method === "PATCH")!)).toEqual({ status: "review" });
  expect([has(host, '[data-slot="task-detail"]'), has(document, '[role="menu"]')]).toEqual([false, false]);
  await press(actionsOf(card(host, "tsk_b")!));
  await act(async () => { menuItem("Due")!.click(); });
  expect(items().slice(6)).toEqual(["Today", "Tomorrow", "Next week"]);
  await act(async () => { menuItem("Tomorrow")!.click(); });
  await settleUntil(() => calls.filter((c) => c.method === "PATCH").length === 2, "the due patch");
  expect(bodyOf(calls.filter((c) => c.method === "PATCH")[1]!)).toEqual({ dueDate: day(1), dueTime: null });
  expect(has(host, '[data-slot="task-detail"]')).toBe(false);
});

test("Rename and Ask from a card's ⋯ open the task ready for them; Delete task asks first", async () => {
  const { host, calls } = render(five(), (call) => (call.method === "DELETE" ? jsonResponse({ ok: true }) : jsonResponse({ tasks: [] })));
  await press(actionsOf(card(host, "tsk_a")!));
  await act(async () => { menuItem("Rename")!.click(); });
  await settleUntil(() => has(host, '[data-slot="task-title-input"]'), "the title field");
  expect(host.querySelector('[data-slot="task-detail"]')!.getAttribute("data-task-id")).toBe("tsk_a");
  await press(actionsOf(card(host, "tsk_b")!));
  await act(async () => { menuItem("Ask Juno")!.click(); });
  await settleUntil(() => host.querySelector<HTMLTextAreaElement>('[data-slot="task-detail"][data-task-id="tsk_b"] [data-slot="task-comments"] textarea')?.value === "@Juno ", "the box started with @Juno");
  await press(actionsOf(card(host, "tsk_c")!));
  await act(async () => { menuItem("Delete task")!.click(); });
  expect(useConfirmStore.getState().pending).toMatchObject({ title: "Delete this task?", description: "“Docs overhaul” moves to Recently deleted. Its threads stay as they are." });
  await act(async () => { useConfirmStore.getState().resolve(true); });
  await settleUntil(() => calls.some((c) => c.method === "DELETE"), "the delete");
  expect(calls.find((c) => c.method === "DELETE")!.url).toEndWith("/api/task-board/tasks/tsk_c");
});

test("Delete all Done asks, then deletes", async () => {
  const { host, calls } = render([...five(), taskDto("tsk_f", { status: "done" })], (call) => (call.method === "DELETE" ? jsonResponse({ deleted: 2 }) : jsonResponse({ tasks: [] })));
  const done = host.querySelector<HTMLElement>('[data-slot="task-column"][data-status="done"]')!;
  await press(button(done, "Done actions")!);
  await act(async () => { menuItem("Delete all Done")!.click(); });
  expect(useConfirmStore.getState().pending).toEqual({
    title: "Delete 2 done tasks?",
    description: "They move to Recently deleted. Their threads stay as they are.",
    confirmLabel: "Delete"
  });
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  await act(async () => { useConfirmStore.getState().resolve(true); });
  await settleUntil(() => calls.some((c) => c.method === "DELETE"), "the delete");
  expect(calls.find((c) => c.method === "DELETE")!.url).toEndWith("/api/task-board/done");
});

test("Recently deleted restores", async () => {
  const gone = taskDto("tsk_x", { title: "Gone task", deletedAt: hoursAgo(3) });
  const { host, calls } = render(five(), (call) => {
    if (call.method === "POST") return jsonResponse({ task: { ...gone, deletedAt: null } });
    return jsonResponse({ tasks: call.url.includes("deleted=1") ? [gone] : [] });
  });
  await settleUntil(() => button(host, "Board options") !== undefined, "the options menu");
  await press(button(host, "Board options")!);
  await settleUntil(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((m) => m.textContent?.includes("Recently deleted")), "the deleted option");
  const deletedItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("Recently deleted"))!;
  expect(deletedItem.textContent).toContain("1");
  await act(async () => { deletedItem.click(); });
  const list = host.querySelector<HTMLElement>('[data-slot="tasks-deleted"]')!;
  expect(list.textContent).toContain("Gone task");
  // Kept until deleted forever: no time limit to name.
  expect(list.textContent).not.toContain("30 days");
  click(button(list, "Restore")!);
  await settleUntil(() => calls.some((c) => c.method === "POST"), "the restore");
  expect(calls.find((c) => c.method === "POST")!.url).toEndWith("/api/task-board/tasks/tsk_x/restore");
  await settleUntil(() => (host.querySelector('[data-slot="tasks-deleted"]')?.textContent ?? "").includes("Nothing deleted."), "the empty list");
});

test("Recently deleted: the search narrows it; Delete forever asks, then deletes for good", async () => {
  const gone = [
    taskDto("tsk_x", { title: "Gone task", deletedAt: hoursAgo(3) }),
    taskDto("tsk_y", { title: "Old plan", description: "About the SOURCE of prices.", deletedAt: hoursAgo(5) })
  ];
  const { host, calls } = render(five(), (call) => (call.method === "DELETE" ? jsonResponse({ ok: true }) : jsonResponse({ tasks: call.url.includes("deleted=1") ? gone : [] })));
  await settleUntil(() => button(host, "Board options") !== undefined, "the options menu");
  await press(button(host, "Board options")!);
  await settleUntil(() => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].some((m) => m.textContent?.includes("Recently deleted")), "the deleted option");
  const deletedItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((m) => m.textContent?.includes("Recently deleted"))!;
  expect(deletedItem.textContent).toContain("2");
  await act(async () => { deletedItem.click(); });
  const list = () => host.querySelector<HTMLElement>('[data-slot="tasks-deleted"]')!;
  const rows = () => [...list().querySelectorAll<HTMLElement>('[data-slot="task-deleted-row"]')];
  const titles = () => rows().map((row) => row.querySelector("span.truncate")?.textContent);
  expect(titles()).toEqual(["Gone task", "Old plan"]);
  // The board's search box narrows the list, by title and by description.
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search tasks"]')!;
  await typeInto(search, "source");
  expect(titles()).toEqual(["Old plan"]);
  expect(list().querySelector("h2")!.textContent).toContain("1");
  await typeInto(search, "gone");
  expect(titles()).toEqual(["Gone task"]);
  // Nothing found is not "nothing deleted".
  await typeInto(search, "no such words");
  expect(titles()).toEqual([]);
  expect(list().textContent).not.toContain("Nothing deleted.");
  await typeInto(search, "");
  expect(titles()).toEqual(["Gone task", "Old plan"]);
  // Delete forever asks first; a No does nothing.
  click(button(rows()[0]!, "Delete forever")!);
  expect(useConfirmStore.getState().pending).toEqual({ title: "Delete “Gone task” forever?", description: "This can't be undone.", confirmLabel: "Delete forever" });
  await act(async () => { useConfirmStore.getState().resolve(false); });
  await settle();
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  expect(titles()).toEqual(["Gone task", "Old plan"]);
  click(button(rows()[0]!, "Delete forever")!);
  await act(async () => { useConfirmStore.getState().resolve(true); });
  await settleUntil(() => calls.some((c) => c.method === "DELETE"), "the delete");
  expect(calls.find((c) => c.method === "DELETE")!.url).toEndWith("/api/task-board/tasks/tsk_x/forever");
  await settleUntil(() => titles().length === 1, "the row gone");
  expect(titles()).toEqual(["Old plan"]);
});

test("New task creates with a description and a due date", async () => {
  const { host, calls } = render([], (call) => (call.method === "POST" ? jsonResponse({ task: taskDto("tsk_n", { title: "Bill bakery orders" }) }, 201) : jsonResponse({ tasks: [] })));
  const empty = host.querySelector('[data-slot="tasks-empty"]')!;
  expect(empty.textContent).toContain("No tasks yet");
  expect(empty.textContent).toContain("Create one with New task, or ask Juno to note one down.");
  click(button(host, "New task")!);
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const create = button(dialog, "Create task")!;
  expect(create.disabled).toBe(true);
  await typeInto(dialog.querySelector<HTMLInputElement>('input[placeholder="What needs to happen?"]')!, "Bill bakery orders");
  await typeInto(dialog.querySelector<HTMLTextAreaElement>("textarea")!, "Weekly, not daily.");
  click(button(dialog, "Tomorrow")!);
  expect(dialog.textContent).toContain("Mention @Juno in a comment when ready to start.");
  click(button(dialog, "Create task")!);
  await settleUntil(() => calls.some((c) => c.method === "POST"), "the create");
  const post = calls.find((c) => c.method === "POST")!;
  expect(post.url).toEndWith("/api/task-board/tasks");
  expect(bodyOf(post)).toEqual({ title: "Bill bakery orders", description: "Weekly, not daily.", dueDate: day(1), dueTime: null });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closing");
});

test("a browser that kept the board before folding existed starts with Done folded", async () => {
  localStorage.setItem("mandate.task-board.v1", JSON.stringify({ state: { view: "list", detailWidth: 700 }, version: 0 }));
  await act(async () => { await useTaskBoardStore.persist.rehydrate(); });
  expect(useTaskBoardStore.getState().folded).toEqual({ done: true });
  expect(useTaskBoardStore.getState().view).toBe("list");
});

test("desktop TasksPage lifts views and controls into a single-band PaneHeader with no bottom footer", async () => {
  mockFetch(() => jsonResponse({ tasks: [] }));
  act(() => {
    useTaskBoardStore.getState().replaceAll(five());
    usePersonalAgentStore.setState({ agent: { threadId: "thr_g", name: "Juno", named: true, unread: false, voiceConfigured: false, lastVisibleSeq: 0, questions: [] } as never });
  });
  const host = mount(
    <MemoryRouter initialEntries={["/tasks"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes>
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/tasks/:taskId" element={<TasksPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  ).host;
  const header = host.querySelector<HTMLElement>('[data-slot="pane-header"]')!;
  expect(header.querySelector('nav[aria-label="Tasks view"]') !== null).toBe(true);
  expect(header.querySelector('input[aria-label="Search tasks"]') !== null).toBe(true);
  expect(button(header, "New task") !== undefined).toBe(true);
  expect(button(header, "Board options") !== undefined).toBe(true);
  expect(has(host, '[data-slot="tasks-toolbar"]')).toBe(false);
  expect(has(host, '[data-slot="tasks-foot"]')).toBe(false);
});
