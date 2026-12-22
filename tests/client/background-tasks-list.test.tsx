import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { useState } from "react";
import { BackgroundTasksList, BackgroundTasksPanel } from "@/routes/window/chat/BackgroundTasksList";
import { useBackgroundTasksStore } from "@/store/background-tasks";
import { useAgentChatStore } from "@/store/agent-chat";
import { formatClockMinutes } from "@/lib/format";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settle, settleUntil } from "../helpers/mount.js";
import { resetBackgroundTasksStore } from "../helpers/subagent-client.js";

afterEach(() => {
  // Unmount before the stores the list reads are reset under it.
  runCleanups();
  act(() => {
    resetBackgroundTasksStore();
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
  });
});

const DAY = 86_400_000;

/** Thread thr_a's tasks, their times taken back from one `now`, so a clock
 *  reads mid-second and the day of each is known. */
function tasksAt(now: number) {
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const task = (id: string, patch: Partial<BackgroundTaskDto>): BackgroundTaskDto => ({
    id, kind: "subagent", parentThreadId: "thr_a", childThreadId: `thr_c_${id}`, type: "general", title: id,
    status: "running", stoppedBy: null, error: null,
    createdAt: at(80_000), startedAt: at(72_500), finishedAt: null,
    seq: patch.status === undefined || patch.status === "running" ? 2 : patch.status === "queued" ? 1 : 3, exitCode: null, command: null, outputPath: null, ...patch
  });
  return {
    at,
    running: task("task_run", { title: "Find the retry call sites" }),
    queued: task("task_queue", { title: "API changes since 0.71", status: "queued", createdAt: at(41_500), startedAt: null }),
    done: task("task_done", {
      title: "0.71 retrospective", status: "finished",
      createdAt: at(260_000), startedAt: at(253_000), finishedAt: at(1_000)
    }),
    stopped: task("task_stop", { title: "Benchmark notes", status: "stopped", stoppedBy: "user", createdAt: at(130_000), startedAt: at(123_000), finishedAt: at(60_000) }),
    neverRan: task("task_never", { title: "Old upgrade guide", status: "stopped", stoppedBy: "agent", createdAt: at(3 * DAY + 5_000), startedAt: null, finishedAt: at(3 * DAY) })
  };
}

function seed(tasks: BackgroundTaskDto[]) {
  act(() => useBackgroundTasksStore.setState({ byThread: new Map([["thr_a", tasks]]) }));
}

/** What each task answered, as its detail gives it once it has ended. */
const REPLIES: Record<string, string> = {
  task_done: "What slipped in 0.71: the cache change and the retry fix; the next release moves both earlier.",
  task_run: "Two call sites, both in the wake path."
};

/** The server as the list meets it: a task's detail as the store holds the
 *  task (its reply once it has ended); a subagent's conversation by its id
 *  (an empty one unless a page is given); `first` answers anything it knows. */
function serve(pages: Record<string, unknown> = {}, first?: (call: FetchCall) => Response | Promise<Response> | null): FetchCall[] {
  return mockFetch((call) => {
    const answered = first?.(call);
    if (answered) return answered;
    const detail = /\/api\/agents\/tasks\/([^/?]+)$/.exec(call.url)?.[1];
    if (detail && call.method === "GET") {
      const task = useBackgroundTasksStore.getState().byThread.get("thr_a")?.find((shown) => shown.id === detail);
      if (!task) return jsonResponse({ error: "No such task." }, 404);
      const ended = task.status !== "running" && task.status !== "queued";
      return jsonResponse({ task, brief: `The brief of ${task.title}.`, reply: ended ? REPLIES[task.id] ?? null : null, stepCount: 0 });
    }
    const id = /\/api\/agents\/threads\/([^/?]+)/.exec(call.url)?.[1] ?? "";
    return jsonResponse(pages[id] ?? { thread: { id }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
  });
}

/** The list as data, each section and its rows: no DOM node reaches an expectation. */
function sections() {
  return [...document.querySelectorAll<HTMLElement>('[data-slot="background-tasks-section"]')].map((section) => ({
    section: section.getAttribute("data-section"),
    rows: [...section.querySelectorAll<HTMLElement>('[data-slot="background-task-row"]')].map((row) => ({
      name: row.querySelector('[data-slot="background-task-name"]')?.textContent ?? null,
      line: row.querySelector('[data-slot="background-task-step"], [data-slot="background-task-outcome"]')?.textContent ?? null,
      time: row.querySelector('[data-slot="background-task-clock"], [data-slot="background-task-time"]')?.textContent ?? null,
      stop: row.querySelector('button[aria-label^="Stop"]') !== null
    }))
  }));
}

const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const bodyText = () => document.body.textContent ?? "";

async function press(target: HTMLElement) {
  await act(async () => {
    target.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

test("Stop asks the server to stop that task; the change it brings moves the task to Done", async () => {
  const t = tasksAt(Date.now());
  const stopped: BackgroundTaskDto = { ...t.running, status: "stopped", seq: 9, stoppedBy: "user", finishedAt: t.at(0) };
  const calls = serve({}, ({ url, method }) => (method === "POST" && url.endsWith("/api/agents/tasks/task_run/stop") ? jsonResponse({ task: stopped }) : null));
  seed([t.running]);
  mount(<BackgroundTasksList threadId="thr_a" />, { path: "/threads/thr_a" });
  await press(button("Stop Find the retry call sites")!);
  await settleUntil(() => calls.some((call) => call.method === "POST"), "the stop request");
  const posts = calls.filter((call) => call.method === "POST").map((call) => call.url);
  expect(posts.length).toBe(1);
  expect(posts[0]!.endsWith("/api/agents/tasks/task_run/stop")).toBe(true);
  // The task's change, as the event stream brings it.
  act(() => useBackgroundTasksStore.getState().apply(stopped));
  expect(sections()).toEqual([
    { section: "done", rows: [{ name: "Find the retry call sites · Subagent", line: "Stopped · 1m 12s", time: formatClockMinutes(stopped.finishedAt), stop: false }] }
  ]);
});

test("an open task that finishes stays open, its reply in place", async () => {
  const t = tasksAt(Date.now());
  serve();
  seed([t.running]);
  mount(<BackgroundTasksList threadId="thr_a" />, { path: "/threads/thr_a" });
  await press(document.querySelector<HTMLElement>('[data-slot="background-task-row"][data-status="running"] button')!);
  await settleUntil(() => document.querySelectorAll('[data-slot="background-tasks-section"]').length === 0, "its steps open");
  act(() => useBackgroundTasksStore.getState().apply({ ...t.running, status: "finished", seq: 9, finishedAt: t.at(0) }));
  await settleUntil(() => bodyText().includes("Two call sites, both in the wake path."), "its reply, in place");
  expect(document.querySelectorAll('[data-slot="background-tasks-section"]').length).toBe(0);
});

/** The desktop popover against a button it opens from, and a field beside
 *  it; `close` closes it from outside, as a press elsewhere does. */
function panelHost() {
  let close!: () => void;
  function Host() {
    const [open, setOpen] = useState(true);
    const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
    close = () => setOpen(false);
    return (
      <>
        <button ref={setAnchor} type="button" aria-label="Thread actions">⋯</button>
        <input aria-label="Elsewhere" />
        {anchor && <BackgroundTasksPanel threadId="thr_a" open={open} onOpenChange={setOpen} anchor={anchor} side="bottom" align="end" />}
      </>
    );
  }
  mount(<Host />, { path: "/threads/thr_a" });
  return { close: () => act(() => close()) };
}

test("closed by Esc the list gives focus back to what it opened from; closed by a press elsewhere it leaves focus there", async () => {
  const t = tasksAt(Date.now());
  serve();
  seed([t.done]);
  panelHost();
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"] [data-slot="background-task-row"]') !== null, "the list open");
  const row = document.querySelector<HTMLElement>('[data-slot="background-tasks-popover"] [data-slot="background-task-row"]')!;
  act(() => row.focus());
  await act(async () => {
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settleUntil(() => document.activeElement?.getAttribute("aria-label") === "Thread actions", "focus back on what it opened from");
  runCleanups();

  serve();
  seed([t.done]);
  const second = panelHost();
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"]') !== null, "the list open again");
  const elsewhere = document.querySelector<HTMLInputElement>('input[aria-label="Elsewhere"]')!;
  act(() => elsewhere.focus());
  second.close();
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"]') === null, "the list closed");
  await settle(20);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Elsewhere");
});

// Opened from a list scrolled down, a task's detail would open as far down,
// its header (‹, its title, Stop) out of sight.
test("a task opened from a list scrolled down opens at its top; ‹ goes back to where the list was", async () => {
  const t = tasksAt(Date.now());
  serve();
  seed([t.running, t.queued, t.done, t.stopped, t.neverRan]);
  panelHost();
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"] [data-slot="background-task-row"][data-status="finished"]') !== null, "the list open");
  const popover = document.querySelector<HTMLElement>('[data-slot="background-tasks-popover"]')!;
  popover.scrollTop = 300;
  await press(document.querySelector<HTMLElement>('[data-slot="background-task-row"][data-status="finished"]')!);
  await settleUntil(() => document.querySelectorAll('[data-slot="background-tasks-section"]').length === 0, "its steps open");
  expect(popover.scrollTop).toBe(0);
  await press(button("All background tasks")!);
  expect(popover.scrollTop).toBe(300);
});

test("Done shows its latest three: Show older first shows the rest already read, then reads the next page; a task opened and left keeps them shown", async () => {
  const t = tasksAt(Date.now());
  // Five done, a minute apart, the latest first.
  const done = [1, 2, 3, 4, 5].map((n) => ({ ...t.done, id: `task_done_${n}`, title: `Done ${n}`, finishedAt: t.at(n * 60_000) }));
  const calls = serve({}, ({ url }) => {
    if (url.endsWith("/api/agents/threads/thr_a/tasks")) return jsonResponse({ tasks: [t.running, ...done], olderDone: "cursor-1", seq: 9 });
    if (url.includes("?before=cursor-1")) return jsonResponse({ tasks: [t.neverRan], olderDone: null, seq: 9 });
    return null;
  });
  await act(() => useBackgroundTasksStore.getState().load("thr_a"));
  mount(<BackgroundTasksList threadId="thr_a" />, { path: "/threads/thr_a" });
  const more = () => document.querySelector<HTMLButtonElement>('[data-slot="background-tasks-older"]');
  const doneNames = () => sections().find((s) => s.section === "done")!.rows.map((row) => row.name);
  expect([sections().map((s) => [s.section, s.rows.length]), doneNames(), more()?.textContent]).toEqual([
    [["running", 1], ["done", 3]], ["Done 1 · Subagent", "Done 2 · Subagent", "Done 3 · Subagent"], "Show older"
  ]);
  await press(more()!);
  // The rest of what was read, with nothing asked of the server.
  expect([doneNames(), more()?.textContent, calls.filter((call) => call.url.includes("?before=")).length]).toEqual([
    ["Done 1 · Subagent", "Done 2 · Subagent", "Done 3 · Subagent", "Done 4 · Subagent", "Done 5 · Subagent"], "Show older", 0
  ]);
  // Opened and left, the list is as it was.
  await press(document.querySelectorAll<HTMLElement>('[data-slot="background-task-row"][data-status="finished"]')[4]!);
  await settleUntil(() => document.querySelectorAll('[data-slot="background-tasks-section"]').length === 0, "its steps open");
  await press(button("All background tasks")!);
  expect(doneNames().length).toBe(5);
  await press(more()!);
  await settleUntil(() => more() === null, "none left");
  expect(doneNames().slice(-1)).toEqual(["Old upgrade guide · Subagent"]);
});
