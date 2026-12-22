import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { MandateStore } from "../src/server/app/store.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { tempDir } from "./helpers/temp.js";
const tempStore = () => freshStoresEnv("md-db-");

test("listWorkerWindowKeys: returns sessionName:windowName for every active worker in every active project", () => {
  const { store, projects, workers } = tempStore();
  const aId = seedProject(projects, { name: "A", workingDir: "/a", tmuxSessionName: "md-a" });
  const bId = seedProject(projects, { name: "B", workingDir: "/b", tmuxSessionName: "md-b" });
  seedWorker(workers, aId, { name: "f1", tmuxWindowName: "f1" });
  seedWorker(workers, aId, { name: "f2", tmuxWindowName: "f2" });
  seedWorker(workers, bId, { name: "f3", tmuxWindowName: "f3" });

  const keys = [...store.listWorkerWindowKeys()].sort();
  expect(keys).toEqual(["md-a:f1", "md-a:f2", "md-b:f3"]);
});

describe("opening a store while another connection holds the lock", () => {
  const HOLD_MS = 400;
  const HELPER = path.join(import.meta.dirname, "helpers", "hold-db-lock.ts");

  /** Resolves once the child has printed the line saying it holds the lock. */
  async function waitForLock(stdout: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let seen = "";
    while (!seen.includes("locked")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`lock helper exited without locking: ${seen}`);
      seen += decoder.decode(value, { stream: true });
    }
    reader.releaseLock();
  }

  test("opening a store waits out a lock another connection is holding", async () => {
    const dir = tempDir("md-open-contention-");
    const child = Bun.spawn([process.execPath, HELPER, path.join(dir, "mandate.db"), String(HOLD_MS)], {
      stdout: "pipe",
      stderr: "inherit"
    });

    try {
      await waitForLock(child.stdout);

      // `pragma journal_mode = wal` takes a brief exclusive lock. Set after it,
      // busy_timeout cannot cover it, and this call fails in about a millisecond
      // with "database is locked" — which is the e2e flake, in miniature.
      const started = Date.now();
      const store = new MandateStore(dir);
      const elapsed = Date.now() - started;
      store.db.close();

      // Having waited is the whole assertion: returning immediately would mean
      // the lock was never held, and the test would be proving nothing.
      expect(elapsed).toBeGreaterThan(HOLD_MS / 2);
    } finally {
      await child.exited;
    }
  });
});

describe("paging the LLM calls", () => {
  /**
   * Seeds one call at an exact timestamp. Sharing a `created_at` across rows is
   * the whole point here: `nowIso()` is whole-millisecond, so parallel agent
   * wakes can land several calls in one, and that is where a cursor that carries
   * only a timestamp loses rows.
   */
  function seed(db: import("bun:sqlite").Database, id: string, createdAt: string) {
    db.prepare(`
      insert into llm_calls
        (id, purpose, provider, status,
         started_at, finished_at, latency_ms, created_at, updated_at)
      values (?, 'agent_wake_step', 'openai-compatible', 'succeeded',
              ?, ?, 100, ?, ?)
    `).run(id, createdAt, createdAt, createdAt, createdAt);
  }

  test("a cursor without its id still pages, and is the reason the id is sent", () => {
    const env = freshStoresEnv("md-llm-page-legacy-");
    for (let i = 0; i < 3; i += 1) {
      seed(env.store.db, `call_tied_${i}`, "2026-08-04T00:00:01.000Z");
    }
    seed(env.store.db, "call_oldest", "2026-08-04T00:00:00.000Z");

    // `before` alone remains a legal cursor — the older behaviour — and this is
    // what it costs: asking past the tied group skips the two rows in it that
    // the first page did not return.
    const first = env.store.listLlmCallSummaries(1, {});
    const next = env.store.listLlmCallSummaries(10, { before: first[0]!.createdAt });
    expect(next.map((row: { id: string }) => row.id)).toEqual(["call_oldest"]);
  });
});
