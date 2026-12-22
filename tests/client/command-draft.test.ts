import { expect, test } from "bun:test";
import { conversationState } from "../../src/client/routes/window/chat/command-draft.js";
test("a conversation is running with a wake in flight, compacting with a compaction and no wake, else idle", () => {
  const idle = { wakeId: null, phase: "idle" as const };
  const thinking = { wakeId: "w1", phase: "thinking" as const, startedAt: "2026-10-11T00:00:00.000Z" };
  const compaction = { compressionId: "c1", startedAt: "2026-10-11T00:00:00.000Z" };
  expect(conversationState({ wakePhase: idle, compressionPhase: null })).toBe("idle");
  expect(conversationState({ wakePhase: thinking, compressionPhase: null })).toBe("running");
  // A turn that is compacting at its gate is a turn: Stop works, /compact waits.
  expect(conversationState({ wakePhase: thinking, compressionPhase: compaction })).toBe("running");
  expect(conversationState({ wakePhase: idle, compressionPhase: compaction })).toBe("compacting");
  expect(conversationState(null)).toBe("idle");
});
