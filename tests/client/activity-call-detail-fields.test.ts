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
  test("carries what the log row stopped showing", () => {
    // provider and model are usually one value across the whole log, which is why
    // they are not columns; this is where they went.
    expect(pairs(detail({ metadata: { phase: "delivering", api: "responses" } }))).toEqual([
      "provider name=openai-compatible",
      "API=Responses",
      "model=codex/gpt-5.6-sol",
      "scope=agent_thread · thread-1",
      "phase=delivering"
    ]);
  });

  test("shows the recorded provider name and the API the call spoke, not the internal family", () => {
    const fields = pairs(detail({ providerName: "provider-1", metadata: { api: "chat" } }));
    expect(fields).toContain("provider name=provider-1");
    expect(fields).toContain("API=Chat");
    expect(fields.some((field) => field.startsWith("provider type="))).toBe(false);
  });

  test("identifiers read in mono", () => {
    const fields = buildCallDetailFields(detail({ baseURL: "https://api.example.test/v1" }));
    const mono = (label: string) => fields.find((field) => field.label === label)?.mono;
    expect(mono("model")).toBe(true);
    expect(mono("base url")).toBe(true);
  });

  test("a call grows no empty rows", () => {
    const fields = pairs(detail());
    expect(fields.some((field) => field.startsWith("phase="))).toBe(false);
  });

  test("the tier the provider said the call ran at sits after the model; a call told none shows no such field", () => {
    expect(pairs(detail({ serviceTier: "flex" })).slice(1, 3)).toEqual(["model=codex/gpt-5.6-sol", "service tier=flex"]);
    // Asked for flex and answered at the standard tier: the word the provider gave.
    expect(pairs(detail({ serviceTier: "default" }))).toContain("service tier=default");
    expect(pairs(detail({ serviceTier: null })).some((field) => field.startsWith("service tier="))).toBe(false);
    expect(pairs(detail()).some((field) => field.startsWith("service tier="))).toBe(false);
  });

  test("shows requested vs provider-returned service tier when a tier was requested", () => {
    expect(pairs(detail({ serviceTier: "default", metadata: { requestedServiceTier: "priority" } })))
      .toContain("service tier=fast → default");
    expect(pairs(detail({ serviceTier: "priority", metadata: { requestedServiceTier: "priority" } })))
      .toContain("service tier=fast");
    expect(pairs(detail({ serviceTier: "fast", metadata: { requestedServiceTier: "priority" } })))
      .toContain("service tier=fast");
    expect(pairs(detail({ serviceTier: "default", metadata: { requestedServiceTier: "ultrafast" } })))
      .toContain("service tier=ultrafast → default");
    expect(pairs(detail({ serviceTier: "ultrafast", metadata: { requestedServiceTier: "ultrafast" } })))
      .toContain("service tier=ultrafast");
    expect(pairs(detail({ serviceTier: "flex", metadata: { requestedServiceTier: "flex" } })))
      .toContain("service tier=flex");
    expect(pairs(detail({ serviceTier: "default", metadata: { requestedServiceTier: "flex" } })))
      .toContain("service tier=flex → default");
    expect(pairs(detail({ serviceTier: null, metadata: { requestedServiceTier: "priority" } })))
      .toContain("service tier=fast (requested)");
  });

  test("optional identity fields appear only when the call has them", () => {
    const fields = pairs(
      detail({ baseURL: "https://api.example.test/v1" })
    );
    expect(fields).toContain("base url=https://api.example.test/v1");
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
