import { expect, test } from "bun:test";
import type { Page } from "playwright";
import { startWorkspaceFixture, THREAD_ID } from "./helpers/workspace-fixture";
import { browserForFile } from "./helpers/browser";
import { trackPageErrors } from "./helpers/page-diagnostics";
import { settle } from "./helpers/settle";
import { waitFor } from "./helpers/wait.js";

// On a phone the worker sheet is a step in the history: the
// phone's Back closes it before it leaves the thread. Before, the sheet was
// not a step: Back from it went to whatever page came before the thread.
// The browser's own history is the thing under test, so this runs in one.

const browser = browserForFile();
const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
const THREAD = `/threads/${THREAD_ID}`;

async function setup() {
  const fixture = startWorkspaceFixture();
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  const sheet = page.locator('[data-slot="worker-sheet"]');
  const where = () => { const u = new URL(page.url()); return u.pathname + u.search; };
  const back = async () => { await page.goBack(); };
  /** Personal agent first, so Back from the thread has somewhere to go. */
  const arrive = async (path: string) => {
    await page.goto(`${fixture.baseUrl}/agent`);
    await waitFor(page.getByRole("button", { name: "Open navigation" }));
    await page.goto(fixture.baseUrl + path);
    await waitFor(page.getByPlaceholder("Message the manager…"));
  };
  return { fixture, context, page, errors, sheet, where, back, arrive, close: async () => { await context.close(); fixture.stop(); } };
}
/** Until the history's entry is the sheet's step (`true`) or not (`false`):
 *  the router keeps a location's state under `usr`, and the sheet marks its
 *  step there (SHEET_STEP in sheet-back-step.ts). */
const onStep = (page: Page, step: boolean) => page.waitForFunction((step) => {
  const state = history.state as { usr?: { workerSheet?: unknown } | null } | null;
  return (state?.usr?.workerSheet === true) === step;
}, step);
const openWorkers = async (page: Page) => {
  await page.getByRole("button", { name: "Panel", exact: true }).tap();
  await waitFor(page.locator('[data-slot="worker-sheet"]'));
  await onStep(page, true);
};

test("Back closes the sheet and stays on the thread; from a canvas it goes canvas, sheet, thread, Home", async () => {
  const env = await setup();
  const { page, sheet, where, back } = env;
  const canvas = page.getByRole("dialog", { name: "Canvas", exact: true });
  try {
    await env.arrive(THREAD);
    await openWorkers(page);
    await back();
    await waitFor(sheet, { state: "detached" });
    expect(where()).toBe(THREAD);
    await waitFor(page.getByPlaceholder("Message the manager…"));

    // Down the whole way: the worker, its Canvases, the report.
    await openWorkers(page);
    await sheet.locator('[data-worker="zoom-worker"]').tap();
    await page.locator('[data-slot="worker-tabs"]').getByText("Canvases", { exact: true }).first().tap();
    await page.getByRole("button", { name: "Open report: Workspace canvas", exact: true }).tap();
    await waitFor(canvas);
    expect(where()).toBe("/canvas/zoom-canvas");

    await back();
    await waitFor(canvas, { state: "detached" });
    expect(where()).toBe(THREAD);
    // The sheet is as it was, on Canvases.
    await waitFor(sheet.getByRole("button", { name: "Open report: Workspace canvas", exact: true }));

    await back();
    await waitFor(sheet, { state: "detached" });
    expect(where()).toBe(THREAD);

    await back();
    expect(where()).toBe("/agent");
    expect(env.errors).toEqual([]);
  } finally {
    await env.close();
  }
}, 60000);

test("a sheet closed by its Close leaves no step behind: one Back then leaves the thread", async () => {
  const env = await setup();
  const { page, sheet, where, back } = env;
  try {
    await env.arrive(THREAD);
    await openWorkers(page);
    await sheet.getByRole("button", { name: "Close", exact: true }).tap();
    await waitFor(sheet, { state: "detached" });
    await onStep(page, false);
    expect(where()).toBe(THREAD);
    await back();
    expect(where()).toBe("/agent");
    // Forward comes back to the thread, with no sheet.
    await page.goForward();
    await waitFor(page.getByPlaceholder("Message the manager…"));
    await settle(page);
    expect(await sheet.count()).toBe(0);
    expect(env.errors).toEqual([]);
  } finally {
    await env.close();
  }
}, 60000);

test("a worker opened by ?worker= is a step for the address without it: Back shows the thread, not the worker again", async () => {
  const env = await setup();
  const { page, sheet, where, back } = env;
  try {
    await env.arrive(`${THREAD}?worker=zoom-worker`);
    await waitFor(sheet.locator('[data-worker-tab="zoom-worker"][aria-selected="true"]'));
    // The address lets go of ?worker=, and the sheet adds its history step
    // asynchronously after opening; Back must wait for that step as openWorkers does.
    await page.waitForURL((url) => url.pathname + url.search === THREAD);
    await onStep(page, true);
    expect(where()).toBe(THREAD);
    await back();
    await waitFor(sheet, { state: "detached" });
    expect(where()).toBe(THREAD);
    await settle(page);
    expect(await sheet.count()).toBe(0);
    await back();
    expect(where()).toBe("/agent");
    expect(env.errors).toEqual([]);
  } finally {
    await env.close();
  }
}, 60000);

// Turned on its side a phone is wide enough for the desktop layout, which has
// no sheet: the sheet closes. Under an open canvas its step must wait: the
// history's top entry is the canvas's, and taking a step back there would
// close the canvas being read.
test("turning the phone while a canvas is open keeps the canvas; the sheet's step goes when the canvas does", async () => {
  const env = await setup();
  const { page, sheet, where, back } = env;
  const canvas = page.getByRole("dialog", { name: "Canvas", exact: true });
  try {
    await env.arrive(`${THREAD}?worker=zoom-worker`);
    await waitFor(sheet.locator('[data-worker-tab="zoom-worker"][aria-selected="true"]'));
    await page.waitForURL((url) => url.pathname + url.search === THREAD);
    await onStep(page, true);
    await page.locator('[data-slot="worker-tabs"]').getByText("Canvases", { exact: true }).first().tap();
    await page.getByRole("button", { name: "Open report: Workspace canvas", exact: true }).tap();
    await waitFor(canvas);

    await page.setViewportSize({ width: 844, height: 390 });
    await waitFor(sheet, { state: "detached" });
    await settle(page);
    await waitFor(canvas);
    expect(where()).toBe("/canvas/zoom-canvas");

    await back();
    await waitFor(canvas, { state: "detached" });
    await onStep(page, false);
    // The wide layout: no sheet, and its step is gone with it.
    expect(where()).toBe(THREAD);
    expect(await sheet.count()).toBe(0);
    await back();
    expect(where()).toBe("/agent");
    expect(env.errors).toEqual([]);
  } finally {
    await env.close();
  }
}, 60000);
