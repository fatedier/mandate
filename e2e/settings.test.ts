import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import { Database } from "bun:sqlite";
import { pageOverflow } from "./helpers/page-overflow.js";
import { openLane } from "./helpers/routing.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { browserForFile } from "./helpers/browser.js";
import { look, trackPageErrors } from "./helpers/page-diagnostics.js";
import { seedStubProvider } from "./helpers/responses-stub.js";
import { waitFor } from "./helpers/wait.js";

const browser = browserForFile();
let server: RunningServer;
let stub: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        return Response.json({ data: [
          { id: "deepseek/deepseek-v4-pro", architecture: { input_modalities: ["text"] }, supported_parameters: ["reasoning", "tools"] },
          { id: "plain-model", object: "model", owned_by: "openai" }
        ] });
      }
      return new Response("not here", { status: 404 });
    }
  });
  server = await startServer({
    configured: true,
    seed(dataDir) {
      seedStubProvider(dataDir, stub.port);
    }
  });
}, 60_000);

afterAll(() => {
  server?.cleanup();
  stub?.stop(true);
});

// Settings' six sections do not fit a 390px phone (~390px of pills in 342px).
// The row scrolls sideways, fades where it has more, keeps the selected
// section in view, and never widens the page. First: the test after it saves
// models to this server's config.
// The sections scroll below the search and reserve a gutter for their
// scrollbar; the search reserves the same, so the two share both edges
// (the search ran 10px past the cards at every width).
test("the settings search lines up with the cards below it", async () => {
  for (const width of [1440, 1024]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      await page.goto(`${server.baseUrl}/settings`);
      const search = page.getByRole("combobox", { name: "Search settings" });
      const card = page.locator('[data-slot="settings-section"] [data-slot="section-panel"]').first();
      await waitFor(card);
      const [s, c] = [(await search.boundingBox())!, (await card.boundingBox())!];
      // The gutter is real in this browser, so the edges could differ.
      const gutter = await card.evaluate((el) => {
        let node = el.parentElement;
        while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
        return node ? node.offsetWidth - node.clientWidth : 0;
      });
      expect(gutter).toBeGreaterThan(0);
      expect([Math.round(s.x), Math.round(s.x + s.width)]).toEqual([Math.round(c.x), Math.round(c.x + c.width)]);
    } finally {
      await page.close();
    }
  }
}, 30_000);

test("on a phone the settings sections scroll in their row, fade where there is more, and keep the chosen one in view", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    const row = page.locator('nav[aria-label="Settings sections"]');
    const box = async (name: string) => (await row.getByRole("button", { name, exact: true }).boundingBox())!;

    await page.goto(`${server.baseUrl}/settings`);
    await waitFor(row);
    const rowBox = (await row.boundingBox())!;
    // It overflows: Skills is past the row's right edge, and the row says so.
    expect((await box("Skills")).x + (await box("Skills")).width).toBeGreaterThan(rowBox.x + rowBox.width);
    expect(await row.getAttribute("data-more")).toBe("right");
    // The page itself never scrolls sideways.
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, "start");

    // Opened on the last section, the row starts scrolled to it.
    await page.goto(`${server.baseUrl}/settings?tab=secrets`);
    await waitFor(row);
    const last = await box("Secrets");
    expect(last.x).toBeGreaterThanOrEqual(rowBox.x);
    expect(last.x + last.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 0.5);
    expect(await row.getAttribute("data-more")).toBe("left");
    expect(await row.getByRole("button", { name: "Secrets", exact: true }).getAttribute("aria-current")).toBe("page");
    await look(page, "secrets");

    // Back to the first by tapping it: in view again, the fade on the right.
    await row.getByRole("button", { name: "Providers", exact: true }).tap();
    await page.waitForFunction(() => document.querySelector('nav[aria-label="Settings sections"] [aria-current="page"]')?.textContent === "Providers");
    const providers = await box("Providers");
    expect(providers.x).toBeGreaterThanOrEqual(rowBox.x);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 30_000);

// Capabilities default on: a model its provider's list
// declares text-only is added with Image input off and a line saying where
// that came from; changed by hand, a button puts the list's values back; a
// model the list says nothing about is added with both on.
test("adding models: declared text-only starts off and says so, a button puts the list's values back, undeclared starts on", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers`);
    await page.locator('[data-provider-row="openai"]').click();
    await page.getByRole("button", { name: "Add models" }).click();
    const adding = page.getByRole("dialog");
    await adding.locator("[data-catalog-item='deepseek/deepseek-v4-pro'] input[type=checkbox]").check();
    await adding.locator("[data-catalog-item='plain-model'] input[type=checkbox]").check();
    await adding.getByRole("button", { name: "Add 2 models" }).click();
    await waitFor(adding, { state: "detached" });

    await page.locator("[data-model-row='deepseek/deepseek-v4-pro'] button").first().click();
    const edit = page.getByRole("dialog");
    const image = edit.getByRole("switch", { name: "Image input" });
    const reasoning = edit.getByRole("switch", { name: "Reasoning" });
    expect([await image.getAttribute("aria-checked"), await reasoning.getAttribute("aria-checked")]).toEqual(["false", "true"]);
    expect(await edit.locator("[data-cap-note]").textContent()).toBe("From openai's model list");
    await image.click();
    expect(await edit.locator("button[data-cap-reset]").textContent()).toBe("Use openai's values");
    await look(edit, "changed-by-hand");
    await edit.locator("button[data-cap-reset]").click();
    expect(await image.getAttribute("aria-checked")).toBe("false");
    expect(await edit.locator("[data-cap-note]").count()).toBe(1);
    await edit.getByRole("button", { name: "Cancel" }).click();
    await waitFor(edit, { state: "detached" });

    await page.locator("[data-model-row='plain-model'] button").first().click();
    const plain = page.getByRole("dialog");
    expect([
      await plain.getByRole("switch", { name: "Image input" }).getAttribute("aria-checked"),
      await plain.getByRole("switch", { name: "Reasoning" }).getAttribute("aria-checked")
    ]).toEqual(["true", "true"]);
    expect(await plain.locator("[data-cap-note], [data-cap-reset]").count()).toBe(0);
    await plain.getByRole("button", { name: "Cancel" }).click();
    await waitFor(plain, { state: "detached" });

    // Add saved them before its dialog closed.
    const settings = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
    const models = (settings.config ?? settings).models.providers.openai.models as Array<Record<string, unknown>>;
    expect(models.find((m) => m.id === "deepseek/deepseek-v4-pro")).toMatchObject({ input: ["text"], supportsReasoning: true });
    expect(models.find((m) => m.id === "plain-model")).toMatchObject({ input: ["text", "image"], supportsReasoning: true });
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

// On a phone a section's description was cut to one line, and Routing's
// lost the half that matters. It goes under the title and wraps there; the
// switch stays on the title's line.
test("on a phone each routing row shows its summary whole under its name, and an opened lane's description wraps whole, its switches beside or under it", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await page.goto(`${server.baseUrl}/settings?tab=routing`);
    const rows = page.locator('[data-route] [data-slot="section-header"]');
    await waitFor(page.locator('[data-route="toolReviewSecondLook"] [data-slot="section-summary"]'));
    const seen = await rows.evaluateAll((nodes) => nodes.map((header) => {
      const title = header.querySelector('[data-slot="section-title"]')!.getBoundingClientRect();
      const summary = header.querySelector<HTMLElement>('[data-slot="section-summary"]')!;
      const box = summary.getBoundingClientRect();
      return {
        route: header.closest("[data-route]")!.getAttribute("data-route"),
        under: box.top >= title.bottom - 0.5,
        inside: box.right <= header.getBoundingClientRect().right + 0.5,
        // Each model's pill (and its inner truncatable spans): one cut short would not widen the summary.
        whole: [
          summary,
          ...summary.querySelectorAll<HTMLElement>('[data-slot="summary-step"] > span:first-child'),
          ...summary.querySelectorAll<HTMLElement>('[data-slot="summary-step"] > span:first-child > span')
        ].every((el) => el.scrollWidth <= el.clientWidth + 1),
        pills: summary.querySelectorAll('[data-slot="summary-step"]').length
      };
    }));
    expect(seen.map((s) => s.route)).toEqual([
      "default", "personal", "voiceAssistant", "manager", "worker", "subagent", "page", "dream", "skillReview", "extraction",
      "decisions", "managerRequestCheck", "managerStopCheck", "memoryRepeatCheck", "toolReviewScreen", "toolReviewSecondLook"
    ]);
    for (const s of seen) expect([s.route, s.under, s.inside, s.whole]).toEqual([s.route, true, true, true]);
    // Some rows show chains, so the pills are measured at all.
    expect(seen.some((s) => s.pills > 0)).toBe(true);
    await openLane(page, "worker");
    const lane = page.locator('[data-route="worker"]');
    const description = lane.locator('[data-slot="lane-description"]');
    expect(await description.textContent()).toBe("The agent inside each worker, with its compaction.");
    const layout = await lane.evaluate((root) => {
      const text = root.querySelector<HTMLElement>('[data-slot="lane-description"]')!;
      const sw = root.querySelector('[role="switch"][aria-label="Own route for workers"]')!.getBoundingClientRect();
      const box = text.getBoundingClientRect();
      return { whole: text.scrollWidth <= text.clientWidth + 1, inside: box.right <= root.getBoundingClientRect().right + 0.5, switchBelowOrBeside: sw.top >= box.top - 0.5 };
    });
    expect(layout).toEqual({ whole: true, inside: true, switchBelowOrBeside: true });
    expect(await pageOverflow(page)).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

// On a phone a row's control goes under its name and description, 10px
// below, in every row: one field used to add that gap itself and the rest
// sat flush (the theme buttons touched their description).
test("on a phone every setting's control sits 10px under its description", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  try {
    await page.goto(`${server.baseUrl}/settings`);
    await waitFor(page.getByRole("radio", { name: "Dark theme" }));
    const gaps = await page.locator("[data-setting-anchor]").evaluateAll((rows) => rows.flatMap((row) => {
      const grid = row.firstElementChild!;
      const [text, control] = [grid.children[0], grid.children[1]];
      if (!text || !control) return [];
      return [{
        anchor: row.getAttribute("data-setting-anchor"),
        gap: Math.round(control.getBoundingClientRect().top - text.getBoundingClientRect().bottom)
      }];
    }));
    expect(gaps.map((g) => g.anchor)).toContain("theme");
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    for (const g of gaps) expect(g).toEqual({ anchor: g.anchor, gap: 10 });
  } finally {
    await page.close();
  }
}, 30_000);

// Native controls (a checkbox, a scrollbar, a select's menu) follow the
// theme: with no color-scheme the browser drew them light on the dark theme,
// a white checkbox in Voice's API key row.
test("native controls take the theme's colour scheme", async () => {
  for (const theme of ["dark", "light"] as const) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.addInitScript((theme) => {
        localStorage.setItem("mandate.ui", JSON.stringify({ state: { theme }, version: 0 }));
      }, theme);
      await page.goto(`${server.baseUrl}/settings`);
      await waitFor(page.getByRole("radio", { name: "Dark theme" }));
      const seen = await page.evaluate(() => {
        const box = document.createElement("input");
        box.type = "checkbox";
        document.querySelector("main")!.append(box);
        return { theme: document.documentElement.dataset.theme, scheme: getComputedStyle(box).colorScheme };
      });
      expect(seen).toEqual({ theme, scheme: theme });
    } finally {
      await page.close();
    }
  }
}, 30_000);

// Tab into a token count and type: the typed digits replace it. Swapping
// "170,000" for plain digits on focus used to drop the selection Tab made, so
// typing appended (170000250000, which Save would store).
test("tabbing into a token count and typing replaces it", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(`${server.baseUrl}/settings`);
    const threshold = page.locator("#compression-threshold");
    await waitFor(threshold);
    await page.locator("textarea").first().focus();
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("compression-threshold");
    await page.keyboard.type("250000");
    expect(await threshold.inputValue()).toBe("250000");
    // And a fill, which selects and types.
    await threshold.fill("123456");
    expect(await threshold.inputValue()).toBe("123456");
  } finally {
    await page.close();
  }
}, 30_000);

// Settings › Storage: the chat history limit is shown in GB, saved to SQLite
// app_settings in bytes, and read back the same way.
test("Storage shows the chat history limit, saves a new one to SQLite, and shows it again", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(`${server.baseUrl}/settings`);
    const field = page.locator("#chat-history-limit");
    await waitFor(field);
    const section = page.locator('[data-slot="settings-section"]', { has: field });
    await look(section, "chat-limit");
    expect(await field.inputValue()).toBe("1");
    await field.fill("2.5");
    await section.getByRole("button", { name: "Save" }).click();
    const deadline = Date.now() + 10_000;
    let bytes: unknown = null;
    while (Date.now() < deadline) {
      const db = new Database(path.join(server.dataDir, "mandate.db"), { readonly: true });
      try {
        const row = db.prepare("select value_json from app_settings where section = 'retention'").get() as { value_json: string } | null;
        bytes = row ? (JSON.parse(row.value_json) as { chatMaxTableBytes?: unknown }).chatMaxTableBytes ?? null : null;
      } finally {
        db.close();
      }
      if (bytes !== null) break;
      await Bun.sleep(100);
    }
    expect(bytes).toBe(2.5 * 1024 ** 3);
    await page.reload();
    await waitFor(page.locator("#chat-history-limit"));
    expect(await page.locator("#chat-history-limit").inputValue()).toBe("2.5");
  } finally {
    await page.close();
  }
}, 60_000);

// Settings › Voice: standalone 3-card layout (Endpoint + API key + Proxy) and
// live Check connection handshake against a local WebSocket server.
test("Voice saves Custom URL, standalone key, and Direct proxy, then verifies Check connection", async () => {
  let seenAuthHeader = "";
  let seenStartModel = "";
  const mockLive = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      seenAuthHeader = req.headers.get("authorization") ?? "";
      if (srv.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as { type?: string; session?: { model?: string } };
        if (msg.type === "session.start") {
          seenStartModel = msg.session?.model ?? "";
          ws.send(JSON.stringify({ type: "session.started" }));
        } else if (msg.type === "session.close") {
          ws.send(JSON.stringify({ type: "session.closed" }));
          ws.close(1000, "closed");
        }
      }
    }
  });

  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  try {
    await page.goto(`${server.baseUrl}/settings?tab=voice`);
    const connSection = page.locator('[data-slot="settings-section"]', {
      has: page.locator('[data-setting-anchor="voice-endpoint"]')
    });
    await waitFor(connSection);

    // No Provider row, and OpenAI default hides WebSocket URL and Deployment.
    expect(await page.locator('[data-setting-anchor="voice-provider"]').count()).toBe(0);
    expect(await page.locator('[data-setting-anchor="voice-base-url"]').count()).toBe(0);
    expect(await page.locator('[data-setting-anchor="voice-deployment"]').count()).toBe(0);

    // Switch to Custom URL, enter local mock WS endpoint, model, standalone key, and Direct proxy.
    await connSection.getByRole("radio", { name: "Custom URL endpoint" }).click();
    const urlInput = connSection.getByLabel("Voice WebSocket URL");
    await waitFor(urlInput);
    await urlInput.fill(`ws://127.0.0.1:${mockLive.port}/v1/live/sessions`);
    await connSection.getByLabel("Voice model").fill("openai/gpt-live-1");
    await connSection.getByLabel("API key").fill("sk-voice-e2e");
    await connSection.getByLabel("Voice proxy mode").click();
    await page.getByRole("option", { name: "Direct (no proxy)" }).click();

    await connSection.getByRole("button", { name: "Save", exact: true }).click();
    await waitFor(connSection.getByRole("button", { name: "Check connection" }));

    // Reload and confirm settings persisted in SQLite.
    await page.reload();
    await waitFor(page.locator('[data-setting-anchor="voice-base-url"]'));
    expect(await page.getByLabel("Voice WebSocket URL").inputValue()).toBe(`ws://127.0.0.1:${mockLive.port}/v1/live/sessions`);
    expect(await page.getByLabel("Voice model").inputValue()).toBe("openai/gpt-live-1");

    // Run Check connection against the local mock WebSocket server.
    await page.getByRole("button", { name: "Check connection" }).click();
    const result = page.locator('[data-slot="voice-check-result"]');
    await waitFor(result);
    expect(await result.textContent()).toMatch(/^Ready · handshake OK \(\d+ ms\)$/);
    expect(seenAuthHeader).toBe("Bearer sk-voice-e2e");
    expect(seenStartModel).toBe("openai/gpt-live-1");
  } finally {
    await page.close();
    mockLive.stop(true);
  }
}, 60_000);
