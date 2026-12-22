import { afterEach, expect, test } from "bun:test";
import { freshProjectEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { ThreadArchive, type ThreadArchiveDeps } from "../src/server/modules/agent/thread-archive.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";

// A thread that still had workers refused to archive, and each worker had to
// be archived from its own dialog first. The thread's archive takes its
// workers with it now: every worker is checked first, nothing is changed
// while a check finds something the user has not confirmed, and then the
// workers go, and the thread after them.

let env: ReturnType<typeof freshProjectEnv> | null = null;
afterEach(() => { env?.cleanup(); env = null; });

type Archived = { id: string; confirmed?: boolean; forceDeleteBranchIfAt?: { branch: string; tip: string }; cleanup?: { removeWorktree?: boolean; deleteBranch?: boolean } };

/** A thread with workers, and a recorder for everything the archive does.
 *  `findings` are what each worker's check finds; `foundLate` a worker whose
 *  own archive refuses although its check passed (it kept working). */
function setup(options: {
  workers?: string[]; findings?: Record<string, string[]>; foundLate?: Record<string, string[]>; throws?: Record<string, string>; running?: string[];
  /** While this worker is archived, the thread's manager starts another (its call was already under way). */
  starts?: Record<string, string>;
  /** Archiving this worker wakes the thread's manager again (the worker's stop is reported to it). */
  wakesManager?: string[];
  /** Workers whose archive says it went through and leaves them active. */
  stays?: string[];
  /** What each worker's check waits for before it answers (git, slow). */
  checkGate?: Promise<void>;
  /** What each worker's archive waits for before it goes (git, slow). */
  archiveGate?: Promise<void>;
  /** While this worker is archived, that one goes to the other thread, and its turn starts there. */
  handsOver?: Record<string, string>;
} = {}) {
  // A test may set up again: the env before goes first, or its folder is left behind.
  env?.cleanup();
  env = freshProjectEnv("md-thread-archive-");
  const { agentStore, workers, projects } = env;
  const projectId = seedProject(projects);
  const thread = agentStore.createManagerThread("project-1 cache expiry");
  const other = agentStore.createManagerThread("Sidebar");
  const ids: Record<string, string> = {};
  const start = (name: string) => {
    ids[name] = seedWorker(workers, projectId, { name, tmuxWindowName: name });
    workers.setOwner(ids[name]!, thread.id);
    agentStore.getOrCreateThread("worker", ids[name]!);
  };
  for (const name of options.workers ?? []) start(name);
  const elsewhere = seedWorker(workers, projectId, { name: "Elsewhere", tmuxWindowName: "elsewhere" });
  workers.setOwner(elsewhere, other.id);
  const nameOf = (id: string) => Object.entries(ids).find(([, v]) => v === id)?.[0] ?? id;
  const log: string[] = [];
  const archivedWith: Archived[] = [];
  const running = new Set((options.running ?? []).map((who) => who === "manager" ? thread.id : agentStore.getThreadByScope("worker", ids[who]!)!.id));
  const deps: ThreadArchiveDeps = {
    agentStore, workerStore: workers,
    workers: {
      archiveCheck: async (id) => {
        await options.checkGate;
        return { findings: options.findings?.[nameOf(id)] ?? [] };
      },
      archive: async (input) => {
        await options.archiveGate;
        const name = nameOf(input.id);
        // As the service: a worker is archived for the thread that owns it only.
        if (input.by && workers.getById(input.id)?.ownerThreadId !== input.by) {
          log.push(`refused ${name}: not its owner`);
          return { ok: false, error: "owned by another thread" };
        }
        if (options.throws?.[name]) {
          log.push(`threw ${name}`);
          throw new Error(options.throws[name]);
        }
        const late = options.foundLate?.[name];
        if (late && !input.confirmed) {
          log.push(`refused ${name}`);
          return { ok: false, error: late.join(" "), check: { findings: late } };
        }
        archivedWith.push({
          id: name,
          confirmed: input.confirmed,
          ...(input.forceDeleteBranchIfAt ? { forceDeleteBranchIfAt: input.forceDeleteBranchIfAt } : {}),
          cleanup: input.cleanup
        });
        if (!options.stays?.includes(name)) workers.archive(input.id);
        log.push(`archived ${name}`);
        if (options.starts?.[name]) start(options.starts[name]);
        const handed = options.handsOver?.[name];
        if (handed) {
          workers.setOwner(ids[handed]!, other.id);
          running.add(agentStore.getThreadByScope("worker", ids[handed]!)!.id);
        }
        if (options.wakesManager?.includes(name)) running.add(thread.id);
        return { ok: true, worker: { projectId }, cleanupFailures: name === "Second" || name === "Messy" ? [{ kind: "branch", branch: name.toLowerCase(), error: "not fully merged" }] : [] };
      }
    },
    wakes: {
      getRunningWakeForThread: (threadId) => running.has(threadId) ? { id: `wake-of-${threadId}` } : null,
      cancelWake: (wakeId) => {
        const threadId = wakeId.replace("wake-of-", "");
        const owner = threadId === thread.id ? "manager" : nameOf(agentStore.getThreadById(threadId)!.scopeId!);
        log.push(`stopped ${owner}`);
        running.delete(threadId);
      }
    },
    releaseThreadResources: (threadId) => { log.push(`released ${threadId === thread.id ? "thread" : threadId}`); },
    // Its memory is taken from the conversation while it is still there.
    beforeThreadArchive: (threadId) => { log.push(agentStore.getThreadById(threadId)!.archivedAt === null ? `remembered ${threadId === thread.id ? "thread" : threadId}` : "remembered too late"); },
    broadcast: (event) => { log.push(`${event.type} ${nameOf((event.data as { id: string }).id)}`); },
    publishThread: (threadId) => { log.push("published"); return new ManagerThreadService({ agentStore }).dto(threadId); }
  };
  const open = () => ({
    thread: agentStore.getThreadById(thread.id)!.archivedAt === null,
    workers: workers.listActiveOwnedBy(thread.id).map((f) => f.name),
    elsewhere: workers.getById(elsewhere)!.archivedAt === null
  });
  return { archive: new ThreadArchive(deps), thread, other, ids, log, archivedWith, open, projectId };
}

test("confirmed for the worker something was found in, the same archive goes ahead, and that worker alone is archived as confirmed", async () => {
  const t = setup({ workers: ["First", "Second"], findings: { Second: ["3 uncommitted files in the worktree."] } });
  const result = await t.archive.archive({ threadId: t.thread.id, confirmed: [t.ids.Second!] });
  expect(result.ok).toBe(true);
  expect(t.archivedWith.map((a) => [a.id, a.confirmed])).toStrictEqual([["First", false], ["Second", true]]);
  expect(t.open()).toEqual({ thread: false, workers: [], elsewhere: true });
});

test("a worker whose archive fails outright stops it the same way: the answer says why, who had gone, and what their cleanup could not do", async () => {
  // Git not answering while the worker is checked again, say.
  const t = setup({ workers: ["Messy", "Second", "Third"], throws: { Second: "git did not answer in 15s" } });
  const result = await t.archive.archive({ threadId: t.thread.id });
  expect(result).toEqual({
    ok: false, status: 409,
    error: "Archiving would lose work in: Second.",
    workers: [{ id: t.ids.Second!, name: "Second", findings: ["git did not answer in 15s"] }],
    archived: [{ id: t.ids.Messy!, name: "Messy" }],
    // The worker that went left a branch behind: still said, though the archive stopped.
    cleanupFailures: [{ kind: "branch", branch: "messy", error: "not fully merged" }]
  });
  expect(t.log).toStrictEqual(["archived Messy", "workerArchived Messy", "threw Second"]);
  expect(t.open()).toEqual({ thread: true, workers: ["Second", "Third"], elsewhere: true });
});

test("forceDeleteBranches binds tip-checked deletion to confirmed workers only and respects keepBranches", async () => {
  const t = setup({ workers: ["First", "Second"], findings: { Second: ['Branch "fix-2" has 2 commits not in master.'] } });
  const ok = await t.archive.archive({
    threadId: t.thread.id,
    confirmed: [t.ids.Second!],
    forceDeleteBranches: {
      [t.ids.First!]: { branch: "fix-1", tip: "t1" },
      [t.ids.Second!]: { branch: "fix-2", tip: "t2" }
    }
  });
  expect(ok.ok).toBe(true);
  expect(t.archivedWith).toStrictEqual([
    { id: "First", confirmed: false, cleanup: { removeWorktree: undefined, deleteBranch: undefined } },
    { id: "Second", confirmed: true, forceDeleteBranchIfAt: { branch: "fix-2", tip: "t2" }, cleanup: { removeWorktree: undefined, deleteBranch: undefined } }
  ]);

  const kept = setup({ workers: ["Second"], findings: { Second: ['Branch "fix-2" has 2 commits not in master.'] } });
  const keptResult = await kept.archive.archive({
    threadId: kept.thread.id,
    confirmed: [kept.ids.Second!],
    keepBranches: true,
    forceDeleteBranches: { [kept.ids.Second!]: { branch: "fix-2", tip: "t2" } }
  });
  expect(keptResult.ok).toBe(true);
  expect(kept.archivedWith).toStrictEqual([
    { id: "Second", confirmed: true, cleanup: { removeWorktree: undefined, deleteBranch: false } }
  ]);
});
