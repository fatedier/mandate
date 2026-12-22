import { expect, test } from "bun:test";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { WorkerRecordStore, firstLineOf } from "../src/server/modules/plans/record-store.js";

// A worker's task record lives beside its plan: one per worker, rewritten in
// place by memory extraction, found by the words it holds (Chinese split into
// words as chat history is) and gone with its worker.

function clock(start = Date.UTC(2026, 9, 20, 8, 0, 0)) {
  let tick = 0;
  return () => new Date(start + 60_000 * tick++).toISOString();
}

function env(prefix: string) {
  const e = freshStoresEnv(prefix);
  const records = new WorkerRecordStore(e.store.db, clock());
  return { ...e, records };
}

function write(records: WorkerRecordStore, workerId: string, projectId: string, content: string) {
  return records.write({ workerId, projectId, content});
}

test("recent lists a project's newest records with the worker's name", () => {
  const { projects, workers, records } = env("md-records-recent-");
  const projectId = seedProject(projects);
  const otherProject = seedProject(projects, { name: "Q", tmuxSessionName: "md-q" });
  const a = seedWorker(workers, projectId, { name: "notes", tmuxWindowName: "notes" });
  const b = seedWorker(workers, projectId, { name: "upload", tmuxWindowName: "upload" });
  const c = seedWorker(workers, projectId, { name: "docs", tmuxWindowName: "docs" });
  const elsewhere = seedWorker(workers, otherProject, { name: "elsewhere", tmuxWindowName: "elsewhere" });
  write(records, a, projectId, "Draft the release notes\nmore");
  write(records, b, projectId, "Fix the flaky upload test");
  write(records, c, projectId, "Rewrite the setup guide");
  write(records, elsewhere, otherProject, "Not this project");
  workers.archive(a);
  expect(records.recent(projectId, { limit: 5 }).map((r) => [r.workerName, r.firstLine])).toEqual([
    ["docs", "Rewrite the setup guide"],
    ["upload", "Fix the flaky upload test"],
    ["notes", "Draft the release notes"]
  ]);
  expect(records.recent(projectId, { limit: 5, excludeWorkerId: b }).map((r) => r.workerName)).toEqual(["docs", "notes"]);
  expect(records.recent(projectId, { limit: 2 }).map((r) => r.workerName)).toEqual(["docs", "upload"]);
  const long = `${"x".repeat(300)}\nsecond line`;
  write(records, c, projectId, long);
  expect(records.recent(projectId, { limit: 1 })[0]!.firstLine).toBe(firstLineOf(long));
  expect(records.hasAny(projectId)).toBe(true);
  expect(records.hasAny(seedProject(projects, { name: "R", tmuxSessionName: "md-r" }))).toBe(false);
});

test("search applies since/until on updatedAt only when given", () => {
  const { projects, workers, records } = env("md-records-time-");
  const projectId = seedProject(projects);
  const old = seedWorker(workers, projectId, { name: "old", tmuxWindowName: "old" });
  const recent = seedWorker(workers, projectId, { name: "recent", tmuxWindowName: "recent" });
  const r1 = write(records, old, projectId, "deploy checklist").record;
  const r2 = write(records, recent, projectId, "deploy checklist").record;
  const names = (range: { since?: string | null; until?: string | null }) =>
    records.search({ query: "deploy", projectIds: [projectId], limit: 5, ...range }).map((h) => h.workerName).sort();
  expect(names({})).toEqual(["old", "recent"]);
  expect(names({ since: r2.updatedAt })).toEqual(["recent"]);
  expect(names({ until: r1.updatedAt })).toEqual(["old"]);
  expect(names({ since: null, until: null })).toEqual(["old", "recent"]);
});
