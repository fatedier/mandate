import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { generateText } from "ai";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initializeSettingsSchema } from "../src/server/modules/settings/schema.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { createConfigStore } from "../src/server/config/config-store.js";
import { createAgentProvider, snapshotKey } from "../src/server/modules/agent/llm-provider.js";
import { stopSharedProxyBridge } from "../src/server/platform/http/proxy-bridge.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
function setupSettingsEnv(httpClient: HttpClient) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-proxy-settings-"));
  const db = new Database(":memory:");
  initializeSettingsSchema(db);
  const providerStore = new ProviderStore(db);
  const appSettingsStore = new AppSettingsStore(db);
  const configStore = createConfigStore(path.join(dir, "config.json"));
  const service = new SettingsService({
    db,
    providerStore,
    appSettingsStore,
    configStore,
    httpClient
  });
  return {
    dir,
    db,
    providerStore,
    service,
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

describe("per-provider proxy storage, redaction, and security", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    stopSharedProxyBridge();
  });

  test("stores proxy in SQLite, redacts credentials in responses, preserves creds on unrelated PATCH, and strips proxy on ACP", () => {
    const stubHttp: HttpClient = {
      async fetch() {
        return Response.json({ data: [] });
      }
    };
    const env = setupSettingsEnv(stubHttp);
    cleanups.push(env.cleanup);

    const created = env.service.createProvider({
      name: "Proxied OpenAI",
      type: "openai",
      apiKey: "sk-test-1234",
      baseURL: "https://api.openai.com/v1",
      proxy: "socks5://alice:s3cr3t@127.0.0.1:1080",
      models: [{ id: "gpt-5", input: ["text", "image"] }]
    });

    // API response strips credentials and sets proxyAuthConfigured.
    expect(created.provider.proxy).toBe("socks5://127.0.0.1:1080");
    expect(created.provider.proxyAuthConfigured).toBe(true);
    expect(JSON.stringify(created.config)).not.toContain("s3cr3t");
    expect(JSON.stringify(created.config)).not.toContain("alice");

    // Raw stored config keeps full proxy URL for outbound use.
    expect(env.providerStore.getById(created.id)?.config.proxy).toBe("socks5://alice:s3cr3t@127.0.0.1:1080");

    // PATCH omitting proxy preserves existing proxy including credentials.
    const updatedModels = env.service.updateProvider(created.id, {
      name: "Proxied OpenAI",
      type: "openai",
      baseURL: "https://api.openai.com/v1",
      models: [
        { id: "gpt-5", input: ["text", "image"] },
        { id: "gpt-4.1", input: ["text", "image"] }
      ]
    });
    expect(updatedModels.provider.proxy).toBe("socks5://127.0.0.1:1080");
    expect(updatedModels.provider.proxyAuthConfigured).toBe(true);
    expect(env.providerStore.getById(created.id)?.config.proxy).toBe("socks5://alice:s3cr3t@127.0.0.1:1080");

    // PATCH switching to direct clears credentials; PATCH "" resets to system default.
    const directRes = env.service.updateProvider(created.id, {
      name: "Proxied OpenAI",
      type: "openai",
      proxy: "direct"
    });
    expect(directRes.provider.proxy).toBe("direct");
    expect(directRes.provider.proxyAuthConfigured).toBeUndefined();

    const clearedRes = env.service.updateProvider(created.id, {
      name: "Proxied OpenAI",
      type: "openai",
      proxy: ""
    });
    expect(clearedRes.provider.proxy).toBeUndefined();
    expect(env.providerStore.getById(created.id)?.config.proxy).toBeUndefined();

    // Invalid proxy URL does not echo credentials in the error message.
    expect(() =>
      env.service.createProvider({
        name: "Bad Proxy",
        type: "openai",
        apiKey: "sk-1",
        proxy: "ftp://bob:topsecret@127.0.0.1:21",
        models: []
      })
    ).toThrow(/proxy/i);
    try {
      env.service.createProvider({
        name: "Bad Proxy 2",
        type: "openai",
        apiKey: "sk-1",
        proxy: "ftp://bob:topsecret@127.0.0.1:21",
        models: []
      });
    } catch (err) {
      expect(String(err)).not.toContain("topsecret");
    }

    // ACP providers do not store or emit a provider-level proxy.
    const acpCreated = env.service.createProvider({
      name: "Local Codex CLI",
      type: "acp",
      proxy: "http://127.0.0.1:7890",
      acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"] },
      models: [{ id: "gpt-5.4", input: ["text", "image"] }]
    });
    expect(acpCreated.provider.proxy).toBeUndefined();
    expect(env.providerStore.getById(acpCreated.id)?.config.proxy).toBeUndefined();
  });

  test("probeProviderModels routes through proxy, refuses saved apiKey if proxy changed, and invalidates check cache on proxy change", async () => {
    const seenProxies: unknown[] = [];
    let failMessage: string | null = null;
    const stubHttp: HttpClient = {
      async fetch(_input, init) {
        seenProxies.push((init as Record<string, unknown> | undefined)?.proxy);
        if (failMessage) throw new Error(failMessage);
        return Response.json({ data: [{ id: "gpt-5" }] });
      }
    };
    const env = setupSettingsEnv(stubHttp);
    cleanups.push(env.cleanup);

    const created = env.service.createProvider({
      name: "Work OpenAI",
      type: "openai",
      apiKey: "sk-saved-secret",
      baseURL: "https://api.openai.com/v1",
      proxy: "http://127.0.0.1:7890",
      models: [{ id: "gpt-5", input: ["text", "image"] }]
    });

    // 1. Probe omitting proxy reuses saved proxy and saved apiKey.
    const probeSame = await env.service.probeProviderModels({
      type: "openai",
      providerName: created.id
    });
    expect(probeSame.source).toBe("live");
    expect(seenProxies[0]).toBe("http://127.0.0.1:7890");

    // 2. Anti-exfiltration: probing with a different proxy and no apiKey is rejected before any fetch.
    await expect(
      env.service.probeProviderModels({
        type: "openai",
        providerName: created.id,
        proxy: "http://127.0.0.1:9999"
      })
    ).rejects.toThrow("API key is required when changing the proxy.");
    expect(seenProxies).toHaveLength(1);

    // 3. Probing with a different proxy + fresh apiKey succeeds and passes direct/SOCKS5 option.
    const probeDirect = await env.service.probeProviderModels({
      type: "openai",
      providerName: created.id,
      proxy: "direct",
      apiKey: "sk-fresh"
    });
    expect(probeDirect.source).toBe("live");
    expect(seenProxies[1]).toBe(false);

    // 4. Probe errors redact embedded proxy credentials.
    failMessage = "connect failed via socks5://alice:p(ass)@127.0.0.1:1080";
    const failedProbe = await env.service.probeProviderModels({
      type: "openai",
      apiKey: "sk-fresh",
      proxy: "socks5://alice:p(ass)@127.0.0.1:1080"
    });
    expect(failedProbe.source).toBe("configured");
    expect(failedProbe.failure?.message).toBe("connect failed via socks5://[REDACTED]@127.0.0.1:1080");
    failMessage = null;

    // 5. checkProvider cache invalidates when provider's proxy changes.
    const check1 = await env.service.checkProvider(created.id, { maxAgeMs: 60_000 });
    expect(check1.result).toBe("ready");
    const countAfterCheck1 = seenProxies.length;

    env.service.updateProvider(created.id, {
      name: "Work OpenAI",
      type: "openai",
      proxy: "direct"
    });
    const check2 = await env.service.checkProvider(created.id, { maxAgeMs: 60_000 });
    expect(check2.result).toBe("ready");
    expect(seenProxies.length).toBe(countAfterCheck1 + 1);
    expect(seenProxies.at(-1)).toBe(false);
  });
});

describe("per-provider proxy outbound wiring", () => {
  afterEach(() => {
    stopSharedProxyBridge();
  });

  test("createAgentProvider forwards proxy across providers, keeps worker snapshotKey stable for SOCKS5, and busts cache on proxy change", async () => {
    const captured: Array<{ provider: string; proxy: unknown }> = [];
    const stubFetch = (label: string) =>
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        captured.push({ provider: label, proxy: (init as Record<string, unknown> | undefined)?.proxy });
        return Response.json({
          id: "resp_1",
          object: "response",
          status: "completed",
          output: [],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
        });
      }) as typeof fetch;

    const openaiDirect = createAgentProvider({
      provider: "openai",
      providerName: "prv_oai",
      model: "gpt-5",
      apiKey: "sk-test",
      proxy: "direct",
      reasoningEffort: "medium",
      fetch: stubFetch("openai-direct")
    });
    await generateText({ model: openaiDirect.model, prompt: "hi", maxRetries: 0 }).catch(() => {});
    expect(captured[0]).toEqual({ provider: "openai-direct", proxy: false });

    // Worker snapshot preserves resolvedProxy from main thread while snapshotKey hashes `proxy` (not random IV).
    const snap1 = createAgentProvider({
      provider: "openai",
      providerName: "prv_socks",
      model: "gpt-5",
      apiKey: "sk-test",
      proxy: "socks5://127.0.0.1:1080",
      reasoningEffort: "medium"
    });
    const snap2 = createAgentProvider({
      provider: "openai",
      providerName: "prv_socks",
      model: "gpt-5",
      apiKey: "sk-test",
      proxy: "socks5://127.0.0.1:1080",
      reasoningEffort: "medium"
    });
    const snapChanged = createAgentProvider({
      provider: "openai",
      providerName: "prv_socks",
      model: "gpt-5",
      apiKey: "sk-test",
      proxy: "socks5://127.0.0.1:1081",
      reasoningEffort: "medium"
    });

    expect(snap1.construction?.resolvedProxy).toMatchObject({
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
      headers: { "Proxy-Authorization": expect.stringMatching(/^Bearer /) }
    });
    expect(snapshotKey(snap1.construction!)).toBe(snapshotKey(snap2.construction!));
    expect(snapshotKey(snap1.construction!)).not.toBe(snapshotKey(snapChanged.construction!));
  });

});
