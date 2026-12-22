import { expect, test } from "bun:test";
import { Hono } from "hono";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import type { AuthStoreFile } from "../src/server/modules/codex/codex-auth-store.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { signInChatGptForTest } from "./helpers/codex.js";
import { tempDir } from "./helpers/temp.js";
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
