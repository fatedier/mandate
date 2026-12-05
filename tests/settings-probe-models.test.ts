import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import type { AuthStoreFile } from "../src/server/modules/codex/codex-auth-store.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { signInChatGptForTest } from "./helpers/codex.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

function withTempDataDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = tempDir("md-probe-models-");
  const prev = process.env.MANDATE_DATA_DIR;
  process.env.MANDATE_DATA_DIR = dir;
  return fn(dir).finally(() => {
    if (prev === undefined) delete process.env.MANDATE_DATA_DIR;
    else process.env.MANDATE_DATA_DIR = prev;
  });
}

function mockHttp(
  handler: (url: string, headers: Record<string, string>) => Response | Promise<Response>
): HttpClient {
  return {
    async fetch(input, init) {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      return handler(String(input), headers);
    }
  };
}

test("probe-models lists live models for an unsaved anthropic provider without writing config.json", async () => {
  await withTempDataDir(async (dir) => {
    let seenUrl = "";
    let seenKey = "";
    const app = new Hono();
    mountSettingsRoutes(app, {
      httpClient: mockHttp((url, headers) => {
        seenUrl = url;
        seenKey = headers["x-api-key"] ?? "";
        return Response.json({
          data: [{ id: "claude-sonnet-4-5" }, { id: "claude-haiku-4-5" }]
        });
      })
    });

    const res = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "anthropic", apiKey: "sk-ant-unsaved" })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(seenUrl).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(seenKey).toBe("sk-ant-unsaved");
    expect(body).toMatchObject({
      ok: true,
      providerType: "anthropic",
      source: "live",
      listedCount: 2
    });
    expect(body.models.map((m: { id: string }) => m.id)).toEqual(["claude-sonnet-4-5", "claude-haiku-4-5"]);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
  });
});

test("probe-models requires a valid http(s) baseURL for openai-compatible and rejects invalid schemes", async () => {
  await withTempDataDir(async () => {
    let called = false;
    const app = new Hono();
    mountSettingsRoutes(app, {
      httpClient: mockHttp(() => {
        called = true;
        return Response.json({ data: [] });
      })
    });

    const missing = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai-compatible", apiKey: "sk-x" })
    });
    expect(missing.status).toBe(400);
    expect((await missing.json()).error).toContain("Base URL");

    const badScheme = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai-compatible", baseURL: "file:///etc/passwd", apiKey: "sk-x" })
    });
    expect(badScheme.status).toBe(400);
    expect((await badScheme.json()).error).toContain("http");
    expect(called).toBe(false);
  });
});

test("probe-models reports upstream /models failures cleanly for manual fallback", async () => {
  await withTempDataDir(async () => {
    const app = new Hono();
    mountSettingsRoutes(app, {
      httpClient: mockHttp(() => new Response(JSON.stringify({ error: { message: "models disabled" } }), { status: 404 }))
    });

    const res = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "openai-compatible",
        baseURL: "https://proxy.example.com/v1",
        apiKey: "sk-proxy"
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.source).toBe("configured");
    expect(body.models).toEqual([]);
    expect(body.failure).toMatchObject({ httpStatus: 404 });
    expect(body.failure.message).toContain("models disabled");
  });
});

test("probe-models passes kilo organizationId and strips internal kiloApis from response", async () => {
  await withTempDataDir(async () => {
    let seenOrg = "";
    const app = new Hono();
    mountSettingsRoutes(app, {
      httpClient: mockHttp((_url, headers) => {
        seenOrg = headers["x-kilocode-organizationid"] ?? "";
        return Response.json({
          data: [{ id: "anthropic/claude-sonnet-4.5", supported_parameters: ["reasoning"] }]
        });
      })
    });

    const res = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "kilo", apiKey: "sk-kilo", organizationId: "org_demo" })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(seenOrg).toBe("org_demo");
    expect("kiloApis" in body).toBe(false);
    expect(body.models.map((m: { id: string }) => m.id)).toEqual(["anthropic/claude-sonnet-4.5"]);
  });
});

test("probe-models falls back to a saved provider's key when apiKey is omitted and rejects mismatched types", async () => {
  await withTempDataDir(async (dir) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: {
          providers: {
            openai: {
              type: "openai",
              baseURL: "https://api.openai.com/v1",
              apiKey: "sk-saved-openai",
              models: [{ id: "gpt-4.1-mini", input: ["text"] }]
            }
          }
        }
      })
    );
    let seenAuth = "";
    const app = new Hono();
    mountSettingsRoutes(app, {
      httpClient: mockHttp((_url, headers) => {
        seenAuth = headers.authorization ?? "";
        return Response.json({ data: [{ id: "gpt-4.1" }] });
      })
    });

    const ok = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai", providerName: "openai" })
    });
    expect(ok.status).toBe(200);
    expect(seenAuth).toBe("Bearer sk-saved-openai");

    // Different provider type must not reuse another provider's saved key.
    const mismatch = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "anthropic", providerName: "openai" })
    });
    expect(mismatch.status).toBe(400);
    expect((await mismatch.json()).error).toContain("API key");

    // Redirecting to a different Base URL must not forward the saved key.
    const redirected = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "openai", providerName: "openai", baseURL: "https://evil.example.com/v1" })
    });
    expect(redirected.status).toBe(400);
    expect((await redirected.json()).error).toContain("API key");
  });
});

test("probe-models honors explicit empty baseURL and organizationId instead of reusing saved values", async () => {
  await withTempDataDir(async (dir) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: {
          providers: {
            kilo: {
              type: "kilo",
              baseURL: "https://custom-kilo.example.com/gateway",
              apiKey: "sk-kilo-saved",
              organizationId: "org_saved",
              models: [{ id: "kilo-auto/balanced", input: ["text"] }]
            }
          }
        }
      })
    );
    const seen: Array<{ url: string; org: string | null }> = [];
    const app = new Hono();
    mountSettingsRoutes(app, {
      httpClient: mockHttp((url, headers) => {
        seen.push({ url, org: headers["x-kilocode-organizationid"] ?? null });
        return Response.json({ data: [{ id: "kilo-auto/balanced" }] });
      })
    });

    // Explicit empty baseURL resets to the native default (and refuses saved key for the changed URL);
    // providing a key probes the native default with no saved organizationId when organizationId is "".
    const clearedUrl = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "kilo", providerName: "kilo", baseURL: "", apiKey: "sk-kilo-new", organizationId: "" })
    });
    expect(clearedUrl.status).toBe(200);
    expect(seen).toEqual([{ url: "https://api.kilo.ai/api/gateway/models", org: null }]);

    // Explicit empty organizationId at the same saved URL keeps saved key but clears the org header.
    const clearedOrg = await app.request("/api/settings/providers/probe-models", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "kilo",
        providerName: "kilo",
        baseURL: "https://custom-kilo.example.com/gateway",
        organizationId: ""
      })
    });
    expect(clearedOrg.status).toBe(200);
    expect(seen[1]).toEqual({ url: "https://custom-kilo.example.com/gateway/models", org: null });
  });
});

test("probeProviderModels lists ChatGPT plan models when signed in", async () => {
  const authStore = new MemoryJsonStore<AuthStoreFile>({});
  signInChatGptForTest("codex", authStore);
  const service = new SettingsService({
    codexAuthStore: authStore,
    httpClient: mockHttp(() => Response.json({ models: [{ slug: "gpt-5.5", visibility: "list" }, { slug: "gpt-5.4", visibility: "list" }] }))
  });
  const result = await service.probeProviderModels({ type: "codex", providerName: "codex" });
  expect(result.source).toBe("plan");
  expect(result.models.map((m) => m.id)).toEqual(["gpt-5.5", "gpt-5.4"]);
});
