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

test("Tokens mode draws stacked output, fresh input, and cache read segments and shows full tooltip on hover", async () => {
  const picked: string[] = [];
  const { host } = await mountAsync(
    <UsageChart days={DAYS} metric="tokens" estimated scopeLabel="claude-opus-5-5" onPick={(d) => picked.push(d)} />
  );

  expect(host.querySelector('[data-usage-chart="tokens"]') !== null).toBe(true);
  const bars = [...host.querySelectorAll<HTMLElement>("[data-usage-day]")];
  expect(bars.map((b) => b.getAttribute("data-usage-day"))).toEqual(["2026-11-24", "2026-11-25"]);
  expect(host.querySelectorAll("[data-bar-output]").length).toBe(2);
  expect(host.querySelectorAll("[data-bar-fresh]").length).toBe(2);
  expect(host.querySelectorAll("[data-bar-cached]").length).toBe(2);
  expect(host.textContent).toContain("Fresh input");
  expect(host.textContent).toContain("Cache read");
  expect(host.textContent).toContain("Output");

  await act(async () => {
    bars[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  });
  const card = host.querySelector<HTMLElement>('[data-usage-card="2026-11-24"]');
  expect(card !== null).toBe(true);
  expect(card!.style.getPropertyValue("--tip-x")).toBe("25.00%");
  expect(card!.className.split(/\s+/)).toContain("left-[clamp(0.5rem,calc(var(--tip-x)+0.75rem),calc(100%-14.5rem))]");
  expect(card!.className.split(/\s+/)).toContain("top-0");
  expect(card?.textContent).toContain("Nov 24 · claude-opus-5-5");
  expect(card?.textContent).toContain("840.0k tokens");
  expect(card?.textContent).toContain("Cache expired");
  expect(card?.textContent).toContain("~$2.00 · 5");
  expect(card?.textContent).toContain("3 failed");

  await act(async () => {
    bars[1]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  expect(picked).toEqual(["2026-11-25"]);
});

test("Spend mode draws the amber cache-expired base clamped to 100% of the day's spend", async () => {
  const over: UsageDay[] = [
    DAYS[0]!,
    { ...DAYS[1]!, spendMicros: 1_000_000, expiredExtraMicros: 1_500_000, expiredCalls: 4 }
  ];
  const { host } = await mountAsync(<UsageChart days={over} metric="spend" estimated />);

  const expiredSegments = [...host.querySelectorAll<HTMLElement>("[data-spend-expired]")].map((el) => el.style.height);
  expect(expiredSegments).toEqual([`${(2 / 6) * 100}%`, "100%"]);
  expect(host.textContent).toContain("Cache expired");
  expect(host.textContent).toContain("Rest of spend");
});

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

test("zero-spend tooltip shows zeroSpendLabel on active days and a dash on silent 0-call days", async () => {
  const days: UsageDay[] = [
    { ...DAYS[0]!, spendMicros: 0, expiredExtraMicros: 0, expiredCalls: 0 },
    {
      date: "2026-11-25",
      calls: 0,
      failed: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      freshInputTokens: 0,
      spendMicros: 0,
      expiredExtraMicros: 0,
      expiredCalls: 0,
      expiredRewrittenTokens: 0
    }
  ];
  const { host } = await mountAsync(<UsageChart days={days} metric="tokens" estimated={false} zeroSpendLabel="Unpriced" />);

  const activeBar = host.querySelector<HTMLElement>('[data-usage-day="2026-11-24"]')!;
  await act(async () => { activeBar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  const activeCard = host.querySelector('[data-usage-card="2026-11-24"]')!;
  expect(activeCard.textContent).toContain("SpendUnpriced");
  expect(activeCard.textContent).not.toContain("$0.0000");

  const silentBar = host.querySelector<HTMLElement>('[data-usage-day="2026-11-25"]')!;
  await act(async () => { silentBar.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  const silentCard = host.querySelector('[data-usage-card="2026-11-25"]')!;
  expect(silentCard.textContent).toContain("Spend—");
  expect(silentCard.textContent).not.toContain("$0.0000");
  expect(silentCard.textContent).not.toContain("Unpriced");
});
