import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import type {
  ActivityFailoverPausesResponse,
  ActivityFailoverResponse,
  ActivityPausedModelNoticeDto,
  ActivitySummaryResponse,
  ModelFailoverEventDto
} from "@shared/api-contracts";
import { ActivityPage } from "@/routes/activity/ActivityPage";
import { collapseFailoverEvents } from "@/routes/activity/failover/failover-helpers";
import { usePausedModelsStore } from "@/routes/activity/failover/usePausedModels";
import { activitySummaryCache } from "@/routes/activity/useActivitySummary";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { runCleanups } from "../helpers/cleanup.js";
import { mockFetch } from "../helpers/fetch.js";
import { emptyLedger } from "../helpers/activity-ledger.js";
import { mount, settleUntil } from "../helpers/mount.js";

afterEach(async () => {
  await runCleanups();
  activitySummaryCache.clear();
  usePausedModelsStore.getState().reset();
});

const PAUSED_NOTICE: ActivityPausedModelNoticeDto = {
  ref: "prv_droid/opus",
  label: "Droid/opus",
  until: new Date(Date.now() + 15 * 60_000).toISOString(),
  kind: "other",
  reason: "timed out"
};

const BASE_SUMMARY: ActivitySummaryResponse = {
  days: 30,
  dates: ["2026-12-11"],
  group: "model",
  groups: [],
  daily: [
    {
      date: "2026-12-11",
      calls: 3,
      failed: 0,
      inputTokens: 1200,
      outputTokens: 400,
      cacheReadTokens: 200,
      p50Ms: 100,
      p95Ms: 250
    }
  ],
  spend: {
    micros: 0,
    reportedMicros: 0,
    estimated: false,
    pricedCalls: 0,
    includedCalls: 0,
    unpricedCalls: 0,
    pendingCalls: 0
  },
  ledger: emptyLedger()
};

function pausesPayload(paused: boolean): ActivityFailoverPausesResponse {
  return { paused: paused ? [PAUSED_NOTICE] : [] };
}

function failoverPayload(opts: {
  paused?: boolean;
  withSticky?: boolean;
  events?: ModelFailoverEventDto[];
  totalEvents?: number;
  hasMore?: boolean;
} = {}): ActivityFailoverResponse {
  const paused = opts.paused ?? true;
  const withSticky = opts.withSticky ?? true;
  const events: ModelFailoverEventDto[] = opts.events ?? [
    {
      id: "mfe_1",
      kind: "switch",
      group: "switch",
      createdAt: "2026-12-11T04:40:00.000Z",
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: "prv_droid/opus",
      fromLabel: "Droid/opus",
      reason: "timed out",
      detail: "sticky",
      pauseKind: null,
      durationMs: null,
      sticky: true,
      scopeLabel: "Release checklist",
      link: { to: "thread", threadId: "thr_rel" }
    }
  ];
  return {
    days: 30,
    pausedCount: paused ? 1 : 0,
    models: [
      paused
        ? {
            ref: "prv_droid/opus",
            label: "Droid/opus",
            status: "paused",
            routes: ["Personal #1", "Manager #1"],
            kind: "other",
            pausedUntil: new Date(Date.now() + 15 * 60_000).toISOString(),
            reason: "timed out"
          }
        : {
            ref: "prv_droid/opus",
            label: "Droid/opus",
            status: "healthy",
            routes: ["Personal #1", "Manager #1"]
          },
      {
        ref: "prv_agy/gemini",
        label: "Agy/gemini",
        status: "healthy",
        routes: ["Personal #2"]
      }
    ],
    stickyThreads: withSticky
      ? [
          {
            threadId: "thr_rel",
            title: "Release checklist",
            scope: "manager",
            link: { to: "thread", threadId: "thr_rel" },
            fromRef: "prv_droid/opus",
            fromLabel: "Droid/opus",
            toRef: "prv_agy/gemini",
            toLabel: "Agy/gemini",
            updatedAt: "2026-12-11T04:40:00.000Z",
            reason: "timed out"
          }
        ]
      : [],
    events,
    eventModels: [
      { ref: "prv_droid/opus", label: "Droid/opus" },
      { ref: "prv_agy/gemini", label: "Agy/gemini" }
    ],
    totalEvents: opts.totalEvents ?? events.length,
    hasMore: opts.hasMore ?? false
  };
}

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

test("Activity Overview shows Failover tab badge without cluttering Usage with pause banners, and Failover tab supports Resume and Reset actions", async () => {
  let paused = true;
  let withSticky = true;
  const seenRequests: Array<{ method: string; url: string; body?: string }> = [];

  mockFetch(({ url, method, init }) => {
    seenRequests.push({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.includes("/api/activity/summary")) {
      return Response.json(BASE_SUMMARY);
    }
    if (url.includes("/api/settings/acp/quotas")) {
      return Response.json({ providers: [] });
    }
    if (url.includes("/api/activity/failover/pauses")) {
      return Response.json(pausesPayload(paused));
    }
    if (url.includes("/api/activity/failover/resume") && method === "POST") {
      paused = false;
      return Response.json({ ok: true, resumed: true, modelRef: "prv_droid/opus" });
    }
    if (url.includes("/api/agents/threads/thr_rel/model") && method === "PUT") {
      withSticky = false;
      return Response.json({ ok: true });
    }
    if (url.includes("/api/activity/failover")) {
      return Response.json(failoverPayload({ paused, withSticky }));
    }
    return Response.json({});
  });

  const { host } = mount(
    <MemoryRouter initialEntries={["/activity"]}>
      <PaneHeaderSlotsProvider>
        <div data-slot="pane-actions">
          <PaneHeaderActionsSlot />
        </div>
        <Routes>
          <Route path="/activity" element={<ActivityPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();

  // Overview keeps Usage free of stacked warning banners; Failover tab badge reflects the live pause count
  expect(host.querySelector('[data-slot="model-pause-banner"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="quota-alert-banner"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="cache-seal-paused"]') === null).toBe(true);
  const failoverTab = host.querySelector<HTMLButtonElement>("#activity-tab-failover")!;
  expect(failoverTab.textContent).toContain("1");

  // Click the Failover tab to inspect and manage paused models
  await act(async () => {
    failoverTab.click();
  });
  await settleUntil(
    () => host.querySelector('#activity-panel-failover [data-slot="failover-model-row"]') !== null,
    "failover tab mounted"
  );

  expect(host.querySelector("#activity-panel-failover") !== null).toBe(true);
  // Active issue is expanded in Attention needed; routes matrix is folded behind the toggle by default
  expect(host.querySelectorAll('[data-slot="failover-model-row"]').length).toBe(1);
  const toggle = host.querySelector<HTMLButtonElement>('[data-slot="failover-healthy-toggle"]')!;
  expect(toggle.textContent).toContain("All routes");

  // Expanding routes shows the ordered route chains (Personal and Manager)
  await act(async () => {
    toggle.click();
  });
  expect(host.querySelectorAll('[data-slot="failover-route-row"]').length).toBe(2);

  // Sticky fallback thread is visible and Reset icon button calls PUT /model { model: null }
  expect(host.querySelectorAll('[data-slot="failover-sticky-row"]').length).toBe(1);
  const resetBtn = host.querySelector<HTMLButtonElement>('[data-slot="failover-sticky-reset"]')!;
  await act(async () => {
    resetBtn.click();
  });
  await settle();
  expect(
    seenRequests.some((r) => r.method === "PUT" && r.url.includes("/api/agents/threads/thr_rel/model") && r.body === '{"model":null}')
  ).toBe(true);
  expect(host.querySelectorAll('[data-slot="failover-sticky-row"]').length).toBe(0);

  // Clicking Resume calls POST /api/activity/failover/resume and clears live pause state
  const resumeBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Resume")!;
  await act(async () => {
    resumeBtn.click();
  });
  await settle();
  expect(
    seenRequests.some((r) => r.method === "POST" && r.url.includes("/api/activity/failover/resume"))
  ).toBe(true);
  expect(host.querySelectorAll('[data-slot="failover-model-row"][data-status="paused"]').length).toBe(0);

  // Clicking "Switches" filter queries with type=switch
  const switchesBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Switches")!;
  await act(async () => {
    switchesBtn.click();
  });
  await settle();
  expect(seenRequests.some((r) => r.url.includes("/api/activity/failover") && r.url.includes("type=switch"))).toBe(true);

  // Returning to Overview shows no stale badge without invalidating summary cache
  const overviewTab = host.querySelector<HTMLButtonElement>("#activity-tab-overview")!;
  await act(async () => {
    overviewTab.click();
  });
  await settle();
  expect(host.querySelector("#activity-tab-failover")?.textContent?.trim()).toBe("Failover");
});

test("live pause state stays decoupled from cached summary windows, day picks, and unmounted Resume mutations", async () => {
  let paused = true;
  let summaryFetches7d = 0;
  let resolveResume!: (response: Response) => void;
  const resumePromise = new Promise<Response>((resolve) => {
    resolveResume = resolve;
  });

  mockFetch(({ url, method }) => {
    if (url.includes("/api/activity/summary")) {
      if (url.includes("days=7")) summaryFetches7d += 1;
      return Response.json({ ...BASE_SUMMARY, days: url.includes("days=7") ? 7 : 30 });
    }
    if (url.includes("/api/activity/failover/pauses")) {
      return Response.json(pausesPayload(paused));
    }
    if (url.includes("/api/activity/failover/resume") && method === "POST") {
      return resumePromise;
    }
    if (url.includes("/api/activity/failover")) {
      return Response.json(failoverPayload({ paused, withSticky: false }));
    }
    return Response.json({});
  });

  const { host } = mount(
    <MemoryRouter initialEntries={["/activity?day=2026-12-11"]}>
      <PaneHeaderSlotsProvider>
        <div data-slot="pane-actions">
          <PaneHeaderActionsSlot />
        </div>
        <Routes>
          <Route path="/activity" element={<ActivityPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  expect(host.querySelector("#activity-tab-failover")?.textContent).toContain("1");

  // Cache 7d window while paused
  const btn7d = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "7d")!;
  await act(async () => {
    btn7d.click();
  });
  await settle();
  expect(summaryFetches7d).toBe(1);

  // Switch to Failover, click Resume, and immediately switch back to Overview before POST finishes
  const failoverTab = host.querySelector<HTMLButtonElement>("#activity-tab-failover")!;
  await act(async () => {
    failoverTab.click();
  });
  await settle();

  const resumeBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Resume")!;
  await act(async () => {
    resumeBtn.click();
  });

  const overviewTab = host.querySelector<HTMLButtonElement>("#activity-tab-overview")!;
  await act(async () => {
    overviewTab.click();
  });
  await settle();
  expect(host.querySelector("#activity-tab-failover")?.textContent).toContain("1");

  // Now POST /resume settles while FailoverTab is unmounted -> Failover tab badge clears immediately
  paused = false;
  resolveResume(Response.json({ ok: true, resumed: true, modelRef: "prv_droid/opus" }));
  await settle();
  expect(host.querySelector("#activity-tab-failover")?.textContent?.trim()).toBe("Failover");
  // Cached 7d summary stayed untouched (no unnecessary refetch)
  expect(summaryFetches7d).toBe(1);
});

test("Failover history paginates 20 at a time via cursor, auto-loads via IntersectionObserver, handles inline retry, and resets on filter change", async () => {
  const baseMs = Date.parse("2026-12-16T10:00:00.000Z");
  const allEvents: ModelFailoverEventDto[] = Array.from({ length: 25 }, (_, i) => ({
    id: `mfe_${String(25 - i).padStart(2, "0")}`,
    kind: "switch",
    group: "switch",
    createdAt: new Date(baseMs - i * 60_000).toISOString(),
    modelRef: "prv_agy/gemini",
    modelLabel: "Agy/gemini",
    fromRef: "prv_droid/opus",
    fromLabel: "Droid/opus",
    reason: `timed out #${i + 1}`,
    detail: "sticky",
    pauseKind: null,
    durationMs: null,
    sticky: true,
    scopeLabel: "Release checklist",
    link: { to: "thread", threadId: "thr_rel" }
  }));

  let failOlder = true;
  const failoverUrls: string[] = [];
  const observers: Array<{ cb: IntersectionObserverCallback; el: Element | null }> = [];
  const OrigIO = globalThis.IntersectionObserver;
  globalThis.IntersectionObserver = class {
    private readonly entry: { cb: IntersectionObserverCallback; el: Element | null };
    constructor(cb: IntersectionObserverCallback) {
      this.entry = { cb, el: null };
      observers.push(this.entry);
    }
    observe(el: Element) { this.entry.el = el; }
    unobserve() {}
    disconnect() { this.entry.el = null; }
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  } as unknown as typeof IntersectionObserver;

  try {
    mockFetch(({ url }) => {
      if (url.includes("/api/activity/summary")) return Response.json(BASE_SUMMARY);
      if (url.includes("/api/activity/failover/pauses")) return Response.json(pausesPayload(false));
      if (url.includes("/api/activity/failover")) {
        failoverUrls.push(url);
        const parsed = new URL(url, "http://localhost");
        const before = parsed.searchParams.get("before");
        const beforeId = parsed.searchParams.get("beforeId");
        const type = parsed.searchParams.get("type");
        if (before && failOlder) {
          return new Response(JSON.stringify({ error: "upstream busy" }), { status: 503 });
        }
        const source = type === "status" ? allEvents.slice(0, 3) : allEvents;
        const startIdx = before
          ? source.findIndex((ev) => ev.createdAt < before || (ev.createdAt === before && (!beforeId || ev.id < beforeId)))
          : 0;
        const slice = startIdx === -1 ? [] : source.slice(startIdx, startIdx + 20);
        const hasMore = startIdx !== -1 && startIdx + 20 < source.length;
        return Response.json(failoverPayload({
          paused: false,
          withSticky: false,
          events: slice,
          totalEvents: source.length,
          hasMore
        }));
      }
      return Response.json({});
    });

    const { host } = mount(
      <MemoryRouter initialEntries={["/activity"]}>
        <PaneHeaderSlotsProvider>
          <div data-slot="pane-actions"><PaneHeaderActionsSlot /></div>
          <Routes>
            <Route path="/activity" element={<ActivityPage />} />
          </Routes>
        </PaneHeaderSlotsProvider>
      </MemoryRouter>
    );
    await settle();

    await act(async () => {
      host.querySelector<HTMLButtonElement>("#activity-tab-failover")!.click();
    });
    await settle();

    // Initial page loads 20 of 25 events with Load older (5 more).
    expect(host.querySelectorAll('[data-slot="failover-event-row"]').length).toBe(20);
    expect(host.textContent).toContain("20 of 25 events");
    const loadOlderBtn = host.querySelector<HTMLButtonElement>('[data-slot="failover-load-older"]')!;
    expect(loadOlderBtn.textContent).toContain("Load older");
    expect(loadOlderBtn.textContent).toContain("(5 more)");

    // Trigger IntersectionObserver -> simulated 503 renders inline error + Retry without losing loaded 20 rows.
    const activeObs = observers.find((o) => o.el !== null)!;
    await act(async () => {
      activeObs.cb([{ isIntersecting: true, target: activeObs.el! } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    await settle();
    expect(host.querySelectorAll('[data-slot="failover-event-row"]').length).toBe(20);
    const errSlot = host.querySelector('[data-slot="failover-load-error"]')!;
    expect(errSlot.textContent).toContain("Couldn't load older events.");

    // Retry succeeds and appends remaining 5 rows with cursor params.
    failOlder = false;
    const retryBtn = [...errSlot.querySelectorAll("button")].find((b) => b.textContent?.includes("Retry"))!;
    await act(async () => {
      retryBtn.click();
    });
    await settle();

    expect(host.querySelectorAll('[data-slot="failover-event-row"]').length).toBe(25);
    expect(host.textContent).toContain("25 events");
    expect(host.querySelector('[data-slot="failover-history-end"]')?.textContent).toContain("No older events.");
    expect(failoverUrls.some((u) => u.includes(`before=${encodeURIComponent(allEvents[19]!.createdAt)}`) && u.includes(`beforeId=${allEvents[19]!.id}`))).toBe(true);

    // Switching filter to Pauses resets to single-page view with no footer chrome.
    const statusBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Pauses")!;
    await act(async () => {
      statusBtn.click();
    });
    await settle();
    expect(host.querySelectorAll('[data-slot="failover-event-row"]').length).toBe(3);
    expect(host.querySelector('[data-slot="failover-load-older"]') === null).toBe(true);
    expect(host.querySelector('[data-slot="failover-history-end"]') === null).toBe(true);
    expect(failoverUrls.at(-1)).not.toContain("before=");
  } finally {
    globalThis.IntersectionObserver = OrigIO;
  }
});

test("Failover tab shows Reset all when multiple threads are on fallback and resets every sticky thread", async () => {
  let remaining = ["thr_a", "thr_b"];
  const resetCalls: Array<{ url: string; body?: string }> = [];

  mockFetch(({ url, method, init }) => {
    if (url.includes("/api/activity/summary")) return Response.json(BASE_SUMMARY);
    if (url.includes("/api/settings/acp/quotas")) return Response.json({ providers: [] });
    if (url.includes("/api/activity/failover/pauses")) return Response.json(pausesPayload(false));
    if (method === "PUT" && url.includes("/api/agents/threads/") && url.endsWith("/model")) {
      resetCalls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      const tid = url.split("/api/agents/threads/")[1]!.replace("/model", "");
      remaining = remaining.filter((id) => id !== tid);
      return Response.json({ ok: true });
    }
    if (url.includes("/api/activity/failover")) {
      const base = failoverPayload({ paused: false, withSticky: false });
      return Response.json({
        ...base,
        stickyThreads: remaining.map((threadId, idx) => ({
          threadId,
          title: idx === 0 ? "Release checklist" : "Duty watch",
          scope: "manager",
          link: { to: "thread", threadId },
          fromRef: "prv_agy/gemini",
          fromLabel: "agy/gemini",
          toRef: "prv_droid/opus",
          toLabel: "droid/opus",
          updatedAt: "2026-12-19T00:40:00.000Z",
          reason: "timed out"
        }))
      });
    }
    return Response.json({});
  });

  const { host } = mount(
    <MemoryRouter initialEntries={["/activity?tab=failover"]}>
      <PaneHeaderSlotsProvider>
        <div data-slot="pane-actions">
          <PaneHeaderActionsSlot />
        </div>
        <Routes>
          <Route path="/activity" element={<ActivityPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();

  const resetAllBtn = host.querySelector<HTMLButtonElement>('[data-slot="failover-reset-all"]')!;
  expect(resetAllBtn === null).toBe(false);
  expect(resetAllBtn.textContent).toBe("Reset all");

  await act(async () => {
    resetAllBtn.click();
  });
  await settle();

  expect(resetCalls.map((c) => c.url).sort()).toEqual([
    "/api/agents/threads/thr_a/model",
    "/api/agents/threads/thr_b/model"
  ]);
  expect(resetCalls.every((c) => c.body === JSON.stringify({ model: null }))).toBe(true);
  expect(host.querySelector('[data-slot="failover-reset-all"]') === null).toBe(true);
});

test("Failover tab switches to per-model summary + Inspect modal at 5+ fallback threads and drops back to inline rows below 5", async () => {
  let remaining = [
    { id: "thr_1", title: "Alpha release watch", toRef: "prv_droid/opus", toLabel: "Droid/opus", fromRef: "prv_agy/gemini", fromLabel: "Agy/gemini", reason: "model paused" },
    { id: "thr_2", title: "Beta quota triage", toRef: "prv_droid/opus", toLabel: "Droid/opus", fromRef: "prv_agy/gemini", fromLabel: "Agy/gemini", reason: "quota paused" },
    { id: "thr_3", title: "Gamma bill audit", toRef: "prv_droid/opus", toLabel: "Droid/opus", fromRef: "prv_agy/gemini", fromLabel: "Agy/gemini", reason: "timed out" },
    { id: "thr_4", title: "Delta docs sync", toRef: "prv_droid/opus", toLabel: "Droid/opus", fromRef: "prv_agy/gemini", fromLabel: "Agy/gemini", reason: "timed out" },
    { id: "thr_5", title: "Nightly cleanup", toRef: "prv_kilo/flash", toLabel: "Kilo/flash", fromRef: "prv_proxy/ds", fromLabel: "Proxy/ds", reason: "503 upstream" }
  ];
  const resetIds: string[] = [];

  mockFetch(({ url, method }) => {
    if (url.includes("/api/activity/summary")) return Response.json(BASE_SUMMARY);
    if (url.includes("/api/settings/acp/quotas")) return Response.json({ providers: [] });
    if (url.includes("/api/activity/failover/pauses")) return Response.json(pausesPayload(false));
    if (method === "PUT" && url.includes("/api/agents/threads/") && url.endsWith("/model")) {
      const tid = url.split("/api/agents/threads/")[1]!.replace("/model", "");
      resetIds.push(tid);
      remaining = remaining.filter((item) => item.id !== tid);
      return Response.json({ ok: true });
    }
    if (url.includes("/api/activity/failover")) {
      return Response.json({
        ...failoverPayload({ paused: false, withSticky: false }),
        models: [
          {
            ref: "prv_kilo/flash",
            label: "Kilo/flash",
            status: "degraded",
            routes: ["Personal #2"],
            failureCount: 2,
            failureThreshold: 3,
            reason: "503 upstream overloaded"
          },
          {
            ref: "prv_agy/gemini",
            label: "Agy/gemini",
            status: "healthy",
            routes: ["Personal #1"]
          }
        ],
        summary: {
          switches: 6,
          pauses: 3,
          mostPaused: { ref: "prv_agy/gemini", label: "Agy/gemini", count: 3 }
        },
        stickyThreads: remaining.map((item) => ({
          threadId: item.id,
          title: item.title,
          scope: "manager" as const,
          link: { to: "thread" as const, threadId: item.id },
          fromRef: item.fromRef,
          fromLabel: item.fromLabel,
          toRef: item.toRef,
          toLabel: item.toLabel,
          updatedAt: "2026-12-19T00:40:00.000Z",
          reason: item.reason
        }))
      } satisfies ActivityFailoverResponse);
    }
    return Response.json({});
  });

  const { host } = mount(
    <MemoryRouter initialEntries={["/activity?tab=failover"]}>
      <PaneHeaderSlotsProvider>
        <div data-slot="pane-actions">
          <PaneHeaderActionsSlot />
        </div>
        <Routes>
          <Route path="/activity" element={<ActivityPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();

  // Degraded model uses "2/3 before pause" wording and History displays the window summary strip & day headers
  expect(host.textContent).toContain("2/3 before pause");
  expect(host.querySelector('[data-slot="failover-history-summary"]')?.textContent).toContain("30d: 6 switches · 3 pauses");
  expect(host.querySelectorAll('[data-slot="failover-day-head"]').length).toBeGreaterThanOrEqual(1);

  // At 5 threads across 2 models, main panel shows 2 per-model summary rows (no inline thread rows)
  expect(host.querySelectorAll('[data-slot="failover-sticky-row"]').length).toBe(0);
  const groupRows = host.querySelectorAll('[data-slot="failover-sticky-group"]');
  expect(groupRows.length).toBe(2);
  expect(groupRows[0]?.textContent).toContain("Droid/opus");
  expect(groupRows[0]?.textContent).toContain("4 threads");

  // Clicking the Droid/opus model group row opens the dialog pre-filtered to that model with a clean search box
  const inspectRow = groupRows[0] as HTMLButtonElement;
  await act(async () => {
    inspectRow.click();
  });
  await settle();

  const modal = document.querySelector('[data-slot="failover-inspect-modal"]')!;
  expect(modal !== null).toBe(true);
  const searchInput = modal.querySelector<HTMLInputElement>('[data-slot="failover-modal-search"]')!;
  expect(searchInput.value).toBe("");
  expect(modal.querySelectorAll('[data-slot="failover-modal-row"]').length).toBe(4);
  expect(modal.querySelector('[data-slot="failover-modal-bulk-reset"]')?.textContent).toBe("Reset 4 on this model");

  // Switching to All shows all 5 threads; resetting one thread drops count from 5 -> 4 and switches main view back to inline rows
  const allPill = [...modal.querySelectorAll<HTMLButtonElement>('[data-slot="failover-modal-model-pill"]')].find((b) => b.textContent?.startsWith("All"))!;
  await act(async () => {
    allPill.click();
  });
  expect(modal.querySelectorAll('[data-slot="failover-modal-row"]').length).toBe(5);

  const firstReset = modal.querySelector<HTMLButtonElement>('[data-slot="failover-modal-reset"]')!;
  await act(async () => {
    firstReset.click();
  });
  await settle();

  expect(resetIds).toEqual(["thr_1"]);
  expect(host.querySelectorAll('[data-slot="failover-sticky-group"]').length).toBe(0);
  expect(host.querySelectorAll('[data-slot="failover-sticky-row"]').length).toBe(4);
});

test("Failover History collapses same-day repeated interleaved events without crossing recoveries and expands timestamps on click", async () => {
  // Construct timestamps in local time so all five events always share one local calendar day in any host timezone.
  const localTs = (hour: number, minute: number) => new Date(2026, 11, 19, hour, minute, 0, 0).toISOString();
  const repeatedEvents: ModelFailoverEventDto[] = [
    {
      id: "mfe_r1",
      kind: "paused",
      group: "status",
      createdAt: localTs(16, 6),
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: null,
      fromLabel: null,
      reason: "Weekly Limit Remaining 10% < 15%",
      detail: "866m cooldown · quota · quota threshold",
      pauseKind: "quota",
      durationMs: null,
      sticky: false,
      scopeLabel: null,
      link: null
    },
    {
      id: "mfe_r2",
      kind: "paused",
      group: "status",
      createdAt: localTs(16, 5),
      modelRef: "prv_agy/helium",
      modelLabel: "Agy/helium",
      fromRef: null,
      fromLabel: null,
      reason: "Weekly Limit Remaining 10% < 15%",
      detail: "quota threshold",
      pauseKind: "quota",
      durationMs: null,
      sticky: false,
      scopeLabel: null,
      link: null
    },
    {
      id: "mfe_r3",
      kind: "paused",
      group: "status",
      createdAt: localTs(15, 31),
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: null,
      fromLabel: null,
      reason: "Weekly Limit Remaining 11% < 15%",
      detail: "901m cooldown · quota · quota threshold",
      pauseKind: "quota",
      durationMs: null,
      sticky: false,
      scopeLabel: null,
      link: null
    },
    {
      id: "mfe_r4",
      kind: "resumed",
      group: "status",
      createdAt: localTs(14, 0),
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: null,
      fromLabel: null,
      reason: "quota guard disabled",
      detail: "settings saved",
      pauseKind: null,
      durationMs: null,
      sticky: false,
      scopeLabel: null,
      link: null
    },
    {
      id: "mfe_r5",
      kind: "paused",
      group: "status",
      createdAt: localTs(13, 0),
      modelRef: "prv_agy/gemini",
      modelLabel: "Agy/gemini",
      fromRef: null,
      fromLabel: null,
      reason: "Weekly Limit Remaining 10% < 15%",
      detail: "quota threshold",
      pauseKind: "quota",
      durationMs: null,
      sticky: false,
      scopeLabel: null,
      link: null
    },
    // Distinct threads with matching titles (e.g. untitled side chats) stay separate via scopeId
    {
      id: "mfe_s1",
      kind: "switch",
      group: "switch",
      createdAt: localTs(12, 10),
      modelRef: "prv_cindy/gemini",
      modelLabel: "Cindy/gemini",
      fromRef: "prv_agy/gemini",
      fromLabel: "Agy/gemini",
      reason: "model paused",
      detail: "temporary bridge",
      pauseKind: null,
      durationMs: null,
      sticky: false,
      scopeId: "thr_side_1",
      scopeLabel: "Side chat",
      link: null
    },
    {
      id: "mfe_s2",
      kind: "switch",
      group: "switch",
      createdAt: localTs(12, 5),
      modelRef: "prv_cindy/gemini",
      modelLabel: "Cindy/gemini",
      fromRef: "prv_agy/gemini",
      fromLabel: "Agy/gemini",
      reason: "model paused",
      detail: "temporary bridge",
      pauseKind: null,
      durationMs: null,
      sticky: false,
      scopeId: "thr_side_2",
      scopeLabel: "Side chat",
      link: null
    },
    // Multi-hop alternation on the same thread (A->B, B->A, A->B) must not merge across the opposing hop
    {
      id: "mfe_hop_1",
      kind: "switch",
      group: "switch",
      createdAt: localTs(11, 30),
      modelRef: "prv_fb/b",
      modelLabel: "FB/b",
      fromRef: "prv_fb/a",
      fromLabel: "FB/a",
      reason: "model paused",
      detail: "sticky",
      pauseKind: null,
      durationMs: null,
      sticky: true,
      scopeId: "thr_hop",
      scopeLabel: "Hop thread",
      link: { to: "thread", threadId: "thr_hop" }
    },
    {
      id: "mfe_hop_2",
      kind: "switch",
      group: "switch",
      createdAt: localTs(11, 20),
      modelRef: "prv_fb/a",
      modelLabel: "FB/a",
      fromRef: "prv_fb/b",
      fromLabel: "FB/b",
      reason: "model paused",
      detail: "sticky",
      pauseKind: null,
      durationMs: null,
      sticky: true,
      scopeId: "thr_hop",
      scopeLabel: "Hop thread",
      link: { to: "thread", threadId: "thr_hop" }
    },
    {
      id: "mfe_hop_3",
      kind: "switch",
      group: "switch",
      createdAt: localTs(11, 10),
      modelRef: "prv_fb/b",
      modelLabel: "FB/b",
      fromRef: "prv_fb/a",
      fromLabel: "FB/a",
      reason: "model paused",
      detail: "sticky",
      pauseKind: null,
      durationMs: null,
      sticky: true,
      scopeId: "thr_hop",
      scopeLabel: "Hop thread",
      link: { to: "thread", threadId: "thr_hop" }
    }
  ];

  mockFetch(({ url }) => {
    if (url.includes("/api/activity/summary")) return Response.json(BASE_SUMMARY);
    if (url.includes("/api/settings/acp/quotas")) return Response.json({ providers: [] });
    if (url.includes("/api/activity/failover/pauses")) return Response.json(pausesPayload(false));
    if (url.includes("/api/activity/failover")) {
      return Response.json(failoverPayload({ paused: false, withSticky: false, events: repeatedEvents }));
    }
    return Response.json({});
  });

  const { host } = mount(
    <MemoryRouter initialEntries={["/activity?tab=failover"]}>
      <PaneHeaderSlotsProvider>
        <div data-slot="pane-actions"><PaneHeaderActionsSlot /></div>
        <Routes>
          <Route path="/activity" element={<ActivityPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();

  // r1 + r3 collapse into one ×2 row despite interleaved r2; r5 stays separate because r4 resumed in between;
  // s1 and s2 stay separate because their scopeId differs; hop_1..3 stay 3 separate rows across B->A.
  expect(host.querySelectorAll('[data-slot="failover-event-row"]').length).toBe(9);
  expect(host.querySelectorAll('[data-slot="failover-repeat-pill"]').length).toBe(1);
  const repeatPill = host.querySelector<HTMLButtonElement>('[data-slot="failover-repeat-pill"]')!;
  expect(repeatPill.textContent).toBe("×2");
  expect(host.querySelector('[data-slot="failover-repeat-occurrences"]') === null).toBe(true);

  await act(async () => {
    repeatPill.click();
  });
  const occ = host.querySelector('[data-slot="failover-repeat-occurrences"]')!;
  expect(occ !== null).toBe(true);
  const occTimes = [...occ.querySelectorAll("time")];
  expect(occTimes.length).toBe(2);
  expect(occTimes[0]?.getAttribute("title")).toContain("866m cooldown");
  expect(occTimes[1]?.getAttribute("title")).toContain("901m cooldown");

  // Recovery-check backoff extensions with different cooldown durations (30m -> 60m) must stay separate.
  const extendedView = collapseFailoverEvents(
    [
      {
        id: "mfe_ext_60",
        kind: "extended",
        group: "status",
        createdAt: localTs(14, 0),
        modelRef: "prv_agy/gemini",
        modelLabel: "Agy/gemini",
        fromRef: null,
        fromLabel: null,
        reason: "503 upstream overloaded",
        detail: "60m cooldown · doubled after failed recovery check",
        pauseKind: "other",
        durationMs: 60 * 60_000,
        sticky: false,
        scopeId: null,
        scopeLabel: null,
        link: null
      },
      {
        id: "mfe_ext_30",
        kind: "extended",
        group: "status",
        createdAt: localTs(13, 30),
        modelRef: "prv_agy/gemini",
        modelLabel: "Agy/gemini",
        fromRef: null,
        fromLabel: null,
        reason: "503 upstream overloaded",
        detail: "30m cooldown · doubled after failed recovery check",
        pauseKind: "other",
        durationMs: 30 * 60_000,
        sticky: false,
        scopeId: null,
        scopeLabel: null,
        link: null
      }
    ],
    Date.parse(localTs(17, 0))
  );
  expect(extendedView.map((e) => [e.primary.id, e.items.length])).toEqual([
    ["mfe_ext_60", 1],
    ["mfe_ext_30", 1]
  ]);

  // With collapseSwitches: false (used when filtering history by one model),
  // identical switches stay separate while repeated pauses still collapse.
  const filteredView = collapseFailoverEvents(
    [
      repeatedEvents[0]!,
      repeatedEvents[2]!,
      repeatedEvents[7]!,
      repeatedEvents[9]!
    ],
    Date.parse(localTs(17, 0)),
    { collapseSwitches: false }
  );
  expect(filteredView.map((e) => [e.primary.kind, e.items.length])).toEqual([
    ["paused", 2],
    ["switch", 1],
    ["switch", 1]
  ]);
});
