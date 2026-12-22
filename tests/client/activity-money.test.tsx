import { expect, test } from "bun:test";
import type { CallCostDto } from "@shared/api/pricing";
import { costLabel } from "@/routes/activity/money";
import { mountAsync } from "../helpers/mount.js";

const cost = (x: Partial<CallCostDto>): CallCostDto => ({
  source: "list", micros: 41_200, apiMicros: null, priceProvider: null,
  priceOrigin: null, dataDate: null, reportedBy: null, note: null, ...x
});

test("a call's amount by its source", () => {
  expect(costLabel(cost({ source: "reported" }))).toBe("$0.0412");
  for (const source of ["your_price", "price_as", "list", "catalog"] as const) expect(costLabel(cost({ source }))).toBe("~$0.0412");
  expect(costLabel(cost({ source: "included", micros: null }))).toBe("Included");
  expect(costLabel(cost({ source: "free", micros: null }))).toBe("Free");
  expect(costLabel(cost({ source: "unpriced", micros: null }))).toBe("Unpriced");
  expect(costLabel(cost({ source: "none", micros: null }))).toBe("");
  expect(costLabel(null)).toBe("");
});

test("the call detail shows the amount, where it came from, and Set a price", async () => {
  const { CostBlock } = await import("@/routes/activity/CallDetailPanel");
  const { MemoryRouter } = await import("react-router");
  const detail = {
    id: "llm_1", purpose: "agent_wake_step", scopeType: null, scopeId: null,
    providerName: "gw", provider: "openai-compatible", model: "openai/gpt-6.1-sol", baseURL: null, apiMode: null,
    usage: null, metadata: { providerName: "gw" }, inputTokens: 1, outputTokens: 1,
    reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, status: "succeeded", error: null,
    startedAt: null, finishedAt: null, latencyMs: null, ttftMs: null, createdAt: "2026-08-03T11:42:10.000Z", updatedAt: "2026-08-03T11:42:10.000Z",
    cost: cost({ source: "unpriced", micros: null }),
    priceSuggestion: { ref: "litellm:gpt-6.1-sol", label: "OpenAI gpt-6.1-sol", origin: "litellm", rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: null }, dataDate: null }
  } as const;
  const { host } = await mountAsync(<MemoryRouter><CostBlock detail={detail as never} /></MemoryRouter>);
  const block = host.querySelector("[data-call-cost]")!;
  expect(block.textContent).toContain("Unpriced");
  expect(block.textContent).toContain("No price for openai/gpt-6.1-sol on gw");
  expect(block.textContent).toContain("Looks like OpenAI gpt-6.1-sol.");
  expect(block.querySelector("button[data-nav-to]")?.getAttribute("data-nav-to")).toBe("/settings?tab=providers&provider=gw&model=openai%2Fgpt-6.1-sol");
  const none = await mountAsync(<MemoryRouter><CostBlock detail={{ ...detail, cost: null } as never} /></MemoryRouter>);
  expect(none.host.querySelector("[data-call-cost]") === null).toBe(true);
});
