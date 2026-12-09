import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import type { MemoryStatsResponse } from "@shared/api-contracts";
import { MemoryPage } from "@/routes/memory/MemoryPage";
import { MemoryShell } from "@/routes/memory/MemoryShell";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";

/**
 * The Memory page frame: refresh portals into the pane header
 * band, the view switcher is the shared pill strip, and the column is the one
 * every other page uses. happy-dom performs no layout, so the assertions read
 * DOM shape and classes, never boxes.
 */

async function render(): Promise<HTMLElement> {
  const { host } = await mountAsync(
    <MemoryRouter>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <MemoryShell view="overview" setView={() => {}} refreshing={false} onRefresh={() => {}}>
          <div data-x />
        </MemoryShell>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  return host;
}

test("shell: refresh in the header slot, pill nav tabs, no subtitle, redesign column", async () => {
  const el = await render();
  expect(document.querySelectorAll('[data-slot="pane-actions"] button[aria-label="Refresh"]').length).toBe(1);
  expect(el.textContent).not.toContain("What the agent has learned");
  const nav = el.querySelector('nav[data-slot="page-tabs"]')!;
  expect(nav === null).toBe(false);
  expect(Array.from(nav.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Overview", "Activity", "Browse", "Skills"]);
  expect(nav.querySelector('[aria-current="page"]')!.textContent).toBe("Overview");
  expect(el.innerHTML.includes("border-b-2")).toBe(false);
  const column = el.querySelector('[data-slot="page-column"]')!;
  // The column is the container the overview's two-column grids query.
  expect(column.className.split(/\s+/)).toContain("@container");
  expect(column === null).toBe(false);
  for (const t of ["max-w-[1280px]", "gap-6", "md:px-8"]) expect(column.className.split(/\s+/)).toContain(t);
  // The children still render inside the column.
  expect(column.querySelector("[data-x]") === null).toBe(false);
});

test("shell: the selected pill follows the view prop", async () => {
  const { host } = await mountAsync(
    <MemoryRouter>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <MemoryShell view="browse" setView={() => {}} refreshing={false} onRefresh={() => {}}>
          <div />
        </MemoryShell>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  const nav = host.querySelector('nav[data-slot="page-tabs"]')!;
  expect(nav.querySelector('[aria-current="page"]')!.textContent).toBe("Browse");
});

const EMPTY_STATS: MemoryStatsResponse = {
  totals: { available: 0, archived: 0, total: 0 },
  byScope: { user: 0, project: 0 },
  byType: { preference: 0, knowledge: 0 },
  byProject: [],
  projectNames: {}
};

async function mountMemoryPage(initialEntry: string) {
  return mountAsync(
    <MemoryRouter initialEntries={[initialEntry]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/memory" element={<MemoryPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
}

const headerRefreshButton = () =>
  document.querySelector<HTMLButtonElement>('[data-slot="pane-actions"] button[aria-label="Refresh"], [data-slot="pane-actions"] button[aria-label="Refreshing"]');

test("header Refresh reloads Browse entries and spins while Browse is loading", async () => {
  let entriesCalls = 0;
  let holdSecondRead: ((res: Response) => void) | null = null;
  mockFetch((call) => {
    const u = new URL(call.url, "http://x");
    if (u.pathname === "/api/memory/stats") return jsonResponse(EMPTY_STATS);
    if (u.pathname === "/api/memory/entries") {
      entriesCalls += 1;
      if (entriesCalls === 2) {
        return new Promise<Response>((resolve) => { holdSecondRead = resolve; });
      }
      return jsonResponse({ entries: [], total: 0 });
    }
    return new Response("not found", { status: 404 });
  });

  await mountMemoryPage("/memory?view=browse");
  await settleUntil(() => entriesCalls === 1 && headerRefreshButton()?.getAttribute("aria-label") === "Refresh", "initial browse load");

  await act(async () => { headerRefreshButton()!.click(); });
  await settleUntil(() => entriesCalls === 2, "browse refresh request started");
  expect(headerRefreshButton()?.getAttribute("aria-label")).toBe("Refreshing");
  expect(headerRefreshButton()?.disabled).toBe(true);
  expect(headerRefreshButton()?.querySelector("svg")?.getAttribute("class")?.includes("animate-spin")).toBe(true);

  await act(async () => { holdSecondRead!(jsonResponse({ entries: [], total: 0 })); });
  await settleUntil(() => headerRefreshButton()?.getAttribute("aria-label") === "Refresh", "browse refresh finished");
  expect(headerRefreshButton()?.disabled).toBe(false);
});

test("header Refresh reloads Activity feed and spins while Activity is loading", async () => {
  let dreamRunCalls = 0;
  let holdSecondRead: ((res: Response) => void) | null = null;
  mockFetch((call) => {
    const u = new URL(call.url, "http://x");
    if (u.pathname === "/api/memory/stats") return jsonResponse(EMPTY_STATS);
    if (u.pathname === "/api/memory/entries") return jsonResponse({ entries: [], total: 0 });
    if (u.pathname === "/api/skills/reviews") return jsonResponse({ runs: [], tidies: [] });
    if (u.pathname === "/api/memory/dream/runs") {
      dreamRunCalls += 1;
      if (dreamRunCalls === 2) {
        return new Promise<Response>((resolve) => { holdSecondRead = resolve; });
      }
      return jsonResponse({ runs: [] });
    }
    return new Response("not found", { status: 404 });
  });

  await mountMemoryPage("/memory?view=activity");
  await settleUntil(() => dreamRunCalls === 1 && headerRefreshButton()?.getAttribute("aria-label") === "Refresh", "initial activity load");

  await act(async () => { headerRefreshButton()!.click(); });
  await settleUntil(() => dreamRunCalls === 2, "activity refresh request started");
  expect(headerRefreshButton()?.getAttribute("aria-label")).toBe("Refreshing");
  expect(headerRefreshButton()?.disabled).toBe(true);

  await act(async () => { holdSecondRead!(jsonResponse({ runs: [] })); });
  await settleUntil(() => headerRefreshButton()?.getAttribute("aria-label") === "Refresh", "activity refresh finished");
  expect(headerRefreshButton()?.disabled).toBe(false);
});

test("header Refresh reloads Skills and spins while Skills is loading", async () => {
  let skillsCalls = 0;
  let holdSecondRead: ((res: Response) => void) | null = null;
  mockFetch((call) => {
    const u = new URL(call.url, "http://x");
    if (u.pathname === "/api/memory/stats") return jsonResponse(EMPTY_STATS);
    if (u.pathname === "/api/skills/learned") {
      skillsCalls += 1;
      if (skillsCalls === 2) {
        return new Promise<Response>((resolve) => { holdSecondRead = resolve; });
      }
      return jsonResponse({ skills: [], projects: [] });
    }
    return new Response("not found", { status: 404 });
  });

  await mountMemoryPage("/memory?view=skills");
  await settleUntil(() => skillsCalls === 1 && headerRefreshButton()?.getAttribute("aria-label") === "Refresh", "initial skills load");
  await settle(10);

  await act(async () => { headerRefreshButton()!.click(); });
  await settleUntil(() => skillsCalls === 2, "skills refresh request started");
  expect(headerRefreshButton()?.getAttribute("aria-label")).toBe("Refreshing");
  expect(headerRefreshButton()?.disabled).toBe(true);
  expect(headerRefreshButton()?.querySelector("svg")?.getAttribute("class")?.includes("animate-spin")).toBe(true);

  await act(async () => { holdSecondRead!(jsonResponse({ skills: [], projects: [] })); });
  await settleUntil(() => headerRefreshButton()?.getAttribute("aria-label") === "Refresh", "skills refresh finished");
  expect(headerRefreshButton()?.disabled).toBe(false);
});
