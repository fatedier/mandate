import { afterAll, beforeAll, expect, test } from "bun:test";
import { startServer, type RunningServer } from "./helpers/server.js";
import { browserForFile } from "./helpers/browser.js";
import { trackPageErrors } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { waitFor } from "./helpers/wait.js";

// Memory → Browse filters: `+ Filter` cascading popover on desktop (with
// right-side flyout and in-place editable active pill bar), BottomSheet
// drill-down on phones, and compact inline Sort + Search without overflow.
const browser = browserForFile();
let server: RunningServer;
beforeAll(async () => { server = await startServer({ configured: true }); }, 60_000);
afterAll(async () => { server?.cleanup(); });

test("desktop + Filter cascades Scope/Type/Source, updates URL, edits active pills in place, and constrains flyout height at 1280×400", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 400 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/memory?view=browse`);
    await waitFor(page.locator('[data-slot="memory-filter-trigger"]'));

    // Unfiltered: toolbar fits on one line with no pill bar.
    expect(await page.locator('[data-slot="memory-filter-bar"]').count()).toBe(0);
    expect(await pageOverflow(page)).toEqual([]);

    // Open + Filter -> Scope flyout stays within the 400px viewport.
    await page.locator('[data-slot="memory-filter-trigger"]').click();
    await waitFor(page.locator('[data-slot="memory-filter-menu"]'));
    await page.locator('[data-filter-field="scope"]').click();
    const flyout = page.locator('[data-slot="memory-filter-flyout"]');
    await waitFor(flyout);
    const box = await flyout.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(400.5);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1280.5);

    // Select "Yours" -> URL updates and unified pill bar appears.
    await flyout.getByText("Yours", { exact: true }).click();
    await waitFor(page.locator('[data-slot="memory-filter-bar"]'));
    expect(page.url()).toContain("scope=user");
    expect(await page.locator('[data-filter-pill="scope"]').textContent()).toContain("Yours");

    // Edit active pill in place -> switch to "Any project".
    await page.locator('[data-filter-pill="scope"]').click();
    const pillEditor = page.locator('[data-slot="memory-filter-pill-editor"]');
    await waitFor(pillEditor);
    await pillEditor.getByText("Any project", { exact: true }).click();
    await waitFor(page.locator('[data-filter-pill="scope"]', { hasText: "Any project" }));
    expect(page.url()).toContain("scope=project");

    // Clear all hides the pill bar and removes URL filter params.
    await page.locator('[data-slot="memory-filter-bar"]').getByRole("button", { name: "Clear all" }).click();
    await waitFor(page.locator('[data-slot="memory-filter-bar"]'), { state: "detached" });
    expect(page.url()).not.toContain("scope=");
    expect(await pageOverflow(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("phone + Filter uses BottomSheet drill-down cleanly inside short keyboard viewports (390×400) and keeps Search full-width", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 400 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/memory?view=browse`);
    await waitFor(page.locator('[data-slot="memory-filter-trigger"]'));

    // Search sits on its own full-width row below Filter + Sort.
    const layout = await page.evaluate(() => {
      const trigger = document.querySelector<HTMLElement>('[data-slot="memory-filter-trigger"]')!.getBoundingClientRect();
      const sort = document.querySelector<HTMLElement>('[data-slot="memory-filters"] [data-slot="select-trigger"]')!.getBoundingClientRect();
      const search = document.querySelector<HTMLElement>('input[aria-label="Search memories"]')!.getBoundingClientRect();
      return {
        sameTop: Math.abs(trigger.top - sort.top) < 2,
        searchBelow: search.top >= Math.max(trigger.bottom, sort.bottom) - 1,
        searchFullWidth: search.width >= 340
      };
    });
    expect(layout).toEqual({ sameTop: true, searchBelow: true, searchFullWidth: true });

    // Open mobile filter sheet -> drill into Type -> select Knowledge.
    await page.locator('[data-slot="memory-filter-trigger"]').tap();
    const sheet = page.locator('[data-slot="memory-filter-sheet"]');
    await waitFor(sheet);
    await sheet.locator('[data-filter-field="type"]').tap();
    await waitFor(sheet.getByRole("button", { name: "Knowledge" }));
    await sheet.getByRole("button", { name: "Knowledge" }).tap();
    await waitFor(page.locator('[data-filter-pill="type"]', { hasText: "Knowledge" }));
    expect(page.url()).toContain("type=knowledge");
    expect(await pageOverflow(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("320px narrow phone keeps long project filter pill remove button visible with zero overflow", async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  try {
    await page.route("**/api/memory/stats", async (route) => {
      const response = await route.fetch();
      const body = await response.json() as { byProject: Array<{ projectId: string; name: string; count: number }>; projectNames?: Record<string, string> };
      const longName = "project-1-extremely-long-release-automation-tools-workspace";
      await route.fulfill({
        response,
        json: {
          ...body,
          byProject: [{ projectId: "prj_long_1", name: longName, count: 4 }],
          projectNames: { ...body.projectNames, prj_long_1: longName }
        }
      });
    });

    await page.goto(`${server.baseUrl}/memory?view=browse&project=prj_long_1`);
    const removeBtn = page.getByRole("button", { name: "Remove Scope filter" });
    await waitFor(removeBtn);
    const box = await removeBtn.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x + box!.width).toBeLessThanOrEqual(320.5);
    expect(await pageOverflow(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("short landscape touch sheet (667×300) scrolls Source options cleanly and narrow desktop with wide sidebar falls back to inline drill-down inside viewport", async () => {
  // 1. Short touch sheet: every Source option including "Extracted" stays reachable via scrolling.
  const touchCtx = await browser.newContext({ viewport: { width: 667, height: 300 }, isMobile: true, hasTouch: true });
  const touchPage = await touchCtx.newPage();
  touchPage.setDefaultTimeout(5000);
  const touchErrors = trackPageErrors(touchPage);
  try {
    await touchPage.goto(`${server.baseUrl}/memory?view=browse`);
    await waitFor(touchPage.locator('[data-slot="memory-filter-trigger"]'));
    await touchPage.locator('[data-slot="memory-filter-trigger"]').tap();
    const sheet = touchPage.locator('[data-slot="memory-filter-sheet"]');
    await waitFor(sheet);
    await sheet.locator('[data-filter-field="source"]').tap();
    const extracted = sheet.getByRole("button", { name: "Extracted" });
    await waitFor(extracted);
    await extracted.scrollIntoViewIfNeeded();
    const box = await extracted.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y + box!.height).toBeLessThanOrEqual(300.5);
    await extracted.tap();
    await waitFor(touchPage.locator('[data-filter-pill="source"]', { hasText: "Extracted" }));
    expect(touchErrors).toEqual([]);
  } finally {
    await touchCtx.close();
  }

  // 2. 870px desktop with 420px sidebar: insufficient room to the right of + Filter
  //    switches automatically to inline drill-down so the editor never clips off-screen.
  const narrowCtx = await browser.newContext({ viewport: { width: 870, height: 700 } });
  const narrowPage = await narrowCtx.newPage();
  narrowPage.setDefaultTimeout(5000);
  const narrowErrors = trackPageErrors(narrowPage);
  try {
    await narrowPage.addInitScript(() => {
      window.localStorage.setItem("mandate.ui", JSON.stringify({ state: { sidebarWidth: 420 }, version: 0 }));
    });
    await narrowPage.goto(`${server.baseUrl}/memory?view=browse`);
    await waitFor(narrowPage.locator('[data-slot="memory-filter-trigger"]'));
    await narrowPage.locator('[data-slot="memory-filter-trigger"]').click();
    const menu = narrowPage.locator('[data-slot="memory-filter-menu"]');
    await waitFor(menu);
    await menu.locator('[data-filter-field="scope"]').click();
    await waitFor(menu.getByPlaceholder("Search scope or project…"));
    const menuBox = await menu.boundingBox();
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(870.5);
    expect(await narrowPage.locator('[data-slot="memory-filter-flyout"]').count()).toBe(0);
    expect(narrowErrors).toEqual([]);
  } finally {
    await narrowCtx.close();
  }
});
