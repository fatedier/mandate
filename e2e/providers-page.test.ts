import { afterAll, beforeAll, expect, test } from "bun:test";
import net from "node:net";
import { startServer, type RunningServer } from "./helpers/server.js";
import { browserForFile } from "./helpers/browser.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { trackPageErrors } from "./helpers/page-diagnostics.js";
import { seedStubProvider } from "./helpers/responses-stub.js";
import { waitFor } from "./helpers/wait.js";

// Settings › Providers: split rail on wide screens and stacked list → page on
// narrow ones; Connection & Models tabs; inline model editing and in-use
// switch guard; group reordering persisted to SQLite; rail search with model
// jump; OAuth pending layout and per-provider SOCKS5 proxy.

const browser = browserForFile();
let server: RunningServer;
let stub: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  // The provider: an OpenAI-compatible endpoint that lists two models.
  stub = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "model-a" }, { id: "gpt-5.5" }] });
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

const providerParam = (url: string) => new URL(url).searchParams.get("provider");

test("desktop opens split with the first provider selected and shows its check on Connection; narrow stacks and Back returns to the list", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers`);
    await waitFor(page.locator('[data-slot="providers-pane"][data-layout="split"]'));
    await waitFor(page.locator('[data-provider-row="openai"]'));
    await waitFor(page.locator('[data-slot="provider-page"]'));
    await page.getByRole("tab", { name: "Connection" }).click();
    await waitFor(page.locator('[data-slot="provider-check"]').getByText("Ready — the key works and 2 models are listed."));
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }

  const narrow = await browser.newPage({ viewport: { width: 600, height: 900 } });
  narrow.setDefaultTimeout(8000);
  const narrowErrors = trackPageErrors(narrow);
  try {
    await narrow.goto(`${server.baseUrl}/settings?tab=providers`);
    await waitFor(narrow.locator('[data-slot="providers-pane"][data-layout="stacked"]'));
    expect(await narrow.locator('[data-slot="provider-page"]').count()).toBe(0);
    const row = narrow.locator('[data-provider-row="openai"]');
    await waitFor(row);
    await row.click();
    await waitFor(narrow.locator('[data-slot="provider-page"]'));
    expect(providerParam(narrow.url())).toBe("openai");
    await narrow.getByRole("tab", { name: "Connection" }).click();
    await waitFor(narrow.locator('[data-slot="provider-check"]').getByText("Ready — the key works and 2 models are listed."));
    await narrow.goBack();
    await waitFor(narrow.locator('[data-provider-row="openai"]'));
    expect(providerParam(narrow.url())).toBeNull();
    expect(await narrow.locator('[data-slot="provider-page"]').count()).toBe(0);
    expect(narrowErrors).toEqual([]);
  } finally {
    await narrow.close();
  }
});

test("a model's protocol chosen in its inline editor is saved by Save, before it closes; no save bar is left", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=openai`);
    await page.locator('[data-model-row="gpt-5.5"] button[aria-expanded]').click();
    const editor = page.locator('[data-slot="model-editor"]');
    await waitFor(editor);
    await editor.getByRole("radio", { name: /Messages/ }).click();
    await editor.getByRole("button", { name: "Save" }).click();
    await waitFor(editor, { state: "detached" });
    // Closed means saved: no polling.
    const settings = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
    const saved = (settings.models.providers.openai.models as Array<Record<string, unknown>>).find((m) => m.id === "gpt-5.5");
    expect(saved).toMatchObject({ id: "gpt-5.5", protocol: "messages" });
    await waitFor(page.locator('[data-model-row="gpt-5.5"]').getByText("Messages"));
    // The row's name is what it shows, its tags included, not its id alone.
    await waitFor(page.getByRole("button", { name: /^Edit gpt-5\.5\b.*Messages/ }));
    expect(await page.locator('[data-slot="provider-save-bar"]').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test("on a phone: rows are a thumb tall, and an edit's Save is on screen", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers`);
    const row = page.locator('[data-provider-row="openai"]');
    await waitFor(row);
    expect(Math.round((await row.boundingBox())!.height)).toBeGreaterThanOrEqual(44);
    await row.tap();
    await page.getByRole("tab", { name: "Connection" }).tap();
    await page.getByRole("textbox", { name: "Base URL" }).fill("http://127.0.0.1:9/v1");
    const save = page.locator('[data-slot="provider-save-bar"]').getByRole("button", { name: "Save & check" });
    await waitFor(save);
    const box = (await save.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    expect(box.y).toBeGreaterThanOrEqual(0);
  } finally {
    await context.close();
  }
});

test("the default model cannot be turned off: its switch stays on and says what uses it", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=openai`);
    const toggle = page.locator('[data-model-row="gpt-5.5"]').getByRole("switch");
    await waitFor(toggle);
    await toggle.click();
    expect(await toggle.getAttribute("aria-checked")).toBe("true");
    // The seeded config's own routes for managers and workers are off: they follow the default.
    expect(await page.locator('[data-slot="model-in-use"]').textContent()).toBe("In use by Routing (default model). Change that first.");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
});

test("renaming a provider's display name saves via PATCH, persists across reload, and keeps its stable id", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=openai`);
    await page.getByRole("tab", { name: "Connection" }).click();
    const nameInput = page.getByRole("textbox", { name: "Provider name" });
    await waitFor(nameInput);
    await nameInput.fill("Work OpenAI");
    const save = page.locator('[data-slot="provider-save-bar"]').getByRole("button", { name: "Save & check" });
    await waitFor(save);
    await save.click();
    await waitFor(page.locator('[data-slot="provider-save-bar"]'), { state: "detached" });

    // Stable provider ID stays `openai` in URL and API while display name updates in SQLite.
    expect(providerParam(page.url())).toBe("openai");
    const settings = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
    expect(settings.models.providers.openai.name).toBe("Work OpenAI");

    // Reloading shows the persisted display name on both the provider page and list row.
    await page.reload();
    await page.getByRole("tab", { name: "Connection" }).click();
    await waitFor(page.getByRole("textbox", { name: "Provider name" }));
    expect(await page.getByRole("textbox", { name: "Provider name" }).inputValue()).toBe("Work OpenAI");
    const row = page.locator('[data-provider-row="openai"]');
    await waitFor(row.getByText("Work OpenAI"));
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 15_000);

test("ChatGPT Use link pending panel stays constrained within the Account row on desktop and phone with a long OAuth URL", async () => {
  const createRes = await fetch(`${server.baseUrl}/api/settings/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "ChatGPT Plan", type: "codex" })
  });
  expect(createRes.status).toBe(201);
  const created = await createRes.json() as { ok: true; id: string };

  const longUrl = `https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_0123456789abcdef&redirect_uri=${encodeURIComponent("http://127.0.0.1:1455/auth/callback")}&scope=${encodeURIComponent("openid profile email offline_access api.connectors.read api.connectors.invoke")}&code_challenge=${"A".repeat(86)}&code_challenge_method=S256&state=${"s".repeat(96)}&nonce=${"n".repeat(96)}&resource=${encodeURIComponent("https://api.openai.com/v1")}`;

  for (const spec of [
    { name: "desktop", viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false },
    { name: "phone", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
  ]) {
    const context = await browser.newContext({ viewport: spec.viewport, isMobile: spec.isMobile, hasTouch: spec.hasTouch });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = trackPageErrors(page);
    try {
      await page.route("**/api/settings/auth/codex/start", (route) =>
        route.fulfill({
          status: 200,
          json: { ok: true, status: "pending", opened: false, requestId: `req_layout_${spec.name}`, url: longUrl }
        })
      );
      await page.route("**/api/settings/auth/codex/status**", (route) =>
        route.fulfill({
          status: 200,
          json: { ok: true, status: "pending", providerName: created.id, startedAt: "2026-12-08T00:00:00.000Z" }
        })
      );
      await page.route("**/api/settings/auth/codex/cancel", (route) =>
        route.fulfill({ status: 200, json: { ok: true, cancelled: true } })
      );

      await page.goto(`${server.baseUrl}/settings?tab=providers&provider=${encodeURIComponent(created.id)}`);
      await page.getByRole("tab", { name: "Connection" }).click();
      await waitFor(page.getByRole("button", { name: "Use link" }));
      await page.getByRole("button", { name: "Use link" }).click();

      const panel = page.locator('[data-slot="codex-pending-panel"]');
      await waitFor(panel);
      const geometry = await panel.evaluate((el) => {
        const row = el.closest('[data-slot="setting-row"]')!;
        const input = el.querySelector<HTMLElement>('[data-slot="codex-callback-input"]')!;
        const submit = el.querySelector<HTMLElement>('[data-slot="codex-callback-submit"]')!;
        const rowBox = row.getBoundingClientRect();
        const panelBox = el.getBoundingClientRect();
        const inputBox = input.getBoundingClientRect();
        const submitBox = submit.getBoundingClientRect();
        return {
          panelInsideRow: panelBox.left >= rowBox.left - 1 && panelBox.right <= rowBox.right + 1,
          panelWidth: Math.round(panelBox.width),
          rowWidth: Math.round(rowBox.width),
          inputInsideViewport: inputBox.left >= 0 && inputBox.right <= window.innerWidth + 1,
          submitInsideViewport: submitBox.left >= 0 && submitBox.right <= window.innerWidth + 1
        };
      });
      expect({ spec: spec.name, ...geometry }).toMatchObject({
        spec: spec.name,
        panelInsideRow: true,
        inputInsideViewport: true,
        submitInsideViewport: true
      });
      expect(await pageOverflow(page)).toEqual([]);

      await panel.getByRole("button", { name: "Cancel" }).click();
      await waitFor(panel, { state: "detached" });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 25_000);

function startAuthSocks5Proxy(expectedUser: string, expectedPass: string): Promise<{
  port: number;
  getAuthConnections: () => number;
  close: () => Promise<void>;
}> {
  const sockets = new Set<net.Socket>();
  let authConnections = 0;

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    let stage: "greeting" | "auth" | "connect" | "tunnel" = "greeting";
    let buf = Buffer.alloc(0);
    let upstream: net.Socket | null = null;

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        if (stage === "greeting") {
          if (buf.length < 2) return;
          const nMethods = buf[1]!;
          if (buf.length < 2 + nMethods) return;
          const methods = buf.subarray(2, 2 + nMethods);
          buf = buf.subarray(2 + nMethods);
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          stage = "auth";
          continue;
        }
        if (stage === "auth") {
          if (buf.length < 2) return;
          const uLen = buf[1]!;
          if (buf.length < 3 + uLen) return;
          const pLen = buf[2 + uLen]!;
          if (buf.length < 3 + uLen + pLen) return;
          const user = buf.subarray(2, 2 + uLen).toString("utf8");
          const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
          buf = buf.subarray(3 + uLen + pLen);
          if (user !== expectedUser || pass !== expectedPass) {
            client.end(Buffer.from([0x01, 0x01]));
            return;
          }
          client.write(Buffer.from([0x01, 0x00]));
          stage = "connect";
          continue;
        }
        if (stage === "connect") {
          if (buf.length < 4) return;
          const atyp = buf[3]!;
          let host = "";
          let addrEnd = 4;
          if (atyp === 0x01) {
            if (buf.length < 10) return;
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
            addrEnd = 8;
          } else if (atyp === 0x03) {
            if (buf.length < 5) return;
            const len = buf[4]!;
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString("utf8");
            addrEnd = 5 + len;
          } else {
            client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            return;
          }
          const port = buf.readUInt16BE(addrEnd);
          const trailing = buf.subarray(addrEnd + 2);
          buf = Buffer.alloc(0);
          stage = "tunnel";
          client.off("data", onData);
          client.pause();
          authConnections += 1;

          upstream = net.connect({ host, port }, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (trailing.length > 0) upstream!.write(trailing);
            client.pipe(upstream!);
            upstream!.pipe(client);
            client.resume();
          });
          sockets.add(upstream);
          upstream.on("close", () => sockets.delete(upstream!));
          upstream.on("error", () => client.destroy());
          client.on("error", () => upstream?.destroy());
          return;
        }
        return;
      }
    };
    client.on("data", onData);
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("SOCKS5 proxy failed to bind"));
        return;
      }
      resolve({
        port: addr.port,
        getAuthConnections: () => authConnections,
        close: async () => {
          for (const socket of sockets) socket.destroy();
          await new Promise<void>((done) => server.close(() => done()));
        }
      });
    });
  });
}

test("per-provider SOCKS5 proxy saves from UI, redacts credentials, routes real /check through loopback bridge, and survives reload", async () => {
  const socks = await startAuthSocks5Proxy("e2euser", "e2esecret");
  const createRes = await fetch(`${server.baseUrl}/api/settings/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "SOCKS5 Test",
      type: "custom",
      baseURL: `http://127.0.0.1:${stub.port}/v1`,
      apiKey: "sk-e2e-proxy-key",
      models: [{ id: "model-a", input: ["text"] }]
    })
  });
  expect(createRes.status).toBe(201);
  const created = await createRes.json() as { ok: true; id: string };

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=${encodeURIComponent(created.id)}`);
    await page.getByRole("tab", { name: "Connection" }).click();
    await waitFor(page.getByRole("combobox", { name: "Proxy mode" }));

    await page.getByRole("combobox", { name: "Proxy mode" }).click();
    await page.getByRole("option", { name: "Custom proxy" }).click();
    await page.getByRole("textbox", { name: "Proxy URL" }).fill(`socks5://e2euser:e2esecret@127.0.0.1:${socks.port}`);
    await page.locator('[data-slot="provider-save-bar"]').getByRole("button", { name: "Save & check" }).click();
    await waitFor(page.locator('[data-slot="provider-save-bar"]'), { state: "detached" });

    // Real compiled-binary /check routes through the SOCKS5 loopback bridge with credentials.
    await waitFor(page.locator('[data-slot="provider-check"]').getByText("Ready — the key works and 2 models are listed."));
    expect(socks.getAuthConnections()).toBeGreaterThan(0);

    // Credentials are stripped immediately in UI & API; password never appears in DOM or config.
    const expectedClean = `socks5://127.0.0.1:${socks.port}`;
    expect(await page.getByRole("textbox", { name: "Proxy URL" }).inputValue()).toBe(expectedClean);
    await waitFor(page.getByText("Saved credentials kept"));
    expect(await page.content()).not.toContain("e2esecret");

    const settings = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
    expect(settings.models.providers[created.id].proxy).toBe(expectedClean);
    expect(settings.models.providers[created.id].proxyAuthConfigured).toBe(true);
    expect(JSON.stringify(settings)).not.toContain("e2esecret");

    // Reloading preserves Custom proxy mode, sanitized URL, and saved-credentials hint.
    await page.reload();
    await page.getByRole("tab", { name: "Connection" }).click();
    await waitFor(page.getByRole("textbox", { name: "Proxy URL" }));
    expect(await page.getByRole("textbox", { name: "Proxy URL" }).inputValue()).toBe(expectedClean);
    await waitFor(page.getByText("Saved credentials kept"));

    // Switching to Direct (no proxy) persists "direct" and still passes /check without SOCKS5.
    const hitsBeforeDirect = socks.getAuthConnections();
    await page.getByRole("combobox", { name: "Proxy mode" }).click();
    await page.getByRole("option", { name: "Direct (no proxy)" }).click();
    await page.locator('[data-slot="provider-save-bar"]').getByRole("button", { name: "Save & check" }).click();
    await waitFor(page.locator('[data-slot="provider-save-bar"]'), { state: "detached" });
    await waitFor(page.locator('[data-slot="provider-check"]').getByText("Ready — the key works and 2 models are listed."));
    expect(socks.getAuthConnections()).toBe(hitsBeforeDirect);

    const afterDirect = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
    expect(afterDirect.models.providers[created.id].proxy).toBe("direct");
    expect(afterDirect.models.providers[created.id].proxyAuthConfigured).toBeFalsy();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    await socks.close();
  }
}, 25_000);

test("reordering providers persists across reload and flows into All models, and rail search jumps directly to a matched model editor", async () => {
  const createRes = await fetch(`${server.baseUrl}/api/settings/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Second API",
      type: "custom",
      baseURL: `http://127.0.0.1:${stub.port}/v1`,
      apiKey: "sk-e2e-second-key",
      models: [{ id: "jump-target-model", input: ["text"] }]
    })
  });
  expect(createRes.status).toBe(201);
  const created = await createRes.json() as { ok: true; id: string };

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings?tab=providers&provider=${encodeURIComponent(created.id)}`);
    await waitFor(page.locator(`[data-provider-row="${created.id}"]`));

    const apiOrder = () => page.locator('[data-slot="provider-rail-group"][data-group="api"] [data-provider-row]').evaluateAll((els) =>
      els.map((el) => el.getAttribute("data-provider-row"))
    );
    const before = await apiOrder();
    const createdIndex = before.indexOf(created.id);
    expect(createdIndex).toBeGreaterThan(0);

    // Move the new provider up one slot via the provider actions menu.
    await page.getByRole("button", { name: "Provider actions" }).click();
    await page.getByRole("menuitem", { name: "Move up" }).click();
    await page.waitForFunction(
      ([id, prevIndex]) => {
        const rows = [...document.querySelectorAll('[data-slot="provider-rail-group"][data-group="api"] [data-provider-row]')];
        return rows.findIndex((el) => el.getAttribute("data-provider-row") === id) === (prevIndex as number) - 1;
      },
      [created.id, createdIndex] as const
    );

    const after = await apiOrder();
    expect(after.indexOf(created.id)).toBe(createdIndex - 1);

    // Persists in SQLite and survives reload.
    await page.reload();
    await waitFor(page.locator(`[data-provider-row="${created.id}"]`));
    expect(await apiOrder()).toEqual(after);

    const settings = await (await fetch(`${server.baseUrl}/api/settings/config`)).json() as Record<string, any>;
    const configKeys = Object.keys(settings.models.providers);
    expect(configKeys.indexOf(created.id)).toBeLessThan(configKeys.indexOf(before[createdIndex - 1]!));

    // All models reflects the same provider order.
    await page.locator('[data-slot="provider-rail-all"]').click();
    await waitFor(page.locator('[data-slot="all-models"]'));
    await waitFor(page.locator(`[data-all-models-row="${created.id}/jump-target-model"]`));

    // Rail search matches by model ID, hides drag handles while searching, and jumps to its inline editor.
    const search = page.getByRole("searchbox", { name: "Search providers and models" });
    await search.fill("jump-target-model");
    const hit = page.locator('[data-model-hit="jump-target-model"]');
    await waitFor(hit);
    expect(await page.locator("[data-drag-handle]").count()).toBe(0);
    await hit.click();
    await waitFor(page.locator('[data-slot="model-editor"]'));
    expect(await page.locator('[data-model-row="jump-target-model"] button[aria-expanded]').getAttribute("aria-expanded")).toBe("true");
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }

  // On touch phones, left drag handles and an explicit Reorder mode are omitted
  // (reordering uses direct 350ms long-press drag), and tapping a row opens the
  // provider page with its merged mobile top bar.
  const touchCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const touchPage = await touchCtx.newPage();
  touchPage.setDefaultTimeout(8000);
  const touchErrors = trackPageErrors(touchPage);
  try {
    await touchPage.goto(`${server.baseUrl}/settings?tab=providers`);
    const row = touchPage.locator(`[data-provider-row="${created.id}"]`);
    await waitFor(row);
    expect(await touchPage.locator("[data-drag-handle]").count()).toBe(0);
    expect(await touchPage.locator('[data-slot="provider-reorder-toggle"]').count()).toBe(0);

    await row.tap();
    await waitFor(touchPage.locator('[data-slot="provider-page"]'));
    await waitFor(touchPage.locator('[data-slot="provider-mobile-bar"]'));
    expect(touchErrors).toEqual([]);
  } finally {
    await touchCtx.close();
  }
}, 35_000);
