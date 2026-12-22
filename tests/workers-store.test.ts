import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeProjectsSchema } from "../src/server/modules/projects/schema.js";
import { initializeWorkersSchema } from "../src/server/modules/workers/schema.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { freshStoresEnv, seedProject } from "./helpers/fixtures.js";

const tempStore = () => freshStoresEnv("md-test-");

const seedP = (env: ReturnType<typeof tempStore>) =>
  seedProject(env.projects, { name: "Proj", workingDir: "/p", tmuxSessionName: "md-proj" });

interface WorkerNames { name: string; tmuxWindowName: string }

// Two workers of one project that clash on one field. While the first is
// active the second is refused; once it is archived the second goes in.
const clashes: { rejects: string; frees: string; first: WorkerNames; second: WorkerNames }[] = [
  {
    rejects: "insert rejects duplicate (projectId, name)",
    frees: "archived worker frees name for reuse within project",
    first: { name: "Dup", tmuxWindowName: "x" }, second: { name: "Dup", tmuxWindowName: "y" }
  },
  {
    rejects: "insert rejects duplicate tmuxWindowName within project (active)",
    frees: "archived worker frees tmuxWindowName for re-use",
    first: { name: "A", tmuxWindowName: "shared" }, second: { name: "B", tmuxWindowName: "shared" }
  }
];

const insertWorker = (env: ReturnType<typeof tempStore>, projectId: string, names: WorkerNames) =>
  env.workers.insert({ projectId, ...names, mode: "shared-cwd", branch: null, worktreePath: null, ownership: "app" });

test.each(clashes)("WorkersStore: $rejects", ({ first, second }) => {
  const env = tempStore();
  const projectId = seedP(env);
  insertWorker(env, projectId, first);
  expect(() => insertWorker(env, projectId, second)).toThrow(/UNIQUE/i);
});

// After archive, the same name or tmuxWindowName can be used again because
// the unique indexes are partial (where archived_at is null).
test.each(clashes)("WorkersStore: $frees", ({ first, second }) => {
  const env = tempStore();
  const projectId = seedP(env);
  const id = insertWorker(env, projectId, first);
  env.workers.archive(id);
  const id2 = insertWorker(env, projectId, second);
  expect(id).not.toBe(id2);
});

// The bound work item and archiving, on an in-memory database.

function newDb(): Database {
  const db = new Database(":memory:");
  // Initialize in dependency order: projects → workers → agent (FK order)
  initializeProjectsSchema(db);
  initializeWorkersSchema(db);
  initializeAgentSchema(db);
  return db;
}

function seedTestProject(db: Database): string {
  return seedProject(new ProjectsStore(db), { name: "test-project", workingDir: "/tmp/test-project", tmuxSessionName: "test-project" });
}

test("workers.archive preserves already-archived worker archivedAt (idempotent)", () => {
  const db = newDb();
  const projectId = seedTestProject(db);
  const workers = new WorkersStore(db);
  const workerId = workers.insert({
    projectId, name: "n", mode: "shared-cwd", branch: null, baseRef: null,
    worktreePath: null, tmuxWindowName: "w", ownership: "app"
  });
  workers.archive(workerId);
  // Archived long ago: in one millisecond a rewrite would look the same.
  const archivedAt = "2020-01-01T00:00:00.000Z";
  db.prepare("update workers set archived_at = ? where id = ?").run(archivedAt, workerId);
  workers.archive(workerId);
  // Second archive call preserves the original timestamp (idempotent)
  expect(workers.getById(workerId)!.archivedAt).toBe(archivedAt);
});

// A task's automatic labels follow its threads' workers, so a worker moving
// thread changes two tasks' labels.
test("WorkersStore: a worker moving to another thread is told, with where it came from; staying put is not", () => {
  const env = tempStore();
  const projectId = seedP(env);
  const id = env.workers.insert({
    projectId, name: "Worker A", mode: "shared-cwd", branch: null, worktreePath: null,
    tmuxWindowName: "wkr_move", ownership: "app", ownerThreadId: "thr_a"
  });
  const moves: string[] = [];
  const stop = env.workers.onOwnerChange((m) => { moves.push(`${m.workerId === id}:${m.from}>${m.to}`); });
  env.workers.setOwner(id, "thr_b");
  env.workers.setOwner(id, "thr_b");
  env.workers.archive(id);
  env.workers.restore({ id, mode: "shared-cwd", branch: null, baseRef: null, worktreePath: null, tmuxWindowName: "wkr_move", ownerThreadId: "thr_c" });
  env.workers.archive(id);
  env.workers.restore({ id, mode: "shared-cwd", branch: null, baseRef: null, worktreePath: null, tmuxWindowName: "wkr_move" });
  // A restore undone puts the worker back with the thread it had.
  env.workers.archive(id);
  const archived = env.workers.getById(id)!;
  env.workers.restore({ id, mode: "shared-cwd", branch: null, baseRef: null, worktreePath: null, tmuxWindowName: "wkr_move", ownerThreadId: "thr_d" });
  env.workers.undoRestore(archived);
  expect(moves).toEqual(["true:thr_a>thr_b", "true:thr_b>thr_c", "true:thr_c>thr_d", "true:thr_d>thr_c"]);
  stop();
  env.workers.setOwner(id, "thr_e");
  expect(moves.length).toBe(4);
  env.cleanup();
});
