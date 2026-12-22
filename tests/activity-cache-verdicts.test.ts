import { expect, test } from "bun:test";
import {
  extraMicros, judgeStep, type CacheVerdict, type StepCall
} from "../src/server/modules/activity/cache-verdicts.js";
import { loadWindowVerdicts } from "../src/server/modules/activity/window-verdicts.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const t = (ms: number) => new Date(T0 + ms).toISOString();
const MIN = 60_000;

let n = 0;
function step(o: Partial<StepCall> & { input?: number; cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number; cacheWrite5m?: number | null; at?: number; took?: number } = {}): StepCall {
  const at = o.at ?? 0;
  const model = o.model === undefined ? "anthropic/claude-opus-x" : o.model;
  return {
    id: o.id ?? `c${++n}`,
    purpose: o.purpose ?? "agent_wake_step",
    model,
    // Mandate marks a cache on its Anthropic-protocol calls; a fixture's
    // Claude goes that way unless it says otherwise.
    apiType: o.apiType ?? (model?.includes("claude") ? "anthropic" : "openai-compatible"),
    connection: o.connection ?? "gw",
    status: o.status ?? "succeeded",
    inputTokens: o.input ?? 100_000,
    cacheReadTokens: o.cacheRead ?? 0,
    cacheWriteTokens: o.cacheWrite ?? 0,
    cacheWrite1hTokens: o.cacheWrite1h ?? 0,
    cacheWrite5mTokens: o.cacheWrite5m === undefined ? null : o.cacheWrite5m,
    startedAt: o.startedAt ?? t(at),
    finishedAt: o.finishedAt === undefined ? t(at + (o.took ?? 10_000)) : o.finishedAt,
    createdAt: o.createdAt ?? t(at),
    ...(o.requestedCacheTtl !== undefined ? { requestedCacheTtl: o.requestedCacheTtl } : {})
  };
}

function verdict(o: Partial<CacheVerdict>): CacheVerdict {
  return { kind: "expired", idleMs: 0, sinceStartMs: 0, shortfallTokens: 0, writtenTokens: 0, written1hTokens: 0, lifetimeMs: 300_000, requestedLifetimeMs: 3_600_000, writtenLifetimeMs: null, rebuildCause: null, previousModel: null, ...o };
}

test("extra at the call's rates, missing cache rates falling back to input", () => {
  expect(extraMicros(verdict({ shortfallTokens: 80_000, writtenTokens: 80_000 }), { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 })).toBe(384_000);
  expect(extraMicros(verdict({ shortfallTokens: 10_000, writtenTokens: 0 }), { input: 2, output: 10, cacheRead: 0.1 })).toBe(19_000);
  expect(extraMicros(verdict({ shortfallTokens: 10_000, writtenTokens: 4_000 }), { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 })).toBe(21_000);
  expect(extraMicros(verdict({ shortfallTokens: 10_000, writtenTokens: 0 }), { input: 2, output: 10 })).toBe(0);
  // A write priced below a read (a list's oddity) is no negative extra.
  expect(extraMicros(verdict({ shortfallTokens: 10_000, writtenTokens: 10_000 }), { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 })).toBe(0);
});

// The cache a step found expired was written by the call before it: what
// that call asked for is what Mandate asked for (a sealed step asks for five
// minutes on purpose, which is not the provider shortening it).
test("a step's requested lifetime is what the call before it asked for", () => {
  const late = (prev: StepCall) => judgeStep(prev, step({ at: 20 * MIN, cacheRead: 0, cacheWrite: 100_000 }));
  expect(late(step({ at: 0, cacheWrite5m: 100_000, requestedCacheTtl: "5m" }))).toMatchObject({ kind: "expired", requestedLifetimeMs: 300_000 });
  expect(late(step({ at: 0, cacheWrite5m: 100_000 }))).toMatchObject({ kind: "expired", requestedLifetimeMs: 3_600_000 });
});

test("seals are anchors in the verdicts read from the database, with each call's requested lifetime", () => {
  const env = freshStoresEnv("md-verdict-seal-");
  const insert = env.store.db.prepare(`
    insert into llm_calls (id, purpose, scope_type, scope_id, model, provider, provider_name, status, input_tokens, cache_read_tokens, cache_write_tokens, cache_write_1h_tokens, cache_write_5m_tokens, metadata_json, started_at, finished_at, created_at, updated_at)
    values (?, ?, 'agent_thread', 'thr_s', 'anthropic/claude-sonnet-x', 'anthropic', 'gw', 'succeeded', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insert.run("step_a", "agent_wake_step", 20_000, 0, 20_000, 0, 20_000, JSON.stringify({ cacheTtl: "5m" }), t(0), t(10_000), t(0), t(0));
  insert.run("seal_a", "agent_cache_seal", 20_053, 20_000, 53, 53, 0, JSON.stringify({ cacheTtl: "1h" }), t(270_000), t(272_000), t(270_000), t(270_000));
  insert.run("step_b", "agent_wake_step", 20_100, 0, 20_100, 0, 20_100, JSON.stringify({ cacheTtl: "5m" }), t(670_000), t(680_000), t(670_000), t(670_000));
  const verdicts = loadWindowVerdicts(env.store.db, t(-MIN));
  // Judged against the seal (an hour): a miss inside its lifetime, not an expiry of step_a's five minutes.
  expect(verdicts.get("step_b")).toMatchObject({ kind: "miss", lifetimeMs: 3_600_000, requestedLifetimeMs: 3_600_000 });
  expect(verdicts.has("seal_a")).toBe(false);
  // A window that starts after the seal judges its first step against it too.
  expect(loadWindowVerdicts(env.store.db, t(300_000)).get("step_b")).toMatchObject({ kind: "miss", lifetimeMs: 3_600_000 });
});
