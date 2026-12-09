import { expect, test } from "bun:test";
import {
  FIRST_PAUSE_MS,
  LONGEST_PAUSE_MS,
  ModelPauses,
  PAUSE_FAILURE_WINDOW_MS
} from "../src/server/modules/llm/model-pauses.js";

// A model that keeps failing on its provider's side is paused for a while:
// three counted failures within ten minutes, with no success between them.
// When the pause ends, one attempt checks it; a failed check doubles the
// pause up to thirty minutes, an answered one ends it.

const P = "x/p";
const timeout = () => new Error("The operation timed out.");

function record() {
  const clock = { now: 0 };
  const lines: string[] = [];
  const pauses = new ModelPauses({ now: () => clock.now, log: (line) => lines.push(line) });
  const fail = (ref = P, at?: number) => {
    if (at !== undefined) clock.now = at;
    pauses.end(ref, null, { error: timeout() });
  };
  const trip = (ref = P) => { fail(ref); fail(ref); fail(ref); };
  return { clock, lines, pauses, fail, trip };
}

test("the numbers are the agreed ones", () => {
  expect([FIRST_PAUSE_MS, LONGEST_PAUSE_MS, PAUSE_FAILURE_WINDOW_MS]).toEqual([300_000, 1_800_000, 600_000]);
});

test("three counted failures within ten minutes pause a model for five minutes", () => {
  const r = record();
  r.fail(P, 0);
  r.fail(P, 1000);
  expect(r.pauses.blockedUntil(P)).toBe(null);
  r.fail(P, 2000);
  expect(r.pauses.blockedUntil(P)).toBe(302_000);
  expect(r.pauses.pausedUntil(P)).toBe(302_000);
  // Another model is not touched.
  expect(r.pauses.blockedUntil("x/f")).toBe(null);
});

test("a success between failures starts the count again", () => {
  const r = record();
  r.fail();
  r.fail();
  r.pauses.end(P, null, "succeeded");
  r.fail();
  r.fail();
  expect(r.pauses.blockedUntil(P)).toBe(null);
});

test("failures more than ten minutes old drop out", () => {
  const r = record();
  r.fail(P, 0);
  r.fail(P, 1000);
  r.fail(P, 601_500);
  expect(r.pauses.blockedUntil(P)).toBe(null);
  r.fail(P, 602_000);
  expect(r.pauses.blockedUntil(P)).toBe(null);
  r.fail(P, 603_000);
  expect(r.pauses.blockedUntil(P)).toBe(903_000);
});

test("uncounted failures and stopped calls neither pause a model nor clear its count", () => {
  const r = record();
  for (let i = 0; i < 3; i++) r.pauses.end(P, null, { error: new Error("Bad Request") });
  for (let i = 0; i < 3; i++) r.pauses.end(P, null, "aborted");
  expect(r.pauses.blockedUntil(P)).toBe(null);
  r.fail();
  r.fail();
  r.pauses.end(P, null, { error: new Error("Bad Request") });
  r.pauses.end(P, null, "aborted");
  r.fail();
  expect(r.pauses.blockedUntil(P)).toBe(FIRST_PAUSE_MS);
});

test("when the pause ends one attempt checks the model; until it ends the model stays blocked", () => {
  const r = record();
  r.trip();
  r.clock.now = 299_999;
  expect(r.pauses.begin(P)).toBe(null);
  r.clock.now = 300_000;
  expect(r.pauses.begin(P)).not.toBe(null);
  expect(r.pauses.blockedUntil(P)).toBe(300_000);
  expect(r.pauses.pausedUntil(P)).toBe(null);
  expect(r.pauses.begin(P)).toBe(null);
});

test("a check that succeeds, or that the provider answers with an uncounted error, ends the pause; the next pause is five minutes again", () => {
  for (const answer of ["succeeded", { error: new Error("This model's maximum context length is 200000 tokens.") }] as const) {
    const r = record();
    r.trip();
    // A failed check first, so the length has grown.
    r.clock.now = 300_000;
    const check1 = r.pauses.begin(P);
    expect(check1).not.toBe(null);
    r.pauses.end(P, check1, { error: timeout() });
    expect(r.pauses.blockedUntil(P)).toBe(900_000);
    r.clock.now = 900_000;
    const check2 = r.pauses.begin(P);
    expect(check2).not.toBe(null);
    r.pauses.end(P, check2, answer);
    expect(r.pauses.blockedUntil(P)).toBe(null);
    r.trip();
    expect(r.pauses.blockedUntil(P)).toBe(900_000 + FIRST_PAUSE_MS);
  }
});

test("a failed check pauses again for ten, twenty, then thirty minutes", () => {
  const r = record();
  r.trip();
  const lengths: number[] = [];
  for (let i = 0; i < 4; i++) {
    r.clock.now = r.pauses.blockedUntil(P)!;
    const check3 = r.pauses.begin(P);
    expect(check3).not.toBe(null);
    r.pauses.end(P, check3, { error: timeout() });
    lengths.push(r.pauses.blockedUntil(P)! - r.clock.now);
  }
  expect(lengths).toEqual([600_000, 1_200_000, 1_800_000, 1_800_000]);
});

test("an aborted check frees the check", () => {
  const r = record();
  r.trip();
  r.clock.now = 300_000;
  const check4 = r.pauses.begin(P);
  expect(check4).not.toBe(null);
  r.pauses.end(P, check4, "aborted");
  expect(r.pauses.blockedUntil(P)).toBe(null);
  expect(r.pauses.begin(P)).not.toBe(null);
});

test("a check in flight when every pause was cleared ends as an ordinary attempt", () => {
  const r = record();
  r.trip();
  r.clock.now = 300_000;
  const stale = r.pauses.begin(P);
  expect(stale).not.toBe(null);
  r.pauses.clear();
  r.pauses.end(P, stale, { error: timeout() });
  expect(r.pauses.blockedUntil(P)).toBe(null);
  // It counted once: two more pause the model, for five minutes.
  r.fail();
  r.fail();
  expect(r.pauses.blockedUntil(P)).toBe(300_000 + FIRST_PAUSE_MS);
});

test("a check that began before a clear cannot end a later check", () => {
  const r = record();
  r.trip();
  r.clock.now = 300_000;
  const old = r.pauses.begin(P);
  expect(old).not.toBe(null);
  r.pauses.clear();
  r.trip();
  r.clock.now = 600_000;
  const current = r.pauses.begin(P);
  expect(current).not.toBe(null);
  // The old request answers late: the current check is still running.
  r.pauses.end(P, old, "succeeded");
  expect(r.pauses.blockedUntil(P)).toBe(600_000);
  r.pauses.end(P, current, { error: timeout() });
  expect(r.pauses.blockedUntil(P)).toBe(600_000 + 600_000);
});

test("a check that fails in a way no rule names gives no verdict: the next attempt checks again", () => {
  const r = record();
  r.trip();
  r.clock.now = 300_000;
  const check = r.pauses.begin(P);
  expect(check).not.toBe(null);
  r.pauses.end(P, check, { error: new Error("Something odd happened.") });
  // Not back (a back model takes no check) and not paused again.
  expect(r.pauses.blockedUntil(P)).toBe(null);
  expect(r.pauses.begin(P)).not.toBe(null);
});

test("Mandate's own worker lost during a check gives no verdict either", () => {
  const r = record();
  r.trip();
  r.clock.now = 300_000;
  r.pauses.end(P, r.pauses.begin(P), { error: new Error("the model worker was lost before the response finished") });
  expect(r.pauses.begin(P)).not.toBe(null);
});

test("a success on a paused model ends its pause", () => {
  const r = record();
  r.trip();
  r.clock.now = 1000;
  r.pauses.end(P, null, "succeeded");
  expect(r.pauses.blockedUntil(P)).toBe(null);
});

test("clear ends every pause", () => {
  const r = record();
  r.trip(P);
  r.trip("x/f");
  r.pauses.clear();
  expect([r.pauses.blockedUntil(P), r.pauses.blockedUntil("x/f")]).toEqual([null, null]);
});

test("each pause, check and return is logged", () => {
  const r = record();
  r.trip();
  r.clock.now = 300_000;
  r.pauses.end(P, r.pauses.begin(P), "succeeded");
  expect(r.lines).toEqual([
    "model paused: x/p for 5 min after 3 failures",
    "model check: x/p",
    "model back: x/p"
  ]);
});
