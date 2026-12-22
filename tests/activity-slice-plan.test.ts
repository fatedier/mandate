import { expect, test } from "bun:test";
import { planSlices, type PlannedRead } from "../src/server/modules/activity/slice-plan.js";

// Which kept slices an answer may use, and what it reads from the calls
// instead: the window's two ends, and every slice that is missing or that a
// change at or before it has made out of date.

const at = (hour: number, ms = 0) => new Date(Date.UTC(2026, 2, 4, hour) + ms).toISOString();
const slice = (hour: number) => at(hour).slice(0, 13);
const INPUTS = "inputs-a";
const kept = (hours: number[], builtSeq = 10, inputs = INPUTS) => hours.map((hour) => ({ start: slice(hour), builtSeq, inputs }));

function plan(over: Partial<Parameters<typeof planSlices>[0]>): PlannedRead {
  return planSlices({
    since: at(2, 20 * 60_000), until: null, now: Date.UTC(2026, 2, 4, 7, 30),
    kept: kept([3, 4, 5, 6]), changes: [], state: { seq: 10, floor: 0 }, inputs: INPUTS,
    ...over
  });
}

test("a change before the window reaches every slice of it", () => {
  expect(plan({ changes: [{ start: slice(1), seq: 11 }], state: { seq: 11, floor: 0 } }).use).toEqual([]);
  expect(plan({ changes: [{ start: slice(1), seq: 10 }] }).use).toEqual([slice(3), slice(4), slice(5), slice(6)]);
  // The slice the window is cut in is before its whole slices too.
  expect(plan({ changes: [{ start: slice(2), seq: 11 }], state: { seq: 11, floor: 0 } }).use).toEqual([]);
});

// A picked today ends at the next midnight, ahead of now.
test("a window that ends ahead of now keeps the rule: the hour under way and the hours ahead are read, never whole", () => {
  const now = Date.UTC(2026, 2, 4, 7, 30);
  const today = plan({ since: at(3, -1), until: at(10), kept: kept([3, 4, 5, 6, 7, 8]), now });
  expect(today).toEqual({ use: [slice(3), slice(4), slice(5), slice(6)], build: [{ since: at(7, -1), until: at(10), whole: [] }] });
  // With nothing kept the hours before the one under way are whole; the rest is read with them and not kept.
  expect(plan({ since: at(3, -1), until: at(10), kept: [], now }).build).toEqual([{ since: at(3, -1), until: at(10), whole: [slice(3), slice(4), slice(5), slice(6)] }]);
  // Now on the hour exactly: the hours ahead are still read.
  expect(plan({ since: at(3, -1), until: at(10), kept: kept([3, 4, 5, 6]), now: Date.UTC(2026, 2, 4, 7) }))
    .toEqual({ use: [slice(3), slice(4), slice(5), slice(6)], build: [{ since: at(7, -1), until: at(10), whole: [] }] });
  // A window that ends before now is whole to its end, as before.
  expect(plan({ since: at(3, -1), until: at(6), kept: [], now }).build).toEqual([{ since: at(3, -1), until: at(6), whole: [slice(3), slice(4), slice(5)] }]);
  // One wholly ahead of now is one read.
  expect(plan({ since: at(8, -1), until: at(10), kept: kept([8, 9]), now })).toEqual({ use: [], build: [{ since: at(8, -1), until: at(10), whole: [] }] });
});
