import { expect, test } from "bun:test";
import { chromium, type Locator, type Page } from "playwright";
import type { WorkerChangedFileDto, WorkerChangesResponse } from "../src/shared/api-contracts";
import { startWorkspaceFixture, THREAD_ID, workerPath } from "./helpers/workspace-fixture";
import { browserForFile } from "./helpers/browser";
import { look } from "./helpers/page-diagnostics.js";
import { waitFor } from "./helpers/wait.js";

// The Changes tab lays out by its own width, not by "is this a phone". In the
// thread page's worker panel at a 1440 half split (603px) the desktop layout
// kept its 240px list and split the diff into two 120px columns: 16
// characters a side, 43 of 45 lines wrapped mid-word.
const browser = browserForFile();

const STREAM = "pkg/rendering/pagecaching/cache/expiry.go";
const files: WorkerChangedFileDto[] = [STREAM, "engine/planner.go"].map((file) => ({
  path: file, oldPath: null, status: "M", additions: 3, deletions: 1,
  binary: false, uncommitted: true, untracked: false
}));
const list: WorkerChangesResponse = {
  compare: "head", baseRef: "HEAD", mergeBase: "same-head", head: "same-head",
  files, totalAdditions: 6, totalDeletions: 2
};
const LONG = '\t\tc.storage.logger.Printf("[WARN] cache: entry %d expired with %d bytes pending", c.id, c.pending.Len())';
const patch = {
  path: STREAM, truncated: false, binary: false,
  patch: [
    "@@ -118,5 +118,6 @@ func (c *Cache) Evict() error {",
    " \tc.stateLock.Lock()",
    " \tswitch c.state {",
    "-\t\tclose(c.doneCh)",
    "+\t\tc.sweepOnce.Do(func() { close(c.doneCh) })",
    `+${LONG}`,
    " \t}",
    ""
  ].join("\n")
};

async function open(page: Page, url: string, answer: { list: WorkerChangesResponse; patch: typeof patch } = { list, patch }) {
  await page.route("**/api/workers/zoom-worker/changes**", async (route) => {
    const isFile = new URL(route.request().url()).pathname.endsWith("/file");
    await route.fulfill({ json: isFile ? answer.patch : answer.list });
  });
  await page.goto(url);
}

const PANEL = '[data-slot="worker-panel"]';
const ACTION_TIMEOUT = 5000;

/** Check panel motion and mounted content on browser frames to avoid click retry backoff.
 * The pointer click keeps Playwright's actionability checks within the same deadline. */
async function clickInPanel(page: Page, target: Locator, selector?: string) {
  const deadline = performance.now() + ACTION_TIMEOUT;
  try {
    const ready = await page.waitForFunction(({ panel, selector }) => {
      const pane = document.querySelector(panel);
      return pane !== null && (!selector || pane.querySelector(selector) !== null)
        && pane.getAnimations().every((animation) => !animation.pending && animation.playState !== "running");
    }, { panel: PANEL, selector }, { timeout: ACTION_TIMEOUT });
    await ready.dispose();
  } catch (cause) {
    throw new Error(`Worker panel did not settle for ${target}`, { cause });
  }
  await target.click({ timeout: Math.max(1, deadline - performance.now()) });
}

async function chooseChangesTab(page: Page) {
  const tab = page.locator(PANEL).getByRole("tab", { name: "Changes", exact: true });
  await clickInPanel(page, tab, '[data-slot="worker-tabs"]');
}

async function chooseFile(page: Page, path: string) {
  const selector = `[id="change-${path}"]`;
  await clickInPanel(page, page.locator(PANEL).locator(selector), selector);
}

/** The panel given the whole row (its maximize), as wide as the row is. */
async function whole(page: Page) {
  const maximize = page.locator(PANEL).getByRole("button", { name: "Maximize panel" });
  await clickInPanel(page, maximize, 'button[aria-label="Maximize panel"]');
}

/** What the tab chose, and whether the code reads one line per line. */
async function shape(page: Page) {
  return page.evaluate(() => {
    const tab = document.querySelector('[data-slot="changes-tab"]')!;
    const diff = tab.querySelector('[aria-label="File diff"]');
    const lines = [...tab.querySelectorAll<HTMLElement>('[data-slot="diff-line"]')];
    const scroller = lines[0]?.closest<HTMLElement>(".overflow-x-auto") ?? null;
    const codeCells = [...(diff?.querySelectorAll<HTMLElement>("table td:nth-child(2)") ?? [])];
    return {
      tabWidth: Math.round(tab.getBoundingClientRect().width),
      listBeside: tab.querySelector('aside[aria-label="Changed files"]') !== null,
      fileBar: tab.querySelector('[aria-label="Back to changed files"]') !== null,
      split: diff?.querySelector("table") !== null && diff !== null,
      lineHeights: [...new Set(lines.map((line) => Math.round(line.getBoundingClientRect().height)))],
      lineCount: lines.length,
      scrollerWidth: scroller?.clientWidth ?? 0,
      scrolls: scroller ? scroller.scrollWidth > scroller.clientWidth : false,
      codeCellWidth: codeCells.length ? Math.round(codeCells[0]!.getBoundingClientRect().width) : 0
    };
  });
}

test("the worker panel at a half split drills in: the list, then one file across the panel, unified", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  try {
    await open(page, `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`);
    const panel = page.locator('[data-slot="worker-panel"]');
    await chooseChangesTab(page);
    await waitFor(panel.locator(`[id="change-${STREAM}"]`));
    const list = await shape(page);
    expect(list.tabWidth).toBeLessThan(816);
    expect(list.listBeside).toBe(false);
    await look(page, "panel-list");

    await panel.locator(`[id="change-${STREAM}"]`).click();
    await waitFor(panel.getByText("c.sweepOnce.Do", { exact: false }));
    const file = await shape(page);
    expect(file.fileBar).toBe(true);
    expect(file.split).toBe(false);
    // Every line one row tall: nothing wraps; the long one scrolls instead.
    expect(file.lineCount).toBe(6);
    expect(file.lineHeights).toEqual([20]);
    expect(file.scrolls).toBe(true);
    // And the diff has the panel's width, not what a list beside it leaves.
    expect(file.scrollerWidth).toBeGreaterThan(file.tabWidth - 40);
    await look(page, "panel-file");
  } finally {
    await page.close();
    fixture.stop();
  }
}, 20_000);

test("the worker panel given a 1440 row keeps the list beside a unified diff", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  try {
    await open(page, `${fixture.baseUrl}${workerPath("changes")}`);
    await whole(page);
    await waitFor(page.locator('[data-slot="changes-tab"] aside'));
    await chooseFile(page, STREAM);
    await waitFor(page.getByText("c.sweepOnce.Do", { exact: false }));
    const seen = await shape(page);
    expect(seen.listBeside).toBe(true);
    expect(seen.fileBar).toBe(false);
    expect(seen.split).toBe(false);
    expect(seen.lineCount).toBe(6);
    expect(seen.lineHeights).toEqual([20]);
    await look(page, "panel-whole-1440");
  } finally {
    await page.close();
    fixture.stop();
  }
}, 20_000);

test("a wide screen splits the diff, 80 columns a side", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 2560, height: 1200 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  try {
    await open(page, `${fixture.baseUrl}${workerPath("changes")}`);
    await whole(page);
    await waitFor(page.locator('[data-slot="changes-tab"] aside'));
    await chooseFile(page, STREAM);
    await waitFor(page.getByText("c.sweepOnce.Do", { exact: false }).first());
    const seen = await shape(page);
    expect(seen.listBeside).toBe(true);
    expect(seen.split).toBe(true);
    // 80 monospace columns at the diff's 13px, plus the cell's 16px padding.
    expect(seen.codeCellWidth).toBeGreaterThanOrEqual(Math.floor(80 * 7.83) + 16);
    await look(page, "panel-whole-2560");
  } finally {
    await page.close();
    fixture.stop();
  }
}, 20_000);

/** The layout, sampled every frame for `frames` frames: how often it flipped. */
async function flipsOver(page: Page, frames: number) {
  return page.evaluate((count) => new Promise<{ flips: number; beside: boolean }>((resolve) => {
    let last: boolean | null = null;
    let flips = 0;
    let seen = 0;
    const tick = () => {
      const beside = document.querySelector('[data-slot="changes-tab"] aside') !== null;
      if (last !== null && beside !== last) flips++;
      last = beside;
      if (++seen < count) requestAnimationFrame(tick);
      else resolve({ flips, beside });
    };
    requestAnimationFrame(tick);
  }), frames);
}

test("with scrollbars that take width, a tab near a threshold settles instead of switching every frame", async () => {
  // The layout changes the tab's height, and a scrollbar that comes and goes
  // with it changes its width by ~15px: just past the threshold, beside the
  // list → taller → scrollbar → narrower → drilled in → no scrollbar → wider…
  const withScrollbars = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
  const fixture = startWorkspaceFixture();
  const page = await withScrollbars.newPage({ viewport: { width: 1880, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  const tall = { ...patch, patch: ["@@ -1,120 +1,120 @@", ...Array.from({ length: 120 }, (_, i) => ` line ${i + 1}`), ""].join("\n") };
  try {
    await open(page, `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, { list, patch: tall });
    const panel = page.locator('[data-slot="worker-panel"]');
    await chooseChangesTab(page);
    await waitFor(panel.locator(`[id="change-${STREAM}"]`));
    const layouts = new Set<boolean>();
    // An 8px step always lands inside the ~15px band a scrollbar opens up, and
    // a layout that flips every frame shows it within 12.
    for (let width = 1880; width <= 2000; width += 8) {
      await page.setViewportSize({ width, height: 900 });
      const seen = await flipsOver(page, 12);
      layouts.add(seen.beside);
      // One switch as the width crosses a threshold; never back and forth.
      expect({ width, flips: seen.flips }).toEqual({ width, flips: Math.min(seen.flips, 1) });
    }
    // The sweep crossed the threshold: both layouts were on screen.
    expect([...layouts].sort()).toEqual([false, true]);
  } finally {
    await page.close();
    await withScrollbars.close();
    fixture.stop();
  }
}, 60_000);

/** A list longer than the panel, and a file far down it. */
const MANY: WorkerChangedFileDto[] = Array.from({ length: 70 }, (_, i) => ({
  path: `pkg/file_${String(i).padStart(2, "0")}.go`, oldPath: null, status: "M", additions: 1, deletions: 1,
  binary: false, uncommitted: true, untracked: false
}));
const FAR_DOWN = MANY[64]!.path;

/** Until the list beside the diff shows the open file's row. */
const currentRowInView = (page: Page) => page.waitForFunction(() => {
  const aside = document.querySelector('[data-slot="changes-tab"] aside')!;
  const row = aside.querySelector('[aria-current="true"]');
  if (!row) return false;
  const a = aside.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  // "nearest" can leave it flush with an edge: allow the subpixel.
  return r.top >= a.top - 1 && r.bottom <= Math.min(a.bottom, window.innerHeight) + 1;
}, undefined, { timeout: 2000 });

test("a file opened drilled in shows its row when the list comes back beside the diff", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  try {
    await open(page, `${fixture.baseUrl}${workerPath("changes")}`,
      { list: { ...list, files: MANY, totalAdditions: 70, totalDeletions: 70 }, patch });
    // The panel at a half split, drilled in: the file chosen far down the
    // list shows alone.
    await chooseFile(page, FAR_DOWN);
    await waitFor(page.getByRole("button", { name: "Back to changed files", exact: true }));
    await whole(page);
    await waitFor(page.locator('[data-slot="changes-tab"] aside'));
    await currentRowInView(page);
    expect(await page.locator('[data-slot="changes-tab"] aside [aria-current="true"]').getAttribute("id")).toBe(`change-${FAR_DOWN}`);
  } finally {
    await page.close();
    fixture.stop();
  }
}, 20_000);

test("the row still comes into view when the list is reloading as the tab widens", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  // The branch comparison's list is held until released.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/workers/zoom-worker/changes**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/file")) return route.fulfill({ json: patch });
    const branch = url.searchParams.get("compare") === "branch";
    if (branch) await held;
    await route.fulfill({ json: { ...list, compare: branch ? "branch" : "head", files: MANY, totalAdditions: 70, totalDeletions: 70 } });
  });
  try {
    await page.goto(`${fixture.baseUrl}${workerPath("changes")}`);
    // Drilled in at a half split, a file far down the list chosen.
    await chooseFile(page, FAR_DOWN);
    await waitFor(page.getByRole("button", { name: "Back to changed files", exact: true }));
    await page.getByRole("button", { name: "Since base", exact: true }).click();
    await waitFor(page.locator('[data-slot="changes-tab"] [data-slot="loading-line"]'));
    await whole(page);
    // The layout has left drill-in while the list is still loading; only then
    // does the list arrive.
    await waitFor(page.locator('[data-slot="changes-tab"][data-layout="unified"]'));
    expect(await page.locator('[data-slot="changes-tab"] [data-slot="loading-line"]').isVisible()).toBe(true);
    release();
    await waitFor(page.locator('[data-slot="changes-tab"] aside'));
    await currentRowInView(page);
  } finally {
    await page.close();
    fixture.stop();
  }
}, 20_000);

test("a refresh beside the list leaves the list where it was scrolled", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  let lists = 0;
  await page.route("**/api/workers/zoom-worker/changes**", async (route) => {
    if (new URL(route.request().url()).pathname.endsWith("/file")) return route.fulfill({ json: patch });
    lists++;
    await route.fulfill({ json: { ...list, files: MANY, totalAdditions: 69 + lists, totalDeletions: 70 } });
  });
  try {
    await page.goto(`${fixture.baseUrl}${workerPath("changes")}`);
    await whole(page);
    const aside = page.locator('[data-slot="changes-tab"] aside');
    await waitFor(aside);
    // A file far down the list chosen scrolled the list once; the reader
    // scrolls back to the top.
    await chooseFile(page, FAR_DOWN);
    await page.waitForFunction(() => document.querySelector('[data-slot="changes-tab"] aside')!.scrollTop > 0);
    await aside.evaluate((element) => { element.scrollTop = 0; });
    await page.getByRole("button", { name: "Refresh changes", exact: true }).click();
    await waitFor(page.getByText("+71", { exact: true }));
    await page.waitForTimeout(100);
    expect(await aside.evaluate((element) => element.scrollTop)).toBe(0);
  } finally {
    await page.close();
    fixture.stop();
  }
}, 20_000);

test("the row comes into view when a retry brings the list back after an error", async () => {
  const fixture = startWorkspaceFixture();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(ACTION_TIMEOUT);
  let lists = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/workers/zoom-worker/changes**", async (route) => {
    if (new URL(route.request().url()).pathname.endsWith("/file")) return route.fulfill({ json: patch });
    lists++;
    if (lists === 2) return route.fulfill({ status: 500, json: { error: "git failed" } });
    if (lists === 3) await held;
    await route.fulfill({ json: { ...list, files: MANY, totalAdditions: 70, totalDeletions: 70 } });
  });
  try {
    await page.goto(`${fixture.baseUrl}${workerPath("changes")}`);
    // Drilled in at a half split, a file far down the list chosen.
    await chooseFile(page, FAR_DOWN);
    await waitFor(page.getByRole("button", { name: "Back to changed files", exact: true }));
    await page.getByRole("button", { name: "Refresh changes", exact: true }).click();
    await waitFor(page.getByRole("button", { name: "Retry", exact: true }));
    // Widened on the error screen (the panel given the row), then Retry: the
    // list it kept comes back while the retried request is still out.
    await whole(page);
    await waitFor(page.locator('[data-slot="changes-tab"][data-layout="unified"]'));
    await clickInPanel(page, page.getByRole("button", { name: "Retry", exact: true }));
    await waitFor(page.locator('[data-slot="changes-tab"] aside'));
    await currentRowInView(page);
  } finally {
    release();
    await page.close();
    fixture.stop();
  }
}, 20_000);
