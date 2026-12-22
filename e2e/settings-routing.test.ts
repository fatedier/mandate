import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { pageOverflow } from "./helpers/page-overflow.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { browserForFile } from "./helpers/browser.js";
import { look, trackPageErrors } from "./helpers/page-diagnostics.js";
import { openLane, openNested, openTrigger, pickModelOption } from "./helpers/routing.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { waitFor } from "./helpers/wait.js";

// Settings › Routing (v3): 5 core tier cards with nested role overrides,
// compound model/inheritance pickers, vertical ordered steppers, immediate
// saves, inline effort/tier menus, drag-to-reorder, and Undo toasts.
const browser = browserForFile();
let server: RunningServer;

beforeAll(async () => {
  server = await startServer({
    configured: true,
    seed(dataDir) {
      const file = path.join(dataDir, "config.json");
      const config = flatFromFile(JSON.parse(fs.readFileSync(file, "utf8"))) as Record<string, any>;
      config.models.providers.openai.models = ["gpt-5.5", "gpt-5.5-mini", "gpt-5.5-nano"].map((id) => ({
        id,
        input: ["text"],
        supportsReasoning: true
      }));
      fs.writeFileSync(file, JSON.stringify(fileFromFlat(config), null, 2));
    }
  });
}, 60_000);

afterAll(() => {
  server?.cleanup();
});

async function loadRouting(page: Page, navigation: "goto" | "reload" = "goto"): Promise<void> {
  if (navigation === "reload") await page.reload();
  else await page.goto(`${server.baseUrl}/settings?tab=routing`);
  await page.waitForFunction(
    () => document.querySelector('[data-routing-item="default"], [data-route="default"], [data-route="dream"], [data-route="worker"], [data-route="fast"], [data-route="judgements"]') !== null
  );
}

async function waitForOpenMenu(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const surface = document.querySelector('[data-slot="dropdown-menu-content"][data-state="open"]');
    return surface !== null && surface.getAnimations().length === 0;
  });
}

async function savedDefault(): Promise<unknown> {
  const response = await fetch(`${server.baseUrl}/api/settings/config`);
  return ((await response.json()) as { models: { default: unknown } }).models.default;
}

const titles = (cards: import("playwright").Locator) =>
  cards.evaluateAll((els) => els.map((el) => el.getAttribute("title")));

async function savedDefaultBecomes(expected: unknown): Promise<unknown> {
  let saved: unknown;
  for (let i = 0; i < 40; i++) {
    saved = await savedDefault();
    if (JSON.stringify(saved) === JSON.stringify(expected)) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return saved;
}

test("a fallback is added, given an effort, moved up, and dragged back, each saved immediately", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = trackPageErrors(page);
  try {
    await loadRouting(page);
    await openLane(page, "default");
    const lane = page.locator('[data-route="default"]');
    const rows = lane.locator('[data-slot="step-card"]');
    const cards = lane.locator("[data-step]");
    await waitFor(cards.first());
    expect(await cards.count()).toBe(1);

    await lane.locator("[data-add-step]").click();
    const primary = { model: "openai/gpt-5.5", reasoningEffort: "provider-default" };
    const fallback = { model: "openai/gpt-5.5-mini", reasoningEffort: "provider-default" };
    await pickModelOption(page, fallback.model);
    await waitFor(cards.nth(1));
    const added = { ...primary, modelFallbacks: [fallback] };
    expect(await savedDefaultBecomes(added)).toEqual(added);

    // Inline Reasoning effort dropdown on step #2.
    await rows.nth(1).locator('[data-slot="step-effort"]').click();
    await waitForOpenMenu(page);
    await page.getByRole("menuitemradio", { name: "High", exact: true }).click();
    const highFallback = { ...fallback, reasoningEffort: "high" };
    const edited = { ...primary, modelFallbacks: [highFallback] };
    expect(await savedDefaultBecomes(edited)).toEqual(edited);

    // Move step #2 up to #1.
    await rows.nth(1).getByRole("button", { name: "Move step up" }).click();
    const moved = { ...highFallback, modelFallbacks: [primary] };
    expect(await savedDefaultBecomes(moved)).toEqual(moved);
    await waitFor(lane.locator('[data-step="0"][title="openai/gpt-5.5-mini"]'));
    expect(await titles(cards)).toEqual(["openai/gpt-5.5-mini", "openai/gpt-5.5"]);

    // Drag step #2 back onto step #1 via desktop drag grip.
    await rows.nth(1).locator("[data-drag-handle]").dragTo(rows.nth(0));
    await waitFor(lane.locator('[data-step="0"][title="openai/gpt-5.5"]'));
    expect(await titles(cards)).toEqual(["openai/gpt-5.5", "openai/gpt-5.5-mini"]);
    expect(await savedDefaultBecomes(edited)).toEqual(edited);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

test("on a phone the vertical stepper fits without overflow, hides desktop drag grips, and removes a step with Undo", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const errors = trackPageErrors(page);
  try {
    await loadRouting(page);
    await openLane(page, "default", "tap");
    const lane = page.locator('[data-route="default"]');
    await waitFor(lane.locator("[data-step]").first());
    await lane.locator("[data-add-step]").tap();
    await pickModelOption(page, "openai/gpt-5.5-nano", "tap");
    await waitFor(lane.locator("[data-step]").nth(1));

    const seen = await lane.evaluate((root) => {
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-slot="step-card"]'));
      const boxes = rows.map((el) => el.getBoundingClientRect());
      const handles = Array.from(root.querySelectorAll<HTMLElement>("[data-drag-handle]"));
      const actionBtns = Array.from(root.querySelectorAll<HTMLElement>('[data-slot="step-actions"]'));
      return {
        stacked: boxes.length >= 2 && boxes[1]!.top >= boxes[0]!.bottom,
        noHandles: handles.length === 0,
        hasActionsMenu: actionBtns.length >= 2
      };
    });
    expect(seen).toEqual({ stacked: true, noHandles: true, hasActionsMenu: true });
    expect(await pageOverflow(page)).toEqual([]);

    // Removing the added fallback via the step actions menu shows an Undo toast and drops the step.
    const nanoRow = lane.locator('[data-slot="step-card"]', { has: page.locator('[title="openai/gpt-5.5-nano"]') });
    await waitFor(nanoRow);
    await nanoRow.locator('[data-slot="step-actions"]').tap();
    await waitForOpenMenu(page);
    await page.getByRole("menuitem", { name: "Remove step" }).tap();
    await waitFor(page.locator('[data-slot="routing-toast"]'));
    expect(await page.locator('[data-slot="routing-toast"]').textContent()).toContain("Removed openai/gpt-5.5-nano");
    await waitFor(nanoRow, { state: "detached" });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

test("Dream & Skills gets its own route via compound picker, persists across reload, and leaves Fast tasks following Default", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = trackPageErrors(page);
  try {
    await loadRouting(page);
    await openNested(page, "fast");
    expect(await page.locator('[data-route="fast"] [data-slot="route-follows"]').textContent()).toContain("Follows Default");
    expect(await page.locator('[data-route="extraction"]').count()).toBe(0);
    expect(await page.locator('[data-route="page"]').count()).toBe(0);

    await openTrigger(page, "dream");
    await pickModelOption(page, "openai/gpt-5.5-nano");

    let saved: { agent: { dreamModel: { model: string }; fastModel: { model: string }; modelOverrides: Record<string, boolean> } };
    for (let i = 0; i < 40; i++) {
      saved = await (await fetch(`${server.baseUrl}/api/settings/config`)).json();
      if (saved.agent.modelOverrides.dream && saved.agent.dreamModel.model === "openai/gpt-5.5-nano") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(saved!.agent.dreamModel.model).toBe("openai/gpt-5.5-nano");
    expect(saved!.agent.modelOverrides.dream).toBe(true);
    expect(saved!.agent.modelOverrides.fast).toBe(false);
    expect(saved!.agent.fastModel.model).not.toBe("openai/gpt-5.5-nano");

    await loadRouting(page, "reload");
    await openLane(page, "dream");
    expect(await page.locator('[data-route="dream"] [data-step]').first().getAttribute("title")).toBe("openai/gpt-5.5-nano");
    await openNested(page, "fast");
    expect(await page.locator('[data-route="fast"] [data-slot="route-follows"]').textContent()).toContain("Follows Default");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

test("Fast tasks sets one shared route for memory extraction and page updates, persists across reload, and resets cleanly", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = trackPageErrors(page);
  const read = async () =>
    (await (await fetch(`${server.baseUrl}/api/settings/config`)).json()) as {
      agent: {
        fastModel: { model: string };
        modelOverrides: Record<string, boolean>;
      };
    };
  try {
    await loadRouting(page);
    await openNested(page, "default");
    expect(await page.locator('[data-route="subagent"]').count()).toBe(0);
    await openNested(page, "fast");
    expect(await page.locator('[data-route="extraction"]').count()).toBe(0);
    expect(await page.locator('[data-route="page"]').count()).toBe(0);

    await openTrigger(page, "fast");
    await pickModelOption(page, "openai/gpt-5.5-nano");
    let saved = await read();
    for (let i = 0; i < 40 && !saved.agent.modelOverrides.fast; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      saved = await read();
    }
    expect(saved.agent.fastModel.model).toBe("openai/gpt-5.5-nano");
    expect(saved.agent.modelOverrides.fast).toBe(true);

    await loadRouting(page, "reload");
    await openLane(page, "fast");
    expect(await page.locator('[data-route="fast"] [data-step]').first().getAttribute("title")).toBe("openai/gpt-5.5-nano");

    // Reset via Follow Default button.
    await page.locator('[data-route="fast"] [aria-label="Reset Fast tasks to follow Default"]').click();
    let after = await read();
    for (let i = 0; i < 40 && after.agent.modelOverrides.fast; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      after = await read();
    }
    expect(after.agent.modelOverrides.fast).toBe(false);
    await waitFor(page.locator('[data-route="fast"] [data-slot="route-follows"]'));
    expect(await page.locator('[data-route="fast"] [data-slot="route-follows"]').textContent()).toContain("Follows Default");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

const SETTLED = { animations: "disabled" } as const;

test("a step's service tier is chosen inline, persisted across reload, touch-sized on a phone, and cleared again", async () => {
  const savedTier = async () => ((await savedDefault()) as { serviceTier?: string }).serviceTier ?? null;
  const tierBecomes = async (expected: string | null) => {
    let tier: string | null = null;
    for (let i = 0; i < 40; i++) {
      tier = await savedTier();
      if (tier === expected) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return tier;
  };

  const page = await browser.newPage({ viewport: { width: 720, height: 900 } });
  const errors = trackPageErrors(page);
  try {
    await loadRouting(page);
    await openLane(page, "default");
    const lane = page.locator('[data-route="default"]');
    const firstRow = lane.locator('[data-slot="step-card"]').first();
    await firstRow.locator('[data-slot="step-tier"]').click();
    await waitForOpenMenu(page);
    const items = page.getByRole("menuitemradio");
    expect(
      await items.evaluateAll((els) => els.map((el) => [el.textContent?.trim(), el.getAttribute("aria-checked")]))
    ).toEqual([
      ["Default", "true"],
      ["Fast", "false"],
      ["Flex", "false"],
      ["Ultrafast", "false"]
    ]);
    await page.getByRole("menuitemradio", { name: "Flex", exact: true }).click();
    expect(await tierBecomes("flex")).toBe("flex");
    await waitFor(firstRow.locator('[data-slot="step-tier"]').filter({ hasText: "Flex" }));
    expect(await firstRow.locator('[data-slot="step-tier"]').innerText()).toContain("Flex");
    expect(await lane.locator('[data-slot="section-header"] [data-slot="compound-trigger"]').count()).toBe(0);
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, "tier-half-light", SETTLED);
    await page.emulateMedia({ colorScheme: "dark" });
    await look(page, "tier-half-dark", SETTLED);
    await page.emulateMedia({ colorScheme: "light" });

    await loadRouting(page, "reload");
    await openLane(page, "default");
    expect(await lane.locator('[data-slot="step-card"]').first().locator('[data-slot="step-tier"]').innerText()).toContain("Flex");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }

  const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const phoneErrors = trackPageErrors(phone);
  try {
    await loadRouting(phone);
    await openLane(phone, "default", "tap");
    const tierBtn = phone.locator('[data-route="default"] [data-slot="step-card"]').first().locator('[data-slot="step-tier"]');
    const touchTarget = await tierBtn.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const after = getComputedStyle(el, "::after");
      const px = (v: string) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
      const top = after.content !== "none" && after.position === "absolute" ? Math.min(box.top, box.top + px(after.top)) : box.top;
      const bottom = after.content !== "none" && after.position === "absolute" ? Math.max(box.bottom, box.bottom - px(after.bottom)) : box.bottom;
      return { visualHeight: box.height, touchHeight: bottom - top };
    });
    expect(touchTarget.visualHeight).toBeGreaterThanOrEqual(31.5);
    expect(touchTarget.touchHeight).toBeGreaterThanOrEqual(35.5);
    expect(await pageOverflow(phone)).toEqual([]);
    await look(phone, "tier-phone-light", SETTLED);
    await phone.emulateMedia({ colorScheme: "dark" });
    await look(phone, "tier-phone-dark", SETTLED);
    await tierBtn.tap();
    await waitForOpenMenu(phone);
    await phone.getByRole("menuitemradio", { name: "Default", exact: true }).tap();
    expect(await tierBecomes(null)).toBeNull();
    await waitFor(tierBtn.filter({ hasText: "Default" }));
    expect(await tierBtn.innerText()).toContain("Default");
    expect(phoneErrors).toEqual([]);
  } finally {
    await phone.close();
  }
}, 60_000);
