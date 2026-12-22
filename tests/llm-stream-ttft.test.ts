import { expect, test } from "bun:test";
import {
  createLlmStreamDiagnostics,
  llmStreamTrace,
  setLlmStreamTrace,
  shouldPersistSucceededStreamSummary,
  SLOW_LLM_STREAM_MS
} from "../src/server/modules/agent/llm-stream-diagnostics.js";

/**
 * Time to first token is the one figure on the Activity page that cannot be
 * derived after the fact, so what counts as "first" is the whole of it.
 *
 * The stream opens with parts the SDK emits locally the moment the request goes
 * out — `start`, then `start-step`. The first part of any kind lands
 * milliseconds in, on a call that takes seconds: that number measures our
 * own dispatch and says nothing about the provider. The first part that carries
 * model output is the one worth recording.
 */

function diagnostics(startedAt: number) {
  return createLlmStreamDiagnostics({
    startedAt,
    callId: "llm_test",
    wakeId: "wake_test",
    candidateIndex: 0,
    attempt: 1,
    provider: "codex",
    model: "gpt-5.5",
    idleTimeoutMs: 90_000
  });
}

test("a failed attempt logs its trace while the trace is on, the environment aside, and nothing once it is off", () => {
  const originalError = console.error;
  const before = [llmStreamTrace(), process.env.MANDATE_LLM_STREAM_TRACE] as const;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  const failed = () => {
    const diag = diagnostics(Date.now());
    diag.recordPart({ type: "text-delta" }, true, true);
    diag.summary("failed");
  };
  try {
    process.env.MANDATE_LLM_STREAM_TRACE = "0";
    setLlmStreamTrace(true);
    failed();
    expect(lines.some((line) => line.startsWith("[mandate] llm-stream: ") && line.includes('"event":"finish"'))).toBe(true);
    lines.length = 0;
    setLlmStreamTrace(false);
    failed();
    expect(lines).toEqual([]);
  } finally {
    console.error = originalError;
    setLlmStreamTrace(before[0]);
    if (before[1] === undefined) delete process.env.MANDATE_LLM_STREAM_TRACE;
    else process.env.MANDATE_LLM_STREAM_TRACE = before[1];
  }
});

test("shouldPersistSucceededStreamSummary keeps only anomalous or slow succeeded calls", () => {
  expect(shouldPersistSucceededStreamSummary({ visibleOutputPartCount: 5 }, 1_200)).toBe(false);
  expect(shouldPersistSucceededStreamSummary({ visibleOutputPartCount: 1 }, SLOW_LLM_STREAM_MS - 1)).toBe(false);
  expect(shouldPersistSucceededStreamSummary({ visibleOutputPartCount: 1 }, SLOW_LLM_STREAM_MS)).toBe(true);
  expect(shouldPersistSucceededStreamSummary({ visibleOutputPartCount: 0 }, 500)).toBe(true);
  expect(shouldPersistSucceededStreamSummary({ modelWorkerAnswered: false }, 500)).toBe(true);
});
