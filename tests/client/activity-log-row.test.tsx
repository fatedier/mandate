import { expect, test } from "bun:test";
import type { LlmCallSummaryDto } from "@shared/api-contracts";
import { LogRow } from "@/routes/activity/logs/LogRow";
import { mountAsync } from "../helpers/mount.js";

const LOADED_AT = Date.parse("2026-08-03T12:00:00.000Z");

function call(overrides: Partial<LlmCallSummaryDto> = {}): LlmCallSummaryDto {
  return {
    id: "llm_1",
    purpose: "agent_wake_step",
    scopeType: "agent_thread",
    scopeId: "thread-1",
    provider: "openai-compatible",
    model: "codex/gpt-5.6-sol",
    baseURL: null,
    apiMode: null,
    metadata: null,
    inputTokens: 50_284,
    outputTokens: 284,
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
  } as LlmCallSummaryDto;
}

async function renderRow(value: LlmCallSummaryDto, selected = false): Promise<HTMLElement> {
  const { host } = await mountAsync(
    <ul>
      <LogRow call={value} nowMs={LOADED_AT} selected={selected} onOpen={() => {}} />
    </ul>
  );
  return host;
}

test.each([0, null])(
  "a cache reading of %s is distinct from missing usage",
  async (cacheReadTokens) => {
    const page = await renderRow(
      call({ cacheReadTokens, inputTokens: cacheReadTokens === null ? null : 50_284 })
    );
    expect(page.querySelector("[data-log-cache]")?.textContent).toBe(
      cacheReadTokens === null ? "— cache" : "0.0% cache"
    );
  }
);

test("cache highlight applies only at 70%+ hit rate on the 0-100 scale", async () => {
  const low = await renderRow(call({ inputTokens: 1_000, cacheReadTokens: 10 }));
  expect(low.querySelector("[data-log-cache]")?.className).not.toContain("text-phase-done");

  const high = await renderRow(call({ inputTokens: 1_000, cacheReadTokens: 750 }));
  expect(high.querySelector("[data-log-cache]")?.className).toContain("text-phase-done");
});
