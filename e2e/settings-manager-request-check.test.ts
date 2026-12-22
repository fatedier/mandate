import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pageOverflow } from "./helpers/page-overflow.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { browserForFile } from "./helpers/browser.js";
import { trackPageErrors } from "./helpers/page-diagnostics.js";
import { laneSummary, openGroup, openTrigger, pickModelOption } from "./helpers/routing.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { waitFor } from "./helpers/wait.js";

// Decision models and manager request check in Settings: a custom provider's model
// marked as a decision model in Providers, then Decisions and Manager request check
// set up in Routing. Nothing here asks a model: the provider's address is a
// closed local port.
const browser = browserForFile();
let server: RunningServer;

const FLASH = "provider-1/deepseek/deepseek-flash";
const JUDGE = "provider-1/vendor/judge-1";

beforeAll(async () => {
  server = await startServer({
    configured: true,
    seed(dataDir) {
      const file = path.join(dataDir, "config.json");
      const config = (flatFromFile(JSON.parse(fs.readFileSync(file, "utf8"))) as unknown as Record<string, any>);
      config.models.providers["provider-1"] = {
        type: "custom",
        baseURL: "http://127.0.0.1:9/v1",
        apiKey: "not-a-real-key",
        models: [{ id: "deepseek/deepseek-flash", input: ["text"] }, { id: "vendor/judge-1", input: ["text"] }]
      };
      // The default route falls back to deepseek-flash: it cannot become a decision model.
      config.models.default.modelFallbacks = [{ model: FLASH, reasoningEffort: "provider-default" }];
      fs.writeFileSync(file, JSON.stringify(fileFromFlat(config), null, 2));
    }
  });
}, 60_000);

afterAll(() => {
  server?.cleanup();
});

type SavedConfig = {
  models: { providers: Record<string, { models: Array<{ id: string; kind?: string }> }> };
  agent: Record<string, unknown> & { modelOverrides: Record<string, boolean> };
};

async function saved(): Promise<SavedConfig> {
  const response = await fetch(`${server.baseUrl}/api/settings/config`);
  return (await response.json()) as SavedConfig;
}

/** The saved config, once `ready` holds of it (each change saves on its own). */
async function savedWhen(ready: (config: SavedConfig) => boolean): Promise<SavedConfig> {
  let config = await saved();
  for (let i = 0; i < 40 && !ready(config); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    config = await saved();
  }
  return config;
}

test("a custom provider's model is marked a decision model; one the default route uses cannot be", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=provider-1`);
    const editor = page.locator('[data-slot="model-editor"]');

    // The fallback's model: Decision model is off, and says why.
    await page.locator('[data-model-row="deepseek/deepseek-flash"] button[aria-expanded]').click();
    expect(await editor.getByRole("radio", { name: "Decision model" }).isDisabled()).toBe(true);
    await waitFor(editor.getByText("In use by Routing (fallback). Change that first."));
    await editor.getByRole("button", { name: "Cancel" }).click();
    await waitFor(editor, { state: "detached" });

    await page.locator('[data-model-row="vendor/judge-1"] button[aria-expanded]').click();
    await editor.getByRole("radio", { name: "Decision model" }).click();
    await waitFor(editor.getByText("Used for Decisions API only (not chat)."));
    expect([await editor.getByText("Protocol", { exact: true }).count(), await editor.getByRole("switch", { name: "Reasoning" }).count()]).toEqual([0, 0]);
    await editor.getByRole("button", { name: "Save" }).click();
    await waitFor(editor, { state: "detached" });
    await waitFor(page.locator('[data-model-row="vendor/judge-1"]').getByText("Decision", { exact: true }));
    const config = await savedWhen((c) => c.models.providers["provider-1"]!.models.some((m) => m.kind === "decision"));
    expect(config.models.providers["provider-1"]!.models.map((m) => [m.id, m.kind ?? "chat"])).toEqual([["deepseek/deepseek-flash", "chat"], ["vendor/judge-1", "decision"]]);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

test("Decision model is picked for Quick judgements, Judgement LLM gets a chat model, and agent menus never list the decision model", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=routing`);
    await openGroup(page, "judgements");
    await waitFor(laneSummary(page, "decision"));
    expect(await laneSummary(page, "decision").textContent()).toBe("Off");
    expect(await page.locator('[data-route="judgementLlm"] [data-slot="judgement-mode"] [aria-pressed="true"]').textContent()).toBe("Off");

    await openTrigger(page, "decision");
    await pickModelOption(page, JUDGE);
    await waitFor(laneSummary(page, "decision").filter({ hasText: "vendor/judge-1" }));
    const config = await savedWhen((c) => (c.agent.decisionModel as { model: string }).model === JUDGE);
    expect((config.agent.decisionModel as { model: string }).model).toBe(JUDGE);

    // An agent's compound picker leaves the decision model out.
    await openTrigger(page, "default");
    await waitFor(page.locator(`[data-slot="route-model-picker"] [role="option"][data-ref="${FLASH}"]`));
    expect(await page.locator(`[data-slot="route-model-picker"] [role="option"][data-ref="${JUDGE}"]`).count()).toBe(0);
    await page.keyboard.press("Escape");
    await waitFor(page.locator('[data-slot="route-model-picker"]'), { state: "detached" });

    // Judgement LLM picks the chat model and saves at once.
    await openTrigger(page, "judgementLlm");
    await pickModelOption(page, FLASH);
    const savedLlm = await savedWhen((c) => (c.agent.judgementLlmModel as { model: string }).model === FLASH);
    expect((savedLlm.agent.judgementLlmModel as { model: string }).model).toBe(FLASH);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

test("on a phone Quick judgements rows fit the screen without horizontal overflow", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await page.goto(`${server.baseUrl}/settings?tab=routing`);
    await openGroup(page, "judgements", "tap");
    for (const route of ["decision", "judgementLlm"]) {
      const lane = page.locator(`[data-route="${route}"]`);
      await waitFor(lane);
      await lane.scrollIntoViewIfNeeded();
      expect(await pageOverflow(page)).toEqual([]);
      const outside = await lane.evaluate((root, name) => {
        const box = root.getBoundingClientRect();
        return box.left < 0 || box.right > window.innerWidth ? [name] : [];
      }, route);
      expect(outside).toEqual([]);
    }
  } finally {
    await page.close();
  }
}, 30_000);
