import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { toast } from "sonner";
import { ThreadsListPage } from "@/routes/threads/ThreadsListPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useAgentChatStore } from "@/store/agent-chat";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { THREADS_LIST_DEFAULTS, THREADS_LIST_STORAGE_KEY, useThreadsListStore } from "@/store/threads-list";
import { useThreadStatusStore } from "@/store/thread-status";
import { usePersonalAgentStore } from "@/store/personal-agent";
import type { ArchivedThreadDto, ManagerThreadDto } from "@shared/api/agents";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { managerThreadDto } from "../helpers/client-builders.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";

// The Threads page: every manager thread, open ones on Active and archived
// ones on Archived, searched by title; each row opens its thread.

afterEach(() => {
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map(), wholeHeld: new Map() });
    useThreadsListStore.setState({ ...THREADS_LIST_DEFAULTS });
    useThreadStatusStore.getState().replace({ threads: [], waiting: [] });
    usePersonalAgentStore.setState({ agent: null });
  });
  localStorage.removeItem(THREADS_LIST_STORAGE_KEY);
});

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
// Archived in January of the running year: a date of another year is written with its year.
const YEAR = new Date().getFullYear();
const owner = (name: string) => ({ name, by: "owner" as const });
const archivedEntry = (id: string, patch: Partial<ArchivedThreadDto> = {}): ArchivedThreadDto => ({
  id, title: id, archivedAt: `${YEAR}-01-13T09:00:00.000Z`, lastActivityAt: `${YEAR}-01-13T09:00:00.000Z`, workers: 0, canvases: 0, labels: [], projects: [], ...patch
});

// Mid-bucket ages, so a slow run still reads the same words.
const OPEN: ManagerThreadDto[] = [
  managerThreadDto("thr_a", {
    title: "Scale recipes per serving", lastActivityAt: ago(2.5),
    labels: [owner("billing"), { name: "3.21", by: "agent" }, owner("ops"), owner("voice")], projects: ["atlas-api", "search-server", "docs-site"]
  }),
  managerThreadDto("thr_b", { title: "Prices from one source", lastActivityAt: ago(0.5), projects: ["atlas-api"] }),
  managerThreadDto("thr_duty", { title: "Watch the greenhouse", lastActivityAt: ago(30), duty: { level: "investigate", schedules: [] } as never })
];
const ARCHIVED: ArchivedThreadDto[] = [
  archivedEntry("thr_old", { title: "Cache expiry", archivedAt: `${YEAR}-01-13T09:00:00.000Z`, workers: 2, canvases: 1, labels: [owner("ops")], projects: ["search-server"] }),
  archivedEntry("thr_older", { title: "Flaky upload", archivedAt: `${YEAR}-01-12T09:00:00.000Z`, workers: 3, canvases: 2 })
];

let pathname = "";
let locationSearch = "";
function Where() {
  const location = useLocation();
  pathname = location.pathname;
  locationSearch = location.search;
  return null;
}

function render({ open = OPEN, archived = ARCHIVED, phone = false, wide = false, answer, unread = false, at = "/threads" }: {
  open?: ManagerThreadDto[]; archived?: ArchivedThreadDto[]; phone?: boolean; wide?: boolean; answer?: (call: FetchCall) => Response | undefined;
  /** Neither list has arrived: the stream has not sent the open threads, the archived ones were not read. */
  unread?: boolean;
  /** The address the page opens at. */
  at?: string;
} = {}) {
  if (phone) onCleanup(fakePhoneWidth());
  if (wide) {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 1440 });
    onCleanup(() => { Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: prevWidth }); });
  }
  const calls = mockFetch((call) => {
    const custom = answer?.(call);
    if (custom) return custom;
    const threadMatch = /\/api\/agents\/threads\/([^/?]+)/.exec(call.url);
    if (threadMatch && call.method === "GET") {
      return Response.json({ thread: { id: threadMatch[1] }, messages: [], hasMore: false, activeWake: null, monitors: [], compacting: false, deleted: [] });
    }
    return Response.json({ archived: [] });
  });
  act(() => {
    if (!unread) {
      useManagerThreadsStore.getState().replaceAll(open);
      useManagerThreadsStore.setState({ archived, archivedLoaded: true });
    }
    useThreadStatusStore.getState().replace({ threads: [{ threadId: "thr_a", state: "failed" }], waiting: [] });
  });
  const mounted = mount(
    <MemoryRouter initialEntries={[at]}>
      <Where />
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes>
          <Route path="/threads" element={<ThreadsListPage />} />
          <Route path="/threads/:threadId" element={<p data-slot="thread-route">A thread</p>} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  return { ...mounted, calls };
}

const tabs = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')];
const tabsSay = (host: HTMLElement) => tabs(host).map((tab) => [tab.firstChild?.textContent, tab.querySelector('[data-slot="tab-count"]')?.textContent, tab.getAttribute("aria-selected")]);
const pick = (host: HTMLElement, label: string) => { act(() => { tabs(host).find((tab) => tab.firstChild?.textContent === label)!.click(); }); };
const rows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-slot="thread-row"]')];
const texts = (root: ParentNode, selector: string) => [...root.querySelectorAll<HTMLElement>(selector)].map((n) => n.textContent?.trim());
const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-slot="thread-row"][data-thread-id="${id}"]`)!;
const heads = (host: HTMLElement) => texts(host, '[data-slot="threads-head"] [data-slot="threads-head-cell"]');
const search = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[aria-label="Search threads"]')!;
const empty = (host: HTMLElement) => host.querySelector('[data-slot="threads-empty"]')?.textContent ?? null;

test("a duty thread is on Active with On duty and reflects its duty state mark (failing, running, unread report stays idle, quiet)", () => {
  const lastActivityAt = ago(1);
  const duty = (id: string, title: string, patch: Partial<ManagerThreadDto> = {}, schedPatch: Record<string, unknown> = {}) =>
    managerThreadDto(id, {
      title, lastActivityAt,
      duty: {
        level: "investigate", sidebarAddedAt: null, schedulesOff: false, reportedSeq: null,
        schedules: [{ id: `${id}_s0`, threadId: id, name: "check", cron: "0 9 * * *", cronText: "Daily 09:00", timezone: "UTC", status: "active", pausedReason: null, nextDueAt: null, lastRunAt: null, lastOutcome: "quiet", consecutiveFailures: 0, checksRun: 1, running: false, briefLine: "b", ...schedPatch }]
      },
      ...patch
    });
  const open = [
    duty("thr_fail", "Failing watch", {}, { lastOutcome: "failed", consecutiveFailures: 2 }),
    duty("thr_run", "Running watch", {}, { running: true }),
    duty("thr_rep", "Reported watch", { seenSeq: 1, duty: { level: "investigate", sidebarAddedAt: null, schedulesOff: false, reportedSeq: 3, schedules: [{ id: "r_s0", threadId: "thr_rep", name: "check", cron: "0 9 * * *", cronText: "Daily 09:00", timezone: "UTC", status: "active", pausedReason: null, nextDueAt: null, lastRunAt: null, lastOutcome: "woke", consecutiveFailures: 0, checksRun: 1, running: false, briefLine: "b" }] } }),
    duty("thr_quiet", "Quiet watch")
  ];
  const { host } = render({ open });
  expect(rows(host).map((r) => [
    r.dataset.threadId,
    r.querySelector('[data-slot="thread-row-duty"]')?.textContent ?? null,
    r.querySelector('[role="img"]')?.getAttribute("aria-label"),
    r.querySelector('[role="img"]')?.getAttribute("data-mark") ?? null
  ])).toEqual([
    ["thr_fail", "On duty", "state: failed or stopped", "dot"],
    ["thr_run", "On duty", "state: working", "pulse"],
    ["thr_rep", "On duty", "state: idle", null],
    ["thr_quiet", "On duty", "state: idle", null]
  ]);
});

test("an address naming a project opens Active filtered to it and leaves the address", () => {
  act(() => useThreadsListStore.setState({ tab: "archived", filters: { labels: ["ops"], projects: [] } }));
  const { host } = render({ at: "/threads?project=atlas-api" });
  expect(tabsSay(host).find(([label]) => label === "Active")?.[2]).toBe("true");
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_b", "thr_a"]);
  expect(useThreadsListStore.getState().filters).toEqual({ labels: [], projects: ["atlas-api"] });
  expect([pathname, locationSearch]).toEqual(["/threads", ""]);
});

test("an address naming a project and the Archived tab opens Archived filtered to it", () => {
  const { host } = render({ at: "/threads?project=search-server&tab=archived" });
  expect(tabsSay(host).find(([label]) => label === "Archived")?.[2]).toBe("true");
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_old"]);
  expect(useThreadsListStore.getState()).toMatchObject({ tab: "archived", filters: { labels: [], projects: ["search-server"] } });
  expect(locationSearch).toBe("");
});

test("the search narrows the rows by title; what it leaves empty says no thread matches", async () => {
  const { host } = render();
  await typeInto(search(host), "PRICES");
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_b"]);
  // A label's name is not a title.
  await typeInto(search(host), "billing");
  expect([rows(host).length, empty(host)]).toEqual([0, "No threads match."]);
  // Nothing is ticked: there are no filters to clear.
  expect(texts(host, '[data-slot="threads-empty"] button')).toEqual([]);
  // The search acts on the tab shown.
  await typeInto(search(host), "cache");
  expect(rows(host).length).toBe(0);
  pick(host, "Archived");
  expect(rows(host).map((r) => r.dataset.threadId)).toEqual(["thr_old"]);
});

/** Opens the page's ⋯ menu (Radix opens on pointerdown) and returns its items. */
async function pageMenu(host: HTMLElement) {
  const trigger = host.querySelector<HTMLElement>('[aria-label="Archived thread actions"]');
  if (!trigger) return null;
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

test("the page's menu is the Archived tab's: it deletes every archived thread after a dialog that counts what goes, and stays on the page", async () => {
  const { host, calls } = render({ answer: ({ method }) => (method === "DELETE" ? Response.json({ ok: true, count: 2, skipped: 0 }) : undefined) });
  // The Active tab has nothing to delete.
  expect(await pageMenu(host)).toBe(null);
  pick(host, "Archived");
  const items = (await pageMenu(host))!;
  expect(items.map((item) => [item.textContent, item.getAttribute("data-variant")])).toEqual([["Delete all archived threads…", "destructive"]]);
  await act(async () => { items[0]!.click(); await new Promise((r) => setTimeout(r, 0)); });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector("h2")!.textContent).toBe("Delete all 2 archived threads permanently?");
  expect(dialog.textContent).toContain("This removes, for good, every archived thread’s conversation, 5 workers with their chats and plans, and 3 canvases.");
  expect(dialog.textContent).toContain("Active threads are not touched. Worktrees and branches still on disk are left as they are. This can’t be undone.");
  const button = (label: string) => [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label)!;
  expect(calls.filter((c) => c.method === "DELETE")).toStrictEqual([]);
  await act(async () => { button("Delete 2 threads").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toStrictEqual(["/api/agents/manager/threads?archived=1"]);
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect(pathname).toBe("/threads");
});

test("a thread left by delete all, its work still stopping, is said so", async () => {
  const said: string[] = [];
  const original = toast.message;
  toast.message = ((message: unknown) => { said.push(String(message)); return 0; }) as typeof toast.message;
  onCleanup(() => { toast.message = original; });
  const { host } = render({ answer: ({ method }) => (method === "DELETE" ? Response.json({ ok: true, count: 1, skipped: 1 }) : undefined) });
  pick(host, "Archived");
  const items = (await pageMenu(host))!;
  await act(async () => { items[0]!.click(); await new Promise((r) => setTimeout(r, 0)); });
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Delete 2 threads")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => said.length > 0, "what was left said");
  expect(said).toStrictEqual(["1 thread was left: its work is still stopping. Try again in a moment."]);
});

// The Label and Project filters: what the tab's threads carry, ticked in a
// menu each (a sheet on a phone), kept in this browser until cleared.
const FILTERED: ManagerThreadDto[] = [
  managerThreadDto("thr_a", { title: "Scale recipes per serving", lastActivityAt: ago(2.5), labels: [owner("billing"), owner("3.21")], projects: ["atlas-api", "docs-site"] }),
  managerThreadDto("thr_b", { title: "Prices from one source", lastActivityAt: ago(0.5), labels: [owner("ops")], projects: ["atlas-api"] }),
  managerThreadDto("thr_c", { title: "Voice mail replies", lastActivityAt: ago(30), projects: ["search-server"] })
];
const press = async (el: HTMLElement) => {
  await act(async () => {
    el.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
};
const choices = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
const choiceNames = () => choices().map((c) => `${c.textContent?.trim()}${c.getAttribute("aria-checked") === "true" ? " ✓" : ""}`);
const tick = async (name: string) => { await act(async () => { choices().find((c) => c.textContent?.trim() === name)!.click(); await Promise.resolve(); }); };
const trigger = (host: HTMLElement, group: "label" | "project") => host.querySelector<HTMLElement>(`[data-slot="thread-filter-${group}"]`)!;
const shownIds = (host: HTMLElement) => rows(host).map((r) => r.dataset.threadId);
const clearButton = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Clear filters");
// A menu stays open while ticking: Escape closes it.
const closeMenu = async () => {
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
};
const checked = () => choices().map((c) => `${c.textContent?.trim()}:${c.getAttribute("aria-checked")}`);

test("the Label and Project menus list what the tab's threads carry; a thread passes with any ticked value of a group, and must pass both", async () => {
  const { host } = render({ open: FILTERED });
  expect([trigger(host, "label").textContent?.trim(), trigger(host, "project").textContent?.trim(), clearButton(host) === undefined]).toEqual(["Label", "Project", true]);
  await press(trigger(host, "label"));
  expect(choiceNames()).toEqual(["Select all", "3.21", "billing", "ops", "No label"]);
  await tick("billing");
  expect([shownIds(host), trigger(host, "label").textContent?.trim()]).toEqual([["thr_a"], "Label · 1"]);
  // The menu stays open for the next tick.
  expect(choiceNames()).toEqual(["Select all", "3.21", "billing ✓", "ops", "No label"]);
  await tick("ops");
  expect([shownIds(host), trigger(host, "label").textContent?.trim()]).toEqual([["thr_b", "thr_a"], "Label · 2"]);
  await closeMenu();
  await press(trigger(host, "project"));
  expect(choiceNames()).toEqual(["Select all", "atlas-api", "docs-site", "search-server", "No project"]);
  await tick("docs-site");
  expect([shownIds(host), trigger(host, "project").textContent?.trim()]).toEqual([["thr_a"], "Project · 1"]);
  await closeMenu();
  // The other tab has its own threads, and its own values to choose from.
  pick(host, "Archived");
  await press(trigger(host, "project"));
  expect(choiceNames()).toEqual(["Select all", "docs-site ✓", "search-server", "No project"]);
});

test("Select all ticks every choice and the threads with none; with all ticked it unticks them; No label alone shows the threads without one", async () => {
  const { host } = render({ open: FILTERED });
  await press(trigger(host, "label"));
  await tick("Select all");
  expect(checked()).toEqual(["Select all:true", "3.21:true", "billing:true", "ops:true", "No label:true"]);
  expect([shownIds(host), trigger(host, "label").textContent?.trim()]).toEqual([["thr_b", "thr_a", "thr_c"], "Label · 4"]);
  await tick("ops");
  expect([checked()[0], shownIds(host)]).toEqual(["Select all:mixed", ["thr_a", "thr_c"]]);
  await tick("Select all");
  expect(checked()[0]).toBe("Select all:true");
  await tick("Select all");
  expect([checked(), trigger(host, "label").textContent?.trim()]).toEqual([["Select all:false", "3.21:false", "billing:false", "ops:false", "No label:false"], "Label"]);
  await tick("No label");
  expect(shownIds(host)).toEqual(["thr_c"]);
  await closeMenu();
  await press(trigger(host, "project"));
  await tick("Select all");
  expect(trigger(host, "project").textContent?.trim()).toBe("Project · 4");
});

test("Clear filters shows while any is ticked and clears them; what leaves nothing says so and offers it; ticks are kept in this browser", async () => {
  const first = render({ open: FILTERED });
  await press(trigger(first.host, "label"));
  await tick("ops");
  await closeMenu();
  await press(trigger(first.host, "project"));
  await tick("search-server");
  await closeMenu();
  expect([shownIds(first.host), empty(first.host)]).toEqual([[], "No threads match.Clear filters"]);
  expect(JSON.parse(localStorage.getItem(THREADS_LIST_STORAGE_KEY)!).state.filters).toEqual({ labels: ["ops"], projects: ["search-server"] });
  first.unmount();
  // Kept: the page opens as it was left.
  const again = render({ open: FILTERED });
  expect([shownIds(again.host), trigger(again.host, "label").textContent?.trim(), trigger(again.host, "project").textContent?.trim()]).toEqual([[], "Label · 1", "Project · 1"]);
  act(() => { clearButton(again.host.querySelector('[data-slot="threads-empty"]')!)!.click(); });
  expect([shownIds(again.host), trigger(again.host, "label").textContent?.trim(), clearButton(again.host) === undefined]).toEqual([["thr_b", "thr_a", "thr_c"], "Label", true]);
  // The bar has it too while something is ticked.
  await press(trigger(again.host, "label"));
  await tick("billing");
  await closeMenu();
  act(() => { clearButton(again.host)!.click(); });
  expect(shownIds(again.host)).toEqual(["thr_b", "thr_a", "thr_c"]);
});

test("the bar offers Clear filters with a project alone ticked", async () => {
  const { host } = render({ open: FILTERED });
  await press(trigger(host, "project"));
  await tick("search-server");
  await closeMenu();
  expect([shownIds(host), clearButton(host) !== undefined]).toEqual([["thr_c"], true]);
  act(() => { clearButton(host)!.click(); });
  expect([shownIds(host).length, clearButton(host) === undefined]).toEqual([3, true]);
});

// Selecting rows, to label several threads or delete several archived ones
// together. The selection is of rows shown: one that leaves the list leaves it.
const rowBox = (host: HTMLElement, id: string) => row(host, id).querySelector<HTMLInputElement>('input[data-slot="thread-row-select"]');
const allBox = (host: HTMLElement) => host.querySelector<HTMLInputElement>('input[data-slot="threads-select-all"]')!;
const toggle = (box: HTMLInputElement | null) => { act(() => { box!.click(); }); };
const bar = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-slot="threads-selection-bar"]');
const barSays = (host: HTMLElement) => {
  const el = bar(host);
  return el ? [el.querySelector('[data-slot="threads-selected-count"]')?.textContent, ...[...el.querySelectorAll("button")].map((b) => b.textContent?.trim())] : null;
};
const barButton = (host: HTMLElement, label: string) => [...bar(host)!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label)!;
const ticked = (host: HTMLElement) => rows(host).filter((r) => r.querySelector<HTMLInputElement>('input[data-slot="thread-row-select"]')?.checked).map((r) => r.dataset.threadId);
function catchToasts() {
  const said: Array<[string, string]> = [];
  const original = { error: toast.error, message: toast.message };
  toast.error = ((message: unknown) => { said.push(["error", String(message)]); return 0; }) as typeof toast.error;
  toast.message = ((message: unknown) => { said.push(["message", String(message)]); return 0; }) as typeof toast.message;
  onCleanup(() => { toast.error = original.error; toast.message = original.message; });
  return said;
}

test("each row has a checkbox named for its thread, and the head's selects every row shown; with rows selected a bar replaces the column heads", async () => {
  const { host } = render({ open: FILTERED });
  expect(rows(host).map((r) => r.querySelector('input[data-slot="thread-row-select"]')?.getAttribute("aria-label")))
    .toEqual(["Select Prices from one source", "Select Scale recipes per serving", "Select Voice mail replies"]);
  expect([allBox(host).getAttribute("aria-label"), allBox(host).checked, bar(host) === null, heads(host).length]).toEqual(["Select all", false, true, 3]);
  toggle(rowBox(host, "thr_a"));
  expect(barSays(host)).toEqual(["1 selected", "Add label", "Mark long-lived", "Archive…", "Clear"]);
  expect([heads(host).length, ticked(host), allBox(host).checked, allBox(host).indeterminate]).toEqual([0, ["thr_a"], false, true]);
  // Clear button in the desktop selection bar resets selection cleanly.
  act(() => { barButton(host, "Clear").click(); });
  expect([bar(host) === null, ticked(host), heads(host).length]).toEqual([true, [], 3]);
  toggle(rowBox(host, "thr_a"));
  // The head's box with some selected clears them.
  toggle(allBox(host));
  expect([bar(host) === null, ticked(host), heads(host).length]).toEqual([true, [], 3]);
  // Every row shown, and only those: the search has left two.
  await typeInto(search(host), "ce");
  expect(shownIds(host)).toEqual(["thr_b", "thr_c"]);
  toggle(allBox(host));
  expect([barSays(host)?.[0], allBox(host).checked, allBox(host).indeterminate]).toEqual(["2 selected", true, false]);
  await typeInto(search(host), "");
  expect([ticked(host), barSays(host)?.[0], allBox(host).indeterminate]).toEqual([["thr_b", "thr_c"], "2 selected", true]);
});

test("a row that is no longer shown leaves the selection for good: narrowed away, archived elsewhere, or the tab changed", async () => {
  const { host } = render({ open: FILTERED });
  toggle(rowBox(host, "thr_a"));
  toggle(rowBox(host, "thr_b"));
  expect(barSays(host)?.[0]).toBe("2 selected");
  await typeInto(search(host), "prices");
  expect([shownIds(host), barSays(host)?.[0]]).toEqual([["thr_b"], "1 selected"]);
  await typeInto(search(host), "");
  expect([ticked(host), barSays(host)?.[0]]).toEqual([["thr_b"], "1 selected"]);
  // Archived from another tab: the stream publishes it, the row goes.
  act(() => { useManagerThreadsStore.getState().upsert(managerThreadDto("thr_b", { archivedAt: "2026-11-01T00:00:00.000Z" })); });
  // The store reads the archived list again after an archive: let that land.
  await settle();
  expect([shownIds(host), bar(host) === null]).toEqual([["thr_a", "thr_c"], true]);
  toggle(rowBox(host, "thr_c"));
  pick(host, "Archived");
  expect([bar(host) === null, ticked(host)]).toEqual([true, []]);
  pick(host, "Active");
  expect([bar(host) === null, ticked(host)]).toEqual([true, []]);
});

test("Add label puts the chosen label on every selected thread and keeps the selection; a refusal is said once", async () => {
  const said = catchToasts();
  const { host, calls } = render({
    open: FILTERED,
    answer: ({ method, url }) => {
      if (method !== "POST" || !url.endsWith("/labels")) return undefined;
      return url.includes("/thr_c/")
        ? Response.json({ error: "No such thread: thr_c." }, { status: 404 })
        : Response.json({ labels: [{ name: "urgent", by: "owner" }] });
    }
  });
  toggle(allBox(host));
  expect(barSays(host)).toEqual(["3 selected", "Add label", "Mark long-lived", "Archive…", "Clear"]);
  act(() => { barButton(host, "Add label").click(); });
  await settleUntil(() => document.querySelector('[data-slot="bulk-labels-field"]') !== null, "the label field");
  const input = document.querySelector<HTMLInputElement>('[data-slot="bulk-labels-field"] input[aria-label="Add a label"]')!;
  await typeInto(input, "urg");
  // What is in use is suggested (a thread's label here), or a new name made.
  expect([...document.querySelectorAll<HTMLElement>('[data-slot="bulk-label-suggestion"]')].map((n) => n.textContent?.trim())).toEqual(['Create "urg"']);
  await typeInto(input, "urgent");
  await act(async () => { input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); await Promise.resolve(); });
  const posts = () => calls.filter((c) => c.method === "POST" && c.url.endsWith("/labels")).map((c) => `${c.url} ${c.init?.body}`);
  await settleUntil(() => posts().length === 3 && said.length > 0, "the three requests and what was refused");
  expect(posts()).toEqual([
    '/api/agents/manager/threads/thr_b/labels {"name":"urgent"}',
    '/api/agents/manager/threads/thr_a/labels {"name":"urgent"}',
    '/api/agents/manager/threads/thr_c/labels {"name":"urgent"}'
  ]);
  expect(said).toEqual([["error", "No such thread: thr_c."]]);
  expect([barSays(host)?.[0], texts(row(host, "thr_b"), '[data-slot="thread-label"]')]).toEqual(["3 selected", ["urgent"]]);
});

test("on Archived the bar offers Delete…: several go by the selection's dialog, each by its own request; one still stopping is left and said", async () => {
  const said = catchToasts();
  const { host, calls } = render({
    answer: ({ method, url }) => {
      if (method !== "DELETE") return undefined;
      return url.endsWith("/thr_older")
        ? Response.json({ error: "Its work is still stopping. Try again in a moment." }, { status: 409 })
        : Response.json({ ok: true, deleted: { threads: 3, workers: 2, canvases: 1 } });
    }
  });
  pick(host, "Archived");
  toggle(allBox(host));
  expect(barSays(host)).toEqual(["2 selected", "Add label", "Delete…", "Clear"]);
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector("h2")!.textContent).toBe("Delete 2 archived threads permanently?");
  expect(dialog.textContent).toContain("This removes, for good, these threads’ conversations, 5 workers with their chats and plans, and 3 canvases.");
  expect(dialog.textContent).toContain("Other threads are not touched. Worktrees and branches still on disk are left as they are. This can’t be undone.");
  const deletes = () => calls.filter((c) => c.method === "DELETE").map((c) => c.url);
  expect(deletes()).toEqual([]);
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Delete 2 threads")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect(deletes()).toEqual(["/api/agents/manager/threads/thr_old", "/api/agents/manager/threads/thr_older"]);
  expect(said).toEqual([["message", "1 thread was left: its work is still stopping. Try again in a moment."]]);
  expect([shownIds(host), pathname]).toEqual([["thr_older"], "/threads"]);
});

// One deleted elsewhere while the dialog was open is not a refusal: it is
// gone, as asked, and what is still stopping is said as ever.
test("a selected thread already deleted elsewhere counts as deleted: nothing said of it, and the one still stopping is still said", async () => {
  const said = catchToasts();
  const { host } = render({
    answer: ({ method, url }) => {
      if (method !== "DELETE") return undefined;
      return url.endsWith("/thr_older")
        ? Response.json({ error: "Its work is still stopping. Try again in a moment." }, { status: 409 })
        : Response.json({ error: "thread not found" }, { status: 404 });
    }
  });
  pick(host, "Archived");
  toggle(allBox(host));
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Delete 2 threads")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect(said).toEqual([["message", "1 thread was left: its work is still stopping. Try again in a moment."]]);
  expect(shownIds(host)).toEqual(["thr_older"]);
});

test("Delete… with one thread selected is that thread's own dialog, and the page stays", async () => {
  const { host, calls } = render({ answer: ({ method }) => (method === "DELETE" ? Response.json({ ok: true, deleted: { threads: 3, workers: 2, canvases: 1 } }) : undefined) });
  pick(host, "Archived");
  toggle(rowBox(host, "thr_old"));
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector("h2")!.textContent).toBe("Delete “Cache expiry” permanently?");
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Delete permanently")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect([calls.filter((c) => c.method === "DELETE").map((c) => c.url), shownIds(host), pathname]).toEqual([["/api/agents/manager/threads/thr_old"], ["thr_older"], "/threads"]);
});

test("a phone shows the checkboxes only after Select; Done leaves and clears", () => {
  const { host } = render({ open: FILTERED, phone: true });
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);
  expect([rowBox(host, "thr_a") === null, bar(host) === null, button("Select") !== undefined, button("Done") === undefined]).toEqual([true, true, true, true]);
  act(() => { button("Select")!.click(); });
  expect([rowBox(host, "thr_a") !== null, barSays(host), button("Select") === undefined]).toEqual([true, ["0 selected", "Add label", "Mark long-lived", "Archive…", "Done"], true]);
  // In this mode a row is its checkbox: touching it selects, it does not open.
  expect(row(host, "thr_a").querySelector("button[data-nav-to]") === null).toBe(true);
  toggle(rowBox(host, "thr_a"));
  expect(barSays(host)?.[0]).toBe("1 selected");
  act(() => { button("Done")!.click(); });
  expect([rowBox(host, "thr_a") === null, bar(host) === null, row(host, "thr_a").querySelector("button[data-nav-to]") !== null]).toEqual([true, true, true]);
  act(() => { button("Select")!.click(); });
  expect(barSays(host)?.[0]).toBe("0 selected");
});

test("Archive… opens the archive dialog for the selected threads, which leave the list as they go; with one it is that thread's own wording", async () => {
  const { host, calls } = render({
    open: FILTERED,
    answer: ({ method, url }) => {
      const id = /\/threads\/(thr_[a-z]+)$/.exec(url)?.[1];
      return method === "PATCH" && id ? Response.json({ thread: managerThreadDto(id, { archivedAt: "2026-11-01T00:00:00.000Z" }), workers: [], cleanupFailures: [] }) : undefined;
    }
  });
  toggle(rowBox(host, "thr_a"));
  await act(async () => { barButton(host, "Archive…").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Archive “Scale recipes per serving”?");
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Cancel")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect(barSays(host)?.[0]).toBe("1 selected");
  toggle(rowBox(host, "thr_c"));
  await act(async () => { barButton(host, "Archive…").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Archive 2 threads?");
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Archive")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect(calls.filter((c) => c.method === "PATCH").map((c) => `${c.url} ${c.init?.body}`)).toEqual([
    '/api/agents/manager/threads/thr_a {"archived":true}',
    '/api/agents/manager/threads/thr_c {"archived":true}'
  ]);
  expect([shownIds(host), bar(host) === null, pathname]).toEqual([["thr_b"], true, "/threads"]);
  // The bar's button went with the rows: focus is on the page's search, not lost.
  await settleUntil(() => document.activeElement?.getAttribute("aria-label") === "Search threads", "focus on the search");
});

test("after a bulk delete focus is on the page's search, the bar's button having gone", async () => {
  const { host } = render({ answer: ({ method }) => (method === "DELETE" ? Response.json({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } }) : undefined) });
  pick(host, "Archived");
  toggle(allBox(host));
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Delete 2 threads")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  await settleUntil(() => document.activeElement?.getAttribute("aria-label") === "Search threads", "focus on the search");
});

test("on a touch screen focus is left where it fell: a focused search would bring up the keyboard", async () => {
  const coarse = window.matchMedia;
  // The coarse pointer alone is faked: every other query answers as the window does.
  window.matchMedia = ((query: string) => (query === "(pointer: coarse)"
    ? { matches: true, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }
    : coarse.call(window, query))) as typeof window.matchMedia;
  onCleanup(() => { window.matchMedia = coarse; });
  const { host } = render({ answer: ({ method }) => (method === "DELETE" ? Response.json({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } }) : undefined) });
  pick(host, "Archived");
  toggle(allBox(host));
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Delete 2 threads")!;
  await act(async () => { confirm.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  expect(document.activeElement?.getAttribute("aria-label")).not.toBe("Search threads");
});

test("the dialog that deletes several stays as it is, and busy, until the last of them is answered", async () => {
  const answers: Array<(response: Response) => void> = [];
  const { host } = render({ answer: ({ method }) => (method === "DELETE" ? new Promise<Response>((resolve) => { answers.push(resolve); }) as never : undefined) });
  pick(host, "Archived");
  toggle(allBox(host));
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  const dialogSays = () => {
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    return dialog ? [dialog.querySelector("h2")!.textContent, ...[...dialog.querySelectorAll<HTMLButtonElement>('[data-slot="dialog-footer"] button')].map((b) => `${b.textContent}${b.disabled ? " (off)" : ""}`)] : null;
  };
  await act(async () => { [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Delete 2 threads")!.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => answers.length === 1, "the first delete out");
  expect(dialogSays()).toEqual(["Delete 2 archived threads permanently?", "Cancel (off)", "Deleting… (off)"]);
  // The first is gone; the second is still out: nothing new is asked.
  await act(async () => { answers[0]!(Response.json({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } })); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => answers.length === 2, "the second delete out");
  expect([shownIds(host), dialogSays()]).toEqual([["thr_older"], ["Delete 2 archived threads permanently?", "Cancel (off)", "Deleting… (off)"]]);
  await act(async () => { answers[1]!(Response.json({ ok: true, deleted: { threads: 1, workers: 0, canvases: 0 } })); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "the dialog closed");
  expect(shownIds(host)).toEqual([]);
});

test("a thread deleted elsewhere while its delete is being asked leaves nothing asked: ticking another row opens no dialog", async () => {
  const { host } = render();
  pick(host, "Archived");
  toggle(rowBox(host, "thr_old"));
  await act(async () => { barButton(host, "Delete…").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Delete “Cache expiry” permanently?");
  act(() => { useManagerThreadsStore.getState().removeDeleted("thr_old"); });
  // The question, if it still stands, is put away by its own Cancel.
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Cancel");
  if (cancel) await act(async () => { cancel.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => document.querySelector('[role="dialog"]') === null, "no dialog");
  toggle(rowBox(host, "thr_older"));
  expect([barSays(host)?.[0], document.querySelector('[role="dialog"]') === null]).toEqual(["1 selected", true]);
});

test("a phone can always leave selecting: Done stays when the search leaves no row", async () => {
  const { host } = render({ open: FILTERED, phone: true });
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);
  act(() => { button("Select")!.click(); });
  await typeInto(search(host), "nothing has this title");
  expect([empty(host), button("Done") !== undefined, barSays(host)?.[0]]).toEqual(["No threads match.", true, "0 selected"]);
  act(() => { button("Done")!.click(); });
  expect([bar(host) === null, button("Select") !== undefined]).toEqual([true, true]);
});

test("an archived list that could not be read says so, with Retry that reads it again", async () => {
  let fail = true;
  const { host, calls } = render({
    open: OPEN, archived: [],
    answer: ({ method, url }) => (method === "GET" && url.includes("?archived=1") ? (fail ? Response.json({ error: "down" }, { status: 500 }) : Response.json({ archived: ARCHIVED })) : undefined)
  });
  act(() => { useManagerThreadsStore.setState({ archivedLoaded: false, archivedReadFailed: true }); });
  pick(host, "Archived");
  const error = () => host.querySelector<HTMLElement>('[data-slot="inline-error"]');
  expect([error()?.textContent?.includes("Couldn't load the archived threads."), empty(host), tabsSay(host)[1]![1]]).toEqual([true, null, undefined]);
  // The open threads were read: their tab is as it is.
  expect(tabsSay(host)[0]![1]).toBe("3");
  fail = false;
  await act(async () => { [...error()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!.click(); await Promise.resolve(); });
  await settleUntil(() => rows(host).length === 2, "the archived threads read");
  expect([error() === null, calls.filter((c) => c.url.includes("?archived=1")).length, tabsSay(host)[1]![1]]).toEqual([true, 1, "2"]);
});

test("search offers Clear button, Esc-to-clear, and a filtered count summary", async () => {
  const { host } = render({ open: FILTERED });
  const input = search(host);
  expect(host.querySelector('button[aria-label="Clear search"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="threads-filter-summary"]') === null).toBe(true);

  await typeInto(input, "prices");
  expect(host.querySelector('[data-slot="threads-filter-summary"]')?.textContent).toBe("Showing 1 of 3 threads");
  const clearBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!;
  expect(clearBtn !== null).toBe(true);

  // Escape clears non-empty search cleanly.
  act(() => { input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect([input.value, host.querySelector('[data-slot="threads-filter-summary"]') === null]).toEqual(["", true]);

  // Clear button also resets search.
  await typeInto(input, "voice");
  expect(shownIds(host)).toEqual(["thr_c"]);
  act(() => { host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!.click(); });
  expect([input.value, shownIds(host)]).toEqual(["", ["thr_b", "thr_a", "thr_c"]]);
});

test("long-lived threads show the Long-lived pill, filter on Active without emptying Archived, and support bulk toggle", async () => {
  const patches: Array<{ id: string; body: Record<string, unknown> }> = [];
  const open = [
    managerThreadDto("thr_keep", { title: "Platform core", lastActivityAt: ago(1), longLived: true }),
    managerThreadDto("thr_tmp", { title: "Quick fix", lastActivityAt: ago(2), longLived: false })
  ];
  const { host } = render({
    open,
    archived: ARCHIVED,
    answer: ({ method, url, init }) => {
      if (method === "PATCH") {
        const id = url.split("/").pop()!;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patches.push({ id, body });
        const cur = useManagerThreadsStore.getState().threads.get(id)!;
        return Response.json({ thread: { ...cur, ...body } });
      }
      return undefined;
    }
  });

  // Pill appears only on the long-lived row.
  expect(row(host, "thr_keep").querySelector('[data-slot="thread-row-long-lived"]')?.textContent?.trim()).toBe("Long-lived");
  expect(row(host, "thr_tmp").querySelector('[data-slot="thread-row-long-lived"]') === null).toBe(true);

  // Filter chip narrows to long-lived threads and reveals Clear filters.
  const filterBtn = host.querySelector<HTMLButtonElement>('[data-slot="thread-filter-long-lived"]')!;
  expect(filterBtn.getAttribute("aria-pressed")).toBe("false");
  act(() => { filterBtn.click(); });
  expect(filterBtn.getAttribute("aria-pressed")).toBe("true");
  expect(shownIds(host)).toEqual(["thr_keep"]);
  expect(host.querySelector('[data-slot="threads-filter-summary"]')?.textContent).toBe("Showing 1 of 2 threads");

  // Switching to Archived tab ignores the Active-only long-lived filter.
  pick(host, "Archived");
  expect(shownIds(host)).toEqual(["thr_old", "thr_older"]);
  expect(host.querySelector('[data-slot="thread-filter-long-lived"]') === null).toBe(true);

  // Back to Active and clear filter.
  pick(host, "Active");
  const clearBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Clear filters")!;
  act(() => { clearBtn.click(); });
  expect(shownIds(host)).toEqual(["thr_keep", "thr_tmp"]);

  // Select both threads: selection bar notes 1 long-lived and bulk button marks the remaining thread.
  toggle(rowBox(host, "thr_keep"));
  toggle(rowBox(host, "thr_tmp"));
  expect(host.querySelector('[data-slot="threads-selected-long-lived"]')?.textContent).toBe("· 1 long-lived");
  const bulkBtn = host.querySelector<HTMLButtonElement>('[data-slot="threads-bulk-long-lived"]')!;
  expect(bulkBtn.textContent?.trim()).toBe("Mark long-lived");
  await act(async () => {
    bulkBtn.click();
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(patches).toEqual([{ id: "thr_tmp", body: { longLived: true } }]);
  expect(host.querySelector('[data-slot="threads-selected-long-lived"]')?.textContent).toBe("· 2 long-lived");
  expect(host.querySelector<HTMLButtonElement>('[data-slot="threads-bulk-long-lived"]')?.textContent?.trim()).toBe("Remove long-lived");
});

test("desktop renders Active/Archived tabs in PaneHeaderTitle while phone keeps them in the toolbar", () => {
  const desktop = render();
  expect(desktop.host.querySelector('[data-slot="pane-title"] [role="tablist"][aria-label="Threads"]') !== null).toBe(true);
  expect(desktop.host.querySelector('[data-slot="threads-page"] [role="tablist"]') === null).toBe(true);

  runCleanups();
  const mobile = render({ phone: true });
  expect(mobile.host.querySelector('[data-slot="pane-title"] [role="tablist"]') === null).toBe(true);
  expect(mobile.host.querySelector('[data-slot="threads-page"] [role="tablist"][aria-label="Threads"]') !== null).toBe(true);
});

test("wide desktop renders master-detail split with read-only preview, keyboard navigation, double-click/Enter open, and zero mark-seen calls", async () => {
  const { host, calls } = render({ wide: true });
  expect(host.querySelector('[data-slot="threads-split"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_b");
  expect(host.querySelector('[data-slot="thread-preview-title"]')?.textContent).toBe("Prices from one source");
  expect(host.querySelector<HTMLButtonElement>('[data-slot="thread-preview-prev"]')?.disabled).toBe(true);
  expect(host.querySelector<HTMLButtonElement>('[data-slot="thread-preview-next"]')?.disabled).toBe(false);
  await settleUntil(() => host.textContent?.includes("Read-only preview — open the thread to reply.") ?? false, "preview loaded");

  // Single click selects in preview without navigating away or marking seen.
  const selectButton = (id: string) => host.querySelector<HTMLButtonElement>(`[data-select-thread="${id}"]`)!;
  act(() => { selectButton("thr_a").click(); });
  expect(pathname).toBe("/threads");
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_a");
  expect(calls.some((c) => c.url.includes("/seen"))).toBe(false);

  // ArrowDown / ArrowUp navigate between threads in the split list.
  const list = host.querySelector<HTMLElement>('[data-slot="threads-list"]')!;
  act(() => { list.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_duty");
  act(() => { list.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_a");

  // Checking a box in split mode shows bulk selection bar without navigating.
  const checkA = host.querySelector<HTMLInputElement>('[data-thread-id="thr_a"] input[data-slot="thread-row-select"]')!;
  act(() => { checkA.click(); });
  expect(host.querySelector('[data-slot="threads-selected-count"]')?.textContent).toContain("1 selected");
  expect(pathname).toBe("/threads");

  // Pressing Enter on the active card button opens the full thread route.
  act(() => {
    selectButton("thr_a").dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(pathname).toBe("/threads/thr_a");

  // Double-clicking a card or clicking Open thread also opens the full route.
  runCleanups();
  const second = render({ wide: true });
  await settle(5);
  act(() => {
    second.host.querySelector<HTMLButtonElement>('[data-select-thread="thr_duty"]')!.dispatchEvent(
      new window.MouseEvent("dblclick", { bubbles: true })
    );
  });
  expect(pathname).toBe("/threads/thr_duty");
  await settle(5);
});

test("wide preview Archive advances selection to the surviving neighbor and Archived preview offers Delete", async () => {
  const { host } = render({
    wide: true,
    answer: ({ method, url }) => {
      if (method === "GET" && url.includes("archived=1")) {
        return Response.json({ archived: ARCHIVED });
      }
      const id = /\/threads\/(thr_[a-z_]+)$/.exec(url)?.[1];
      if (method === "PATCH" && id) {
        return Response.json({ thread: managerThreadDto(id, { archivedAt: "2026-12-18T10:00:00.000Z" }), workers: [], cleanupFailures: [] });
      }
      if (method === "DELETE" && id) return Response.json({ ok: true });
      return undefined;
    }
  });
  await settle(5);
  // Select middle thread thr_a, then archive it via preview header button.
  act(() => { host.querySelector<HTMLButtonElement>('[data-select-thread="thr_a"]')!.click(); });
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_a");
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="thread-preview-archive"]')!.click(); });
  const confirmArchive = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === "Archive")!;
  await act(async () => { confirmArchive.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id") === "thr_duty", "preview moved to surviving neighbor");

  // Switch to Archived tab: preview shows archived read-only note and Delete… action.
  pick(host, "Archived");
  await settle(5);
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_old");
  expect(host.querySelector('[data-slot="thread-preview-delete"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="thread-preview-archive"]') === null).toBe(true);
});

test("wide preview pins initial selection across live reordering and preserves Cmd/Ctrl and middle-click new-tab navigation", async () => {
  const opened: Array<[string | URL | undefined, string | undefined]> = [];
  const prevOpen = window.open;
  window.open = ((url?: string | URL, target?: string) => {
    opened.push([url, target]);
    return null;
  }) as typeof window.open;
  onCleanup(() => { window.open = prevOpen; });

  const { host } = render({ wide: true });
  await settle(5);
  // Initially auto-selected thr_b (most recent).
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_b");

  // A live update bumps thr_duty to the top of the list without any user click:
  // the pinned preview must remain on thr_b instead of jumping to thr_duty.
  act(() => {
    const duty = useManagerThreadsStore.getState().threads.get("thr_duty")!;
    useManagerThreadsStore.getState().upsert({ ...duty, lastActivityAt: new Date(Date.now() + 60_000).toISOString() });
  });
  expect(shownIds(host)[0]).toBe("thr_duty");
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_b");

  // Cmd-click and middle-click on another split row open a new tab without switching the preview.
  const rowA = host.querySelector<HTMLButtonElement>('[data-select-thread="thr_a"]')!;
  act(() => {
    rowA.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, metaKey: true }));
    rowA.dispatchEvent(new window.MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
  });
  expect(opened).toEqual([
    ["/threads/thr_a", "_blank"],
    ["/threads/thr_a", "_blank"]
  ]);
  expect(host.querySelector('[data-slot="thread-preview"]')?.getAttribute("data-thread-id")).toBe("thr_b");

  // Long unbroken project names truncate within both the split card and the preview header.
  const rowProj = host.querySelector<HTMLElement>('[data-thread-id="thr_b"] [data-slot="thread-row-project"]')!;
  const previewProj = host.querySelector<HTMLElement>('[data-slot="thread-preview-project"]')!;
  expect(rowProj.className).toContain("truncate");
  expect(rowProj.className).toContain("max-w-full");
  expect(rowProj.getAttribute("title")).toBe("atlas-api");
  expect(previewProj.className).toContain("truncate");
  expect(previewProj.className).toContain("max-w-full");
  expect(previewProj.getAttribute("title")).toBe("atlas-api");
});

test("wide desktop lifts filters and search into PaneHeaderActions and promotes split bulk selection above the split workbench", async () => {
  // Default narrow desktop (<1040px container) keeps the sub-toolbar below PaneHeader.
  const narrow = render();
  expect(narrow.host.querySelector('[data-slot="threads-toolbar"]') !== null).toBe(true);
  expect(narrow.host.querySelector('[data-slot="pane-actions"] input[aria-label="Search threads"]') === null).toBe(true);
  runCleanups();

  // Wide desktop (>=1040px container) lifts filters and search into the single-band PaneHeader.
  const { host } = render({ wide: true });
  await settle(5);
  expect(host.querySelector('[data-slot="threads-toolbar"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="pane-actions"] [data-slot="thread-filter-long-lived"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="pane-actions"] [data-slot="thread-filter-label"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="pane-actions"] [data-slot="thread-filter-project"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="pane-actions"] input[aria-label="Search threads"]') !== null).toBe(true);

  // Open thread in preview pane uses the outline Button styling and keeps its slot.
  const openBtn = host.querySelector<HTMLElement>('[data-slot="thread-preview-open"]')!;
  expect(openBtn).not.toBeNull();
  expect(openBtn.getAttribute("data-variant")).toBe("outline");

  // Checking a row in split mode renders the selection bar full-width above threads-split,
  // not cramped inside the left column, with exactly one Select all checkbox in the DOM.
  expect(host.querySelectorAll('input[data-slot="threads-select-all"]').length).toBe(1);
  toggle(rowBox(host, "thr_a"));
  const splitEl = host.querySelector('[data-slot="threads-split"]')!;
  const selBar = bar(host)!;
  expect(selBar).not.toBeNull();
  expect(splitEl.contains(selBar)).toBe(false);
  expect(host.querySelectorAll('input[data-slot="threads-select-all"]').length).toBe(1);
  expect(host.querySelector('[data-slot="threads-split-head"]')?.textContent).toContain("1 selected");

  // Clearing removes the full-width bar and restores Select all inside the split list head.
  act(() => { barButton(host, "Clear").click(); });
  expect(bar(host)).toBeNull();
  expect(host.querySelectorAll('input[data-slot="threads-select-all"]').length).toBe(1);
  expect(host.querySelector('[data-slot="threads-split-head"] input[data-slot="threads-select-all"]') !== null).toBe(true);
});
