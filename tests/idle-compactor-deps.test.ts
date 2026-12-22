import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig, type Config } from "../src/server/config.js";
import { idleCompactorDeps } from "../src/server/runtime/idle-compactor-deps.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

// What the runtime hands the idle clock: the live config's switch and
// numbers, each model's typed cache lifetime by its connection and id, the
// thread's state, and its pending alarms.

function configWith(agent: Record<string, unknown>): Config {
  const dir = tempDir("md-idle-deps-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    agent,
    models: {
      default: { model: "gw/openai/gpt-6.1-sol" },
      providers: {
        gw: { type: "custom", apiKey: "test-key", baseURL: "https://gw.example.test/v1", models: [
          { id: "openai/gpt-6.1-sol", input: ["text"], cacheLifetimeMinutes: 45 },
          { id: "deepseek/deepseek-v4-flash", input: ["text"], cacheLifetimeMinutes: 0 },
          { id: "anthropic/claude-sonnet-5-5", input: ["text"], protocol: "messages" }
        ] }
      }
    }
  }));
  return loadConfig(dir);
}

const candidate = (providerName: string, model: string): WakeLlmCandidate =>
  ({ model: { provider: "mock", modelId: model } as never, meta: { providerName, model } });

function deps(config: { current: Config }, opts: {
  threads?: Record<string, { archivedAt: string | null; scope: string; scopeId: string | null }>;
  workers?: Record<string, { archivedAt: string | null }>;
  alarms?: Record<string, string[]>;
} = {}) {
  return idleCompactorDeps({
    config: () => config.current,
    agentStore: { getThreadById: (id: string) => (opts.threads?.[id] ?? null) as never },
    workersStore: { getById: (id: string) => (opts.workers?.[id] ?? null) as never },
    alarms: { list: (threadId: string) => (opts.alarms?.[threadId] ?? []).map((fireAt) => ({ fireAt })) as never },
    stepPromptFor: async () => { throw new Error("not used here"); },
    compact: () => "nothing"
  });
}

test("typedLifetime always defers to built-in model family defaults", () => {
  const d = deps({ current: configWith({}) });
  expect([
    d.typedLifetime(candidate("gw", "openai/gpt-6.1-sol")),
    d.typedLifetime(candidate("gw", "deepseek/deepseek-v4-flash")),
    d.typedLifetime(candidate("gw", "anthropic/claude-sonnet-5-5")),
    d.typedLifetime(candidate("other", "openai/gpt-6.1-sol"))
  ]).toEqual([undefined, undefined, undefined, undefined]);
});

test("an alarm due by the cache's expiry is found; a later one or none is not", () => {
  const d = deps({ current: configWith({}) }, { alarms: { thr_a: ["2026-10-29T10:50:00.000Z"], thr_b: ["2026-10-29T11:10:00.000Z"] } });
  const expiry = Date.parse("2026-10-29T11:00:00.000Z");
  expect([d.alarmDueBy("thr_a", expiry), d.alarmDueBy("thr_b", expiry), d.alarmDueBy("thr_c", expiry)]).toEqual([true, false, false]);
});

test("a manager thread is compactable; a gone or archived thread, or the thread of an archived worker, is not", () => {
  const d = deps({ current: configWith({}) }, {
    threads: {
      thr_m: { archivedAt: null, scope: "manager", scopeId: null },
      thr_old: { archivedAt: "2026-10-28T00:00:00.000Z", scope: "manager", scopeId: null },
      thr_w: { archivedAt: null, scope: "worker", scopeId: "wkr_live" },
      thr_r: { archivedAt: null, scope: "worker", scopeId: "wkr_done" }
    },
    workers: { wkr_live: { archivedAt: null }, wkr_done: { archivedAt: "2026-10-28T00:00:00.000Z" } }
  });
  expect(["thr_m", "thr_old", "thr_w", "thr_r", "thr_gone"].map((id) => d.threadCompactable(id))).toEqual([true, false, true, false, false]);
});
