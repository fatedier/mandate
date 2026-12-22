import { expect, test } from "bun:test";
import { workingLine, type WorkingInputs } from "../../src/client/routes/window/chat/working-line.js";
import type { AgentMessage } from "../../src/client/store/agent-chat.js";

const START = "2026-09-29T10:00:00.000Z";

function inputs(patch: Partial<WorkingInputs> = {}): WorkingInputs {
  return {
    wakePhase: { wakeId: "w1", phase: "thinking", startedAt: START },
    compressionPhase: null,
    streaming: null,
    messages: [],
    ...patch
  };
}


test("a wake learned without its start is timed from its messages, else unknown", () => {
  const reply = { id: "m1", wakeId: "w1", wakeStartedAt: "2026-09-29T09:59:00.000Z" } as AgentMessage;
  const other = { id: "m0", wakeId: "w0", wakeStartedAt: "2026-09-29T09:00:00.000Z" } as AgentMessage;
  const wakePhase = { wakeId: "w1", phase: "thinking" as const };
  expect(workingLine(inputs({ wakePhase, messages: [other, reply] }))?.since).toBe("2026-09-29T09:59:00.000Z");
  expect(workingLine(inputs({ wakePhase, messages: [other] }))?.since).toBe(null);
});
