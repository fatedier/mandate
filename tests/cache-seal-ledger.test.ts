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

test("a model is active until it fails: short marks, seals allowed, no pauses", () => {
  const { ledger, seal } = ledgerAt();
  expect([ledger.shortMarks(C, M), ledger.sealAllowed(C, M), ledger.pauses()]).toEqual([true, true, []]);
  const ticket = seal();
  ledger.layer1(ticket, "pass");
  ledger.layer1(seal(), "neutral");
  ledger.layer2(ticket, "pass");
  ledger.layer2(seal(), "excused");
  expect([ledger.shortMarks(C, M), ledger.sealAllowed(C, M), ledger.pauses()]).toEqual([true, true, []]);
});

test("a layer-1 failure pauses at once: hour marks, no seal until the try is due 1 h later", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "short_write");
  expect(ledger.shortMarks(C, M)).toBe(false);
  clock.t = HOUR - 1;
  expect([ledger.sealAllowed(C, M), ledger.startSeal(C, M)]).toEqual([false, null]);
  clock.t = HOUR;
  expect(ledger.sealAllowed(C, M)).toBe(true);
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "short_write", nextTryAt: HOUR }]);
});

// Steps marked for an hour are already cached for an hour: a seal after one
// reads them whether or not the backend renews five-minute entries. Only a
// step marked for five minutes shows it, so the try lets them again on a
// 24 h → 7 d schedule.
test("a rewrote pause's due try lets the steps write for five minutes again; other pauses' tries keep hour marks", () => {
  const rewrote = ledgerAt();
  rewrote.ledger.layer1(rewrote.seal(), "rewrote");
  expect(rewrote.ledger.shortMarks(C, M)).toBe(false);
  rewrote.clock.t = DAY - 1;
  expect(rewrote.ledger.shortMarks(C, M)).toBe(false);
  rewrote.clock.t = DAY;
  expect([rewrote.ledger.shortMarks(C, M), rewrote.ledger.sealAllowed(C, M)]).toEqual([true, true]);
  // It rewrote again: paused with the next interval (7 d), hour marks till then.
  rewrote.ledger.layer1(rewrote.seal(), "rewrote");
  expect([rewrote.ledger.shortMarks(C, M), rewrote.ledger.pauses()[0]!.nextTryAt]).toEqual([false, DAY + WEEK]);

  const short = ledgerAt();
  short.ledger.layer1(short.seal(), "short_write");
  short.clock.t = HOUR;
  expect([short.ledger.shortMarks(C, M), short.ledger.sealAllowed(C, M)]).toEqual([false, true]);
});

test("a renewal still to show outlasts a later failure of another kind, and goes only with a try that resumes", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "rewrote");
  // The try's requests fail three times in a row: paused for errors now.
  clock.t = DAY;
  for (let i = 0; i < 3; i++) ledger.sendFailed(seal());
  expect(ledger.pauses()[0]!.failure).toBe("errors");
  expect(ledger.shortMarks(C, M)).toBe(false);
  // Its next try still lets the steps write for five minutes, and must show a renewal.
  clock.t = DAY + 4 * HOUR;
  const tryTicket = seal();
  expect([ledger.shortMarks(C, M), ledger.provesRenewal(tryTicket)]).toEqual([true, true]);
  ledger.layer1(tryTicket, "pass");
  ledger.layer2(tryTicket, "pass");
  expect(ledger.pauses()).toEqual([]);
  // Shown: a later pause of another kind tries with hour marks again.
  ledger.layer1(seal(), "short_write");
  clock.t += DAY;
  const next = seal();
  expect([ledger.shortMarks(C, M), ledger.provesRenewal(next)]).toEqual([false, false]);
});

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

test("an excused or unjudged try stays open, and its pass is not lent to the next seal", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "short_write");
  clock.t = HOUR;
  const first = seal();
  ledger.layer1(first, "pass");
  ledger.layer2(first, "excused");
  expect([ledger.sealAllowed(C, M), ledger.shortMarks(C, M)]).toEqual([true, false]);
  clock.t = HOUR + 10 * HOUR;
  const second = seal();
  ledger.layer1(second, "neutral");
  ledger.layer2(second, "pass");
  expect([ledger.sealAllowed(C, M), ledger.shortMarks(C, M)]).toEqual([true, false]);
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "short_write", nextTryAt: HOUR }]);
});

test("a seal started while active cannot resume a pause that came after it", () => {
  const { ledger, seal } = ledgerAt();
  const early = seal();
  ledger.layer1(seal(), "short_write");
  ledger.layer1(early, "pass");
  ledger.layer2(early, "pass");
  expect(ledger.shortMarks(C, M)).toBe(false);
  expect(ledger.pauses()).toHaveLength(1);
});

test("a try of an earlier pause cannot end a later one", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "short_write");
  clock.t = HOUR;
  const oldTry = seal();
  ledger.layer1(oldTry, "pass");
  ledger.layer1(seal(), "short_write");
  ledger.layer2(oldTry, "pass");
  expect([ledger.shortMarks(C, M), ledger.sealAllowed(C, M)]).toEqual([false, false]);
  expect(ledger.pauses()[0]!.nextTryAt).toBe(HOUR + 4 * HOUR);
});

test("each failure moves the interval along: 1 h, 4 h, 24 h, then daily", () => {
  const { clock, ledger, seal } = ledgerAt();
  const offsets: number[] = [];
  for (let i = 0; i < 4; i++) {
    const at = clock.t;
    ledger.layer1(seal(), "short_write");
    const next = ledger.pauses()[0]!.nextTryAt;
    offsets.push(next - at);
    clock.t = next;
  }
  expect(offsets).toEqual([3_600_000, 14_400_000, 86_400_000, 86_400_000]);
});

test("the count resets after 24 h active without a failure", () => {
  for (const [after, interval] of [[DAY, HOUR], [DAY - 1, 4 * HOUR]] as const) {
    const { clock, ledger, seal } = ledgerAt();
    ledger.layer1(seal(), "short_write");
    clock.t = HOUR;
    const attempt = seal();
    ledger.layer1(attempt, "pass");
    ledger.layer2(attempt, "pass");
    clock.t = HOUR + after;
    ledger.layer1(seal(), "short_write");
    expect(ledger.pauses()[0]!.nextTryAt - clock.t).toBe(interval);
  }
});

test("three failed seal requests in a row pause with errors; a success in between resets the streak", () => {
  const { ledger, seal } = ledgerAt();
  ledger.sendFailed(seal());
  ledger.sendFailed(seal());
  ledger.sendSucceeded(seal());
  ledger.sendFailed(seal());
  ledger.sendFailed(seal());
  expect(ledger.pauses()).toEqual([]);
  ledger.sendFailed(seal());
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "errors", nextTryAt: HOUR }]);
});

test("a try whose request fails again is the next failure: the interval moves on", () => {
  const { clock, ledger, seal } = ledgerAt();
  for (let i = 0; i < 3; i++) ledger.sendFailed(seal());
  clock.t = HOUR;
  ledger.sendFailed(seal());
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "errors", nextTryAt: HOUR + 4 * HOUR }]);
  expect(ledger.sealAllowed(C, M)).toBe(false);
});

test("a layer-2 failure pauses with its own reason", () => {
  for (const reason of ["prefix_changed", "not_read"] as const) {
    const { ledger, seal } = ledgerAt();
    ledger.layer2(seal(), reason);
    expect(ledger.pauses().map((p) => p.failure)).toEqual([reason]);
    expect(ledger.shortMarks(C, M)).toBe(false);
  }
});

test("an output failure keeps its token count for the note", () => {
  const { ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "output", 120);
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "output", nextTryAt: HOUR, outputTokens: 120 }]);
});

test("models are kept apart by connection and model", () => {
  const { ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "short_write");
  expect([ledger.shortMarks(C, M), ledger.shortMarks("kilo", M), ledger.shortMarks(C, "anthropic/claude-opus-5-5")]).toEqual([false, true, true]);
  expect(ledger.pauses()).toHaveLength(1);
});

// One incident is one failure: seals already out when the model paused (the
// other quiet threads' seals of that moment) find the same fault, and a try
// of a pause the model has left is out of date too.
test("seals that were out when the model paused do not count again: the try is still 1 h away", () => {
  const { clock, ledger, seal } = ledgerAt();
  const out = [seal(), seal(), seal()];
  for (const ticket of out) ledger.layer1(ticket, "short_write");
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "short_write", nextTryAt: HOUR }]);
  ledger.layer2(out[0]!, "not_read");
  for (const ticket of out) ledger.sendFailed(ticket);
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "short_write", nextTryAt: HOUR }]);
  clock.t = HOUR;
  // Their failed requests are not in the count either: a try's one failed
  // request is the first of three, not the fourth.
  ledger.sendFailed(seal());
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "short_write", nextTryAt: HOUR }]);
  ledger.layer1(seal(), "short_write");
  expect(ledger.pauses()).toEqual([{ connection: C, model: M, failure: "short_write", nextTryAt: HOUR + 4 * HOUR }]);
});

test("a try of the pause that fails after another try resumed the model does not pause it again", () => {
  const { clock, ledger, seal } = ledgerAt();
  ledger.layer1(seal(), "short_write");
  clock.t = HOUR;
  const [first, second] = [seal(), seal()];
  ledger.layer1(first, "pass");
  ledger.layer1(second, "pass");
  ledger.layer2(first, "pass");
  expect(ledger.shortMarks(C, M)).toBe(true);
  ledger.layer2(second, "not_read");
  expect([ledger.shortMarks(C, M), ledger.pauses()]).toEqual([true, []]);
});

test("rewrote backoff steps along 24 h, 7 d, then weekly", () => {
  const { clock, ledger, seal } = ledgerAt();
  const offsets: number[] = [];
  for (let i = 0; i < 3; i++) {
    const at = clock.t;
    ledger.layer1(seal(), "rewrote");
    const next = ledger.pauses()[0]!.nextTryAt;
    offsets.push(next - at);
    clock.t = next;
  }
  expect(offsets).toEqual([DAY, WEEK, WEEK]);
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
