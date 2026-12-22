import { expect, test } from "bun:test";
import { getMemoryDreamRun } from "../src/server/modules/memory/dream-runs.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

// The Memory page's run list: the newest runs (a running one by when it
// started, a finished one by when it finished), each with what it applied.

// One batch's actions share a millisecond: a run's page lists them in the
// order they were written, as the memory's own history does.
test("a run's actions that share a millisecond are listed in the order they were written", () => {
  const env = freshStoresEnv("md-dream-run-order-");
  const db = env.store.db;
  db.prepare("insert into memory_dream_runs (id, trigger, status, phase, project_id, started_at, finished_at) values ('run_1', 'test', 'succeeded', 'user', null, ?, ?)").run("2026-11-01T10:00:00.000Z", "2026-11-01T10:01:00.000Z");
  const act = db.prepare("insert into memory_dream_actions (id, run_id, action_type, status, memory_id, reason, created_at) values (?, 'run_1', ?, 'applied', 'mem_1', '', '2026-11-01T10:00:30.000Z')");
  // Ids by chance in the other order from how they were written.
  for (const [id, type] of [["act_z", "update"], ["act_m", "split"], ["act_a", "archive"]] as const) act.run(id, type);
  expect(getMemoryDreamRun(db, "run_1")!.actions.map((a) => a.id)).toEqual(["act_z", "act_m", "act_a"]);
});
