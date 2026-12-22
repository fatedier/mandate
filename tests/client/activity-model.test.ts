import { describe, expect, test } from "bun:test";
import {
  dailyForDates,
  formatCallDurationMs,
  formatPercentileMs,
  hasReportedOutput,
  reportedCacheInput,
  summarizeDailyTotals,
  tokensPerSecond
} from "@/routes/activity/activity-model";

/**
 * Both are on the log row because both vary and neither is visible in the
 * totals: one call's rate can be far from the average, and calls at 0% cache
 * hide inside an aggregate that reads well.
 */
describe("tokensPerSecond", () => {
  test("answers null rather than Infinity when there is no elapsed time", () => {
    // A call that failed before its first chunk has latency 0; dividing by it
    // puts Infinity in a column that is right-aligned against real figures.
    expect(tokensPerSecond(300, 0)).toBeNull();
    expect(tokensPerSecond(300, null)).toBeNull();
    expect(tokensPerSecond(null, 10_000)).toBeNull();
  });
});

describe("cacheHitRate", () => {
  test("reportedCacheInput and hasReportedOutput distinguish unreported NULLs from zeros", () => {
    expect(reportedCacheInput({ inputTokens: 1_000 })).toBe(1_000);
    expect(reportedCacheInput({ inputTokens: 1_000, cacheReportedInputTokens: 0 })).toBe(0);
    expect(reportedCacheInput({ inputTokens: 1_000, cacheReportedInputTokens: 400 })).toBe(400);

    expect(hasReportedOutput({ outputTokens: 0, calls: 5 })).toBe(true);
    expect(hasReportedOutput({ outputTokens: 0, outputReportedCalls: 0, calls: 5 })).toBe(false);
    expect(hasReportedOutput({ outputTokens: 0, outputReportedCalls: 2, calls: 5 })).toBe(true);
    expect(hasReportedOutput({ outputTokens: 0, outputReportedCalls: 0, calls: 0 })).toBe(true);
  });
});

describe("formatCallDurationMs", () => {
  test("no reading renders as an em dash rather than a number", () => {
    expect(formatCallDurationMs(null)).toBe("—");
    expect(formatCallDurationMs(-1)).toBe("—");
    expect(formatCallDurationMs(Number.NaN)).toBe("—");
    expect(formatCallDurationMs(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("formatPercentileMs", () => {
  test("zero is not a reading", () => {
    // The summary endpoint answers 0 for a window whose calls all recorded a
    // null latency, which is indistinguishable from a measured 0ms. Charting
    // it as "0ms" claims a speed nothing measured.
    expect(formatPercentileMs(0)).toBe("—");
  });
});

describe("dailyForDates", () => {
  const day = (date: string, calls: number) => ({
    date,
    calls,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0
  });

  test("one bar per date the server names, a silent one a bar of zero", () => {
    // The rows only hold days with calls; drawing one bar per row would put
    // 1 Aug beside 4 Aug, which reads as consecutive days.
    const filled = dailyForDates([day("2026-08-01", 12), day("2026-08-04", 5)], ["2026-08-01", "2026-08-02", "2026-08-03", "2026-08-04"]);
    expect(filled.map((d) => [d.date, d.calls])).toEqual([["2026-08-01", 12], ["2026-08-02", 0], ["2026-08-03", 0], ["2026-08-04", 5]]);
  });
});

describe("summarizeDailyTotals", () => {
  const day = (over: Partial<Parameters<typeof summarizeDailyTotals>[0][number]> = {}) => ({
    date: "2026-08-01",
    calls: 0,
    failed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    ...over
  });

  test("preserves explicit cacheReportedInputTokens and outputReportedCalls across mixed days", () => {
    const totals = summarizeDailyTotals([
      day({
        date: "2026-08-01",
        calls: 5,
        inputTokens: 10_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheReportedInputTokens: 0,
        outputReportedCalls: 0
      }),
      day({
        date: "2026-08-02",
        calls: 3,
        inputTokens: 20_000,
        outputTokens: 400,
        cacheReadTokens: 18_000,
        cacheReportedInputTokens: 20_000,
        outputReportedCalls: 3
      })
    ]);
    expect(totals.inputTokens).toBe(30_000);
    expect(totals.cacheReportedInputTokens).toBe(20_000);
    expect(totals.outputReportedCalls).toBe(3);
  });
});
