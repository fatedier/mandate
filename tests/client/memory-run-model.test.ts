import { describe, expect, test } from "bun:test";
import type {
  MemoryDreamActionDto,
  MemoryDreamRunDto
} from "../../src/shared/api-contracts.js";
import {
  actionEffect,
  actionFacets,
  formatDreamDuration,
  groupRunsIntoDreams,
  orderActions
} from "../../src/client/routes/memory/dream/memory-run-model.js";

let seq = 0;
function action(overrides: Partial<MemoryDreamActionDto> = {}): MemoryDreamActionDto {
  return {
    id: `act-${++seq}`,
    actionType: "update",
    status: "applied",
    memoryId: "mem_abcdefgh",
    targetMemoryId: null,
    reason: "Still accurate.",
    source: null,
    error: null,
    before: { content: "original", type: "knowledge", scope: "project" },
    after: null,
    createdAt: new Date().toISOString(),
    ...overrides
  };
}

describe("actionEffect", () => {
  test("an unknown action type is 'other'", () => {
    expect(actionEffect(action({ actionType: "quarantine" }))).toBe("other");
  });

});

describe("orderActions", () => {
  test("unknown effects sort last but are never dropped", () => {
    const actions = [action({ actionType: "quarantine" }), action({ actionType: "update" })];
    expect(orderActions(actions).map((a) => a.actionType)).toEqual(["update", "quarantine"]);
  });
});

describe("actionFacets", () => {
  test("omits missing halves instead of rendering a stray separator", () => {
    expect(actionFacets(action({ before: { content: "x", type: "knowledge" } }))).toBe(
      "knowledge"
    );
    expect(actionFacets(action({ before: { content: "x" } }))).toBe("");
  });
});

let runSeq = 0;
function run(
  startedAt: string,
  finishedAt: string,
  overrides: Partial<MemoryDreamRunDto> = {}
): MemoryDreamRunDto {
  return {
    id: `drm-${++runSeq}`,
    trigger: "idle",
    status: "succeeded",
    provider: "codex",
    model: "codex/gpt-5.6-sol",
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
    availableCountAfter: 0,
    ...overrides
  };
}

/**
 * A dream sweeps every project in turn and then global, recorded as one run
 * per partition whose timestamps abut exactly. Flat, that showed as three rows
 * all reading "9h ago" with nothing saying they were one scheduled event.
 */
describe("groupRunsIntoDreams", () => {
  test("an unparseable timestamp breaks the chain instead of throwing", () => {
    const dreams = groupRunsIntoDreams([
      run("2026-07-27T07:01:00.000Z", "2026-07-27T07:02:00.000Z"),
      run("not-a-date", "also-not-a-date")
    ]);
    expect(dreams).toHaveLength(2);
  });
});

describe("formatDreamDuration", () => {
  test("returns nothing rather than a negative or NaN duration", () => {
    expect(formatDreamDuration("2026-07-27T07:05:00Z", "2026-07-27T07:00:00Z")).toBe("");
    expect(formatDreamDuration("nope", "2026-07-27T07:00:00Z")).toBe("");
  });
});
