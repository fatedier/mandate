import { afterAll, beforeAll, test } from "bun:test";
import type { Page } from "playwright";
import type { RunningServer } from "./helpers/server.js";
import { startTouchHarness, stopTouchHarness, onPhone, expectFit, phoneFit, deviceFit, runTouchVariants, PHONE, NARROW } from "./helpers/touch-targets";
import { openLane, openTrigger, pickModelOption } from "./helpers/routing.js";
import { waitFor } from "./helpers/wait.js";

// Touch targets: Settings. The rule and the measurement are in
// helpers/touch-targets.ts.
let server: RunningServer;
beforeAll(async () => {
  const harness = await startTouchHarness({ server: true });
  server = harness.server!;
}, 60_000);
afterAll(stopTouchHarness);

test("Settings: general, providers, routing, embeddings, voice, and a section with unsaved edits", async () => {
  // A provider's page, opened from its row (drawn after the tabs this state
  // waited for, so the tap waits for it).
  const openProvider = async (page: Page, name = "openai") => {
    await page.locator(`[data-provider-row="${name}"]`).tap();
    await waitFor(page.locator('[data-slot="provider-page"]'));
  };
  // Provider checks hit a closed port. Failed checks and configured-only
  // catalogs cannot supply a cached answer to another context.
  await runTouchVariants([
    ...["", "?tab=providers", "?tab=routing", "?tab=routing&route=embeddings", "?tab=voice"].map((tab) =>
      phoneFit(`settings${tab}`, `${server.baseUrl}/settings${tab}`, '[data-slot="page-tabs"]')),
    // An edit shows the section's Save at the bottom of its panel.
    phoneFit("settings, an unsaved edit", `${server.baseUrl}/settings`, '[data-slot="page-tabs"]', async (page) => {
      await page.locator('#compression-threshold').fill("123456");
      // In view: a control scrolled out of the page is not measured.
      await page.getByRole("button", { name: "Save" }).first().scrollIntoViewIfNeeded();
    }),
    // A tier card opened: its chain body and controls.
    phoneFit("settings, a route's row opened", `${server.baseUrl}/settings?tab=routing`, '[data-slot="page-tabs"]', async (page) => {
      await openLane(page, "worker", "tap");
      await waitFor(page.locator('[data-route="worker"] [data-slot="route-follows"]'));
    }),
    phoneFit("settings, a route's model picker opened", `${server.baseUrl}/settings?tab=routing`, '[data-slot="page-tabs"]', async (page) => {
      await openTrigger(page, "default", "tap");
      await waitFor(page.locator('[data-slot="route-model-picker"]'));
    }),
    phoneFit("settings, a provider's page", `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page);
      await page.locator("[data-model-row]").first().scrollIntoViewIfNeeded();
    }),
    deviceFit("settings, a provider's page at 320", NARROW, `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page);
      await page.locator("[data-model-row]").last().scrollIntoViewIfNeeded();
    }),
    // A model's inline editor, then the inline catalog to add some.
    phoneFit("settings, a model's inline editor", `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page);
      await page.locator('[data-model-row="gpt-5.5"] button[aria-expanded]').tap();
      await waitFor(page.locator('[data-slot="model-editor"]').getByRole("button", { name: "Save" }));
    }),
    phoneFit("settings, adding models", `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page);
      await page.getByRole("button", { name: "Add models" }).tap();
      await waitFor(page.locator('[data-slot="add-models-panel"]').getByRole("button", { name: "Cancel" }));
    }),
    // A search typed: Clear in the field, results as rows.
    // A refresh that fails keeps what loaded, with a Retry.
    phoneFit("settings, a refresh failed", `${server.baseUrl}/settings`, '[data-slot="page-tabs"]', async (page) => {
      await page.getByRole("button", { name: "Refresh settings" }).tap();
      await waitFor(page.getByRole("button", { name: "Retry" }));
    }, async (page) => {
      let reads = 0;
      await page.route("**/api/settings/config", (route) => route.request().method() === "GET" && ++reads > 1
        ? route.fulfill({ status: 500, json: { error: "config unreadable" } })
        : route.fallback());
    }),
    // That failure with a search typed, on a 430px phone: Retry's line sits
    // right under the search field.
    deviceFit("settings, a refresh failed while searching at 430", { ...PHONE, viewport: { width: 430, height: 932 } }, `${server.baseUrl}/settings`, '[data-slot="page-tabs"]', async (page) => {
      await page.getByRole("button", { name: "Refresh settings" }).tap();
      await waitFor(page.getByRole("button", { name: "Retry" }));
      await page.getByRole("combobox", { name: "Search settings" }).fill("model");
      await waitFor(page.getByRole("button", { name: "Clear search" }));
    }, async (page) => {
      let reads = 0;
      await page.route("**/api/settings/config", (route) => route.request().method() === "GET" && ++reads > 1
        ? route.fulfill({ status: 500, json: { error: "HTTP 500" } })
        : route.fallback());
    }),
    deviceFit("settings, adding models at 320", NARROW, `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page);
      await page.getByRole("button", { name: "Add models" }).tap();
      await waitFor(page.locator('[data-slot="add-models-panel"]').getByRole("button", { name: "Refresh" }));
    }),
    phoneFit("settings, searching", `${server.baseUrl}/settings`, '[data-slot="page-tabs"]', async (page) => {
      await page.getByRole("combobox", { name: "Search settings" }).fill("model");
      await waitFor(page.getByRole("button", { name: "Clear search" }));
    }),
    // Provider x: a one-letter name, one short model.
    phoneFit("settings, provider x's page", `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page, "x");
      await page.locator('[data-model-row="x-1"]').scrollIntoViewIfNeeded();
    }),
    // A provider in use: its menu says why it cannot be removed.
    phoneFit("settings, a provider in use, its menu", `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page);
      await page.getByRole("button", { name: "Provider actions" }).tap();
      await waitFor(page.locator('[data-slot="remove-blocked"]'));
    }),
    // A confirmation dialog: on a phone its buttons stack. Provider x is not
    // in use, so it can be removed.
    phoneFit("settings, removing a provider", `${server.baseUrl}/settings?tab=providers`, '[data-slot="page-tabs"]', async (page) => {
      await openProvider(page, "x");
      await page.getByRole("button", { name: "Provider actions" }).tap();
      await page.getByRole("menuitem", { name: "Remove provider…" }).tap();
      await waitFor(page.getByRole("dialog").getByRole("button", { name: "Cancel" }));
    }),
  ]);
  // A route of two steps: each row's model, effort, tier, and ⋯ step actions menu
  // (last: the step added is saved, and stays on the default route).
  expectFit("settings, a route of two steps, each row's controls", await onPhone(`${server.baseUrl}/settings?tab=routing`, '[data-slot="page-tabs"]', async (page) => {
    await openLane(page, "default", "tap");
    await page.locator('[data-route="default"] [data-add-step]').tap();
    await pickModelOption(page, "openai/gpt-5.6-sol", "tap");
    await waitFor(page.locator('[data-route="default"] [data-slot="step-card"]').nth(1).locator('[data-slot="step-actions"]'));
  }));
}, 120_000);
