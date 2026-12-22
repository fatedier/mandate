import { expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import type {
  ActivityDailyDto,
  ActivityGroupDto,
  ActivitySummaryResponse
} from "@shared/api-contracts";
import { OverviewTab } from "@/routes/activity/overview/OverviewTab";
import { mountAsync } from "../helpers/mount.js";
import { emptyLedger } from "../helpers/activity-ledger.js";

const DAY_MS = 86_400_000;

function utcDay(offset: number): string {
  return new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);
}

function day(date: string, fields: Partial<ActivityDailyDto>): ActivityDailyDto {
  return {
    date,
    calls: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    p50Ms: 0,
    p95Ms: 0,
    ...fields
  };
}

const MODEL_GROUPS: ActivityGroupDto[] = [
  {
    key: "anthropic / claude-opus-5-5",
    label: "anthropic / claude-opus-5-5",
    provider: "anthropic",
    model: "claude-opus-5-5",
    calls: 170,
    failed: 4,
    p50Ms: 900,
    ttftP95Ms: 320,
    tokensPerSecondP50: 54.2,
    inputTokens: 9_000,
    outputTokens: 900,
    cacheReadTokens: 8_100,
    reasons: [{ reason: "Not Found", calls: 4 }],
    spendMicros: 2_500_000,
    spendEstimated: false,
    pricedCalls: 170,
    unpricedCalls: 0,
    includedCalls: 0
  },
  {
    key: "codex / gpt-5.5",
    label: "codex / gpt-5.5",
    provider: "codex",
    model: "gpt-5.5",
    calls: 10,
    failed: 0,
    p50Ms: 700,
    ttftP95Ms: null,
    tokensPerSecondP50: 81.0,
    inputTokens: 1_000,
    outputTokens: 300,
    cacheReadTokens: 900,
    reasons: [],
    spendMicros: 0,
    spendEstimated: false,
    pricedCalls: 0,
    unpricedCalls: 0,
    includedCalls: 10
  }
];

const SUMMARY: ActivitySummaryResponse = {
  days: 30,
  ledger: emptyLedger({
    days: [
      { date: utcDay(-3), spendMicros: 2_000_000, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 },
      { date: utcDay(0), spendMicros: 500_000, expiredExtraMicros: 0, expiredCalls: 0, expiredRewrittenTokens: 0 }
    ],
    agents: [
      { role: "managers", calls: 180, inputTokens: 10_000, outputTokens: 1_200, spendMicros: 2_500_000, expiredExtraMicros: 0, expiredCalls: 0, money: "spend" }
    ]
  }),
  spend: { micros: 2_500_000, reportedMicros: 2_500_000, estimated: false, pricedCalls: 170, unpricedCalls: 0, includedCalls: 10, pendingCalls: 0 },
  daily: [
    day(utcDay(-3), { calls: 120, failed: 4, inputTokens: 9_000, outputTokens: 900, cacheReadTokens: 8_100, p50Ms: 1500, p95Ms: 7000 }),
    day(utcDay(0), { calls: 60, failed: 0, inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 900 })
  ],
  dates: [utcDay(-3), utcDay(-2), utcDay(-1), utcDay(0)],
  group: "model",
  groups: MODEL_GROUPS
};

async function renderOverview(
  data: ActivitySummaryResponse | null,
  opts: { loading?: boolean; modelFilter?: { provider: string | null; model: string } | null; onSelectModel?: (f: { provider: string | null; model: string } | null) => void } = {}
): Promise<HTMLElement> {
  const view = await mountAsync(
    <MemoryRouter>
      <OverviewTab
        data={data}
        loading={opts.loading ?? false}
        modelFilter={opts.modelFilter ?? null}
        onSelectModel={opts.onSelectModel}
      />
    </MemoryRouter>
  );
  return view.host;
}

test("while a newly selected model's summary is in flight, previous scope stays rendered and dimmed", async () => {
  // `SUMMARY` has no `filter` (All models), while `modelFilter` asks for one model.
  const host = await renderOverview(SUMMARY, {
    modelFilter: { provider: "codex", model: "gpt-5.5" }
  });
  expect(host.querySelector('[data-slot="activity-model-pending"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="activity-models-table"]') !== null).toBe(true);
  expect(host.querySelector('[data-slot="activity-model-daily-table"]') === null).toBe(true);
});
