import { describe, expect, test } from "bun:test";
import { prepareContentForComparison } from "../src/server/modules/memory/content-similarity.js";
import {
  arePossibleDuplicates,
  arePossibleDuplicatesPrepared,
  dreamActionRejection,
  type DreamActionInput,
  type MemoryDreamPartition
} from "../src/server/modules/memory/dream-rules.js";
import type { MemoryEntry } from "../src/server/modules/memory/types.js";

const NOW = Date.parse("2026-10-04T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW - days * 86_400_000).toISOString();

function memory(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id: "mem_a", scope: "project", projectId: "proj_1", workerId: null, type: "knowledge",
    source: "agent", userQuote: null, content: "Builds go through the staging pipeline.", status: "available",
    sourceThreadId: null, sourceMessageId: null, createdAt: daysAgo(30), updatedAt: daysAgo(30), metadata: null,
    ...over
  };
}

// What the dream is told may be a duplicate. Of the pairs the dream's
// model merges, few have words alike enough to be
// flagged; the embeddings see many of the others at the 0.70 line.
describe("possible duplicates", () => {
  // Unit vectors in the plane: the cosine against (1, 0) is the first number.
  const at = (cosine: number) => Float64Array.from([cosine, Math.sqrt(1 - cosine * cosine)]);
  const flaggedWith = ([a, b]: [MemoryEntry, MemoryEntry], vectors: ReadonlyMap<string, Float64Array> | null) =>
    arePossibleDuplicates(a, b, vectors) ? [b.id] : [];
  const english = memory({ id: "mem_a", content: "Keep a second terminal open during long builds." });
  const paraphrase = memory({ id: "mem_b", content: "Before a lengthy compile, set aside one more shell window." });

  test("a close embedding marks two memories whose words share little", () => {
    const vectors = new Map([["mem_a", at(1)], ["mem_b", at(0.72)]]);
    expect(flaggedWith([english, paraphrase], vectors)).toEqual(["mem_b"]);
    expect(
      arePossibleDuplicatesPrepared(
        english,
        paraphrase,
        prepareContentForComparison(english.content),
        prepareContentForComparison(paraphrase.content),
        vectors
      )
    ).toBe(true);
    expect(
      arePossibleDuplicatesPrepared(
        english,
        paraphrase,
        prepareContentForComparison(english.content),
        prepareContentForComparison(paraphrase.content),
        null
      )
    ).toBe(false);
  });

});

describe("what the dream may do", () => {
  const PROJECT: MemoryDreamPartition = { kind: "project", projectId: "proj_1" };
  const ctx = (entry: MemoryEntry | null, target: MemoryEntry | null = null) =>
    ({ entry, target, partition: PROJECT, activeProjectIds: new Set(["proj_1", "proj_2"]), isRecord: () => false });
  const act = (fields: Partial<DreamActionInput>): DreamActionInput => ({ type: "archive", memoryId: "mem_a", reason: "r", ...fields });
  const said = memory({ id: "mem_a", source: "user", userQuote: "always back up", createdAt: daysAgo(10), updatedAt: daysAgo(10) });
  const newerSaid = memory({ id: "mem_b", source: "user", userQuote: "no backup now", createdAt: daysAgo(1), updatedAt: daysAgo(1) });
  const olderSaid = memory({ id: "mem_b", source: "user", userQuote: "older", createdAt: daysAgo(20), updatedAt: daysAgo(20) });
  const agent = memory({ id: "mem_c", source: "agent" });

  // Which of the user's statements holds is the prompt's to say, not a code
  // rule.
  test("a memory the user stated may be merged, rewritten, archived or split like any other", () => {
    expect(dreamActionRejection(act({ type: "archive" }), ctx(said))).toBe("");
    expect(dreamActionRejection(act({ type: "update", content: "x" }), ctx(said))).toBe("");
    expect(dreamActionRejection(act({ type: "split", parts: ["a", "b"] }), ctx(said))).toBe("");
    expect(dreamActionRejection(act({ type: "merge", targetMemoryId: "mem_b" }), ctx(said, olderSaid))).toBe("");
    expect(dreamActionRejection(act({ type: "merge", targetMemoryId: "mem_c" }), ctx(said, agent))).toBe("");
    expect(dreamActionRejection(act({ memoryId: "mem_c", type: "merge", targetMemoryId: "mem_b", content: "new words" }), ctx(agent, newerSaid))).toBe("");
  });

  test("moves go to the user's memories or an active project, never where the memory already is", () => {
    expect(dreamActionRejection(act({ memoryId: "mem_c", type: "move", scope: "project", projectId: "proj_9" }), ctx(agent))).toBe("move needs an active projectId");
    expect(dreamActionRejection(act({ memoryId: "mem_c", type: "move", scope: "project", projectId: "proj_1" }), ctx(agent))).toBe("the memory is already there");
    expect(dreamActionRejection(act({ memoryId: "mem_c", type: "move", scope: "project", projectId: "proj_2" }), ctx(agent))).toBe("");
  });

});
