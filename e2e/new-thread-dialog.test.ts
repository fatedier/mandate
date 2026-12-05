import { afterAll, beforeAll, expect, test } from "bun:test";
import { startServer, type RunningServer } from "./helpers/server";
import { browserForFile } from "./helpers/browser";
import { trackPageErrors } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { waitFor } from "./helpers/wait.js";

const browser = browserForFile();
let server: RunningServer;

beforeAll(async () => {
  server = await startServer({ configured: true });
}, 60_000);

afterAll(async () => {
  server?.cleanup();
});

test("landing on / opens Personal agent; sidebar + New thread keeps draft across close/reopen and starts a thread", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(10_000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/`);
    await page.waitForURL((url) => url.pathname === "/agent");
    expect(await page.locator('[data-slot="new-thread"]').count()).toBe(0);

    const plus = page.locator('aside [data-slot="new-thread-trigger"]');
    await waitFor(plus);
    await plus.click();

    const dialog = page.locator('[data-slot="new-thread-dialog"]');
    await waitFor(dialog);
    const input = dialog.locator("#new-thread-composer");
    await waitFor(input);
    await input.fill("Check release checklist");

    // Closing and reopening preserves the draft.
    await page.keyboard.press("Escape");
    await waitFor(dialog, { state: "detached" });
    await plus.click();
    await waitFor(dialog);
    expect(await dialog.locator("#new-thread-composer").inputValue()).toBe("Check release checklist");

    // Submitting closes the dialog and opens the new thread.
    await dialog.getByRole("button", { name: "Start thread" }).click();
    await page.waitForURL(/\/threads\/thr_/);
    await waitFor(dialog, { state: "detached" });
    await waitFor(page.locator('[data-slot="bubble-text"]', { hasText: "Check release checklist" }));
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 45_000);

test("on a phone, Threads + inside the drawer closes the drawer and opens the New thread sheet; /threads header also opens it", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/`);
    await page.waitForURL((url) => url.pathname === "/agent");

    await page.getByRole("button", { name: "Open navigation" }).tap();
    const drawerPlus = page.locator('[role="dialog"] [data-slot="new-thread-trigger"]');
    await waitFor(drawerPlus);
    await drawerPlus.tap();

    const sheet = page.locator('[data-slot="new-thread-dialog"]');
    await waitFor(sheet);
    await waitFor(sheet.locator("#new-thread-composer"));
    expect(await pageOverflow(page)).toEqual([]);

    await sheet.getByRole("button", { name: "Close" }).tap();
    await waitFor(sheet, { state: "detached" });

    // /threads header button also opens the sheet.
    await page.goto(`${server.baseUrl}/threads`);
    const headerNew = page.locator('[data-slot="new-thread-trigger"]').first();
    await waitFor(headerNew);
    await headerNew.tap();
    await waitFor(sheet);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 45_000);
