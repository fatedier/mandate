import { describe, expect, test } from "bun:test";
import type { LlmCallDetailDto } from "@shared/api-contracts";
import { buildCallDetailFields } from "@/routes/activity/call-detail-fields";

/**
 * The panel's field list, which is also the list `retention.ts` keeps
 * `metadata_json` keys alive for. That guard cites this reader by name; if
 * nothing exercises the reader, the guard is pinning keys for a behaviour
 * no test would notice losing.
 */

function detail(overrides: Partial<LlmCallDetailDto> = {}): LlmCallDetailDto {
  return {
    id: "llm_1",
    purpose: "agent_wake_step",
    scopeType: "agent_thread",
    scopeId: "thread-1",
    provider: "openai-compatible",
    providerName: "openai-compatible",
    model: "codex/gpt-5.6-sol",
    baseURL: null,
    apiMode: null,
    usage: null,
    metadata: null,
    inputTokens: 9_371,
    outputTokens: 284,
    totalTokens: 9_655,
    reasoningTokens: null,
    cacheReadTokens: 40_913,
    cacheWriteTokens: null,
    status: "succeeded",
    error: null,
    startedAt: "2026-08-03T11:42:10.000Z",
    finishedAt: "2026-08-03T11:42:27.850Z",
    latencyMs: 17_850,
    createdAt: "2026-08-03T11:42:10.000Z",
    updatedAt: "2026-08-03T11:42:27.850Z",
    ...overrides
  } as LlmCallDetailDto;
}

/** Read as pairs, so a value that moved to a neighbouring label cannot pass by
 *  being present somewhere in the list. */
const pairs = (call: LlmCallDetailDto) =>
  buildCallDetailFields(call).map((field) => `${field.label}=${field.value}`);

describe("buildCallDetailFields", () => {
  test("the tier the provider said the call ran at sits after the model; a call told none shows no such field", () => {
    expect(pairs(detail({ serviceTier: "flex" })).slice(1, 3)).toEqual(["model=codex/gpt-5.6-sol", "service tier=flex"]);
    // Asked for flex and answered at the standard tier: the word the provider gave.
    expect(pairs(detail({ serviceTier: "default" }))).toContain("service tier=default");
    expect(pairs(detail({ serviceTier: null })).some((field) => field.startsWith("service tier="))).toBe(false);
    expect(pairs(detail()).some((field) => field.startsWith("service tier="))).toBe(false);
  });
});

test("a call that skipped paused models names each, one line per model", () => {
  const at = new Date(2026, 10, 25, 14, 5).toISOString();
  const fields = buildCallDetailFields(detail({ metadata: { pausedSkipped: [
    { model: "provider-1/anthropic/claude-opus-5-5", until: at },
    { model: "provider-1/acme/swift-2", until: at }
  ] } }));
  expect(fields.find((field) => field.label === "skipped")).toEqual({
    label: "skipped",
    value: "provider-1/anthropic/claude-opus-5-5, paused until 14:05\nprovider-1/acme/swift-2, paused until 14:05",
    mono: true
  });
  // Right after the model.
  const labels = fields.map((field) => field.label);
  expect(labels.indexOf("skipped")).toBe(labels.indexOf("model") + 1);
  expect(buildCallDetailFields(detail()).some((field) => field.label === "skipped")).toBe(false);
  // A malformed entry is left out.
  expect(buildCallDetailFields(detail({ metadata: { pausedSkipped: [{ model: 3 }, "x"] } })).some((field) => field.label === "skipped")).toBe(false);
});
