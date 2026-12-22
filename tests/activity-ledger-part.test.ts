import { expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { readParts } from "../src/server/modules/activity/activity-parts.js";
import { finishLedger, type LedgerPart } from "../src/server/modules/activity/ledger-part.js";
import { buildActivityLedger, readDreamRuns, readPreviousSpend } from "../src/server/modules/activity/ledger-summary.js";
import { activityRange, END_OF_TIME, type ActivityRange } from "../src/server/modules/activity/local-days.js";
import { createPriceCatalog } from "../src/server/modules/pricing/catalog.js";
import { BASE, CLAUDE, freshLedgerDb, HOUR, ledgerDeps, seedCall } from "./helpers/ledger-seed.js";

// The Overview's ledger is worked out in parts that merge: a window cut
// anywhere, each piece read and judged on its own, gives the ledger the
// whole window gives.

const deps = ledgerDeps;
const iso = (ms: number) => new Date(ms).toISOString();
const now = Date.now();

/** The window read piece by piece, cut at `cuts`: each piece's calls go to
 *  the part of their day, the pieces oldest first. */
function partsCutAt(db: Database, range: ActivityRange, cuts: number[]): Array<{ day: string; ledger: LedgerPart }> {
  const end = range.until ?? END_OF_TIME;
  const inside = cuts.filter((cut) => iso(cut) < end);
  // A piece holds the calls from its cut on: created after the millisecond before it.
  const starts = [range.since, ...inside.map((cut) => iso(cut - 1))];
  const ends = [...inside.map((cut) => iso(cut)), end];
  return starts.flatMap((since, i) =>
    [...readParts(db, { since, until: ends[i]! }, deps, (createdAt) => range.clock.dayOf(createdAt))].map(([day, part]) => ({ day, ledger: part.ledger })));
}

const merged = (db: Database, range: ActivityRange, cuts: number[]) => JSON.stringify(finishLedger(partsCutAt(db, range, cuts), {
  dreamRuns: readDreamRuns(db, range.since, range.until ?? END_OF_TIME),
  previous: readPreviousSpend(db, range.previousSince, range.previousUntil)
}));

// The write/read ratio is the Claude model with the most spend; of two with
// the same spend, the one whose call came first, whichever part it is in.
test("of two Claude models with equal spend the first seen names the ratio, across a cut", () => {
  for (const first of [CLAUDE, "anthropic/claude-unlisted-test"]) {
    const { db } = freshLedgerDb();
    const second = first === CLAUDE ? "anthropic/claude-unlisted-test" : CLAUDE;
    seedCall(db, { id: "a", t: 0, model: first, micros: 300_000, write: 100_000 });
    seedCall(db, { id: "b", scopeId: "t-global", t: 2 * HOUR, model: second, micros: 300_000, write: 100_000 });
    const range = activityRange({ days: 7, now, zone: "Asia/Singapore", day: null });
    const whole = buildActivityLedger(db, 7, deps, now, range);
    // The listed model has rates (write 5, read 0.2); the unlisted one none.
    expect(whole.claudeWriteReadRatio, first).toBe(first === CLAUDE ? 25 : null);
    expect(merged(db, range, [BASE + HOUR])).toBe(JSON.stringify(whole));
  }
});

// A model's rates are those of its first call that has rates: a later call
// above the long-context tier is billed at others.
test("a Claude model's ratio is read from its first call's rates, across a cut", () => {
  const tiered = createPriceCatalog({
    litellm: {
      date: "2026-01-02",
      entries: Object.assign(Object.create(null), {
        "claude-tier-test": { provider: "anthropic", rates: { base: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, tiers: [{ above: 200_000, rates: { input: 8, output: 30, cacheRead: 0.5 } }] } }
      })
    },
    modelsDev: null
  });
  const tierDeps = { catalog: tiered, providers: {} };
  const ref = JSON.stringify({ origin: "litellm", providerId: "anthropic", providerName: "anthropic", modelId: "claude-tier-test", dataDate: "2026-01-02" });
  for (const [firstInput, ratio] of [[100_000, 25], [300_000, 10]] as const) {
    const { db } = freshLedgerDb();
    seedCall(db, { id: "a", t: 0, model: "anthropic/claude-tier-test", ref, input: firstInput, micros: 300_000 });
    seedCall(db, { id: "b", scopeId: "t-global", t: 2 * HOUR, model: "anthropic/claude-tier-test", ref, input: firstInput === 100_000 ? 300_000 : 100_000, micros: 300_000 });
    const range = activityRange({ days: 7, now, zone: "Asia/Singapore", day: null });
    const whole = buildActivityLedger(db, 7, tierDeps, now, range);
    expect(whole.claudeWriteReadRatio, `first call of ${firstInput} tokens`).toBe(ratio);
    const cut = [...readParts(db, { since: range.since, until: iso(BASE + HOUR) }, tierDeps, (at) => range.clock.dayOf(at)), ...readParts(db, { since: iso(BASE + HOUR - 1), until: END_OF_TIME }, tierDeps, (at) => range.clock.dayOf(at))];
    const extra = { dreamRuns: 0, previous: readPreviousSpend(db, range.previousSince, range.previousUntil) };
    expect(JSON.stringify(finishLedger(cut.map(([day, part]) => ({ day, ledger: part.ledger })), extra))).toBe(JSON.stringify(whole));
  }
});
