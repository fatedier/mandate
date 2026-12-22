import { expect, test } from "bun:test";
import { renderWindowForExtraction } from "../src/server/modules/memory/extraction-input.js";
import { estimateTextTokens } from "../src/server/modules/agent/compression.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { stub } from "./helpers/typed.js";

const message = (fields: Partial<AgentMessage> & Pick<AgentMessage, "role" | "source" | "content">) =>
  stub<AgentMessage>({ id: `m${Math.random()}`, threadId: "t", seq: 1, createdAt: "2026-10-07T00:00:00.000Z", ...fields });

test("the user's words stay whole; assistant turns name their tools; context rows and summaries are left out", () => {
  const text = renderWindowForExtraction([
    message({ role: "system", source: "self", content: { type: "text", text: "SYSTEM PROMPT" } }),
    message({ role: "user", source: "runtime-context", content: { type: "text", text: "RUNTIME" } }),
    message({ role: "user", source: "plan-reminder", content: { type: "text", text: "PLAN REMINDER" } }),
    message({ role: "user", source: "output-limit", content: { type: "text", text: "CUT NOTE" } }),
    message({ role: "user", source: "compression", content: { type: "summary", summary: "EARLIER", replacedRange: [1, 2], replacedCount: 2, compactedCount: 2, retained: [] } }),
    message({ role: "user", source: "user", content: { type: "text", text: "From now on write commit messages in English" } }),
    message({ role: "user", source: "user", content: { type: "text", text: "Relayed manager brief", relay: { by: "personal", spoken: false, handoffId: "hof_1" } } }),
    message({ role: "user", source: "voice", content: { type: "text", text: "Voice handoff summary", voiceHandoff: { callId: "vc_1", handoffId: "hof_2", request: "check CI" } } }),
    message({ role: "assistant", source: "self", content: { type: "assistant", text: "OK", toolCalls: [{ toolCallId: "c", toolName: "bash", args: {} }] } }),
    message({ role: "user", source: "voice", content: { type: "text", text: "spoken words" } })
  ], 10_000);
  expect(text).toContain("[user] From now on write commit messages in English");
  expect(text).toContain("[user/relay] Relayed manager brief");
  expect(text).toContain("[user/relay] Voice handoff summary");
  expect(text).toContain("[assistant] OK (called bash)");
  expect(text).toContain("[user] spoken words");
  for (const absent of ["SYSTEM PROMPT", "RUNTIME", "PLAN REMINDER", "CUT NOTE", "EARLIER"]) expect(text).not.toContain(absent);
});

test("a long tool result is cut, and a window over budget keeps its start and end", () => {
  const big = "x".repeat(40_000);
  const one = renderWindowForExtraction([
    message({ role: "user", source: "self", content: { type: "tool_result", toolCallId: "c", toolName: "read_file", result: big } })
  ], 100_000);
  expect(one.length).toBeLessThan(12_000);
  expect(one).toContain("[cut]");

  const many = Array.from({ length: 200 }, (_, i) =>
    message({ role: "user", source: "user", content: { type: "text", text: `turn ${i} ${"y".repeat(400)}` } }));
  const fitted = renderWindowForExtraction(many, 2_000);
  expect(fitted).toContain("turn 0 ");
  expect(fitted).toContain("turn 199 ");
  expect(fitted).toMatch(/\[… \d+ messages omitted …\]/);
});

test("a window over budget keeps a large first turn and the last turn when both fit", () => {
  const turn = (label: string, size: number) =>
    message({ role: "user", source: "user", content: { type: "text", text: `${label} ${"y".repeat(size)}` } });
  const lines = [turn("first", 2_000), ...Array.from({ length: 20 }, (_, i) => turn(`middle ${i}`, 100)), turn("last", 1_000)];
  const fitted = renderWindowForExtraction(lines, 1_000);
  expect(fitted).toContain("first ");
  expect(fitted).toContain("last ");
  expect(fitted).toMatch(/\[… \d+ messages omitted …\]/);
  expect(estimateTextTokens(fitted)).toBeLessThanOrEqual(1_000 + 20);
});
