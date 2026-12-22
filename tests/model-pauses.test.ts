import { expect, test } from "bun:test";
import {
  ModelPauses
} from "../src/server/modules/llm/model-pauses.js";

// A model that keeps failing on its provider's side is paused for a while:
// three counted failures within fifteen minutes, with no success between them.
// When the pause ends, one attempt checks it; a failed check backs off
// 10m -> 30m -> 60m, an answered one ends it.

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

test("an aborted check frees the check", () => {
  const r = record();
  r.trip();
  r.clock.now = 10 * 60_000;
  const check4 = r.pauses.begin(P);
  expect(check4).not.toBe(null);
  r.pauses.end(P, check4, "aborted");
  expect(r.pauses.blockedUntil(P)).toBe(null);
  expect(r.pauses.begin(P)).not.toBe(null);
});

test("a check that fails in a way no rule names gives no verdict: the next attempt checks again", () => {
  const r = record();
  r.trip();
  r.clock.now = 10 * 60_000;
  const check = r.pauses.begin(P);
  expect(check).not.toBe(null);
  r.pauses.end(P, check, { error: new Error("Something odd happened.") });
  // Not back (a back model takes no check) and not paused again.
  expect(r.pauses.blockedUntil(P)).toBe(null);
  expect(r.pauses.begin(P)).not.toBe(null);
});

test("three counted failures within 15 minutes pause for 10m and failed checks back off 10m -> 30m -> 60m", () => {
  const r = record();
  r.fail(P, 0);
  r.fail(P, 7 * 60_000);
  expect(r.pauses.blockedUntil(P)).toBe(null);
  r.fail(P, 14 * 60_000);
  expect(r.pauses.blockedUntil(P)).toBe(24 * 60_000);

  // First failed check -> 30m pause.
  r.clock.now = 24 * 60_000;
  const check1 = r.pauses.begin(P);
  expect(check1).not.toBe(null);
  r.pauses.end(P, check1, { error: timeout() });
  expect(r.pauses.blockedUntil(P)).toBe(54 * 60_000);

  // Second failed check -> capped at 60m pause.
  r.clock.now = 54 * 60_000;
  const check2 = r.pauses.begin(P);
  expect(check2).not.toBe(null);
  r.pauses.end(P, check2, { error: timeout() });
  expect(r.pauses.blockedUntil(P)).toBe(114 * 60_000);

  const r2 = record();
  r2.fail(P, 0);
  r2.fail(P, 16 * 60_000);
  r2.fail(P, 20 * 60_000);
  expect(r2.pauses.blockedUntil(P)).toBe(null);
});
