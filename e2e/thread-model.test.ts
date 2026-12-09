import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { waitUntil } from "../tests/helpers/wait.js";
import { respond } from "./helpers/responses-stub.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { waitFor } from "./helpers/wait.js";

/**
 * The thread's model in the composer: named in the toolbar, switched from
 * its menu (a sheet on a phone), and, while a turn runs, the model that
 * turn calls now — a fallback's after the primary failed.
 */

let server: RunningServer;
const browser = browserForFile();
let stub: ReturnType<typeof Bun.serve>;
const seeded = { desk: "", fallback: "", phone: "" };
/** The model each case's requests asked for, by provider path. */
const asked = new Map<string, string[]>();
let releaseBackup: () => void = () => {};

const shown = (body: Record<string, any>) => JSON.stringify(body.input ?? []);

beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/responses")) return new Response("not here", { status: 404 });
      const provider = url.pathname.startsWith("/backup/") ? "backup" : "primary";
      const body = await request.json() as Record<string, any>;
      const text = shown(body);
      const note = (name: string) => {
        const list = asked.get(name) ?? [];
        list.push(`${provider}/${String(body.model)}`);
        asked.set(name, list);
        return `${name}${list.length}`;
      };
      if (text.includes("desk-case")) return respond(note("desk"), "Done on the model you chose.");
      if (text.includes("phone-case")) return respond(note("phone"), "Done.");
      if (text.includes("fallback-case")) {
        const id = note("fallback");
        // The primary is down (an outage moves on to the fallback; a refused
        // request does not); the fallback answers once the test lets it.
        if (provider === "primary") return new Response(JSON.stringify({ error: { message: "service unavailable", type: "server_error" } }), { status: 503, headers: { "content-type": "application/json" } });
        await new Promise<void>((resolve) => {
          releaseBackup = resolve;
          request.signal.addEventListener("abort", () => resolve());
        });
        return respond(id, "Answered by the fallback.");
      }
      return new Response(JSON.stringify({ error: { message: `unexpected request: ${text.slice(0, 200)}` } }), { status: 500, headers: { "content-type": "application/json" } });
    }
  });
  server = await startServer({
    configured: true,
    seed(dataDir) {
      const file = path.join(dataDir, "config.json");
      const config = (flatFromFile(JSON.parse(fs.readFileSync(file, "utf8"))) as Record<string, any>);
      config.models.providers.openai = {
        type: "openai-compatible", apiKey: "not-a-real-key", baseURL: `http://127.0.0.1:${stub.port}/primary/v1`,
        models: [{ id: "gpt-5.5", input: ["text"], supportsReasoning: true }, { id: "gpt-5.5-mini", input: ["text"], supportsReasoning: true }]
      };
      config.models.providers.backup = {
        type: "openai-compatible", apiKey: "not-a-real-key", baseURL: `http://127.0.0.1:${stub.port}/backup/v1`,
        models: [{ id: "gpt-5.5", input: ["text"], supportsReasoning: true }]
      };
      config.agent = {
        ...config.agent,
        managerModel: { model: "openai/gpt-5.5", reasoningEffort: "provider-default" },
        managerModelFallbacks: [{ model: "backup/gpt-5.5", reasoningEffort: "provider-default" }]
      };
      fs.writeFileSync(file, JSON.stringify(fileFromFlat(config), null, 2));
      const store = new MandateStore(dataDir);
      try {
        const agents = new AgentStore(store.db);
        seeded.desk = agents.createManagerThread("Switch probe").id;
        seeded.fallback = agents.createManagerThread("Fallback probe").id;
        seeded.phone = agents.createManagerThread("Phone probe").id;
      } finally {
        store.db.close();
      }
    }
  });
  // The models must be the stub: never let this test reach a real provider.
  const settings = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
  const providers = (settings.config ?? settings).models?.providers ?? {};
  if (!String(providers.openai?.baseURL).startsWith(`http://127.0.0.1:${stub.port}/`) || !String(providers.backup?.baseURL).startsWith(`http://127.0.0.1:${stub.port}/`)) {
    throw new Error(`the providers are not the stub: ${JSON.stringify(providers)}`);
  }
}, 60_000);

afterAll(() => {
  releaseBackup();
  server?.cleanup();
  stub?.stop(true);
});

async function open(threadId: string, phone = false): Promise<Page> {
  const page = await browser.newPage(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(20_000);
  attachPageDiagnostics(page);
  await page.goto(`${server.baseUrl}/threads/${threadId}`);
  // Drawn once the thread's model has come.
  await waitFor(page.locator('[data-slot="thread-model-name"]'));
  return page;
}

const modelName = (page: Page) => page.locator('[data-slot="thread-model-name"]');
const say = async (threadId: string, content: string) => {
  const response = await fetch(`${server.baseUrl}/api/agents/threads/${threadId}/messages`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content }) });
  expect(response.status).toBe(202);
};
const pickOf = async (threadId: string) => ((await (await fetch(`${server.baseUrl}/api/agents/threads/${threadId}/model`)).json()) as { model: { override: { ref: string } | null } }).model.override?.ref ?? null;

test("the composer names the thread's model; the popover switches it and closes, effort changes independently, and Default takes it back", async () => {
  const page = await open(seeded.desk);
  try {
    // Both openai and backup offer gpt-5.5, so the composer names the provider too.
    expect(await modelName(page).textContent()).toBe("gpt-5.5 · openai");
    expect(await page.locator('[data-slot="thread-model-effort"]').textContent()).toBe("Default");

    await page.locator('[data-slot="thread-model"]').click();
    const items = page.locator('[data-slot="model-picker-surface"] [role="menuitemradio"]');
    await waitFor(items.first());
    // Opens on active provider ("openai") with Default strip above.
    expect(await items.allTextContents()).toEqual(["Defaultgpt-5.5 · openai", "gpt-5.5", "gpt-5.5-mini"]);

    // Picking a model writes the pick and closes the desktop popover automatically.
    await items.filter({ hasText: "gpt-5.5-mini" }).click();
    await waitFor(page.locator('[data-slot="thread-model-name"]', { hasText: "gpt-5.5-mini" }));
    await waitFor(page.locator('[data-slot="model-picker-surface"]'), { state: "detached" });
    expect(await pickOf(seeded.desk)).toBe("openai/gpt-5.5-mini");

    // Independent effort trigger adjusts reasoning effort without reopening the model list.
    await page.locator('[data-slot="thread-model-effort"]').click();
    await waitFor(page.locator('[data-slot="effort-picker-surface"]'));
    await page.locator('[data-slot="effort-picker-surface"] button', { hasText: /^High$/ }).click();
    await waitFor(page.locator('[data-slot="thread-model-effort"]', { hasText: "High" }));
    await page.keyboard.press("Escape");
    await waitFor(page.locator('[data-slot="effort-picker-surface"]'), { state: "detached" });

    await say(seeded.desk, "desk-case: write the summary");
    await waitUntil(() => (asked.get("desk") ?? []).length > 0, { timeout: 20_000, interval: 100, label: "the turn's request" });
    expect(asked.get("desk")).toEqual(["primary/gpt-5.5-mini"]);

    // Returning to Default sends null.
    await page.locator('[data-slot="thread-model"]').click();
    await waitFor(items.first());
    await items.first().click();
    await waitFor(page.locator('[data-slot="thread-model-name"]', { hasText: /^gpt-5\.5 · openai$/ }));
    expect(await pickOf(seeded.desk)).toBeNull();
  } finally {
    await page.close();
  }
}, 60_000);

test("while a turn runs on its fallback, the composer names the fallback, with its provider; then the thread's own again", async () => {
  const page = await open(seeded.fallback);
  try {
    // Awaited first: Bun's matcher pumps the event loop (helpers/browser.ts).
    expect(await modelName(page).textContent()).toBe("gpt-5.5 · openai");
    await say(seeded.fallback, "fallback-case: look at the logs");
    await waitFor(page.locator('[data-slot="thread-model-name"]', { hasText: "gpt-5.5 · backup" }));
    // A page opened now reads it with the running turn.
    const late = await open(seeded.fallback);
    try {
      await waitFor(late.locator('[data-slot="thread-model-name"]', { hasText: "gpt-5.5 · backup" }));
    } finally {
      await late.close();
    }
    releaseBackup();
    await waitFor(page.locator('[data-slot="thread-model-name"]', { hasText: /^gpt-5\.5 · openai$/ }));
    expect(asked.get("fallback")?.at(-1)).toBe("backup/gpt-5.5");
  } finally {
    await page.close();
  }
}, 60_000);

test("on a phone the name opens a sheet of provider tabs and choices; a pick is named, settings stay docked below, and closing gives focus back", async () => {
  const page = await open(seeded.phone, true);
  try {
    await waitFor(modelName(page));
    const button = page.locator('[data-slot="thread-model"]');
    // Its touch area reaches 22px above and below its middle (hit), without
    // making the composer taller.
    const reach = await button.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return [box.height, ...[y - 21, y + 21].map((at) => el.contains(document.elementFromPoint(x, at)))];
    });
    expect(reach).toEqual([28, true, true]);
    await button.tap();
    const rows = page.locator('[data-slot="model-picker-surface"] [role="menuitemradio"]');
    await waitFor(rows.first());
    expect(await rows.allTextContents()).toEqual(["Defaultgpt-5.5 · openai", "gpt-5.5", "gpt-5.5-mini"]);
    await rows.filter({ hasText: "gpt-5.5-mini" }).tap();
    await waitFor(page.locator('[data-slot="thread-model-name"]', { hasText: "gpt-5.5-mini" }));
    expect(await pickOf(seeded.phone)).toBe("openai/gpt-5.5-mini");
    // Docked effort panel stays accessible inside the bottom sheet.
    await waitFor(page.locator('[data-slot="thread-model-settings-panel"]'));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-slot") === "thread-model");
  } finally {
    await page.close();
  }
}, 60_000);
