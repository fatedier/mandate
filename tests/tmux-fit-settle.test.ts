import { expect, test } from "bun:test";
import { FitSettle } from "../src/server/runtime/runtimes/tmux-fit-settle.js";
import {
  INITIAL_FIT_SETTLE_FIRST_SAMPLE_MS, INITIAL_FIT_SETTLE_SAMPLE_MS
} from "../src/server/runtime/runtimes/tmux-runtime-constants.js";

// After a fit resizes a window, the first paint waits for the pane's screen
// to settle: full-screen programs redraw for the new size a moment later.

/** A capture as capturePaneRows takes it: a line per row. */
const screen = (rows: string[]) => `${rows.join("\n")}\n`;
const rows = (changes: Record<number, string> = {}) =>
  Array.from({ length: 12 }, (_, i) => changes[i] ?? `row ${i}`);
const SAMPLE_TIMES = Array.from(
  { length: 8 },
  (_, i) => INITIAL_FIT_SETTLE_FIRST_SAMPLE_MS + i * INITIAL_FIT_SETTLE_SAMPLE_MS
);

/** The sample times at which it reads settled. */
function settledAt(captures: Array<string | null>): number[] {
  const settle = new FitSettle();
  return captures.flatMap((capture, i) => (settle.sample(capture, SAMPLE_TIMES[i]!) ? [SAMPLE_TIMES[i]!] : []));
}

test("a screen with one row changing every sample (a spinner) has not settled before half a second, and has from then on", () => {
  const spinning = SAMPLE_TIMES.map((t) => screen(rows({ 4: `working ${t}` })));
  expect(settledAt(spinning.slice(0, 5))).toEqual([500]);
});


test("a screen whose row count changed between samples, still being resized, has not settled", () => {
  const growing = SAMPLE_TIMES.map((t, i) => screen(Array.from({ length: 10 + (i % 2) }, (_, r) => (r === 4 ? `spin ${t}` : `row ${r}`))));
  expect(settledAt(growing.slice(0, 7))).toEqual([]);
});
