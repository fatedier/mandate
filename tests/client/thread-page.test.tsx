import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { ThreadPage } from "@/routes/threads/ThreadPage";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useAgentChatStore, type AgentMessage } from "@/store/agent-chat";
import { useProjectsStore, type ProjectWorker, type Project } from "@/store/projects";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useThreadTabsStore } from "@/store/thread-tabs";
import { useCommandsStore } from "@/store/commands";
import { useBackgroundTasksStore } from "@/store/background-tasks";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mount, mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { resetBackgroundTasksStore } from "../helpers/subagent-client.js";
import { clientWorker, clientProject, managerThreadDto } from "../helpers/client-builders.js";

const at = "2026-09-27T00:00:00.000Z";
let calls: string[] = [];
/** What the server lists as the thread's background tasks. */
let threadTasks: BackgroundTaskDto[] = [];

afterEach(() => {
  // Unmount before the stores the page reads are reset under it.
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useProjectsStore.getState().setProjectsState([]);
    useCommandsStore.setState({ byScope: new Map(), noticeByScope: new Map() });
    // A worker tab one test opened is not the next one's.
    useWorkerPanelStore.setState({ byThread: {}, maximized: null, sheet: "closed" });
    resetBackgroundTasksStore();
    useThreadTabsStore.setState({ tabs: null, latest: 0, applied: 0 });
    useAgentPageUi.setState({ open: true, narrowView: "chat", active: "page" });
  });
  threadTasks = [];
});

function worker(id: string, projectId: string, ownerThreadId: string): ProjectWorker {
  return clientWorker(id, { projectId, ownerThreadId });
}

function project(id: string, name: string, workers: ProjectWorker[]): Project {
  return clientProject(id, { name, workingDir: `/${name}`, tmuxSessionName: name, workers });
}

const reply: AgentMessage = {
  id: "m4", threadId: "thr_a", seq: 4, role: "assistant", source: "self", sourceThreadId: null, wakeId: "w1",
  content: { type: "assistant", text: "Tagged v3.21." }, createdAt: at
};

type CommandAnswer = { taken: boolean; message: string | null };

/** The address the page is at, as it changes. */
let url = "";
function Where() {
  const location = useLocation();
  url = location.pathname + location.search;
  return null;
}

async function renderThread(
  page: () => Promise<Response> = async () => Response.json({ thread: { id: "thr_a" }, messages: [reply], hasMore: false }),
  /** What the thread's command routes answer: the list, and each draft run. */
  commands: { list?: unknown[]; run?: (text: string) => CommandAnswer } = {},
  at = "/threads/thr_a"
) {
  calls = [];
  mockFetch(({ url, method, init }) => {
    calls.push(`${method} ${url} ${init?.body ?? ""}`);
    // Not the thread's page: a page that never arrives does not hold these back.
    if (url.endsWith("/commands")) {
      if (method === "GET") return Response.json({ commands: commands.list ?? [] });
      return Response.json(commands.run?.(String(JSON.parse(String(init!.body)).text)) ?? { taken: false, message: null });
    }
    // The archive dialog asks what archiving the thread's worker would lose.
    if (method === "GET" && url.includes("/archive-check")) return Response.json({ dirtyFiles: null, unmergedCommits: null, branch: null, baseRef: null, findings: [] });
    // The thread's background tasks, and a subagent's own conversation (a
    // running one's step is read from it): not the thread's page.
    if (method === "GET" && url.includes("/tasks")) return Response.json({ tasks: threadTasks });
    // Opened beside the personal agent: the server's list of those threads.
    if (url.endsWith("/api/agents/personal/thread-tabs")) return Response.json({ tabs: method === "POST" ? [{ threadId: "thr_a", createdAt: at }] : [] });
    const child = /\/api\/agents\/threads\/(thr_c_[^/?]+)/.exec(url);
    if (method === "GET" && child) return Response.json({ thread: { id: child[1] }, messages: [], hasMore: false });
    if (method === "GET") return page();
    if (method === "PATCH") return Response.json({ thread: managerThreadDto("thr_a", { title: String(JSON.parse(String(init!.body)).title) }) });
    return Response.json({ thread: managerThreadDto("thr_a", { seenSeq: 4 }) });
  });
  act(() => {
    useManagerThreadsStore.getState().replaceAll([managerThreadDto("thr_a", { lastVisibleSeq: 4, seenSeq: 1 }), managerThreadDto("thr_b")]);
    useProjectsStore.getState().setProjectsState([
      project("p1", "project-1", [worker("parser", "p1", "thr_a")]),
      project("p2", "docs-site", [worker("typos", "p2", "thr_b")])
    ]);
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[at]}>
      <Where />
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes>
          <Route path="/threads/:threadId" element={<ThreadPage />} />
          <Route path="/agent" element={<p data-slot="agent-route">Personal agent</p>} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return host;
}

// A link to a worker the thread no longer has (an old report card in a tab
// beside the personal agent, a log line) opens its tab as the thread's own cards do:
// read-only, or a note pointing to its thread now.
test("?worker= opens the tab of a worker the thread does not have now", async () => {
  await renderThread(undefined, {}, "/threads/thr_a?worker=typos");
  await settleUntil(() => useWorkerPanelStore.getState().get("thr_a").active === "typos", "the moved worker's tab");
  expect(document.body.textContent).toContain("This worker belongs to another thread now.");
});

// A link that names the worker's page (the terminal's back, a card's Open
// worker) opens it there; the address then keeps neither.
test("?worker= with ?tab= opens the worker on that tab", async () => {
  await renderThread(undefined, {}, "/threads/thr_a?worker=parser&tab=terminal");
  await settleUntil(() => useWorkerPanelStore.getState().get("thr_a").active === "parser", "the worker's tab");
  expect(useWorkerPanelStore.getState().get("thr_a").workerTab.parser).toBe("terminal");
  expect(url).toBe("/threads/thr_a");
});

// Open beside: the thread as a tab of the personal agent's panel, kept on the
// server, and Personal agent's page with that tab shown.
test("the thread menu's Open beside opens the thread in the personal agent's panel and goes there", async () => {
  const el = await renderThread();
  const item = (await openThreadMenu()).find((n) => n.textContent === "Open beside Personal agent")!;
  await act(async () => { item.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settleUntil(() => el.querySelector('[data-slot="agent-route"]') !== null, "Personal agent's page");
  expect(calls.filter((c) => c.startsWith("POST") && c.includes("/api/agents/personal/thread-tabs"))).toEqual(['POST /api/agents/personal/thread-tabs {"threadId":"thr_a"}']);
  expect([useAgentPageUi.getState().active, useAgentPageUi.getState().narrowView]).toEqual(["thread:thr_a", "side"]);
});

test("archiving a thread asks first, naming it; Cancel keeps it", async () => {
  await renderThread();
  const menuItem = async (label: string) => {
    const item = (await openThreadMenu()).find((n) => n.textContent === label)!;
    await act(async () => { item.click(); await new Promise((r) => setTimeout(r, 0)); });
  };
  const dialogButton = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!;
  const archived = () => calls.filter((c) => c.startsWith("PATCH ") && c.includes('"archived":true'));

  await menuItem("Archive thread");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Release project-1 3.21");
  expect(archived()).toEqual([]);
  await act(async () => { dialogButton("Cancel").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(archived()).toEqual([]);

  await menuItem("Archive thread");
  await act(async () => { dialogButton("Archive").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(archived().length).toBe(1);
});

const COMMANDS = [
  { name: "/compact", description: "Summarize earlier messages to free up context", blocked: { running: "A turn is running", compacting: "Already compacting" } },
  { name: "/stop", description: "Stop the running turn", blocked: { idle: "Nothing is running", compacting: "A compaction can't be stopped" } },
  { name: "/context", description: "Show how much context is in use", blocked: {} }
];

/** The thread page with its command routes answered: `run` gets each posted draft. */
async function renderWithCommands(run: (text: string) => CommandAnswer) {
  const posted: string[] = [];
  const host = await renderThread(undefined, { list: COMMANDS, run: (text) => { posted.push(text); return run(text); } });
  const textarea = host.querySelector("textarea")!;
  const type = (text: string) => typeInto(textarea, text);
  const enter = async () => {
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
  };
  const notice = () => host.querySelector('[data-slot="command-notice"]')?.textContent ?? null;
  return { host, textarea, type, enter, notice, posted };
}

test("a refusal stands above the composer with the draft still in it, and can be dismissed", async () => {
  const c = await renderWithCommands(() => ({ taken: false, message: "A turn is running. Try again when it finishes." }));
  await c.type("/compact");
  await c.enter();
  expect([c.notice(), c.textarea.value]).toEqual(["A turn is running. Try again when it finishes.", "/compact"]);
  await act(async () => { c.host.querySelector<HTMLElement>('[data-slot="command-notice"] [aria-label="Dismiss"]')!.click(); });
  expect(c.notice()).toBe(null);
});

const ARCHIVED_AT = "2026-10-13T09:00:00.000Z";

/** thr_a archived, with its conversation and two archived workers; thr_b open. */
async function renderArchived(
  deleteAnswer: () => Response = () => Response.json({ ok: true, deleted: { threads: 3, workers: 2, canvases: 1 } }),
  messages: AgentMessage[] = [reply]
) {
  calls = [];
  mockFetch(({ url, method, init }) => {
    calls.push(`${method} ${url} ${init?.body ?? ""}`);
    if (method === "DELETE") return deleteAnswer();
    if (url.includes("/workers?archived=1")) {
      return Response.json({ workers: [
        { workerId: "parser", name: "Parser rewrite", projectId: "p1", projectName: "project-1", archivedAt: ARCHIVED_AT, workerThreadId: "thr_w1" },
        { workerId: "docs", name: "Docs pass", projectId: "p1", projectName: "project-1", archivedAt: ARCHIVED_AT, workerThreadId: "thr_w2" }
      ] });
    }
    if (url.includes("?archived=1")) return Response.json({ archived: [] });
    // What its last turn measured: an archived thread shows no context figure.
    return Response.json({
      thread: { id: "thr_a" }, messages, hasMore: false,
      contextUsage: { inputTokens: 34_000, budgetTokens: 100_000, updatedAt: at }
    });
  });
  act(() => {
    useManagerThreadsStore.getState().replaceAll([managerThreadDto("thr_b")]);
    useManagerThreadsStore.setState({
      archived: [{ id: "thr_a", title: "Release project-1 3.21", archivedAt: ARCHIVED_AT, lastActivityAt: ARCHIVED_AT, workers: 2, canvases: 1, labels: [], projects: [] }],
      archivedLoaded: true
    });
  });
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={["/threads/thr_a"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes>
          <Route path="/threads/:threadId" element={<ThreadPage />} />
          <Route path="/agent" element={<p data-slot="agent-landing">Agent</p>} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return host;
}

/** Opens the thread's ⋯ menu (Radix opens on pointerdown) and returns its items. */
async function openThreadMenu() {
  const trigger = document.querySelector<HTMLElement>('[aria-label="Thread actions"]')!;
  await act(async () => {
    trigger.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

test("deleting an archived thread asks first, listing what goes; Cancel keeps it, Delete sends it and goes to Personal agent", async () => {
  const host = await renderArchived();
  const choose = async () => {
    const item = (await openThreadMenu()).find((n) => n.textContent === "Delete permanently…")!;
    await act(async () => { item.click(); await new Promise((r) => setTimeout(r, 0)); });
  };
  const dialogButton = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === label)!;
  const deletes = () => calls.filter((c) => c.startsWith("DELETE "));
  await choose();
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  expect(dialog.querySelector("h2")!.textContent).toBe("Delete “Release project-1 3.21” permanently?");
  expect([...dialog.querySelectorAll('[data-slot="delete-list"] li')].map((li) => li.textContent)).toEqual([
    "the thread’s conversation", "its 2 workers, with their chats and plans", "1 canvas"
  ]);
  expect(dialog.textContent).toContain("Worktrees and branches still on disk are left as they are. This can’t be undone.");
  await act(async () => { dialogButton("Cancel").click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(deletes()).toEqual([]);
  await choose();
  await act(async () => { dialogButton("Delete permanently").click(); await new Promise((r) => setTimeout(r, 0)); });
  await settle();
  expect(deletes().map((c) => c.split(" ")[1])).toEqual(["/api/agents/manager/threads/thr_a"]);
  expect(host.querySelector('[data-slot="agent-landing"]') === null).toBe(false);
  expect(useManagerThreadsStore.getState().archived).toEqual([]);
});

test("a thread not open, with the archived list's read failed, says it could not be loaded and reads again on Retry", async () => {
  const calls = mockFetch(({ url }) => url.endsWith("?archived=1")
    ? Response.json({ archived: [{ id: "thr_old", title: "project-1 cache expiry", archivedAt: ARCHIVED_AT, workers: 0, canvases: 0, labels: [], projects: [] }] })
    : Response.json({ thread: { id: "thr_old" }, messages: [], hasMore: false }));
  act(() => {
    useManagerThreadsStore.getState().replaceAll([]);
    useManagerThreadsStore.setState({ archivedReadFailed: true });
  });
  const { host } = mount(
    <MemoryRouter initialEntries={["/threads/thr_old"]}>
      <Routes><Route path="/threads/:threadId" element={<ThreadPage />} /></Routes>
    </MemoryRouter>
  );
  expect(host.querySelector('[data-slot="state-message"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="inline-error"]')?.textContent).toContain("Couldn't load the thread.");
  const retry = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="inline-error"] button')].find((b) => b.textContent === "Retry")!;
  await act(async () => { retry.click(); await new Promise((r) => setTimeout(r, 0)); });
  await settle();
  expect(calls.map((c) => `${c.method} ${c.url}`)).toContain("GET /api/agents/manager/threads?archived=1");
  expect(host.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="archived-note"]')).not.toBeNull();
});

const bgTask = (id: string, patch: Partial<BackgroundTaskDto>): BackgroundTaskDto => ({
  id, kind: "subagent", parentThreadId: "thr_a", childThreadId: `thr_c_${id}`, type: "general", title: id,
  status: "running", stoppedBy: null, error: null,
  createdAt: at, startedAt: at, finishedAt: null, seq: patch.status === "running" || patch.status === undefined ? 2 : patch.status === "queued" ? 1 : 3, exitCode: null, command: null, outputPath: null, ...patch
});

/** Opens the thread's list from its ⋯ (its first item), and waits for it. */
async function openTaskList() {
  const items = await openThreadMenu();
  await act(async () => {
    items[0]!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"]') !== null, "the list opened");
}

test("Esc in the list closes it and gives focus back to the ⋯ it opened from", async () => {
  threadTasks = [bgTask("task_done", { title: "0.71 retrospective", status: "finished", finishedAt: at })];
  await renderThread();
  await settleUntil(() => useBackgroundTasksStore.getState().byThread.get("thr_a")?.length === 1, "the thread's tasks were read");
  await openTaskList();
  const row = document.querySelector<HTMLElement>('[data-slot="background-tasks-popover"] [data-slot="background-task-row"]')!;
  act(() => row.focus());
  await act(async () => {
    row.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
  await settleUntil(() => document.querySelector('[data-slot="background-tasks-popover"]') === null, "the list closed");
  // Radix gives focus back a tick after the popover has gone.
  await settleUntil(() => document.activeElement?.getAttribute("aria-label") === "Thread actions", "focus back on the ⋯");
});

test("thread header caps overflow, collapses extra projects, shows full title tooltip, and separates touch header actions", async () => {
  const host = await renderThread();
  act(() => {
    useManagerThreadsStore.getState().replaceAll([
      managerThreadDto("thr_a", { title: "Long split-pane thread title", lastVisibleSeq: 4, seenSeq: 1 })
    ]);
    useProjectsStore.getState().setProjectsState([
      project("p1", "project-1", [worker("parser", "p1", "thr_a")]),
      project("p2", "docs-site", [worker("typos", "p2", "thr_a")])
    ]);
  });
  await settle();
  const titleBtn = host.querySelector<HTMLButtonElement>('[data-slot="thread-title"]')!;
  expect(titleBtn.getAttribute("title")).toBe("Long split-pane thread title — Click to rename");
  expect(titleBtn.parentElement!.className).toContain("overflow-hidden");
  const projEl = host.querySelector<HTMLElement>('[data-slot="thread-project"]')!;
  expect(projEl.textContent).toBe("project-1 +1");
  expect(projEl.getAttribute("title")).toBe("project-1, docs-site");
  expect(projEl.className).toContain("truncate");
  const actionsBtn = host.querySelector<HTMLElement>('button[aria-label="Thread actions"]')!;
  expect(actionsBtn.parentElement!.className).toContain("pointer-coarse:gap-3");
});
