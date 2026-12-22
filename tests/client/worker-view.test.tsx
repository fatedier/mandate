import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { WorkerView } from "@/routes/window/WorkerView";
import { useAgentChatStore } from "@/store/agent-chat";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { emptyPlan } from "@shared/api/plans";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { clientWorker, clientProject } from "../helpers/client-builders.js";

const at = "2026-09-27T00:00:00.000Z";
const worker = clientWorker("zoom");
const project = clientProject("p1", { workers: [worker] });

// A worker has no New chat: it archived the conversation that
// holds the manager's task, and the manager was not told. The user talks to
// the worker in the same conversation. In a thread's panel the worker's menu
// ends the tab row on every tab.
describe("the worker's tabs", () => {
  afterEach(() => runCleanups());

  // A worker's changes are its directory's against git. The tab used to ask
  // for a branch of the worker's own, so a worker made to work in the project's
  // directory had none, in a git project too.
  test("every worker of a git project has Changes, with or without a branch of its own; outside git none has", async () => {
    const CHANGES = { compare: "head", baseRef: "HEAD", mergeBase: "abc", head: "def", files: [{ path: "src/a.ts", oldPath: null, status: "M", additions: 3, deletions: 1, binary: false, uncommitted: true, untracked: false }], totalAdditions: 3, totalDeletions: 1 };
    const open = async (tab: "plan" | "changes", git: boolean, branch: string | null) => {
      useAgentChatStore.setState({ threadsByScope: new Map() });
      const asked: string[] = [];
      mockFetch(({ url }) => {
        asked.push(url);
        if (url.includes("/changes/file")) return Response.json({ path: "src/a.ts", patch: "--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-old\n+new", truncated: false, binary: false });
        if (url.includes("/changes")) return Response.json(CHANGES);
        if (url.includes("/canvases")) return Response.json({ canvases: [] });
        return Response.json({ thread: null, messages: [], hasMore: false });
      });
      const changedTo: string[] = [];
      const { host } = await mountAsync(
        <MemoryRouter>
          <WorkerView project={{ ...project, isGit: git }} worker={{ ...worker, branch }} tab={tab} onTabChange={(next) => { changedTo.push(next); }} />
        </MemoryRouter>
      );
      await settle();
      const summaryBtn = host.querySelector<HTMLButtonElement>('[data-slot="changes-summary"]');
      if (summaryBtn) {
        act(() => { summaryBtn.click(); });
      }
      const seen = {
        tabs: [...host.querySelectorAll('[data-slot="worker-tabs"] [role="tab"]')].map((el) => (el.textContent ?? "").trim()),
        selected: host.querySelector('[data-slot="worker-tabs"] [role="tab"][aria-selected="true"]')?.textContent?.trim() ?? null,
        changesTab: host.querySelector('[data-slot="changes-tab"]') !== null,
        choice: host.querySelector('[role="group"][aria-label="Compare against"]') !== null,
        summary: summaryBtn?.textContent ?? null,
        summaryOpened: changedTo,
        askedChanges: asked.some((url) => url.includes("/changes"))
      };
      runCleanups();
      return seen;
    };
    const WITH = ["Chat", "Plan", "Changes", "Canvases", "Terminal"];
    const WITHOUT = ["Chat", "Plan", "Canvases", "Terminal"];
    // In the project's own directory, no branch of its own: the tab, its list, no choice of comparison.
    expect(await open("changes", true, null)).toEqual({ tabs: WITH, selected: "Changes", changesTab: true, choice: false, summary: null, summaryOpened: [], askedChanges: true });
    // A branch of its own: the same, with the choice.
    expect(await open("changes", true, "feat/x")).toEqual({ tabs: WITH, selected: "Changes", changesTab: true, choice: true, summary: null, summaryOpened: [], askedChanges: true });
    // Its plan says how much is uncommitted, and clicking it switches to Changes via onTabChange.
    expect(await open("plan", true, null)).toMatchObject({ tabs: WITH, selected: "Plan", summary: "+3 −1 · 1 file · uncommitted", summaryOpened: ["changes"] });
    // Not a git project: no tab, an address that asks for it shows the plan, and nothing is asked of git.
    expect(await open("changes", false, null)).toEqual({ tabs: WITHOUT, selected: "Plan", changesTab: false, choice: false, summary: null, summaryOpened: [], askedChanges: false });
    expect(await open("plan", false, null)).toMatchObject({ tabs: WITHOUT, summary: null, summaryOpened: [], askedChanges: false });
  });
});

// What the view keeps showing when part of the worker is missing: its window
// (the Terminal tab offers the restore), its plan or its work item (the
// question it asks still reaches Chat).
describe("a worker with something missing", () => {
  afterEach(async () => {
    // Unmount before the stores the view reads are reset under it.
    runCleanups();
    const { useSnapshotStore } = await import("@/store/snapshot");
    const { useWorkItemsStore } = await import("@/store/work-items");
    act(() => {
      useSnapshotStore.setState({ snapshot: null });
      useWorkItemsStore.setState({ items: new Map() });
      useWorkerPlansStore.setState({ plans: new Map() });
      useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    });
  });

  // What a worker asks is its plan's question, with no flag on its work item.
  // Chat's question is the plan's; whether it waits on the user is the
  // thread's. Opening Chat reads the plan, and nothing it does not show.
  test("opening Chat reads the worker's plan for its question, and not its work item", async () => {
    const asked: string[] = [];
    mockFetch(({ url }) => {
      asked.push(new URL(url, "http://x").pathname);
      if (url.includes("/canvases")) return Response.json({ canvases: [] });
      if (url.includes("/plan")) return Response.json({ plan: { ...emptyPlan("zoom"), updatedAt: at } });
      return Response.json({ thread: null, messages: [], hasMore: false });
    });
    await mountAsync(
      <MemoryRouter>
        <WorkerView project={project} worker={worker} tab="chat" onTabChange={() => {}} />
      </MemoryRouter>
    );
    await settle();
    expect([asked.some((path) => path.endsWith("/plan")), asked.some((path) => path.startsWith("/api/work-items"))]).toStrictEqual([true, false]);
  });

});
