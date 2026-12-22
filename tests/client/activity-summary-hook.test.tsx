import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import type { ActivityGroupKey, ActivitySummaryResponse } from "@shared/api-contracts";
import { activitySummaryCache, useActivitySummary } from "@/routes/activity/useActivitySummary";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, type Mounted } from "../helpers/mount.js";
import { emptyLedger } from "../helpers/activity-ledger.js";

/**
 * The hook holds one request at a time. Both cases below are invisible in the
 * rendered output — an overtaken response and a response arriving after unmount
 * look exactly like a slow network — so they are asserted on the signals the
 * hook handed to fetch.
 */

interface Call {
  url: string;
  signal: AbortSignal;
  settle: (body: unknown) => void;
  /** The network refusing, as distinct from the abort below: this one the
   *  reader is meant to see. */
  fail: (error: Error) => void;
}

let view: Mounted | null = null;
const realNow = Date.now;

afterEach(() => {
  // Unmount before the clock and the cache the hook reads are reset under it.
  runCleanups();
  view = null;
  Date.now = realNow;
  activitySummaryCache.clear();
  rendered = [];
});

/**
 * Replaces fetch with one that hands back every call, unresolved, so a test
 * decides the order things land in.
 *
 * It has to reject on abort, the way the real one does. A mock that ignored the
 * signal and resolved anyway would make the last-writer-wins test pass against
 * a hook that never aborted anything — the bug it exists to catch.
 */
function captureFetches({ ignoreAbort = false } = {}): Call[] {
  const calls: Call[] = [];
  mockFetch(({ url, init }) => new Promise<Response>((resolve, reject) => {
    calls.push({
      url,
      signal: init!.signal!,
      settle: (body) => resolve(jsonResponse(body)),
      fail: (error) => reject(error)
    });
  }), { ignoreAbort });
  return calls;
}

let latest: ReturnType<typeof useActivitySummary> | null = null;
let rendered: Array<ActivitySummaryResponse | null> = [];

function Probe({ group = "model", days = 30 }: { group?: ActivityGroupKey | null; days?: number }) {
  latest = useActivitySummary(group, days);
  rendered.push(latest.data);
  return <output>{latest.data ? String(latest.data.days) : latest.loading ? "loading" : "idle"}</output>;
}

async function mount(group: ActivityGroupKey | null = "model"): Promise<HTMLElement> {
  view = await mountAsync(<Probe group={group} />);
  return view.host;
}

async function regroup(group: ActivityGroupKey | null, days = 30): Promise<void> {
  await act(async () => { view?.rerender(<Probe group={group} days={days} />); });
}

async function unmount(): Promise<void> {
  view?.unmount();
  view = null;
  rendered = [];
}

function summary(days = 30, group: ActivityGroupKey = "model", calls = 1): ActivitySummaryResponse {
  return {
    // `calls` marks which answer this is, in its spend.
    days, group, ledger: emptyLedger(), spend: { micros: calls, reportedMicros: 0, estimated: false, pricedCalls: 0, unpricedCalls: 0, includedCalls: 0, pendingCalls: 0 }, daily: [], dates: [], groups: []
  };
}

for (const returnVia of ["Logs", "remount"]) {
  test(`a failed manual refresh keeps the data but retries on return via ${returnVia}`, async () => {
    Date.now = () => 1_000;
    const calls = captureFetches();
    await mount();
    await act(async () => calls[0]!.settle(summary()));
    await act(async () => { void latest!.refresh(); });
    await act(async () => calls[1]!.fail(new Error("offline")));
    expect(latest!.data).toEqual(summary());
    expect(latest!.error).toBe("offline");

    if (returnVia === "Logs") {
      await regroup(null);
      await regroup("model");
    } else {
      await unmount();
      await mount();
    }
    expect(calls).toHaveLength(3);
    expect(latest!.data).toEqual(summary());
    expect(latest!.loading).toBe(true);
    await act(async () => calls[2]!.settle(summary(30, "model", 2)));
    expect(latest!.error).toBe("");
    await unmount();
    await mount();
    expect(calls).toHaveLength(3);
    expect(latest!.data!.spend.micros).toBe(2);
  });
}

test("an overtaken response cannot overwrite the cache even if transport delivers it after abort", async () => {
  const calls = captureFetches({ ignoreAbort: true });
  await mount();
  await act(async () => { void latest!.refresh(); });
  await act(async () => calls[1]!.settle(summary(30, "model", 2)));
  await act(async () => calls[0]!.settle(summary()));
  await unmount();
  await mount();
  expect(calls).toHaveLength(2);
  expect(latest!.data!.spend.micros).toBe(2);
});
