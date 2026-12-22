import { expect, test } from "bun:test";
import { createStallWatch } from "../src/server/platform/diagnostics/stall-watch.js";

// The server runs everything on one thread: work that holds it holds every
// request. The watch notices afterwards that its own timer came late, and
// says for how long and what ran then, so a stall seen in the log has a name.

function setup(over: { thresholdMs?: number; keepMinMs?: number } = {}) {
  let now = 0;
  let heap = 400 * 1024 * 1024;
  // Time it spent before the watch's first look is not the stall's.
  let cpu = 5_000;
  const lines: string[] = [];
  const watch = createStallWatch({
    thresholdMs: over.thresholdMs ?? 300,
    tickMs: 50,
    keepMinMs: over.keepMinMs ?? 50,
    now: () => now,
    clock: () => new Date(2026, 9, 30, 13, 5, 21),
    heapUsed: () => heap,
    cpuMs: () => cpu,
    loadAverage: () => 3.24,
    log: (line) => { lines.push(line); }
  });
  return {
    watch, lines,
    advance: (ms: number) => { now += ms; },
    /** The process's own CPU time goes on too: busy, it keeps up with the clock. */
    busy: (ms: number) => { now += ms; cpu += ms; },
    setHeapMb: (mb: number) => { heap = mb * 1024 * 1024; }
  };
}

test("work that ended before the late look is named while it overlapped the stall, not once it ended before it", () => {
  const t = setup();
  t.watch.check();
  t.watch.begin("GET /api/memory/briefs")();
  t.advance(10);
  const end = t.watch.begin("GET /api/workers/:id/changes");
  t.watch.run("git diff", () => { t.busy(400); });
  end();
  t.advance(200);
  t.watch.check();
  // Its own 0.4 s, not the time until the look.
  expect(t.lines).toEqual(["[mandate] stall: blocked 560 ms at 13:05:21; ran then: git diff 400 ms; under way: GET /api/workers/:id/changes 0.4 s; heap 400 → 400 MB; cpu 400 ms; load 3.2"]);
});

test("a long list keeps the four longest and counts the rest", () => {
  const t = setup();
  t.watch.check();
  for (const [label, ms] of [["a", 60], ["b", 90], ["c", 70], ["d", 80], ["e", 100], ["f", 55]] as const) t.watch.run(label, () => { t.advance(ms); });
  t.watch.check();
  expect(t.lines[0]).toContain("ran then: e 100 ms, b 90 ms, d 80 ms, c 70 ms, and 2 more;");
});

test("a label's entries under way show the longest of them, an ended one beside one still going", () => {
  const t = setup();
  t.watch.check();
  const first = t.watch.begin("GET /api/state");
  t.advance(10);
  const second = t.watch.begin("GET /api/state");
  t.advance(10);
  first();
  t.busy(480);
  t.watch.check();
  second();
  expect(t.lines.at(-1)).toContain("under way: GET /api/state 2× 0.5 s;");
});
