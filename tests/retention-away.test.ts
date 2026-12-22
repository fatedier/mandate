import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resourceDir, segment } from "../src/server/platform/fs/resources.js";
import { runRetentionAway, type RetentionRequest } from "../src/server/platform/db/retention-away.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { allMessages } from "./helpers/thread-messages.js";

// The hourly retention pass scanned the whole chat table on the server's one
// thread, for seconds every hour on a long-used database, while every request,
// terminal and agent waited. Its work is found on a thread of its own now,
// reading only; the server's connection does it, a few hundred rows.

const RETENTION = { chatRetentionDays: 90, chatMaxTableBytes: 512 * 1024 * 1024, chatToolResultHeadChars: 2000 };

function seeded() {
  const env = freshStoresEnv("md-retention-away-");
  const thread = env.agentStore.createManagerThread("Release");
  const say = (text: string, initial: boolean) => env.agentStore.appendMessage({
    threadId: thread.id, role: "user", source: "runtime-context",
    content: { type: "text", text, ...(initial ? { metadata: { runtimeContextKind: "initial" } } : {}) }
  });
  say("[initial_context] 1", true);
  say("update 1", false);
  say("[initial_context] 2", true);
  say("update 2", false);
  // Tool output: one folder no thread owns any more (it goes), one file a
  // running command still writes (it stays).
  const outputs = resourceDir({ kind: "global" }, "tool-output", env.dir);
  fs.mkdirSync(path.join(outputs, "gone-thread"), { recursive: true });
  const orphan = path.join(outputs, "gone-thread", "old.txt");
  const running = path.join(outputs, "gone-thread", "running.txt");
  fs.writeFileSync(orphan, "x");
  fs.writeFileSync(running, "y");
  const request = (over: Partial<RetentionRequest> = {}): RetentionRequest => ({
    dbPath: env.store.db.filename, nowMs: Date.now(), retention: RETENTION, ceiling: null,
    dataDir: env.dir, runningPaths: [running], ...over
  });
  const texts = () => allMessages(env.agentStore, thread.id).map((m) => (m.content as { text: string }).text);
  const sweep = { db: env.store.db, dataDir: env.dir, now: new Date(), runningPaths: [running] };
  return { env, request, orphan, running, texts, sweep, outputs };
}

// A second writer would fail a transaction of the server's that read before
// the write landed (SQLITE_BUSY_SNAPSHOT: no wait can save it).
test("a transaction of the server's that read before the pass and writes after it still commits", async () => {
  const s = seeded();
  const db = s.env.store.db;
  db.exec("begin");
  db.prepare("select count(*) from agent_messages").get();
  await runRetentionAway(s.request()).done;
  db.prepare("update agent_threads set title = 'Renamed' where 1").run();
  db.exec("commit");
  expect(s.env.agentStore.listOpenManagerThreads().map((t) => t.title)).toEqual(["Renamed"]);
});

test("a pass stopped at shutdown ends its thread and says so", async () => {
  const s = seeded();
  const run = runRetentionAway(s.request());
  run.stop();
  await expect(run.done).rejects.toThrow("stopped");
});

// The worker logs at this thread's level: a pass that cannot read a file in
// a thread's folder says so at "error", and nothing at "silent".
test.skipIf(process.getuid?.() === 0)("the retention worker logs at this thread's level", async () => {
  const env = freshStoresEnv("md-retention-log-");
  const thread = env.agentStore.createManagerThread("Release");
  const dir = path.join(resourceDir({ kind: "global" }, "tool-output", env.dir), segment(thread.id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "out.txt"), "x");
  // Listed but not searchable: each file's stat fails with EACCES.
  fs.chmodSync(dir, 0o644);
  try {
    const run = async (level: string) => {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "helpers", "retention-log-probe.ts"), env.store.db.filename, env.dir, level], { stdout: "pipe", stderr: "pipe" });
      const limit = setTimeout(() => child.kill(), 15_000);
      try {
        const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
        return { status, said: stderr.includes("[mandate] tool-output retention:") };
      } finally {
        clearTimeout(limit);
      }
    };
    expect(await run("error")).toEqual({ status: 0, said: true });
    expect(await run("silent")).toEqual({ status: 0, said: false });
  } finally {
    fs.chmodSync(dir, 0o755);
  }
}, 30_000);
