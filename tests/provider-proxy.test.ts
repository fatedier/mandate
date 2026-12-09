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
import { loadConfig } from "../src/server/config.js";
import { createAgentProvider, snapshotKey } from "../src/server/modules/agent/llm-provider.js";
import { agentProviderConfigFromResolved } from "../src/server/runtime/agent-provider-config.js";
import { createMemoryEmbedder } from "../src/server/modules/memory/embedding-provider.js";
import { judgementCandidatesOf, requestDecisions, decisionQuestion } from "../src/server/modules/manager-checks/judge.js";
import { createKiloModelApisRefresher } from "../src/server/modules/llm/kilo-model-apis-refresh.js";
import { OpenAiLiveProvider, type LiveWebSocket } from "../src/server/modules/voice/openai-live-provider.js";
import { resolveBunProxyOption, stopSharedProxyBridge } from "../src/server/platform/http/proxy-bridge.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import { DEFAULT_CONFIG } from "../src/server/config/defaults.js";
import { normalizeVoiceConfig } from "../src/server/config/model-resolution.js";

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

  test("embeddings, decision models, and Kilo refresher all pass provider proxy into outbound fetch", async () => {
    const seenProxies: unknown[] = [];
    const recordingFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenProxies.push((init as Record<string, unknown> | undefined)?.proxy);
      return Response.json({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
        model: "text-embedding-3-small",
        usage: { prompt_tokens: 1, total_tokens: 1 }
      });
    }) as typeof fetch;

    const config = loadConfig(undefined, {
      read: () => ({
        models: {
          default: { model: "prv_oai/gpt-5" },
          providers: {
            prv_oai: {
              type: "openai",
              apiKey: "sk-oai",
              proxy: "http://127.0.0.1:7890",
              models: [{ id: "gpt-5", input: ["text"] }]
            },
            prv_kilo: {
              type: "kilo",
              apiKey: "sk-kilo",
              proxy: "direct",
              models: []
            }
          }
        },
        memory: { embedding: { model: "prv_oai/text-embedding-3-small" } }
      }),
      write: () => {}
    });

    // 1. Resolved agent config carries proxy
    expect(agentProviderConfigFromResolved(config.agent.personal).proxy).toBe("http://127.0.0.1:7890");

    // 2. Embeddings use provider proxy
    const embedder = createMemoryEmbedder(config, { fetch: recordingFetch });
    expect(embedder).not.toBeNull();
    await embedder!.embed("hello");
    expect(seenProxies[0]).toBe("http://127.0.0.1:7890");

    // 3. Decision candidate carries proxy into OpenRouter HTTPClient fetcher
    const decisionProxies: unknown[] = [];
    const decisionCandidates = judgementCandidatesOf(
      [{
        ...config.agent.personal,
        kind: "decision",
        baseURL: "https://decisions.example.test/v1",
        proxy: "http://127.0.0.1:8888"
      }],
      () => ({}) as never
    );
    const decisionCandidate = decisionCandidates[0]!;
    expect(decisionCandidate.kind).toBe("decision");
    if (decisionCandidate.kind === "decision") {
      expect(decisionCandidate.proxy).toBe("http://127.0.0.1:8888");
      await requestDecisions(
        {
          ...decisionCandidate,
          fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
            decisionProxies.push((init as Record<string, unknown> | undefined)?.proxy);
            return Response.json({
              id: "dec_1",
              model: "m",
              answers: {},
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
            });
          }) as typeof fetch
        },
        "state",
        { q: decisionQuestion("Pick\n- yes: ok", ["yes"]) },
        5000
      );
      expect(decisionProxies).toEqual(["http://127.0.0.1:8888"]);
    }

    // 4. Kilo model API refresher passes provider proxy
    const kiloProxies: unknown[] = [];
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-kilo-proxy-"));
    try {
      const refresher = createKiloModelApisRefresher({
        dataDir: tmpDir,
        http: {
          async fetch(_input, init) {
            kiloProxies.push((init as Record<string, unknown> | undefined)?.proxy);
            return Response.json({ data: [] });
          }
        },
        providers: () => config.models.providers,
        onChange: () => {}
      });
      await refresher.refresh();
      expect(kiloProxies).toEqual([false]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Voice uses its own independent proxy (never borrowing from OpenAI providers) and passes resolved proxy to WebSocket", async () => {
    const cfg = structuredClone(DEFAULT_CONFIG);
    cfg.models.providers = {
      prv_oai: {
        name: "Voice OpenAI",
        type: "openai",
        baseURL: "https://api.openai.com/v1",
        apiKey: "sk-provider",
        proxy: "http://127.0.0.1:9999",
        models: [{ id: "gpt-5", input: ["text", "image"] }]
      }
    };
    cfg.voice.provider = "prv_oai";
    cfg.voice.apiKey = "sk-voice";
    cfg.voice.proxy = "http://127.0.0.1:7890";
    normalizeVoiceConfig(cfg);
    expect(cfg.voice.proxy).toBe("http://127.0.0.1:7890");
    expect(cfg.voice.providerName).toBe("");

    let seenProxy: unknown;
    const provider = new OpenAiLiveProvider({
      proxy: resolveBunProxyOption(cfg.voice.proxy),
      wsFactory: (_url, _headers, proxy) => {
        seenProxy = proxy;
        const sock: LiveWebSocket = {
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send() {},
          close() {}
        };
        queueMicrotask(() => {
          sock.onerror?.({ message: "connect failed via socks5://u:secret@127.0.0.1:1080" });
        });
        return sock;
      }
    });

    await expect(
      provider.startSession(
        {
          providerName: "",
          providerType: "openai",
          apiKey: "sk-voice",
          model: "gpt-live-1",
          voice: "marin",
          language: "auto",
          systemPrompt: "hi"
        },
        {
          onAudio() {},
          onTranscript() {},
          onDelegation() {},
          onOutputActiveChange() {},
          onUsage() {},
          onError() {},
          onClose() {}
        }
      )
    ).rejects.toThrow("connect failed via socks5://[REDACTED]@127.0.0.1:1080");
    expect(seenProxy).toBe("http://127.0.0.1:7890");
  });
});
