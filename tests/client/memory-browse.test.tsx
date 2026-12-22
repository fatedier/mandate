import { describe, expect, jest, test } from "bun:test";
import { act, useState } from "react";
import { MemoryRouter } from "react-router";
import type { MemoryStatsResponse } from "@shared/api-contracts";
import { BrowseView } from "@/routes/memory/BrowseView";
import { DEFAULT_FILTERS, type MemoryFilters } from "@/routes/memory/memory-filters";
import { fakeClock, realClock } from "../helpers/fake-clock.js";
import { mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";

/** Memory's Browse view (BrowseView): its filters, how a row reads a
 *  memory's markdown, and how it names a memory's project. */

/** The stats Browse is given, empty unless a test says otherwise. Browse
 *  reads only byProject and projectNames; the counts match each test's
 *  memories. */
function memoryStats(over: Partial<MemoryStatsResponse> = {}): MemoryStatsResponse {
  return {
    totals: { available: 0, archived: 0, total: 0 },
    byScope: { user: 0, project: 0 },
    byType: { preference: 0, knowledge: 0 },
    byProject: [],
    projectNames: {},
    ...over
  };
}

/** Browse's filters: `+ Filter` cascading menu (Scope / Type / Source) +
 *  unified active filter pill bar + inline Sort and Search. Layout & mobile
 *  sheet behavior is verified in e2e/memory-browse-filters.test.ts. */
describe("filters", () => {
  const stats = memoryStats({
    byProject: [{ projectId: "prj_1", name: "mandate", count: 2 }],
    projectNames: { prj_1: "mandate" }
  });

  function StatefulBrowse({ initial }: { initial: MemoryFilters }) {
    const [filters, setFilters] = useState(initial);
    return <BrowseView filters={filters} setFilters={setFilters} stats={stats} />;
  }

  // Browse lists live memories only: an archived one is never
  // recalled and nothing can restore it; what the dream archived or forgot is
  // reviewed in Activity. No status choice, and every read asks for live ones,
  // even from an old link that said status=archived.
  test("Browse lists live memories only: no status choice, and it asks for live ones", async () => {
    const urls: string[] = [];
    mockFetch((call) => { urls.push(call.url); return Response.json({ entries: [], total: 0 }); });
    const { host } = await mountAsync(
      <MemoryRouter>
        <BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={stats} />
      </MemoryRouter>
    );
    await settle(20);
    // Open `+ Filter` and verify only Scope, Type, Source are offered (no Status).
    const trigger = host.querySelector<HTMLButtonElement>('[data-slot="memory-filter-trigger"]')!;
    act(() => { trigger.click(); });
    await settle(10);
    const fields = [...document.querySelectorAll<HTMLElement>('[data-slot="memory-filter-menu"] [data-filter-field]')].map((el) => el.dataset.filterField);
    expect(fields).toEqual(["scope", "type", "source"]);
    expect(fields).not.toContain("status");

    const reads = urls.filter((u) => u.includes("/api/memory/entries"));
    expect(reads.length).toBeGreaterThan(0);
    for (const u of reads) expect(new URL(u, "http://x").searchParams.get("status")).toBe("available");
  });

  test("selecting filters via + Filter shows unified active pills that can be edited in place and cleared", async () => {
    mockFetch(() => Response.json({ entries: [], total: 0 }));
    const { host } = await mountAsync(
      <MemoryRouter>
        <StatefulBrowse initial={DEFAULT_FILTERS} />
      </MemoryRouter>
    );
    await settle(20);

    // Unfiltered: no active filter pill bar.
    expect(host.querySelector('[data-slot="memory-filter-bar"]') === null).toBe(true);

    // Open + Filter -> click Type -> pick Preferences.
    act(() => { host.querySelector<HTMLButtonElement>('[data-slot="memory-filter-trigger"]')!.click(); });
    await settle(10);
    act(() => { document.querySelector<HTMLButtonElement>('[data-filter-field="type"]')!.click(); });
    await settle(10);
    const prefBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="memory-filter-flyout"] button')]
      .find((b) => b.textContent?.trim() === "Preferences")!;
    act(() => { prefBtn.click(); });
    await settle(15);

    // Unified pill bar appears with Type is Preferences and count badge 1.
    expect(host.querySelector('[data-slot="memory-filter-count"]')?.textContent).toBe("1");
    const typePill = host.querySelector<HTMLButtonElement>('[data-filter-pill="type"]')!;
    expect(typePill.textContent).toContain("Type");
    expect(typePill.textContent).toContain("Preferences");

    // Clicking the active pill edits it in place to Knowledge.
    act(() => { typePill.click(); });
    await settle(10);
    const knowBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="memory-filter-pill-editor"] button')]
      .find((b) => b.textContent?.trim() === "Knowledge")!;
    act(() => { knowBtn.click(); });
    await settle(15);
    expect(host.querySelector('[data-filter-pill="type"]')?.textContent).toContain("Knowledge");

    // Clear all removes the pill bar cleanly.
    const clearAll = [...host.querySelectorAll<HTMLButtonElement>('[data-slot="memory-filter-bar"] button')]
      .find((b) => b.textContent?.trim() === "Clear all")!;
    act(() => { clearAll.click(); });
    await settle(15);
    expect(host.querySelector('[data-slot="memory-filter-bar"]') === null).toBe(true);
  });
});

describe("search and clearing", () => {
  const stats = memoryStats();

  function StatefulBrowse({ initial }: { initial: MemoryFilters }) {
    const [filters, setFilters] = useState(initial);
    return <BrowseView filters={filters} setFilters={setFilters} stats={stats} />;
  }

  test("typing in Search memories commits automatically after 250ms, and search-only 0-match offers Clear filters", async () => {
    const queries: string[] = [];
    mockFetch((call) => {
      if (call.url.includes("/api/memory/entries")) {
        queries.push(new URL(call.url, "http://x").searchParams.get("q") ?? "");
      }
      return Response.json({ entries: [], total: 0 });
    });

    const { host } = await mountAsync(
      <MemoryRouter>
        <StatefulBrowse initial={DEFAULT_FILTERS} />
      </MemoryRouter>
    );
    await settle(20);
    expect(host.textContent).toContain("No memories yet.");

    fakeClock();
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search memories"]')!;
    await typeInto(search, "nonexistent");
    await act(async () => { jest.advanceTimersByTime(249); });
    expect(queries.includes("nonexistent")).toBe(false);

    await act(async () => { jest.advanceTimersByTime(1); });
    realClock();
    await settleUntil(() => queries.includes("nonexistent"), "debounced search fired");
    await settle(20);

    expect(host.textContent).toContain("No memories match these filters.");
    const clearBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Clear filters")!;
    expect(clearBtn !== undefined).toBe(true);
    expect(clearBtn.className.split(/\s+/)).toEqual(expect.arrayContaining(["hit", "relative"]));

    await act(async () => { clearBtn.click(); });
    await settle(20);
    expect(search.value).toBe("");
    expect(host.textContent).toContain("No memories yet.");
  });

  test("Escape during IME composition does not clear search draft or committed query", async () => {
    mockFetch(() => Response.json({ entries: [], total: 0 }));
    const { host } = await mountAsync(
      <MemoryRouter>
        <StatefulBrowse initial={{ ...DEFAULT_FILTERS, q: "release" }} />
      </MemoryRouter>
    );
    await settle(20);
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search memories"]')!;
    expect(search.value).toBe("release");

    // IME Escape (isComposing = true) must preserve the draft and query.
    act(() => {
      const ev = new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      Object.defineProperty(ev, "isComposing", { value: true });
      search.dispatchEvent(ev);
    });
    await settle(10);
    expect(search.value).toBe("release");

    // Non-composing Escape clears the search cleanly.
    act(() => {
      search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settle(10);
    expect(search.value).toBe("");
  });

});

describe("master-detail workbench", () => {
  const stats = memoryStats({ projectNames: { prj_1: "Mandate" } });
  const ENTRIES = [
    {
      id: "mem_first_111111",
      scope: "project",
      projectId: "prj_1",
      type: "preference",
      content: "Always run preflight checks before committing.",
      source: "user",
      status: "available",
      createdAt: "2026-12-17T10:00:00.000Z",
      updatedAt: "2026-12-18T10:00:00.000Z"
    },
    {
      id: "mem_second_22222",
      scope: "user",
      projectId: null,
      type: "knowledge",
      content: "Live server runs on port 4175.",
      source: "agent",
      status: "available",
      createdAt: "2026-12-16T10:00:00.000Z",
      updatedAt: "2026-12-17T10:00:00.000Z"
    }
  ];

  test("renders an inline split detail panel on wide screens with click and arrow-key navigation", async () => {
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("min-width: 960px"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false
    })) as typeof window.matchMedia;

    try {
      mockFetch((call) => {
        if (call.url.includes("/history")) {
          const id = call.url.includes("mem_second") ? "mem_second_22222" : "mem_first_111111";
          return Response.json({
            events: [{ at: "2026-12-18T10:00:00.000Z", text: `History for ${id}` }],
            sourceThread: null
          });
        }
        return Response.json({ entries: ENTRIES, total: ENTRIES.length });
      });

      const { host, rerender } = await mountAsync(
        <MemoryRouter>
          <BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={stats} refreshKey={0} />
        </MemoryRouter>
      );
      await settleUntil(() => host.querySelector('[data-slot="memory-detail-panel"]') !== null, "split detail mounted");

      // First memory is shown inline with no modal dialog, structured header copy actions, and deduplicated stated stamp.
      expect(document.querySelector('[role="dialog"]') === null).toBe(true);
      const detail = host.querySelector<HTMLElement>('[data-slot="memory-detail-panel"]')!;
      expect(detail.textContent).toContain("Always run preflight checks before committing.");
      expect(detail.querySelector('button[aria-label="Copy memory"]') !== null).toBe(true);
      expect(detail.querySelector('button[aria-label="Copy memory ID"]') !== null).toBe(true);
      expect(detail.textContent).not.toContain("stated ");
      await settleUntil(() => host.querySelector('[data-slot="memory-history"]')?.textContent?.includes("mem_first_111111") ?? false, "first history loaded");

      // ArrowDown switches selection to the second memory and loads its history.
      const list = host.querySelector<HTMLElement>('[data-slot="memory-browse-list"] > div')!;
      act(() => {
        list.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      await settleUntil(() => host.querySelector('[data-slot="memory-detail-panel"]')?.textContent?.includes("Live server runs on port 4175.") ?? false, "second memory shown");
      await settleUntil(() => host.querySelector('[data-slot="memory-history"]')?.textContent?.includes("mem_second_22222") ?? false, "second history loaded");

      // Bumping refreshKey revalidates the inline memory's history too.
      let historyCallsAfterRefresh = 0;
      mockFetch((call) => {
        if (call.url.includes("/history")) {
          historyCallsAfterRefresh++;
          return Response.json({
            events: [{ at: "2026-12-18T11:00:00.000Z", text: "Refreshed history event" }],
            sourceThread: null
          });
        }
        return Response.json({ entries: ENTRIES, total: ENTRIES.length });
      });
      rerender(
        <MemoryRouter>
          <BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={stats} refreshKey={1} />
        </MemoryRouter>
      );
      await settleUntil(
        () => historyCallsAfterRefresh >= 1 && (host.querySelector('[data-slot="memory-history"]')?.textContent?.includes("Refreshed history event") ?? false),
        "history refreshed on refreshKey bump"
      );
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("entering split mode clears stale narrow-mode dialog state so narrowing again does not reopen it", async () => {
    const listeners = new Set<() => void>();
    let wide = false;
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      get matches() { return query.includes("min-width: 960px") ? wide : false; },
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: (_: string, fn: () => void) => { listeners.add(fn); },
      removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn); },
      dispatchEvent: () => false
    })) as unknown as typeof window.matchMedia;

    try {
      mockFetch((call) => {
        if (call.url.includes("/history")) return Response.json({ events: [], sourceThread: null });
        return Response.json({ entries: ENTRIES, total: ENTRIES.length });
      });

      const { host } = await mountAsync(
        <MemoryRouter>
          <BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={stats} />
        </MemoryRouter>
      );
      await settleUntil(() => host.querySelector('[data-memory-id="mem_first_111111"]') !== null, "narrow rows loaded");

      // Open memory A in narrow modal mode.
      act(() => { host.querySelector<HTMLButtonElement>('[data-memory-id="mem_first_111111"]')!.click(); });
      await settleUntil(() => document.querySelector('[role="dialog"]') !== null, "narrow dialog opened");

      // Widen into split mode -> dialog closes and inline panel renders.
      act(() => {
        wide = true;
        for (const fn of listeners) fn();
      });
      await settleUntil(() => host.querySelector('[data-slot="memory-detail-panel"]') !== null && document.querySelector('[role="dialog"]') === null, "transitioned to split");

      // Narrow again -> stale dialog must stay closed.
      act(() => {
        wide = false;
        for (const fn of listeners) fn();
      });
      await settle(20);
      expect(document.querySelector('[role="dialog"]') === null).toBe(true);
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  test("auto-loads the next page when the sentinel intersects and stops cleanly on empty pages", async () => {
    const prevIO = globalThis.IntersectionObserver;
    type IoRecord = {
      callback: IntersectionObserverCallback;
      observed: Element[];
      disconnected: boolean;
    };
    const observers: IoRecord[] = [];
    class FakeIntersectionObserver {
      record: IoRecord;
      constructor(callback: IntersectionObserverCallback) {
        this.record = { callback, observed: [], disconnected: false };
        observers.push(this.record);
      }
      observe(el: Element) { this.record.observed.push(el); }
      unobserve(el: Element) { this.record.observed = this.record.observed.filter((x) => x !== el); }
      disconnect() { this.record.disconnected = true; }
      takeRecords() { return []; }
      root = null;
      rootMargin = "";
      thresholds = [];
    }
    globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;

    try {
      const makeEntry = (id: string) => ({
        id,
        scope: "user" as const,
        projectId: null,
        workerId: null,
        type: "knowledge" as const,
        source: "extraction" as const,
        status: "available" as const,
        content: `Memory ${id}`,
        userQuote: null,
        sourceThreadId: null,
        sourceMessageId: null,
        useCount: 0,
        lastUsedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        updatedAt: "2026-12-10T10:00:00.000Z"
      });
      const offsets: string[] = [];
      mockFetch((call) => {
        if (call.url.includes("/history")) return Response.json({ events: [], sourceThread: null });
        const offset = new URL(call.url, "http://x").searchParams.get("offset") ?? "0";
        offsets.push(offset);
        if (offset === "0") {
          return Response.json({ entries: [makeEntry("mem_p1_a"), makeEntry("mem_p1_b")], total: 5 });
        }
        if (offset === "50") {
          return Response.json({ entries: [makeEntry("mem_p2_a")], total: 5 });
        }
        return Response.json({ entries: [], total: 5 });
      });

      const { host } = await mountAsync(
        <MemoryRouter>
          <BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={stats} />
        </MemoryRouter>
      );
      await settleUntil(() => host.textContent?.includes("Memory mem_p1_a") ?? false, "page 1 loaded");

      const triggerActive = () => {
        const active = [...observers].reverse().find((o) => !o.disconnected && o.observed.length > 0);
        expect(active).toBeDefined();
        act(() => {
          active!.callback(
            [{ isIntersecting: true, target: active!.observed[0]! } as IntersectionObserverEntry],
            {} as IntersectionObserver
          );
        });
      };

      triggerActive();
      await settleUntil(() => host.textContent?.includes("Memory mem_p2_a") ?? false, "page 2 auto-loaded");

      // Next intersection gets an empty page despite total=5 -> marks exhausted and stops observing.
      triggerActive();
      await settleUntil(() => observers.every((o) => o.disconnected), "stopped after empty page");
      expect(offsets).toEqual(["0", "50", "100"]);
    } finally {
      globalThis.IntersectionObserver = prevIO;
    }
  });
});
