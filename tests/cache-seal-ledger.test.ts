import { expect, test } from "bun:test";
import { CacheSealLedger } from "../src/server/modules/agent/cache-seal/seal-ledger.js";
import { SqliteSealLedgerStore } from "../src/server/modules/agent/cache-seal/seal-ledger-store.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { testStore } from "./helpers/test-store.js";

// Each model's cache-seal state: active until a seal fails; paused, it keeps
// hour-long marks and lets one seal through as a try on a 1 h → 4 h → 24 h →
// daily schedule (or 24 h → 7 d → weekly for `rewrote`); a try that passes
// both layers resumes it. What a seal finds is told with the ticket it started
// with, so it counts for that seal alone.

const C = "provider-1";
const M = "anthropic/claude-sonnet-5-5";
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const WEEK = 7 * DAY;

function ledgerAt(start = 0) {
  const clock = { t: start };
  const ledger = new CacheSealLedger(() => clock.t);
  /** A seal of the model starting now (it must be allowed). */
  const seal = () => {
    const ticket = ledger.startSeal(C, M);
    if (!ticket) throw new Error("no seal allowed now");
    return ticket;
  };
  return { clock, ledger, seal };
}

test("a try passes only when layer 1 then layer 2 pass; marks stay hour-long until then", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "short_write");
  clock.t = HOUR;
  const attempt = seal();
  ledger.layer1(attempt, "pass");
  expect([ledger.shortMarks(C, M), ledger.sealAllowed(C, M)]).toEqual([false, true]);
  ledger.layer2(attempt, "pass");
  expect([ledger.shortMarks(C, M), ledger.sealAllowed(C, M), ledger.pauses()]).toEqual([true, true, []]);
});

test("a rewrote try isolates five-minute marks and sealing to a single probe thread until layer 2 passes", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "rewrote");
  clock.t = DAY;

  // Querying without claiming never takes the probe slot.
  expect(ledger.shortMarks(C, M, "thr_b", { claim: false })).toBe(false);
  expect(ledger.sealAllowed(C, M, "thr_b")).toBe(false);

  // First real wake step claims the single probe slot; other threads stay on 1 h.
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);
  expect(ledger.shortMarks(C, M, "thr_a", { claim: false })).toBe(true);
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(false);
  expect(ledger.sealAllowed(C, M, "thr_a")).toBe(true);
  expect(ledger.sealAllowed(C, M, "thr_b")).toBe(false);
  expect(ledger.startSeal(C, M, "thr_b")).toBeNull();

  // After layer 1 passes, the probe stays held for up to 65 m while waiting for layer 2.
  const ticket = ledger.startSeal(C, M, "thr_a")!;
  ledger.layer1(ticket, "pass");
  clock.t += 30 * MIN;
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(false);
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);

  // Layer 2 passes: every thread resumes five-minute marks and sealing.
  ledger.layer2(ticket, "pass");
  expect([ledger.pauses(), ledger.shortMarks(C, M, "thr_b", { claim: true }), ledger.sealAllowed(C, M, "thr_b")]).toEqual([[], true, true]);
});

test("a rewrote probe lease is released on unproven, neutral, excused, non-pausing errors, manual release, and lease expiry", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "rewrote");
  clock.t = DAY;

  // Unproven releases the probe immediately so another thread can try.
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);
  const t1 = ledger.startSeal(C, M, "thr_a")!;
  ledger.layer1(t1, "unproven");
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(true);

  // Excused layer 2 releases the probe too.
  const t2 = ledger.startSeal(C, M, "thr_b")!;
  ledger.layer1(t2, "pass");
  ledger.layer2(t2, "excused");
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);

  // A non-pausing send failure releases the probe.
  const t3 = ledger.startSeal(C, M, "thr_a")!;
  ledger.sendFailed(t3);
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(true);

  // Manual release frees the slot immediately.
  ledger.releaseProbeForThread("thr_b");
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);

  // Step lease expires after 10 m if abandoned.
  clock.t += 10 * MIN - 1;
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(false);
  clock.t += 1;
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(true);

  // Layer-2 lease expires after 65 m if the probe thread stays idle.
  const t4 = ledger.startSeal(C, M, "thr_b")!;
  ledger.layer1(t4, "pass");
  clock.t += 65 * MIN - 1;
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(false);
  clock.t += 1;
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);

  // A stale ticket from an earlier spell cannot clear a newer spell's probe.
  const t5 = ledger.startSeal(C, M, "thr_a")!;
  ledger.layer1(t5, "rewrote");
  clock.t += WEEK;
  expect(ledger.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);
  ledger.layer1(t5, "unproven");
  expect(ledger.shortMarks(C, M, "thr_b", { claim: true })).toBe(false);
});

test("SqliteSealLedgerStore persists pauses, failures, renewalToShow, and error streaks across restarts", () => {
  const store = testStore(tempDir("md-seal-ledger-"));
  onCleanup(() => store.db.close());
  const clock = { t: 1_000_000 };

  const ledger1 = new CacheSealLedger(() => clock.t, new SqliteSealLedgerStore(store.db));
  ledger1.layer1(ledger1.startSeal(C, M)!, "rewrote");
  expect(ledger1.pauses()).toEqual([{ connection: C, model: M, failure: "rewrote", nextTryAt: 1_000_000 + DAY }]);

  // Simulate a restart before the 24 h try is due: pause and renewalToShow survive.
  const ledger2 = new CacheSealLedger(() => clock.t, new SqliteSealLedgerStore(store.db));
  expect(ledger2.pauses()).toEqual([{ connection: C, model: M, failure: "rewrote", nextTryAt: 1_000_000 + DAY }]);
  expect(ledger2.shortMarks(C, M, "thr_a", { claim: true })).toBe(false);

  // At 24 h, a second rewrote advances backoff to 7 d (failures=2 persisted).
  clock.t = 1_000_000 + DAY;
  expect(ledger2.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);
  ledger2.layer1(ledger2.startSeal(C, M, "thr_a")!, "rewrote");
  expect(ledger2.pauses()).toEqual([{ connection: C, model: M, failure: "rewrote", nextTryAt: 1_000_000 + DAY + WEEK }]);

  // Restart again at 24 h + 7 d: probe passes both layers, resuming and persisting clean active state.
  clock.t = 1_000_000 + DAY + WEEK;
  const ledger3 = new CacheSealLedger(() => clock.t, new SqliteSealLedgerStore(store.db));
  expect(ledger3.shortMarks(C, M, "thr_a", { claim: true })).toBe(true);
  const tryTicket = ledger3.startSeal(C, M, "thr_a")!;
  expect(ledger3.provesRenewal(tryTicket)).toBe(true);
  ledger3.layer1(tryTicket, "pass");
  ledger3.layer2(tryTicket, "pass");
  expect(ledger3.pauses()).toEqual([]);

  // After 24 h active cleanly, failures reset to 0 and the DB row is removed.
  clock.t += DAY;
  expect(ledger3.shortMarks(C, M)).toBe(true);
  const count = store.db.prepare("select count(*) as n from agent_cache_seal_state").get() as { n: number };
  expect(count.n).toBe(0);

  // Error streaks also persist across restarts and clear on sendSucceeded.
  ledger3.sendFailed(ledger3.startSeal(C, "anthropic/claude-opus-5-5")!);
  ledger3.sendFailed(ledger3.startSeal(C, "anthropic/claude-opus-5-5")!);
  const ledger3b = new CacheSealLedger(() => clock.t, new SqliteSealLedgerStore(store.db));
  ledger3b.sendFailed(ledger3b.startSeal(C, "anthropic/claude-opus-5-5")!);
  expect(ledger3b.pauses().map((p) => [p.model, p.failure])).toEqual([["anthropic/claude-opus-5-5", "errors"]]);

  // Corrupt rows with unknown failure names are ignored safely on load.
  store.db.prepare(`
    insert into agent_cache_seal_state
      (connection, model, failures, active_since, error_streak, pause_failure, next_try_at, output_tokens, renewal_to_show, updated_at)
    values (?, ?, 1, 0, 0, 'bogus_reason', 999999999, null, 0, 0)
  `).run(C, "anthropic/claude-corrupt");
  const ledger4 = new CacheSealLedger(() => clock.t, new SqliteSealLedgerStore(store.db));
  expect(ledger4.pauses().map((p) => p.model)).toEqual(["anthropic/claude-opus-5-5"]);
});
