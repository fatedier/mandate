// Settings › Routing (v3) at full desktop, split pane, and phone widths, plus
// global Settings search auto-expanding a nested role and flashing it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { browserForFile } from "./helpers/browser.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { look, trackPageErrors } from "./helpers/page-diagnostics.js";
import { openLane } from "./helpers/routing.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { waitFor } from "./helpers/wait.js";

const browser = browserForFile();
let server: RunningServer;

const step = (model: string, reasoningEffort = "provider-default") => ({ model, reasoningEffort });

beforeAll(async () => {
  server = await startServer({
    configured: true,
    seed: (dataDir) => {
      const file = path.join(dataDir, "config.json");
      const config = flatFromFile(JSON.parse(fs.readFileSync(file, "utf8"))) as Record<string, any>;
      config.models.providers.openai.models = ["gpt-5.5", "gpt-5.5-mini", "gpt-5.5-nano"].map((id) => ({
        id,
        input: ["text"],
        supportsReasoning: true
      }));
      config.models.providers.anthropic = {
        type: "custom",
        baseURL: "https://gw.example.test/v1",
        apiKey: "not-a-real-key",
        models: ["claude-opus-4-5", "claude-sonnet-4-5"].map((id) => ({ id, input: ["text"], supportsReasoning: true, protocol: "messages" }))
      };
      config.models.default = { ...step("anthropic/claude-sonnet-4-5"), modelFallbacks: [step("openai/gpt-5.5")] };
      config.agent.personalModel = step("anthropic/claude-opus-4-5", "high");
      config.agent.personalModelFallbacks = [step("anthropic/claude-sonnet-4-5"), step("openai/gpt-5.5")];
      config.agent.workerModel = step("openai/gpt-5.5", "high");
      config.agent.workerModelFallbacks = [step("anthropic/claude-sonnet-4-5")];
      config.agent.dreamModel = step("openai/gpt-5.5");
      config.agent.dreamModelFallbacks = [];
      config.agent.judgementLlmModel = step("openai/gpt-5.5-nano");
      config.agent.judgementLlmModelFallbacks = [step("openai/gpt-5.5-mini")];
      fs.writeFileSync(file, JSON.stringify(fileFromFlat(config), null, 2));
    }
  });
}, 60_000);

afterAll(() => server?.cleanup());

test("the Routing tier cards at a full and a half pane and on a phone, closed and with Workers open", async () => {
  for (const [width, name] of [[1440, "desktop"], [720, "half"], [390, "phone"]] as const) {
    const phone = width < 600;
    const page = await browser.newPage({
      viewport: { width, height: phone ? 1300 : 1100 },
      ...(phone ? { isMobile: true, hasTouch: true } : {})
    });
    const errors = trackPageErrors(page);
    try {
      await page.goto(`${server.baseUrl}/settings?tab=routing`);
      await waitFor(page.locator('[data-routing-item="judgements"]'));
      expect(await page.locator('[data-slot="fold"]').count()).toBe(0);
      expect(await pageOverflow(page)).toEqual([]);
      await look(page, name);
      await openLane(page, "worker", phone ? "tap" : "click");
      await waitFor(page.locator('[data-route="worker"] [data-step]').first());
      expect(await pageOverflow(page)).toEqual([]);
      await look(page, `${name}-open`);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }
}, 90_000);

test("a global search hit on a nested role opens its owning tier, scrolls to its row, and flashes it", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 600 } });
  await page.emulateMedia({ reducedMotion: "reduce" });
  try {
    await page.goto(`${server.baseUrl}/settings?tab=routing`);
    await waitFor(page.locator('[data-routing-item="judgements"]'));
    await page.getByRole("combobox", { name: "Search settings" }).fill("personal agent route");
    await page.keyboard.press("Enter");
    const row = page.locator('[data-route="personal"] > [data-slot="section-header"]');
    await waitFor(page.locator('[data-route="personal"] > [data-slot="section-header"][data-setting-flash]'));
    await page.waitForFunction(() => {
      const box = document.querySelector('[data-route="personal"] > [data-slot="section-header"]')!.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight;
    }, null, { timeout: 1000 });
    const seen = await row.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const top = document.elementFromPoint(box.left + 4, box.top + box.height / 2);
      return {
        tint: getComputedStyle(el).backgroundColor,
        inView: box.top >= 0 && box.bottom <= innerHeight,
        onTop: el.contains(top)
      };
    });
    expect(seen.tint).not.toBe("rgba(0, 0, 0, 0)");
    expect([seen.inView, seen.onTop]).toEqual([true, true]);
  } finally {
    await page.close();
  }
}, 30_000);
