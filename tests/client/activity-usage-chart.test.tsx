import { expect, test } from "bun:test";
import { act } from "react";
import { UsageChart, type UsageDay } from "@/routes/activity/overview/UsageChart";
import { mountAsync } from "../helpers/mount.js";

const DAYS: UsageDay[] = [
  {
    date: "2026-11-24",
    calls: 120,
    failed: 3,
    inputTokens: 800_000,
    outputTokens: 40_000,
    cacheReadTokens: 600_000,
    freshInputTokens: 200_000,
    spendMicros: 6_000_000,
    expiredExtraMicros: 2_000_000,
    expiredCalls: 5,
    expiredRewrittenTokens: 120_000
  },
  {
    date: "2026-11-25",
    calls: 200,
    failed: 0,
    inputTokens: 1_500_000,
    outputTokens: 100_000,
    cacheReadTokens: 1_200_000,
    freshInputTokens: 300_000,
    spendMicros: 10_000_000,
    expiredExtraMicros: 0,
    expiredCalls: 0,
    expiredRewrittenTokens: 0
  }
];

test("focusing a bar shows its tooltip card, and a picked bar suppresses hover card while marking aria-pressed", async () => {
  const includedDays = DAYS.map((d) => ({ ...d, spendMicros: 0, expiredExtraMicros: 0 }));
  const { host } = await mountAsync(<UsageChart days={includedDays} metric="tokens" estimated={false} zeroSpendLabel="Included" picked="2026-11-24" />);

  const first = host.querySelector<HTMLElement>('[data-usage-day="2026-11-24"]')!;
  const second = host.querySelector<HTMLElement>('[data-usage-day="2026-11-25"]')!;
  expect(first.getAttribute("aria-pressed")).toBe("true");
  expect(second.getAttribute("aria-pressed")).toBe("false");

  // Focusing the already-picked day keeps the card hidden (KPI strip already shows it).
  await act(async () => {
    first.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  expect(host.querySelector("[data-usage-card]") === null).toBe(true);

  // Focusing another day shows its card with Included spend.
  await act(async () => {
    second.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  const card = host.querySelector('[data-usage-card="2026-11-25"]');
  expect(card !== null).toBe(true);
  expect(card?.textContent).toContain("Included");
});
