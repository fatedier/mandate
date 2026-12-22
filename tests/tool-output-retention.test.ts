import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { findStaleToolOutputs, removeToolOutputs } from "../src/server/platform/db/tool-output-retention.js";
import { toolOutputDir } from "../src/server/platform/fs/resources.js";
import { onCleanup } from "./helpers/cleanup.js";
import { freshStoresEnv, withTempDataDir } from "./helpers/fixtures.js";

/** A sweep as the hourly pass makes one: found, then removed. */
const sweepToolOutputs = (input: Parameters<typeof findStaleToolOutputs>[0]) => removeToolOutputs(input, findStaleToolOutputs(input));

// Tool output files (spooled large results, background commands' output):
// gone after a quiet week, a month at most, and with their thread.

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-10-19T12:00:00.000Z");

function scene() {
  const env = freshStoresEnv("md-tool-output-retention-");
  const data = withTempDataDir();
  onCleanup(() => { data.restore(); env.cleanup(); });
  /** A file in a thread's folder, last written `daysAgo` days ago. */
  const file = (threadId: string, name: string, daysAgo: number, owner: { kind: "global" } | { kind: "project"; projectId: string } = { kind: "global" }) => {
    const dir = toolOutputDir({ owner, threadId, dataDir: data.dataDir });
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, name);
    fs.writeFileSync(f, "output\n");
    const at = new Date(NOW.getTime() - daysAgo * DAY);
    fs.utimesSync(f, at, at);
    return f;
  };
  /** A thread whose last message was `daysAgo` days ago. */
  const thread = (daysAgo: number, id?: string) => {
    const t = env.agentStore.createManagerThread("t");
    const threadId = id ?? t.id;
    if (id) env.store.db.prepare("update agent_threads set id = ? where id = ?").run(id, t.id);
    const m = env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text: "hi" } });
    const at = new Date(NOW.getTime() - daysAgo * DAY).toISOString();
    env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(at, m.id);
    env.store.db.prepare("update agent_threads set updated_at = ? where id = ?").run(at, threadId);
    return threadId;
  };
  return { env, data, file, thread };
}

test("a thread quiet for 7 days loses its tool outputs; a file older than 30 days goes even in an active thread; a running command's file stays; a folder whose thread is gone goes", () => {
  const s = scene();
  const quiet = s.thread(8);
  const active = s.thread(0);
  const quietFile = s.file(quiet, "a.txt", 8);
  const oldActive = s.file(active, "old.txt", 31);
  const youngActive = s.file(active, "young.txt", 29);
  const running = s.file(active, "task_run.log", 40);
  const projectFile = s.file(quiet, "p.txt", 1, { kind: "project", projectId: "proj_1" });
  const orphan = s.file("thr_gone", "x.txt", 0);
  expect(sweepToolOutputs({ db: s.env.store.db, dataDir: s.data.dataDir, now: NOW, runningPaths: [running] })).toEqual({ deleted: 4 });
  expect([quietFile, oldActive, youngActive, running, projectFile, orphan].map((f) => fs.existsSync(f))).toEqual([false, false, true, true, false, false]);
  // An emptied folder goes with its files.
  expect(fs.existsSync(path.dirname(quietFile))).toBe(false);
  expect(fs.existsSync(path.dirname(orphan))).toBe(false);
});

// The walk may run beside the server (the hourly pass's worker): a file gone
// meanwhile is no failure, but one it cannot read is still said.
test("a file the walk cannot look at is logged, not passed over in silence", () => {
  const s = scene();
  const active = s.thread(0);
  const locked = s.file(active, "locked.txt", 1);
  const dir = path.dirname(locked);
  const errors = spyOn(console, "error").mockImplementation(() => {});
  fs.chmodSync(dir, 0o644);
  try {
    expect(findStaleToolOutputs({ db: s.env.store.db, dataDir: s.data.dataDir, now: NOW, runningPaths: [] }).files).toEqual([]);
    expect(errors.mock.calls.map((call) => String(call[0])).some((line) => line.includes("tool-output retention") && line.includes("locked.txt"))).toBe(true);
  } finally {
    fs.chmodSync(dir, 0o755);
    errors.mockRestore();
  }
});
