import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import type { MemoryStatsResponse } from "@shared/api-contracts";
import { MemoryPage } from "@/routes/memory/MemoryPage";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider, PaneHeaderTitleSlot } from "@/shell/pane-header-slots";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";

/**
 * The Memory page frame: refresh portals into the pane header
 * band, the view switcher is the shared pill strip, and the column is the one
 * every other page uses. happy-dom performs no layout, so the assertions read
 * DOM shape and classes, never boxes.
 */

const EMPTY_STATS: MemoryStatsResponse = {
  totals: { available: 0, archived: 0, total: 0 },
  byScope: { user: 0, project: 0 },
  byType: { preference: 0, knowledge: 0 },
  byProject: [],
  projectNames: {}
};

async function mountMemoryPage(initialEntry: string, withTitleSlot = false) {
  return mountAsync(
    <MemoryRouter initialEntries={[initialEntry]}>
      <PaneHeaderSlotsProvider>
        {withTitleSlot && <PaneHeaderTitleSlot />}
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

test("desktop portals Memory views nav into PaneHeaderTitleSlot while phone keeps body PillTabs", async () => {
  mockFetch((call) => {
    const u = new URL(call.url, "http://x");
    if (u.pathname === "/api/memory/stats") return jsonResponse(EMPTY_STATS);
    if (u.pathname === "/api/skills/learned") return jsonResponse({ skills: [], projects: [] });
    if (u.pathname === "/api/memory/entries") return jsonResponse({ entries: [], total: 0, limit: 50, offset: 0 });
    return jsonResponse({});
  });

  const desktop = await mountMemoryPage("/memory?view=skills", true);
  await settle(10);
  const headerNav = desktop.host.querySelector('[data-slot="pane-title"] nav[aria-label="Memory views"]');
  expect(headerNav !== null).toBe(true);
  expect(desktop.host.querySelector('[data-slot="page-column"] [data-slot="page-tabs"]') === null).toBe(true);
  const browseBtn = [...headerNav!.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Browse")!;
  await act(async () => { browseBtn.click(); });
  expect(browseBtn.getAttribute("aria-current")).toBe("page");

  runCleanups();
  onCleanup(fakePhoneWidth());
  const mobile = await mountMemoryPage("/memory?view=skills", true);
  await settle(10);
  expect(mobile.host.querySelector('[data-slot="pane-title"] nav[aria-label="Memory views"]') === null).toBe(true);
  expect(mobile.host.querySelector('[data-slot="page-column"] nav[aria-label="Memory views"]') !== null).toBe(true);
});
