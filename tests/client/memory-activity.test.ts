import { describe, expect, test } from "bun:test";
import type { MemoryDreamRunDto } from "../../src/shared/api-contracts.js";
import { buildActivityFeed, dreamTotals } from "../../src/client/routes/memory/dream/memory-activity.js";
import { groupRunsIntoDreams } from "../../src/client/routes/memory/dream/memory-run-model.js";
import { memoryEntry } from "../helpers/client-builders.js";

let seq = 0;
function run(startedAt: string, finishedAt: string | null, over: Partial<MemoryDreamRunDto> = {}): MemoryDreamRunDto {
  return {
    id: `drm_${++seq}`,
    trigger: "idle",
    status: "succeeded",
    provider: "codex",
    model: "m",
    phase: "user",
    projectId: null,
    projectName: null,
    appliedCount: 0,
    actionCount: 0,
    actionCounts: { update: 0, merge: 0, archive: 0, move: 0, split: 0 },
    rejectedCount: 0,
    finishReason: null,
    error: null,
    metadata: null,
    startedAt,
    finishedAt,
    availableCountBefore: 0,
    availableCountAfter: null,
    ...over
  };
}

const dreams = (runs: MemoryDreamRunDto[]) => groupRunsIntoDreams(runs);

describe("buildActivityFeed", () => {
  const forgotten = (over: Parameters<typeof memoryEntry>[0] = {}) =>
    memoryEntry({ status: "archived", metadata: { forgottenReason: "proved wrong" }, ...over });

  // A dream's merges and archives are in its own detail; the feed lists only
  // what an agent forgot, with the reason it gave.
  test("only a forgotten memory is an event of its own, and it carries the reason", () => {
    const feed = buildActivityFeed({
      learned: [],
      archived: [forgotten(), memoryEntry({ status: "archived", metadata: { mergedInto: "mem_x", dreamRunId: "drm_1" } })],
      dreams: []
    });
    expect(feed).toEqual([expect.objectContaining({ kind: "forgotten", reason: "proved wrong" })]);
  });

});

// An extraction that rewrote a memory in place is an event of its own, at
// the rewrite, showing what it added; only the last change of the text is
// kept, so only one whose time was kept, and that was an extraction's, counts.
describe("an extraction's rewrite", () => {
  const LEARNED_AT = "2026-07-20T08:00:00.000Z";
  const REWRITTEN_AT = "2026-07-28T11:00:00.000Z";
  const rewritten = (over: Parameters<typeof memoryEntry>[0] = {}) => memoryEntry({
    content: "A. B.", createdAt: LEARNED_AT, updatedAt: "2026-07-28T11:30:00.000Z",
    metadata: { updatedByExtraction: "extract_1", previous: { content: "A.", updatedAt: "2026-07-21T08:00:00.000Z", replacedAt: REWRITTEN_AT, asLearned: true } },
    ...over
  });

  test("a last change that was not an extraction's, or was kept before its time was, is no event", () => {
    const dreamed = rewritten({ metadata: { previous: { content: "A.", updatedAt: LEARNED_AT, replacedAt: REWRITTEN_AT } } });
    const legacy = rewritten({ metadata: { updatedByExtraction: "extract_0", previous: { content: "A.", updatedAt: LEARNED_AT } } });
    expect(buildActivityFeed({ learned: [], updated: [dreamed, legacy], archived: [], dreams: [] })).toEqual([]);
  });

});

describe("dreamTotals", () => {
  test("sums reviewed and changed across a dream's partitions", () => {
    const batch = dreams([
      run("2026-07-28T10:05:00.000Z", "2026-07-28T10:10:00.000Z", {
        appliedCount: 5,
        actionCounts: { update: 2, merge: 0, archive: 0, move: 0, split: 0 }
      }),
      run("2026-07-28T10:00:00.000Z", "2026-07-28T10:05:00.000Z", {
        appliedCount: 4,
        actionCounts: { update: 1, merge: 1, archive: 1, move: 0, split: 0 }
      })
    ])[0]!;
    // keeps are reviewed but not changed — that distinction is the point.
    expect(dreamTotals(batch)).toEqual({ reviewed: 9, changed: 5 });
  });
});

describe("a dream still in flight", () => {
  const live = (over: Partial<MemoryDreamRunDto> = {}) =>
    run("2026-07-28T16:34:00.000Z", null, { status: "running", ...over });

  test("reports no reviewed count until there is one", () => {
    // appliedCount is written at finish while the action counts update live,
    // so reporting both gave "0 reviewed, 23 changed".
    const [batch] = groupRunsIntoDreams([
      live({ appliedCount: 0, actionCounts: { update: 14, merge: 1, archive: 8, move: 0, split: 0 } })
    ]);
    const totals = dreamTotals(batch!);
    expect(totals.reviewed).toBeNull();
    expect(totals.changed).toBe(23);
  });
});
