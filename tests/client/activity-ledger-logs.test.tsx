import { expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import type { CacheVerdictDto, LlmCallLedgerDto, LlmCallSummaryDto } from "@shared/api-contracts";
import { CallLedgerFields } from "@/routes/activity/CallDetailPanel";
import { verdictSentence } from "@/routes/activity/ledger-copy";
import { mountAsync } from "../helpers/mount.js";

const EXPIRED: CacheVerdictDto = {
  kind: "expired", idleMs: 1_449_000, sinceStartMs: 1_461_000, rewrittenTokens: 164_249, extraMicros: 790_000,
  lifetimeMs: 300_000, requestedLifetimeMs: 3_600_000, writtenLifetimeMs: null, rebuildCause: null, previousModel: "anthropic/claude-test"
};
const LEDGER: LlmCallLedgerDto = { role: "managers", threadTitle: "Invented title", threadDeleted: false, inThread: true, wakeKey: "worker_reports", link: { to: "thread", threadId: "thread-1" }, verdict: EXPIRED };

function call(overrides: Partial<LlmCallSummaryDto> = {}): LlmCallSummaryDto {
  return {
    id: "llm_1", purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: "thread-1",
    providerName: "openai-compatible", provider: "openai-compatible", model: "anthropic/claude-test", baseURL: null, apiMode: null,
    metadata: null,
    inputTokens: 165_630, outputTokens: 434, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: 165_626,
    status: "succeeded", error: null, startedAt: "2026-08-03T11:42:10.000Z", finishedAt: "2026-08-03T11:42:18.200Z", latencyMs: 8_200, ttftMs: null,
    createdAt: "2026-08-03T11:42:10.000Z", updatedAt: "2026-08-03T11:42:18.200Z",
    cost: { source: "list", micros: 836_826, apiMicros: null, priceProvider: "Anthropic", priceOrigin: "litellm", dataDate: "2026-01-02", reportedBy: null, note: null },
    ledger: LEDGER,
    ...overrides
  };
}

test("an hour asked for and five minutes written is said so", () => {
  expect(verdictSentence({ ...EXPIRED, writtenLifetimeMs: 300_000 }, "anthropic/claude-test")).toBe(
    "This thread's previous call started 24m 21s before this one, and Claude keeps a cache for 5 minutes from the start of a call. 164,249 tokens were written to the cache again instead of read: ~$0.79 more than reading them. Mandate asked for a 1-hour cache; the provider wrote it for 5 minutes."
  );
  // Unreported, or written as asked: nothing more to say.
  expect(verdictSentence(EXPIRED, "anthropic/claude-test").includes("Mandate asked")).toBe(false);
  expect(verdictSentence({ ...EXPIRED, lifetimeMs: 3_600_000, writtenLifetimeMs: 3_600_000 }, "anthropic/claude-test").includes("Mandate asked")).toBe(false);
});

test("the thread link goes where the thread lives", async () => {
  const base = { ...call(), usage: null, error: null, priceSuggestion: null, tokenSplit: null };
  const linkFor = async (link: LlmCallLedgerDto["link"]) => {
    const fields = await mountAsync(<MemoryRouter><CallLedgerFields detail={{ ...base, ledger: { ...LEDGER, link } } as never} /></MemoryRouter>);
    return fields.host.querySelector("button[data-nav-to]")?.getAttribute("data-nav-to") ?? null;
  };
  expect(await linkFor({ to: "worker", threadId: "t-manager", workerId: "wkr-1" })).toBe("/threads/t-manager?worker=wkr-1");
  expect(await linkFor({ to: "agent" })).toBe("/agent");
  expect(await linkFor(null)).toBeNull();
});
