import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { toast } from "sonner";
import { ArchiveThreadDialog } from "@/routes/threads/ArchiveThreadDialog";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useProjectsStore, type ProjectWorker, type Project } from "@/store/projects";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { clientWorker, clientProject, dutySummaryDto, managerThreadDto } from "../helpers/client-builders.js";
import type { ManagerThreadDto } from "@shared/api/agents";

// A thread that still had workers refused to archive, with a toast naming
// them, and each had to be archived from its own dialog first. The thread's
// dialog lists its workers now, with what archiving each would lose, and
// archives them with the thread in one step.

const at = "2026-09-27T00:00:00.000Z";

afterEach(() => {
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false });
    useProjectsStore.getState().setProjectsState([]);
    useWorkerPlansStore.setState({ plans: new Map() });
  });
});

/** One with a worktree and a branch Mandate made for it. */
const made = (id: string, branch: string) => clientWorker(id, { mode: "new-branch-new-worktree", branch, baseRef: "main", worktreePath: `/project-1/.worktrees/${branch}` });
const project = (workers: ProjectWorker[]): Project => clientProject("p1", { isGit: true, workers });
const CLEAN = { dirtyFiles: 0, unmergedCommits: 0, branch: null, baseRef: null, findings: [] };
const found = (...findings: string[]) => ({ ...CLEAN, findings });

type Answer = Response | Promise<Response>;

/** The dialog for thread thr_a with these workers; `checks` answers each
 *  worker's archive check, `patch` the thread's archive. */
async function open(options: { workers: ProjectWorker[]; checks?: Record<string, () => Answer>; patch?: (body: Record<string, unknown>) => Answer; at?: string; thread?: Partial<ManagerThreadDto> }) {
  const sent: Array<Record<string, unknown>> = [];
  const checked: string[] = [];
  mockFetch(({ url, method, init }) => {
    const check = /\/api\/workers\/([^/]+)\/archive-check$/.exec(url);
    if (method === "GET" && check) {
      checked.push(check[1]!);
      return options.checks?.[check[1]!]?.() ?? Response.json(CLEAN);
    }
    if (method === "PATCH" && url.endsWith("/threads/thr_a")) {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      sent.push(body);
      return options.patch?.(body) ?? Response.json({ thread: managerThreadDto("thr_a", { archivedAt: at }), workers: [], cleanupFailures: [] });
    }
    return Response.json({ error: `unexpected ${method} ${url}` }, { status: 500 });
  });
  act(() => {
    useManagerThreadsStore.getState().replaceAll([managerThreadDto("thr_a", options.thread), managerThreadDto("thr_b", { title: "Sidebar" })]);
    useProjectsStore.getState().setProjectsState([project([...options.workers, clientWorker("elsewhere", { ownerThreadId: "thr_b" })])]);
  });
  let done = 0;
  let path = "";
  function Where() { path = useLocation().pathname; return null; }
  await mountAsync(
    <MemoryRouter initialEntries={[options.at ?? "/threads/thr_a"]}>
      <ArchiveThreadDialog threadIds={["thr_a"]} onDone={() => { done += 1; }} />
      <Where />
    </MemoryRouter>
  );
  await settle();
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const button = (label: string) => [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  const press = async (label: string) => {
    await act(async () => { button(label)!.click(); await new Promise((r) => setTimeout(r, 0)); });
    await settle();
  };
  const rows = () => [...dialog().querySelectorAll<HTMLElement>('[data-slot="archive-worker"]')].map((row) => ({
    name: row.querySelector('[data-slot="worker-name"]')!.textContent,
    project: row.querySelector('[data-slot="worker-project"]')!.textContent,
    state: row.querySelector('[data-slot="worker-state"]')!.textContent,
    findings: row.querySelector('[data-slot="worker-findings"]')?.textContent ?? null
  }));
  const boxes = () => [...dialog().querySelectorAll<HTMLLabelElement>("label")].map((label) => ({
    label: label.querySelector("span > span:first-child")!.textContent,
    hint: label.querySelector("span > span:last-child")!.textContent,
    checked: label.querySelector("input")!.checked
  }));
  const untick = (label: string) => act(() => {
    [...dialog().querySelectorAll<HTMLLabelElement>("label")].find((l) => l.textContent!.startsWith(label))!.querySelector("input")!.click();
  });
  return { sent, checked, dialog, button, press, rows, boxes, untick, done: () => done, path: () => path };
}

function toasts(): string[] {
  const shown: string[] = [];
  const original = toast.error;
  toast.error = ((message: unknown) => { shown.push(String(message)); return ""; }) as typeof toast.error;
  onCleanup(() => { toast.error = original; });
  return shown;
}

test("what a check found stands on that worker's row, and the one button archives anyway, confirming that worker", async () => {
  const d = await open({
    workers: [clientWorker("notes"), clientWorker("loader")],
    checks: { loader: () => Response.json(found("3 uncommitted files in the worktree.", "2 commits on \"loader\" are not in main.")) }
  });
  expect(d.rows().map((row) => [row.name, row.findings])).toEqual([
    ["notes", null], ["loader", "3 uncommitted files in the worktree. 2 commits on \"loader\" are not in main."]
  ]);
  expect(d.button("Archive") === undefined).toBe(true);
  await d.press("Archive anyway");
  expect(d.sent).toStrictEqual([{ archived: true, confirmed: ["loader"] }]);
  expect([d.done(), d.path()]).toEqual([1, "/agent"]);
});

test("the cleanup boxes are for workers with a worktree or branch Mandate made: one worker's in the worker dialog's words, several in the plural", async () => {
  const one = await open({ workers: [clientWorker("notes"), made("loader", "config-loader")] });
  expect(one.boxes()).toEqual([
    { label: "Remove worktree", hint: "Delete the Mandate-created worktree directory when it is clean.", checked: true },
    { label: "Delete branch", hint: "Delete local branch \"config-loader\" when it is safe.", checked: true }
  ]);
  await one.press("Archive");
  expect(one.sent).toStrictEqual([{ archived: true, removeWorktrees: true, deleteBranches: true }]);
  runCleanups();

  const two = await open({ workers: [made("notes", "release-notes"), made("loader", "config-loader")] });
  expect(two.boxes()).toEqual([
    { label: "Remove worktrees", hint: "Delete the worktree directories Mandate made, each when it is clean.", checked: true },
    { label: "Delete branches", hint: "Delete the local branches Mandate made, each when it is safe.", checked: true }
  ]);
  two.untick("Remove worktrees");
  await two.press("Archive");
  expect(two.sent).toStrictEqual([{ archived: true, removeWorktrees: false, deleteBranches: true }]);
  runCleanups();

  // The branches kept this time.
  const kept = await open({ workers: [made("notes", "release-notes"), made("loader", "config-loader")] });
  kept.untick("Delete branches");
  await kept.press("Archive");
  expect(kept.sent).toStrictEqual([{ archived: true, removeWorktrees: true, deleteBranches: false }]);
});

test("a worker on a branch that was there before gets the worktree box alone", async () => {
  const d = await open({ workers: [clientWorker("loader", { mode: "existing-branch-new-worktree", branch: "config-loader", worktreePath: "/project-1/.worktrees/config-loader" })] });
  expect(d.boxes().map((box) => box.label)).toEqual(["Remove worktree"]);
  d.untick("Remove worktree");
  await d.press("Archive");
  expect(d.sent).toStrictEqual([{ archived: true, removeWorktrees: false }]);
});

test("only the workers whose findings are on the page are confirmed: one whose check could not run is left to the archive, which shows what it finds", async () => {
  const sent: Array<Record<string, unknown>> = [];
  const d = await open({
    workers: [clientWorker("notes"), clientWorker("loader"), clientWorker("docs")],
    checks: {
      loader: () => Response.json(found("3 uncommitted files in the worktree.")),
      docs: () => Response.json({ error: "git status timed out" }, { status: 502 })
    },
    patch: (body) => {
      sent.push(body);
      return sent.length === 1
        ? Response.json({ error: "Archiving would lose work in: docs.", workers: [
          { id: "docs", name: "docs", findings: ["1 commit on \"docs\" is not in main."] }
        ], archived: [], cleanupFailures: [] }, { status: 409 })
        : Response.json({ thread: managerThreadDto("thr_a", { archivedAt: at }), workers: [], cleanupFailures: [] });
    }
  });
  expect(d.rows().map((row) => [row.name, row.state, row.findings])).toEqual([
    ["notes", "Planning", null], ["loader", "Planning", "3 uncommitted files in the worktree."], ["docs", "Couldn’t check", null]
  ]);
  // What is shown is confirmed; the worker not checked here is not.
  await d.press("Archive anyway");
  expect(sent).toStrictEqual([{ archived: true, confirmed: ["loader"] }]);
  // The archive found something in it: on its row now, beside what was there.
  expect(d.rows().map((row) => [row.name, row.state, row.findings])).toEqual([
    ["notes", "Planning", null], ["loader", "Planning", "3 uncommitted files in the worktree."], ["docs", "Planning", "1 commit on \"docs\" is not in main."]
  ]);
  await d.press("Archive anyway");
  expect(sent.at(-1)).toStrictEqual({ archived: true, confirmed: ["loader", "docs"] });
  expect(d.done()).toBe(1);
});

test("a worker the archive names that this page has not heard of yet is shown too, before anything can be confirmed", async () => {
  // The page's list of workers comes over the live feed and can trail the server.
  const refusal = { error: "Archiving would lose work in: loader, newcomer.", workers: [
    { id: "loader", name: "loader", findings: ["3 uncommitted files in the worktree."] },
    { id: "newcomer", name: "newcomer", findings: ["2 uncommitted files in the worktree."] }
  ], archived: [], cleanupFailures: [] };
  const d = await open({
    workers: [clientWorker("loader")],
    // Checked by this page once it hears of it: the same as the archive found.
    checks: { newcomer: () => Response.json(found("2 uncommitted files in the worktree.")) },
    patch: (body) => (Array.isArray(body.confirmed)
      ? Response.json({ thread: managerThreadDto("thr_a", { archivedAt: at }), workers: [], cleanupFailures: [] })
      : Response.json(refusal, { status: 409 }))
  });
  await d.press("Archive");
  expect(d.rows()).toEqual([
    { name: "loader", project: "project-1", state: "Planning", findings: "3 uncommitted files in the worktree." },
    { name: "newcomer", project: "", state: "", findings: "2 uncommitted files in the worktree." }
  ]);
  expect(d.dialog().querySelector('[data-slot="dialog-description"]')!.textContent)
    .toBe("Remains readable in Archived. Its 2 workers are archived with it.");
  // Once the page hears of it, it has one row, the page's own.
  act(() => { useProjectsStore.getState().setProjectsState([project([clientWorker("loader"), clientWorker("newcomer")])]); });
  await settle();
  expect(d.rows().map((row) => [row.name, row.project, row.findings])).toEqual([
    ["loader", "project-1", "3 uncommitted files in the worktree."], ["newcomer", "project-1", "2 uncommitted files in the worktree."]
  ]);
  expect(d.checked).toStrictEqual(["loader", "newcomer"]);
  await d.press("Archive anyway");
  // Both were shown, the stranger too: both are confirmed.
  expect(d.sent).toStrictEqual([{ archived: true }, { archived: true, confirmed: ["loader", "newcomer"] }]);
});

// Several threads archived from one dialog (the Threads page's selection):
// each thread's workers under its title, one button and one pair of cleanup
// choices for all, each thread archived by its own request.
async function openSeveral(options: {
  workers: ProjectWorker[];
  checks?: Record<string, () => Answer>;
  patch?: (threadId: string, body: Record<string, unknown>) => Answer | undefined;
  ids?: string[];
}) {
  const sent: Array<[string, Record<string, unknown>]> = [];
  mockFetch(({ url, method, init }) => {
    const check = /\/api\/workers\/([^/]+)\/archive-check$/.exec(url);
    if (method === "GET" && check) return options.checks?.[check[1]!]?.() ?? Response.json(CLEAN);
    const thread = /\/threads\/(thr_[a-z]+)$/.exec(url);
    if (method === "PATCH" && thread) {
      const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
      sent.push([thread[1]!, body]);
      return options.patch?.(thread[1]!, body) ?? Response.json({ thread: managerThreadDto(thread[1]!, { archivedAt: at }), workers: [], cleanupFailures: [] });
    }
    return Response.json({ error: `unexpected ${method} ${url}` }, { status: 500 });
  });
  act(() => {
    useManagerThreadsStore.getState().replaceAll([
      managerThreadDto("thr_a"), managerThreadDto("thr_b", { title: "Sidebar" }), managerThreadDto("thr_c", { title: "Watch the queue", duty: dutySummaryDto() }),
      managerThreadDto("thr_d", { title: "Not selected" })
    ]);
    useProjectsStore.getState().setProjectsState([project(options.workers)]);
  });
  let done = 0;
  let path = "";
  function Where() { path = useLocation().pathname; return null; }
  await mountAsync(
    <MemoryRouter initialEntries={["/threads"]}>
      <ArchiveThreadDialog threadIds={options.ids ?? ["thr_a", "thr_b", "thr_c"]} onDone={() => { done += 1; }} />
      <Where />
    </MemoryRouter>
  );
  await settle();
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const press = async (label: string) => {
    await act(async () => { [...dialog().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!.click(); await new Promise((r) => setTimeout(r, 0)); });
    await settle();
  };
  const groups = () => [...dialog().querySelectorAll<HTMLElement>('[data-slot="archive-thread-group"]')].map((group) => [
    group.querySelector('[data-slot="archive-thread-title"]')!.textContent,
    [...group.querySelectorAll<HTMLElement>('[data-slot="archive-worker"]')].map((row) => `${row.querySelector('[data-slot="worker-name"]')!.textContent}${row.querySelector('[data-slot="worker-findings"]') ? `: ${row.querySelector('[data-slot="worker-findings"]')!.textContent}` : ""}`)
  ]);
  const says = () => ({
    title: dialog().querySelector("h2")!.textContent,
    text: dialog().querySelector('[data-slot="dialog-description"]')!.textContent,
    duty: dialog().querySelector('[data-slot="archive-duty"]')?.textContent ?? null,
    buttons: [...dialog().querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button')].map((b) => b.textContent)
  });
  return { sent, dialog, press, groups, says, done: () => done, path: () => path };
}

test("one button archives each thread by its own request: what its rows show is confirmed, and the cleanup choices go with the threads that have something to clean", async () => {
  const d = await openSeveral({
    workers: [made("feat", "feat"), clientWorker("loader", { ownerThreadId: "thr_b" })],
    checks: { loader: () => Response.json(found("3 uncommitted files in the worktree.")) }
  });
  expect(d.groups()).toEqual([["Release project-1 3.21", ["feat"]], ["Sidebar", ["loader: 3 uncommitted files in the worktree."]]]);
  expect(d.says().buttons).toEqual(["Cancel", "Archive anyway"]);
  await d.press("Archive anyway");
  expect(d.sent).toStrictEqual([
    ["thr_a", { archived: true, removeWorktrees: true, deleteBranches: true }],
    ["thr_b", { archived: true, confirmed: ["loader"] }],
    ["thr_c", { archived: true }]
  ]);
  expect([d.done(), d.path()]).toEqual([1, "/threads"]);
  const threads = useManagerThreadsStore.getState().threads;
  expect(["thr_a", "thr_b", "thr_c", "thr_d"].map((id) => threads.has(id))).toEqual([false, false, false, true]);
});

test("a refusal that names no worker is said once, and the threads archived before it stay archived", async () => {
  const shown = toasts();
  const d = await openSeveral({
    workers: [],
    patch: (threadId) => (threadId === "thr_b" ? Response.json({ error: "database is locked" }, { status: 500 }) : undefined)
  });
  await d.press("Archive");
  expect([d.sent.map(([id]) => id), shown, d.done()]).toEqual([["thr_a", "thr_b", "thr_c"], ["database is locked"], 0]);
  expect(d.says().title).toBe("Archive “Sidebar”?");
});

test("archiving a long-lived thread shows an amber notice and stays unblocked for the user", async () => {
  const plain = await open({ workers: [], thread: { longLived: false } });
  expect(plain.dialog().querySelector('[data-slot="archive-long-lived"]') === null).toBe(true);
  runCleanups();

  const keeper = await open({ workers: [], thread: { longLived: true } });
  const notice = keeper.dialog().querySelector('[data-slot="archive-long-lived"]');
  expect(notice !== null).toBe(true);
  expect(notice?.textContent).toContain("Long-lived");
  await keeper.press("Archive");
  expect(keeper.sent).toStrictEqual([{ archived: true }]);
  expect(keeper.done()).toBe(1);
});

test("archiving several threads notes how many selected threads are marked Long-lived", async () => {
  const d = await openSeveral({ workers: [] });
  act(() => {
    const map = new Map(useManagerThreadsStore.getState().threads);
    map.set("thr_a", { ...map.get("thr_a")!, longLived: true });
    map.set("thr_b", { ...map.get("thr_b")!, longLived: true });
    useManagerThreadsStore.setState({ threads: map });
  });
  await settle();
  const notice = d.dialog().querySelector('[data-slot="archive-long-lived"]');
  expect(notice?.textContent).toContain("2 selected threads are marked Long-lived");
});
