import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { embed, generateText, streamText } from "ai";
import { MandateStore } from "../src/server/app/store.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { needsReasoningPlaceholder } from "../src/server/modules/llm/open-responses-model.js";
import { isOpenCodeChatModel } from "../src/server/modules/opencode/opencode-chat-model.js";
import {
  PROVIDER_BASE_URL_DEFAULTS,
  providerBilling,
  providerSupportsEmbedding,
  providerSupportsOrganizationId,
  providerSupportsQuota
} from "../src/shared/settings.js";
import { loadConfig } from "../src/server/config.js";
import { resolveModelSelection } from "../src/server/config/model-resolution.js";
import {
  clearOpenCodeModelApis,
  opencodeModelApi,
  replaceOpenCodeModelApis
} from "../src/server/config/opencode-model-apis.js";
import {
  fetchOpenCodeGoQuota,
  opencodeAnthropicBaseUrl,
  opencodeGoogleBaseUrl,
  opencodeModelsUrl,
  opencodeOpenAiBaseUrl,
  opencodeUsageUrl,
  parseOpenCodeGoUsagePayload,
  parseOpenCodeModelsCatalog
} from "../src/server/modules/opencode/opencode-api.js";
import { createOpenCodeModelApisRefresher } from "../src/server/modules/llm/opencode-model-apis-refresh.js";
import {
  createAiSdkEmbeddingModel,
  createAiSdkLanguageModel
} from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { agentProviderConfigFromResolved } from "../src/server/runtime/agent-provider-config.js";
import { createAgentProvider } from "../src/server/modules/agent/llm-provider.js";
import { candidateCallOptions } from "../src/server/modules/agent/wake-llm-attempts.js";
import { fetchProviderModels } from "../src/server/modules/settings/provider-models.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { createQuotaGuard } from "../src/server/modules/llm/quota-guard.js";
import { createQuotaPauseUnlocker } from "../src/server/modules/llm/quota-pause-unlock.js";
import { searchApiOf } from "../src/server/modules/web/kinds/model-search.js";
import { CallFactsCollector, resolveCallFacts } from "../src/server/modules/pricing/call-facts.js";
import { buildCreateProviderRequest, makeNewProvider, providerFormSupportsQuota } from "../src/client/routes/settings/provider-form.js";
import { fullWindowLabel } from "../src/client/components/acp-quota-format.js";
import { groupQuotaPools } from "../src/client/routes/activity/quotas/quota-pools.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearOpenCodeModelApis();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_OPENCODE_MODELS_PAYLOAD = {
  object: "list",
  data: [
    {
      id: "deepseek-v4.1-flash",
      type: "chat",
      recommended_api: "chat-completions",
      modalities: {
        input: ["text", "image/jpeg", "image/png", "image/webp"],
        output: ["text"]
      },
      capabilities: { reasoning: { supported: true } },
      limit: { context: 1_000_000, output: 384_000 },
      api: { "chat-completions": { base_url: "https://opencode.ai/inference/go/openai/v1" } }
    },
    {
      id: "gpt-6-luna",
      type: "chat",
      recommended_api: "responses",
      modalities: {
        input: ["text", "image/png", "application/pdf"],
        output: ["text"]
      },
      capabilities: { reasoning: { supported: true } },
      limit: { context: 400_000 },
      api: { responses: { base_url: "https://opencode.ai/inference/go/openai/v1" } }
    },
    {
      id: "grok-4.7",
      type: "chat",
      recommended_api: "responses",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { reasoning: { supported: false } },
      limit: { context: 256_000 },
      api: { responses: { base_url: "https://opencode.ai/inference/go/openai/v1" } }
    },
    {
      id: "minimax-m3",
      type: "chat",
      recommended_api: "messages",
      modalities: { input: ["text"], output: ["text"] },
      capabilities: { reasoning: { supported: true } },
      limit: { context: 204_800 },
      api: { messages: { base_url: "https://opencode.ai/inference/go/anthropic/v1" } }
    },
    {
      id: "gemini-4-argon",
      type: "chat",
      recommended_api: "interactions",
      modalities: {
        input: ["text", "image/jpeg", "audio/mpeg", "video/mp4", "application/pdf"],
        output: ["text"]
      },
      capabilities: { reasoning: { supported: true } },
      limit: { context: 1_048_576 },
      api: {
        "generate-content": { base_url: "https://opencode.ai/inference/go/google/v1beta" },
        interactions: { base_url: "https://opencode.ai/inference/go/google/v1beta" }
      }
    },
    {
      id: "text-embedding-3-small",
      type: "embedding",
      recommended_api: "embeddings",
      api: { embeddings: { base_url: "https://opencode.ai/inference/go/openai/v1" } }
    },
    {
      id: "systemone-judge",
      type: "decision",
      recommended_api: "systemone",
      api: { systemone: { base_url: "https://opencode.ai/inference/go/systemone/v1" } }
    },
    {
      id: "sora-3",
      type: "video",
      recommended_api: "videos",
      api: { videos: { base_url: "https://opencode.ai/inference/openai/v1" } }
    }
  ]
};

describe("OpenCode Go and OpenCode Console shared config and URLs", () => {
  test("provider defaults, billing, quota, embedding, and org ID capabilities", () => {
    expect(PROVIDER_BASE_URL_DEFAULTS["opencode-go"].baseURL).toBe("https://opencode.ai/inference/go");
    expect(PROVIDER_BASE_URL_DEFAULTS.opencode.baseURL).toBe("https://opencode.ai/inference");

    expect(providerBilling({ type: "opencode-go" })).toBe("plan");
    expect(providerBilling({ type: "opencode" })).toBe("usage");

    expect(providerSupportsQuota({ type: "opencode-go" })).toBe(true);
    expect(providerSupportsQuota({ type: "opencode" })).toBe(false);

    expect(providerSupportsEmbedding("opencode-go")).toBe(true);
    expect(providerSupportsEmbedding("opencode")).toBe(true);

    expect(providerSupportsOrganizationId("opencode-go")).toBe(true);
    expect(providerSupportsOrganizationId("opencode")).toBe(true);
  });

  test("normalizes trailing slashes and accidental protocol/version suffixes on base URLs", () => {
    expect(opencodeModelsUrl("https://opencode.ai/inference/go/", "opencode-go")).toBe(
      "https://opencode.ai/inference/go/v1/models"
    );
    expect(opencodeModelsUrl("https://opencode.ai/inference/go/v1", "opencode-go")).toBe(
      "https://opencode.ai/inference/go/v1/models"
    );
    expect(opencodeUsageUrl("https://opencode.ai/inference/go/openai/v1")).toBe(
      "https://opencode.ai/inference/go/v1/usage"
    );
    expect(opencodeOpenAiBaseUrl("https://opencode.ai/inference/v1/", "opencode")).toBe(
      "https://opencode.ai/inference/openai/v1"
    );
    expect(opencodeAnthropicBaseUrl("https://opencode.ai/inference/anthropic/v1", "opencode")).toBe(
      "https://opencode.ai/inference/anthropic/v1"
    );
    expect(opencodeGoogleBaseUrl("https://opencode.ai/inference/google/v1beta", "opencode")).toBe(
      "https://opencode.ai/inference/google/v1beta"
    );
  });
});

describe("OpenCode catalog parsing and model API refresh", () => {
  test("parses MIME modalities, reasoning, context windows, embeddings, wire APIs, and filters unsupported types", () => {
    const parsed = parseOpenCodeModelsCatalog(SAMPLE_OPENCODE_MODELS_PAYLOAD, true);
    expect(parsed).not.toBeNull();
    expect(parsed!.items.map((m) => m.id)).toEqual([
      "deepseek-v4.1-flash",
      "gpt-6-luna",
      "grok-4.7",
      "minimax-m3",
      "gemini-4-argon",
      "text-embedding-3-small"
    ]);

    const deepseek = parsed!.items.find((m) => m.id === "deepseek-v4.1-flash")!;
    expect(deepseek.input).toEqual(["text", "image"]);
    expect(deepseek.declared).toEqual({ image: true, reasoning: true });
    expect(deepseek.contextWindowTokens).toBe(1_000_000);

    const grok = parsed!.items.find((m) => m.id === "grok-4.7")!;
    expect(grok.input).toEqual(["text"]);
    expect(grok.supportsReasoning).toBe(false);
    expect(grok.declared).toEqual({ image: false, reasoning: false });

    const gemini = parsed!.items.find((m) => m.id === "gemini-4-argon")!;
    expect(gemini.input).toEqual(["text", "image", "audio", "video", "document"]);
    expect(gemini.contextWindowTokens).toBe(1_048_576);

    const emb = parsed!.items.find((m) => m.id === "text-embedding-3-small")!;
    expect(emb.kind).toBe("embedding");

    expect(Object.fromEntries(parsed!.apis!)).toEqual({
      "deepseek-v4.1-flash": "chat",
      "gpt-6-luna": "responses",
      "grok-4.7": "responses",
      "minimax-m3": "messages",
      "gemini-4-argon": "gemini"
    });
  });

  test("metadata-degraded OpenCode /v1/models listing admits ordinary OpenAI-shaped models and preserves existing wire APIs", async () => {
    const degradedPayload = {
      object: "list",
      data: [
        { id: "deepseek-v4.1-flash", object: "model", owned_by: "opencode" },
        { id: "team-alias", object: "model", owned_by: "opencode" },
        { id: "text-embedding-3-small", object: "model", owned_by: "opencode" }
      ]
    };
    const parsed = parseOpenCodeModelsCatalog(degradedPayload, true);
    expect(parsed).not.toBeNull();
    expect(parsed!.items.map((m) => m.id)).toEqual([
      "deepseek-v4.1-flash",
      "team-alias",
      "text-embedding-3-small"
    ]);
    expect(parsed!.items.find((m) => m.id === "text-embedding-3-small")?.kind).toBe("embedding");
    expect(parsed!.apis).toBeNull();

    // Preserves previously discovered wire APIs when a degraded refresh runs.
    replaceOpenCodeModelApis("oc-degraded", new Map([["team-alias", "messages"]]));
    const dataDir = makeTempDir("mandate-opencode-degraded-");
    const refresher = createOpenCodeModelApisRefresher({
      dataDir,
      http: {
        fetch: async () => new Response(JSON.stringify(degradedPayload), { status: 200 })
      },
      providers: () => ({
        "oc-degraded": {
          type: "opencode",
          baseURL: "https://opencode.ai/inference",
          apiKey: "oc_test_key",
          models: []
        }
      }),
      onChange: () => {}
    });
    await refresher.refresh();
    expect(opencodeModelApi("oc-degraded", "team-alias")).toBe("messages");
    refresher.dispose();

    // Also preserves existing wire APIs for individually degraded entries in a mixed listing.
    const mixedPayload = {
      object: "list",
      data: [
        { id: "team-alias", object: "model" },
        { id: "gpt-6-luna", type: "chat", recommended_api: "responses", api: { responses: {} } }
      ]
    };
    const mixedRefresher = createOpenCodeModelApisRefresher({
      dataDir,
      http: {
        fetch: async () => new Response(JSON.stringify(mixedPayload), { status: 200 })
      },
      providers: () => ({
        "oc-degraded": {
          type: "opencode",
          baseURL: "https://opencode.ai/inference",
          apiKey: "oc_test_key",
          models: []
        }
      }),
      onChange: () => {}
    });
    await mixedRefresher.refresh();
    expect(opencodeModelApi("oc-degraded", "team-alias")).toBe("messages");
    expect(opencodeModelApi("oc-degraded", "gpt-6-luna")).toBe("responses");
    mixedRefresher.dispose();
  });

  test("fetchProviderModels sends Bearer + X-Opencode-Org-Id and returns opencodeApis", async () => {
    const seen: Array<{ url: string; auth: string | null; org: string | null }> = [];
    const res = await fetchProviderModels(
      {
        type: "opencode-go",
        baseURL: "https://opencode.ai/inference/go",
        apiKey: "oc_test_key_1234",
        organizationId: "org_demo",
        models: []
      },
      {
        httpClient: {
          fetch: async (input, init) => {
            const headers = new Headers(init?.headers);
            seen.push({
              url: String(input),
              auth: headers.get("authorization"),
              org: headers.get("x-opencode-org-id")
            });
            return new Response(JSON.stringify(SAMPLE_OPENCODE_MODELS_PAYLOAD), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }
        }
      }
    );
    expect(res.source).toBe("live");
    expect(res.listedCount).toBe(6);
    expect(seen).toEqual([
      {
        url: "https://opencode.ai/inference/go/v1/models",
        auth: "Bearer oc_test_key_1234",
        org: "org_demo"
      }
    ]);
    expect(res.opencodeApis?.get("gemini-4-argon")).toBe("gemini");
    expect(res.opencodeApis?.get("minimax-m3")).toBe("messages");
  });

  test("refresher persists opencode-model-apis.json and reloads wire APIs on restart", async () => {
    const dataDir = makeTempDir("mandate-opencode-apis-");
    let reloads = 0;
    const refresher = createOpenCodeModelApisRefresher({
      dataDir,
      http: {
        fetch: async () => new Response(JSON.stringify(SAMPLE_OPENCODE_MODELS_PAYLOAD), { status: 200 })
      },
      providers: () => ({
        ocgo: {
          type: "opencode-go",
          baseURL: "https://opencode.ai/inference/go",
          apiKey: "oc_test_key_1234",
          models: []
        }
      }),
      onChange: () => { reloads += 1; }
    });

    await refresher.refresh();
    refresher.accept("ocgo", new Map([["team-alias", "messages"], ["gemini-4-argon", "gemini"]]));
    expect(reloads).toBe(2);
    expect(opencodeModelApi("ocgo", "team-alias")).toBe("messages");
    expect(opencodeModelApi("ocgo", "gemini-4-argon")).toBe("gemini");

    clearOpenCodeModelApis();
    const restored = createOpenCodeModelApisRefresher({
      dataDir,
      http: { fetch: async () => new Response("{}", { status: 500 }) },
      providers: () => ({
        ocgo: {
          type: "opencode-go",
          baseURL: "https://opencode.ai/inference/go",
          apiKey: "oc_test_key_1234",
          models: []
        }
      }),
      onChange: () => { reloads += 1; }
    });
    await restored.load();
    expect(reloads).toBe(3);
    expect(opencodeModelApi("ocgo", "team-alias")).toBe("messages");
    expect(opencodeModelApi("ocgo", "gemini-4-argon")).toBe("gemini");

    // If the connection identity (URL/key/org) changed before restart, persisted
    // mappings from the old connection must NOT be restored.
    clearOpenCodeModelApis();
    const changedConn = createOpenCodeModelApisRefresher({
      dataDir,
      http: { fetch: async () => new Response("unavailable", { status: 503 }) },
      providers: () => ({
        ocgo: {
          type: "opencode-go",
          baseURL: "https://other.example/inference/go",
          apiKey: "oc_different_key",
          models: []
        }
      }),
      onChange: () => { reloads += 1; }
    });
    await changedConn.load();
    await changedConn.refresh();
    expect(opencodeModelApi("ocgo", "team-alias")).toBe("chat");
    expect(reloads).toBe(3);
  });

  test("refresher rejects obsolete background results if accept() or connection config changed while in flight", async () => {
    const dataDir = makeTempDir("mandate-opencode-refresh-race-");
    let resolvePending!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });

    let currentKey = "oc_key_v1";
    const refresher = createOpenCodeModelApisRefresher({
      dataDir,
      http: {
        fetch: async () => {
          started();
          await new Promise<void>((resolve) => { resolvePending = resolve; });
          return new Response(
            JSON.stringify({
              object: "list",
              data: [{ id: "team-alias", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": {} } }]
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
      },
      providers: () => ({
        oc: {
          type: "opencode",
          baseURL: "https://opencode.ai/inference",
          apiKey: currentKey,
          models: []
        }
      }),
      onChange: () => {}
    });

    const pendingRefresh = refresher.refresh();
    await startedPromise;
    // Newer mapping accepted (and key rotated) while background refresh is still in flight.
    currentKey = "oc_key_v2";
    refresher.accept("oc", new Map([["team-alias", "messages"]]));
    expect(opencodeModelApi("oc", "team-alias")).toBe("messages");

    resolvePending();
    await pendingRefresh;
    // Obsolete background refresh must NOT overwrite the newer mapping.
    expect(opencodeModelApi("oc", "team-alias")).toBe("messages");
  });
});

describe("OpenCode multi-protocol resolution, headers, and inference routing", () => {
  test("resolves chat, responses, messages, and gemini families with session + org headers", async () => {
    replaceOpenCodeModelApis(
      "ocgo",
      new Map([
        ["deepseek-v4.1-flash", "chat"],
        ["gpt-6-luna", "responses"],
        ["grok-4.7", "responses"],
        ["minimax-m3", "messages"],
        ["gemini-4-argon", "gemini"]
      ])
    );

    const config = loadConfig(undefined, {
      read: () => ({
        models: {
          providers: {
            ocgo: {
              type: "opencode-go",
              apiKey: "oc_test_key_9999",
              organizationId: "org_team_1",
              models: [
                { id: "deepseek-v4.1-flash", input: ["text", "image"] },
                { id: "gpt-6-luna", input: ["text", "image"] },
                { id: "grok-4.7", input: ["text"] },
                { id: "minimax-m3", input: ["text"] },
                { id: "gemini-4-argon", input: ["text", "image"] },
                { id: "text-embedding-3-small", kind: "embedding", input: ["text"] }
              ]
            }
          }
        }
      }),
      write: () => {}
    });

    const chatResolved = resolveModelSelection(config, { model: "ocgo/deepseek-v4.1-flash", reasoningEffort: "low" });
    expect(chatResolved.provider).toBe("openai-compatible");
    expect(chatResolved.api).toBe("chat");
    expect(chatResolved.organizationId).toBe("org_team_1");
    expect(searchApiOf(chatResolved)).toBeNull();

    const chatCfg = agentProviderConfigFromResolved(chatResolved);
    expect(chatCfg.openaiModelApi).toBe("chat");
    expect(chatCfg.organizationId).toBe("org_team_1");

    // Verify wake session affinity header includes x-opencode-session.
    const candidate = createAgentProvider(chatCfg);
    const callOpts = candidateCallOptions({ model: candidate.model, meta: candidate.meta }, "thr_abc123", { askSummary: false });
    expect(callOpts.headers?.["x-opencode-session"]).toBe("thr_abc123");

    // 1. Chat completions request
    const calls: Array<{ url: string; headers: Headers }> = [];
    const makeFetch = (responseBody: unknown): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        calls.push({ url, headers });
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch;

    const chatModel = createAiSdkLanguageModel({
      ...chatCfg,
      fetch: makeFetch({
        id: "chatcmpl_1",
        object: "chat.completion",
        created: 1700000000,
        model: "deepseek-v4.1-flash",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
      })
    })!;
    await generateText({ model: chatModel, prompt: "hi" });
    expect(calls.at(-1)!.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(calls.at(-1)!.headers.get("authorization")).toBe("Bearer oc_test_key_9999");
    expect(calls.at(-1)!.headers.get("x-opencode-org-id")).toBe("org_team_1");
    expect(calls.at(-1)!.headers.get("x-opencode-session")).toBe("mandate-ocgo");
    expect(calls.at(-1)!.headers.get("user-agent")).toMatch(/^mandate\//i);

    // 2. Anthropic Messages request
    const msgResolved = resolveModelSelection(config, { model: "ocgo/minimax-m3", reasoningEffort: "low" });
    expect(msgResolved.provider).toBe("anthropic");
    expect(msgResolved.api).toBe("messages");
    const msgModel = createAiSdkLanguageModel({
      ...agentProviderConfigFromResolved(msgResolved),
      fetch: makeFetch({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "minimax-m3",
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 5, output_tokens: 1 }
      })
    })!;
    await generateText({ model: msgModel, prompt: "hi", headers: { "x-opencode-session": "thr_custom_9" } });
    expect(calls.at(-1)!.url).toBe("https://opencode.ai/inference/go/anthropic/v1/messages");
    expect(calls.at(-1)!.headers.get("x-api-key")).toBe("oc_test_key_9999");
    expect(calls.at(-1)!.headers.get("x-opencode-org-id")).toBe("org_team_1");
    expect(calls.at(-1)!.headers.get("x-opencode-session")).toBe("thr_custom_9");

    // 3. Google Gemini request
    const gemResolved = resolveModelSelection(config, { model: "ocgo/gemini-4-argon", reasoningEffort: "low" });
    expect(gemResolved.provider).toBe("google");
    expect(gemResolved.api).toBe("gemini");
    const gemModel = createAiSdkLanguageModel({
      ...agentProviderConfigFromResolved(gemResolved),
      fetch: makeFetch({
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6, cost: 0.002 }
      })
    })!;
    await generateText({ model: gemModel, prompt: "hi" });
    expect(calls.at(-1)!.url).toBe("https://opencode.ai/inference/go/google/v1beta/models/gemini-4-argon:generateContent");
    expect(calls.at(-1)!.headers.get("x-goog-api-key")).toBe("oc_test_key_9999");
    expect(calls.at(-1)!.headers.get("x-opencode-org-id")).toBe("org_team_1");
    expect(calls.at(-1)!.headers.get("x-opencode-session")).toBe("mandate-ocgo");

    // 4. OpenAI Responses (non-OpenAI ID via Open Responses) request
    const grokResolved = resolveModelSelection(config, { model: "ocgo/grok-4.7", reasoningEffort: "provider-default" });
    expect(grokResolved.provider).toBe("openai-compatible");
    expect(grokResolved.api).toBe("responses");
    const grokModel = createAiSdkLanguageModel({
      ...agentProviderConfigFromResolved(grokResolved),
      fetch: makeFetch({
        id: "resp_1",
        object: "response",
        created_at: 1700000000,
        status: "completed",
        model: "grok-4.7",
        output: [{ id: "msg_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
        usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 }
      })
    })!;
    await generateText({ model: grokModel, prompt: "hi" });
    expect(calls.at(-1)!.url).toBe("https://opencode.ai/inference/go/openai/v1/responses");
    expect(calls.at(-1)!.headers.get("authorization")).toBe("Bearer oc_test_key_9999");
    expect(calls.at(-1)!.headers.get("x-opencode-org-id")).toBe("org_team_1");
    expect(calls.at(-1)!.headers.get("x-opencode-session")).toBe("mandate-ocgo");

    // 5. Embeddings request
    const embedModel = createAiSdkEmbeddingModel({
      providerType: "opencode-go",
      providerName: "ocgo",
      apiKey: "oc_test_key_9999",
      baseURL: "https://opencode.ai/inference/go",
      organizationId: "org_team_1",
      model: "text-embedding-3-small",
      fetch: makeFetch({
        object: "list",
        model: "text-embedding-3-small",
        data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 2, total_tokens: 2 }
      })
    })!;
    const embedded = await embed({ model: embedModel, value: "hello" });
    expect(embedded.embedding).toEqual([0.1, 0.2]);
    expect(calls.at(-1)!.url).toBe("https://opencode.ai/inference/go/openai/v1/embeddings");
    expect(calls.at(-1)!.headers.get("x-opencode-org-id")).toBe("org_team_1");
    expect(calls.at(-1)!.headers.get("x-opencode-session")).toBe("mandate-embed-ocgo");
  });

  test("OpenCode chat adapter extracts reasoning_content (generate + stream) and replays it on subsequent assistant turns", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let callCount = 0;

    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            id: "chatcmpl_r1",
            object: "chat.completion",
            created: 1700000000,
            model: "deepseek-v4.1-flash",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: "4",
                  reasoning_content: "2+2 is 4"
                },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const sse = [
        'data: {"id":"s1","object":"chat.completion.chunk","created":1700000001,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"role":"assistant"}}]}',
        'data: {"id":"s1","object":"chat.completion.chunk","created":1700000001,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"Think "}}]}',
        'data: {"id":"s1","object":"chat.completion.chunk","created":1700000001,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"more"}}]}',
        'data: {"id":"s1","object":"chat.completion.chunk","created":1700000001,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"Done"}}]}',
        'data: {"id":"s1","object":"chat.completion.chunk","created":1700000001,"model":"deepseek-v4.1-flash","choices":[{"index":0,"finish_reason":"stop","delta":{}}]}',
        'data: {"id":"s1","object":"chat.completion.chunk","created":1700000001,"model":"deepseek-v4.1-flash","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28,"cost":0.001}}',
        "data: [DONE]",
        ""
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const model = createAiSdkLanguageModel({
      provider: "openai-compatible",
      providerType: "opencode-go",
      providerName: "ocgo",
      apiKey: "oc_test_key",
      baseURL: "https://opencode.ai/inference/go",
      openaiModelApi: "chat",
      model: "deepseek-v4.1-flash",
      fetch: mockFetch
    })!;

    expect(isOpenCodeChatModel(model)).toBe(true);
    expect(needsReasoningPlaceholder(model, { reasoningEffort: "low", supportsReasoning: true })).toBe(true);
    expect(needsReasoningPlaceholder(model, { reasoningEffort: "none", supportsReasoning: true })).toBe(false);

    // Non-streaming extracts reasoning_content into reasoningText
    const gen = await generateText({ model, prompt: "2+2?" });
    expect(gen.text).toBe("4");
    expect(gen.reasoningText).toBe("2+2 is 4");

    // Streaming replays prior assistant reasoning_content AND emits streamed reasoning parts
    const streamed = streamText({
      model,
      messages: [
        { role: "user", content: "run tool" },
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "Need to call lookup first" },
            { type: "tool-call", toolCallId: "call_1", toolName: "lookup", input: { q: "x" } }
          ]
        },
        {
          role: "tool",
          content: [{ type: "tool-result", toolCallId: "call_1", toolName: "lookup", output: { type: "text", value: "ok" } }]
        }
      ],
      includeRawChunks: true
    });
    const partTypes: string[] = [];
    for await (const part of streamed.fullStream) {
      partTypes.push(part.type);
    }
    expect(await streamed.text).toBe("Done");
    expect(await streamed.reasoningText).toBe("Think more");
    expect(partTypes).toContain("reasoning-start");
    expect(partTypes).toContain("reasoning-delta");
    expect(partTypes).toContain("reasoning-end");
    expect(partTypes.indexOf("reasoning-end")).toBeLessThan(partTypes.indexOf("text-start"));

    // Verify outgoing replay attached reasoning_content to the assistant tool-call message
    const sentMessages = bodies[1]!.messages as Array<Record<string, unknown>>;
    const assistantMsg = sentMessages.find((m) => m.role === "assistant");
    expect(assistantMsg?.reasoning_content).toBe("Need to call lookup first");
  });

  test("OpenCode chat streaming emits reasoning chunks immediately before text or tool_calls arrive", async () => {
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const controlledBody = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(
          encoder.encode(
            'data: {"id":"live1","object":"chat.completion.chunk","created":1700000002,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n'
          )
        );
        controller.enqueue(
          encoder.encode(
            'data: {"id":"live1","object":"chat.completion.chunk","created":1700000002,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"reasoning_content":"Thinking live..."}}]}\n\n'
          )
        );
      }
    });

    const model = createAiSdkLanguageModel({
      provider: "openai-compatible",
      providerType: "opencode-go",
      providerName: "ocgo",
      apiKey: "oc_test_key",
      baseURL: "https://opencode.ai/inference/go",
      openaiModelApi: "chat",
      model: "deepseek-v4.1-flash",
      fetch: (async () =>
        new Response(controlledBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        })) as unknown as typeof fetch
    })!;

    const result = streamText({ model, prompt: "think long" });
    const reader = result.fullStream.getReader();
    const seenBeforeToolCall: string[] = [];
    let sawReasoningDelta = false;
    // Must observe reasoning-delta WHILE the stream has not sent any content or tool_calls yet!
    while (!sawReasoningDelta) {
      const next = await Promise.race([
        reader.read(),
        Bun.sleep(1_000).then(() => { throw new Error("Timed out waiting for live reasoning delta"); })
      ]);
      expect(next.done).toBe(false);
      seenBeforeToolCall.push(next.value!.type);
      if (next.value!.type === "reasoning-delta") {
        expect(next.value!.text).toBe("Thinking live...");
        sawReasoningDelta = true;
      }
    }
    expect(seenBeforeToolCall).toContain("reasoning-start");

    // Now push a streaming tool call after thinking completes and close the stream.
    streamController!.enqueue(
      encoder.encode(
        'data: {"id":"live1","object":"chat.completion.chunk","created":1700000002,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_42","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n'
      )
    );
    streamController!.enqueue(
      encoder.encode(
        'data: {"id":"live1","object":"chat.completion.chunk","created":1700000002,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]}}]}\n\n'
      )
    );
    streamController!.enqueue(
      encoder.encode(
        'data: {"id":"live1","object":"chat.completion.chunk","created":1700000002,"model":"deepseek-v4.1-flash","choices":[{"index":0,"finish_reason":"tool_calls","delta":{}}]}\n\n'
      )
    );
    streamController!.enqueue(encoder.encode("data: [DONE]\n\n"));
    streamController!.close();

    const remainingTypes: string[] = [];
    let toolCallPart: { toolName: string; input: unknown } | null = null;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      remainingTypes.push(next.value.type);
      if (next.value.type === "tool-call") {
        toolCallPart = { toolName: next.value.toolName, input: next.value.input };
      }
    }
    expect(remainingTypes).toContain("reasoning-end");
    expect(remainingTypes.indexOf("reasoning-end")).toBeLessThan(remainingTypes.indexOf("tool-input-start"));
    expect(toolCallPart).toEqual({ toolName: "read_file", input: { path: "a.ts" } });
  });

  test("OpenCode chat streaming emits a retryable error and drops unconfirmed tool calls on premature EOF", async () => {
    const truncatedSse = [
      'data: {"id":"eof1","object":"chat.completion.chunk","created":1700000003,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"content":"partial reply"}}]}',
      'data: {"id":"eof1","object":"chat.completion.chunk","created":1700000003,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_trunc","type":"function","function":{"name":"bash","arguments":"{\\"cmd\\":\\"ls"}}]}}]}',
      ""
    ].join("\n\n");

    const model = createAiSdkLanguageModel({
      provider: "openai-compatible",
      providerType: "opencode-go",
      providerName: "ocgo",
      apiKey: "oc_test_key",
      baseURL: "https://opencode.ai/inference/go",
      openaiModelApi: "chat",
      model: "deepseek-v4.1-flash",
      fetch: (async () =>
        new Response(truncatedSse, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        })) as unknown as typeof fetch
    })!;

    let capturedError: unknown = null;
    const streamed = streamText({
      model,
      prompt: "hi",
      onError: ({ error }) => { capturedError = error; }
    });
    const partTypes: string[] = [];
    for await (const part of streamed.fullStream) {
      partTypes.push(part.type);
    }
    expect(partTypes).toContain("error");
    expect(partTypes).not.toContain("tool-call");
    expect(capturedError).toBeTruthy();
    expect((capturedError as { statusCode?: number; isRetryable?: boolean }).statusCode).toBe(502);
    expect((capturedError as { statusCode?: number; isRetryable?: boolean }).isRetryable).toBe(true);
  });

  test("OpenCode chat streaming correlates index-less tool deltas sharing a call ID into one tool call", async () => {
    const sse = [
      'data: {"id":"idless1","object":"chat.completion.chunk","created":1700000004,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_shared","type":"function","function":{"name":"lookup","arguments":"{\\"a\\":"}}]}}]}',
      'data: {"id":"idless1","object":"chat.completion.chunk","created":1700000004,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"id":"call_shared","function":{"arguments":"1,"}}]}}]}',
      'data: {"id":"idless1","object":"chat.completion.chunk","created":1700000004,"model":"deepseek-v4.1-flash","choices":[{"index":0,"delta":{"tool_calls":[{"function":{"arguments":"\\"b\\":2}"}}]}}]}',
      'data: {"id":"idless1","object":"chat.completion.chunk","created":1700000004,"model":"deepseek-v4.1-flash","choices":[{"index":0,"finish_reason":"tool_calls","delta":{}}]}',
      "data: [DONE]",
      ""
    ].join("\n\n");

    const model = createAiSdkLanguageModel({
      provider: "openai-compatible",
      providerType: "opencode-go",
      providerName: "ocgo",
      apiKey: "oc_test_key",
      baseURL: "https://opencode.ai/inference/go",
      openaiModelApi: "chat",
      model: "deepseek-v4.1-flash",
      fetch: (async () =>
        new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        })) as unknown as typeof fetch
    })!;

    const streamed = streamText({ model, prompt: "call lookup" });
    const toolCalls: Array<{ toolCallId: string; toolName: string; input: unknown }> = [];
    for await (const part of streamed.fullStream) {
      if (part.type === "tool-call") {
        toolCalls.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
      }
    }
    expect(toolCalls).toEqual([{ toolCallId: "call_shared", toolName: "lookup", input: { a: 1, b: 2 } }]);
  });

  test("OpenCode chat adapter preserves reasoning_details (generate + stream) and replays them on subsequent turns", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    let call = 0;
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        sentBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      call += 1;
      if (call === 1) {
        const sse = [
          'data: {"id":"rd1","object":"chat.completion.chunk","created":1700000005,"model":"iceman-contributor-free","choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","text":"First ","index":0}]}}]}',
          'data: {"id":"rd1","object":"chat.completion.chunk","created":1700000005,"model":"iceman-contributor-free","choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","text":"thought","signature":"sig_1","index":0}]}}]}',
          'data: {"id":"rd1","object":"chat.completion.chunk","created":1700000005,"model":"iceman-contributor-free","choices":[{"index":0,"delta":{"content":"answer"}}]}',
          'data: {"id":"rd1","object":"chat.completion.chunk","created":1700000005,"model":"iceman-contributor-free","choices":[{"index":0,"finish_reason":"stop","delta":{}}]}',
          "data: [DONE]",
          ""
        ].join("\n\n");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response(
        JSON.stringify({
          id: "rd2",
          object: "chat.completion",
          created: 1700000006,
          model: "iceman-contributor-free",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: "second",
                reasoning_details: [{ type: "reasoning.text", text: "gen thought", index: 0 }]
              },
              finish_reason: "stop"
            }
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const model = createAiSdkLanguageModel({
      provider: "openai-compatible",
      providerType: "opencode-go",
      providerName: "ocgo",
      apiKey: "oc_test_key",
      baseURL: "https://opencode.ai/inference/go",
      openaiModelApi: "chat",
      model: "iceman-contributor-free",
      fetch: mockFetch
    })!;

    // 1. Streaming preserves reasoning_details text AND providerMetadata
    const streamed = streamText({ model, prompt: "first" });
    expect(await streamed.text).toBe("answer");
    expect(await streamed.reasoningText).toBe("First thought");
    const response = await streamed.response;
    const assistantMsg = response.messages[0]!;
    expect(assistantMsg.role).toBe("assistant");
    const reasoningPart = (assistantMsg.content as Array<Record<string, unknown>>).find((p) => p.type === "reasoning");
    expect(reasoningPart?.text).toBe("First thought");
    expect((reasoningPart?.providerOptions as Record<string, unknown> | undefined)?.opencode).toEqual({
      reasoning_details: [{ type: "reasoning.text", text: "First thought", signature: "sig_1", index: 0 }]
    });

    // 2. Non-streaming replays reasoning_details from previous assistant turn AND extracts new reasoning_details
    const gen = await generateText({
      model,
      messages: [
        { role: "user", content: "first" },
        assistantMsg,
        { role: "user", content: "follow up" }
      ]
    });
    expect(gen.text).toBe("second");
    expect(gen.reasoningText).toBe("gen thought");
    const replayedAssistant = (sentBodies[1]!.messages as Array<Record<string, unknown>>).find((m) => m.role === "assistant");
    expect(replayedAssistant?.reasoning_details).toEqual([
      { type: "reasoning.text", text: "First thought", signature: "sig_1", index: 0 }
    ]);
  });

  test("onboarding probe transfers discovered OpenCode wire APIs immediately on createProvider", async () => {
    const dataDir = makeTempDir("mandate-opencode-onboard-");
    const store = new MandateStore(dataDir);
    let requests = 0;
    let accepts = 0;
    try {
      const settings = new SettingsService({
        db: store.db,
        providerStore: new ProviderStore(store.db),
        appSettingsStore: new AppSettingsStore(store.db),
        configStore: { read: () => ({}), write: () => {} },
        httpClient: {
          fetch: async () => {
            requests += 1;
            return new Response(
              JSON.stringify({
                object: "list",
                data: [
                  {
                    id: "team-alias",
                    type: "chat",
                    recommended_api: "messages",
                    api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } }
                  }
                ]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
        },
        onOpenCodeModelApis: (connection, apis) => {
          accepts += 1;
          replaceOpenCodeModelApis(connection, apis);
        }
      });

      const probe = await settings.probeProviderModels({
        type: "opencode",
        apiKey: "oc_synthetic_onboard_key"
      });
      expect(probe.source).toBe("live");
      expect(requests).toBe(1);

      const created = settings.createProvider({
        name: "OpenCode Console",
        type: "opencode",
        apiKey: "oc_synthetic_onboard_key",
        models: probe.models.map((m) => ({ id: m.id, input: m.input }))
      });
      // Applied synchronously from probe cache with zero extra upstream requests.
      expect(requests).toBe(1);
      expect(accepts).toBe(1);
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");

      // Creating another OpenCode provider with a different key (no prior probe) triggers background sync.
      const createdUnprobed = settings.createProvider({
        name: "OpenCode Console 2",
        type: "opencode",
        apiKey: "oc_synthetic_unprobed_key",
        models: [{ id: "team-alias", input: ["text", "image"] }]
      });
      await Bun.sleep(25);
      expect(requests).toBe(2);
      expect(accepts).toBe(2);
      expect(opencodeModelApi(createdUnprobed.id, "team-alias")).toBe("messages");
    } finally {
      store.db.close();
    }
  });

  test("onboarding probe persists connection fingerprint through refresher before runtime reload and restores after restart", async () => {
    const dataDir = makeTempDir("mandate-opencode-onboard-persist-");
    const store = new MandateStore(dataDir);
    const providerStore = new ProviderStore(store.db);
    const appSettingsStore = new AppSettingsStore(store.db);
    let runtimeProviders: ReturnType<typeof loadConfig>["models"]["providers"] = {};

    try {
      const refresher = createOpenCodeModelApisRefresher({
        dataDir,
        http: { fetch: async () => new Response("unavailable", { status: 503 }) },
        providers: () => runtimeProviders,
        onChange: () => {}
      });

      const settings = new SettingsService({
        db: store.db,
        providerStore,
        appSettingsStore,
        configStore: { read: () => ({}), write: () => {} },
        httpClient: {
          fetch: async () =>
            new Response(
              JSON.stringify({
                object: "list",
                data: [
                  {
                    id: "team-alias",
                    type: "chat",
                    recommended_api: "messages",
                    api: { messages: { base_url: "https://opencode.ai/inference/anthropic/v1" } }
                  }
                ]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
        },
        // Simulates container.ts: runtimeProviders is updated by reloadConfig AFTER syncSavedOpenCodeApis runs.
        reloadConfig: () => {
          const loaded = loadConfig(undefined, { read: () => ({}), write: () => {} }, {
            dbOverlay: appSettingsStore.toFlatOverlay(providerStore.toConfigRecord(), providerStore.orderedIds()),
            dbProvidersAuthoritative: true
          });
          runtimeProviders = loaded.models.providers;
          return loaded;
        },
        onOpenCodeModelApis: (connection, apis, provider) => {
          refresher.accept(connection, apis, provider);
        }
      });

      const probe = await settings.probeProviderModels({
        type: "opencode",
        apiKey: "oc_persist_key"
      });
      const created = settings.createProvider({
        name: "Persisted OpenCode",
        type: "opencode",
        apiKey: "oc_persist_key",
        models: probe.models.map((m) => ({ id: m.id, input: m.input }))
      });
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");

      // Simulate cold restart with network unavailable: persisted fingerprint must match and restore "messages".
      clearOpenCodeModelApis();
      const restarted = createOpenCodeModelApisRefresher({
        dataDir,
        http: { fetch: async () => new Response("unavailable", { status: 503 }) },
        providers: () => runtimeProviders,
        onChange: () => {}
      });
      await restarted.load();
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");
      restarted.dispose();
      refresher.dispose();
    } finally {
      store.db.close();
    }
  });

  test("consumed onboarding probe never reverts a newer live listing, and stale listings are ignored", async () => {
    const dataDir = makeTempDir("mandate-opencode-stale-");
    const store = new MandateStore(dataDir);
    let advertisedApi: "messages" | "chat" = "messages";
    let resolveSlowOldKey!: () => void;
    let slowOldKeyStarted!: () => void;
    const oldKeyStartedPromise = new Promise<void>((resolve) => { slowOldKeyStarted = resolve; });

    try {
      const settings = new SettingsService({
        db: store.db,
        providerStore: new ProviderStore(store.db),
        appSettingsStore: new AppSettingsStore(store.db),
        configStore: { read: () => ({}), write: () => {} },
        httpClient: {
          fetch: async (_input, init) => {
            const auth = new Headers(init?.headers).get("authorization") ?? "";
            if (auth === "Bearer oc_key_old_slow") {
              slowOldKeyStarted();
              await new Promise<void>((resolve) => { resolveSlowOldKey = resolve; });
              return new Response(
                JSON.stringify({
                  object: "list",
                  data: [{ id: "team-alias", type: "chat", recommended_api: "chat-completions", api: { "chat-completions": {} } }]
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              );
            }
            const rec = advertisedApi === "messages" ? "messages" : "chat-completions";
            return new Response(
              JSON.stringify({
                object: "list",
                data: [{ id: "team-alias", type: "chat", recommended_api: rec, api: { [rec]: {} } }]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
        },
        onOpenCodeModelApis: (connection, apis) => {
          replaceOpenCodeModelApis(connection, apis);
        }
      });

      // 1. Probe discovers "messages", createProvider consumes it.
      const probe = await settings.probeProviderModels({ type: "opencode", apiKey: "oc_key_stable" });
      const created = settings.createProvider({
        name: "OpenCode Stable",
        type: "opencode",
        apiKey: "oc_key_stable",
        models: probe.models.map((m) => ({ id: m.id, input: m.input }))
      });
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");

      // 2. Live refresh later discovers "chat".
      advertisedApi = "chat";
      await settings.listProviderModels(created.id, { refresh: true });
      expect(opencodeModelApi(created.id, "team-alias")).toBe("chat");

      // 3. Subsequent capability-only updateProvider must NOT revert to stale "messages" probe entry.
      settings.updateProvider(created.id, {
        models: [{ id: "team-alias", input: ["text"], supportsReasoning: false }]
      });
      await Bun.sleep(25);
      expect(opencodeModelApi(created.id, "team-alias")).toBe("chat");

      // 4. Stale in-flight listing for an old key must NOT overwrite the newer key's mapping.
      advertisedApi = "messages";
      const slowProvider = settings.createProvider({
        name: "OpenCode Race",
        type: "opencode",
        apiKey: "oc_key_old_slow",
        models: [{ id: "team-alias", input: ["text", "image"] }]
      });
      await oldKeyStartedPromise;
      // Rotate key before the old listing resolves; the new key returns "messages".
      settings.updateProvider(slowProvider.id, { apiKey: "oc_key_new_fast" });
      await settings.listProviderModels(slowProvider.id, { refresh: true });
      expect(opencodeModelApi(slowProvider.id, "team-alias")).toBe("messages");

      // Now let the obsolete old-key listing finish; generation guard must drop it.
      resolveSlowOldKey();
      await Bun.sleep(25);
      expect(opencodeModelApi(slowProvider.id, "team-alias")).toBe("messages");
    } finally {
      store.db.close();
    }
  });

  test("probing a saved OpenCode connection against a partially degraded catalog preserves stored wire APIs only when the connection matches", async () => {
    const dataDir = makeTempDir("mandate-opencode-probe-degraded-");
    const store = new MandateStore(dataDir);
    let partialDegraded = false;

    try {
      const settings = new SettingsService({
        db: store.db,
        providerStore: new ProviderStore(store.db),
        appSettingsStore: new AppSettingsStore(store.db),
        configStore: { read: () => ({}), write: () => {} },
        httpClient: {
          fetch: async () =>
            new Response(
              JSON.stringify({
                object: "list",
                data: partialDegraded
                  ? [
                      { id: "team-alias", object: "model" },
                      { id: "gpt-6-luna", type: "chat", recommended_api: "responses", api: { responses: {} } }
                    ]
                  : [
                      { id: "team-alias", type: "chat", recommended_api: "messages", api: { messages: {} } },
                      { id: "gpt-6-luna", type: "chat", recommended_api: "responses", api: { responses: {} } }
                    ]
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            )
        },
        onOpenCodeModelApis: (connection, apis) => {
          replaceOpenCodeModelApis(connection, apis);
        }
      });

      const initialProbe = await settings.probeProviderModels({ type: "opencode", apiKey: "oc_key_a" });
      const created = settings.createProvider({
        name: "OpenCode Probe Degraded",
        type: "opencode",
        apiKey: "oc_key_a",
        models: initialProbe.models.map((m) => ({ id: m.id, input: m.input }))
      });
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");
      expect(opencodeModelApi(created.id, "gpt-6-luna")).toBe("responses");

      // Probing the same saved connection while metadata is partially degraded preserves team-alias -> messages.
      partialDegraded = true;
      await settings.probeProviderModels({ providerName: created.id, type: "opencode" });
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");
      expect(opencodeModelApi(created.id, "gpt-6-luna")).toBe("responses");

      // Probing a different connection (new API key) must not carry over the old connection's team-alias mapping.
      await settings.probeProviderModels({ providerName: created.id, type: "opencode", apiKey: "oc_key_b" });
      // Existing saved provider stays untouched until saved.
      expect(opencodeModelApi(created.id, "team-alias")).toBe("messages");
      settings.updateProvider(created.id, { apiKey: "oc_key_b" });
      expect(opencodeModelApi(created.id, "gpt-6-luna")).toBe("responses");
      expect(opencodeModelApi(created.id, "team-alias")).toBe("chat");
    } finally {
      store.db.close();
    }
  });

  test("CallFactsCollector records Google usageMetadata.cost from OpenCode Console streams", () => {
    const collector = new CallFactsCollector();
    collector.noteRaw({
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, cost: 0.0042 }
    });
    const facts = resolveCallFacts(collector.candidates(), "opencode", "https://opencode.ai/inference");
    expect(facts.reportedMicros).toBe(4200);
    expect(facts.reportedField).toBe("usage.cost");
  });
});

describe("OpenCode Go quota parsing, guard, unlocker, and SettingsService", () => {
  test("parses rolling, weekly, and monthly windows from /v1/usage and redacts keys on error", async () => {
    const snapshot = parseOpenCodeGoUsagePayload({
      usage: {
        rolling: { status: "ok", percent: 25, resetsAt: "2026-12-22T14:05:00.000Z" },
        weekly: { status: "ok", percent: 10, resetsAt: "2026-12-28T00:00:00.000Z" },
        monthly: { status: "ok", percent: 14, resetsAt: "2027-01-12T11:53:20.000Z" }
      }
    });
    expect(snapshot.groupName).toBe("OpenCode Go");
    expect(snapshot.buckets).toEqual([
      {
        id: "opencode-go-rolling",
        name: "5-hour rolling",
        window: "5h",
        remainingFraction: 0.75,
        remainingPercent: 75,
        resetAt: "2026-12-22T14:05:00.000Z"
      },
      {
        id: "opencode-go-weekly",
        name: "Weekly",
        window: "weekly",
        remainingFraction: 0.9,
        remainingPercent: 90,
        resetAt: "2026-12-28T00:00:00.000Z"
      },
      {
        id: "opencode-go-monthly",
        name: "Monthly limit",
        window: "monthly",
        remainingFraction: 0.86,
        remainingPercent: 86,
        resetAt: "2027-01-12T11:53:20.000Z"
      }
    ]);

    await expect(
      fetchOpenCodeGoQuota({
        apiKey: "oc_sk_secret_value_for_redaction_test",
        httpClient: {
          fetch: async () =>
            new Response(
              JSON.stringify({ error: { message: "bad key oc_sk_secret_value_for_redaction_test" } }),
              { status: 401, statusText: "Unauthorized" }
            )
        }
      })
    ).rejects.toThrow("HTTP 401 Unauthorized: bad key [REDACTED]");
  });

  test("SettingsService lists quota for opencode-go only, and QuotaGuard + Unlocker enforce and recover pauses", async () => {
    let rawConfig: Record<string, unknown> = {
      models: {
        providers: {
          ocgo: {
            type: "opencode-go",
            apiKey: "oc_test_go_key",
            organizationId: "org_go",
            quotaPauseBelowPercent: 20,
            models: [{ id: "deepseek-v4.1-flash", input: ["text", "image"] }]
          },
          occonsole: {
            type: "opencode",
            apiKey: "oc_test_console_key",
            models: [{ id: "claude-sonnet-4-5", input: ["text", "image"] }]
          }
        }
      }
    };
    const configStore = {
      read: () => rawConfig,
      write: (next: Record<string, unknown>) => { rawConfig = next; }
    };

    let currentBuckets = [
      { id: "opencode-go-rolling", name: "5-hour rolling", window: "5h", remainingFraction: 0.12, remainingPercent: 12, resetAt: "2026-12-22T18:00:00.000Z" },
      { id: "opencode-go-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.8, remainingPercent: 80, resetAt: "2026-12-28T00:00:00.000Z" }
    ];

    const settings = new SettingsService({
      configStore,
      fetchOpenCodeGoQuota: async (cfg) => {
        expect(cfg.organizationId).toBe("org_go");
        return { groupName: "OpenCode Go", buckets: currentBuckets };
      }
    });

    const quotas = await settings.listAcpQuotas({ refresh: true });
    expect(quotas.providers).toHaveLength(1);
    expect(quotas.providers[0]!.providerId).toBe("ocgo");
    expect(quotas.providers[0]!.status).toBe("ok");

    const cfg = loadConfig(undefined, configStore);
    const pauses = new ModelPauses();
    const guard = createQuotaGuard({
      modelPauses: pauses,
      config: () => cfg,
      getCachedQuotas: async () => (await settings.listAcpQuotas({ cachedOnly: true })).providers
    });
    await guard.reconcileAll({ source: "quota_guard", nowMs: Date.parse("2026-12-22T15:00:00.000Z") });
    expect(pauses.pausedUntil("ocgo/deepseek-v4.1-flash")).not.toBeNull();

    // Recover above threshold
    currentBuckets = [
      { id: "opencode-go-rolling", name: "5-hour rolling", window: "5h", remainingFraction: 1, remainingPercent: 100, resetAt: "2026-12-22T23:00:00.000Z" },
      { id: "opencode-go-weekly", name: "Weekly", window: "weekly", remainingFraction: 0.8, remainingPercent: 80, resetAt: "2026-12-28T00:00:00.000Z" }
    ];
    await settings.listAcpQuotas({ refresh: true });
    await guard.reconcileAll({ source: "quota_guard", nowMs: Date.parse("2026-12-22T18:05:00.000Z") });
    expect(pauses.pausedUntil("ocgo/deepseek-v4.1-flash")).toBeNull();

    // Quota pause unlocker detects depletion -> reset on opencode-go
    let depletedPhase = true;
    const unlocker = createQuotaPauseUnlocker({
      modelPauses: pauses,
      config: () => cfg,
      fetchOpenCodeGoQuota: async () => ({
        groupName: "OpenCode Go",
        buckets: depletedPhase
          ? [{ id: "opencode-go-rolling", name: "5-hour rolling", window: "5h", remainingFraction: 0, remainingPercent: 0, resetAt: "2026-12-22T20:00:00.000Z" }]
          : [{ id: "opencode-go-rolling", name: "5-hour rolling", window: "5h", remainingFraction: 1, remainingPercent: 100, resetAt: "2026-12-23T01:00:00.000Z" }]
      })
    });
    pauses.pause("ocgo/deepseek-v4.1-flash", { kind: "quota", reason: "rate limit", durationMs: 600_000 });
    await unlocker.probeNow();
    expect(pauses.pausedUntil("ocgo/deepseek-v4.1-flash")).not.toBeNull();
    depletedPhase = false;
    await unlocker.probeNow();
    expect(pauses.pausedUntil("ocgo/deepseek-v4.1-flash")).toBeNull();
    unlocker.stop();
  });
});

describe("OpenCode client provider forms and quota pool formatting", () => {
  test("provider templates, payloads, and quota labels for OpenCode Go and Console", () => {
    const goForm = makeNewProvider([], "opencode-go");
    expect(goForm.type).toBe("opencode-go");
    expect(goForm.baseURL).toBe("https://opencode.ai/inference/go");
    expect(goForm.billing).toBe("plan");
    expect(providerFormSupportsQuota(goForm)).toBe(true);

    goForm.apiKey = "oc_test_key";
    goForm.organizationId = "org_1";
    goForm.quotaPauseBelowPercent = "15";
    const goReq = buildCreateProviderRequest(goForm);
    expect(goReq.organizationId).toBe("org_1");
    expect(goReq.quotaPauseBelowPercent).toBe(15);

    const consoleForm = makeNewProvider([goForm], "opencode");
    expect(consoleForm.type).toBe("opencode");
    expect(consoleForm.baseURL).toBe("https://opencode.ai/inference");
    expect(consoleForm.billing).toBe("usage");
    expect(providerFormSupportsQuota(consoleForm)).toBe(false);

    consoleForm.apiKey = "oc_test_key";
    consoleForm.organizationId = "org_2";
    const consoleReq = buildCreateProviderRequest(consoleForm);
    expect(consoleReq.organizationId).toBe("org_2");
    expect(consoleReq.quotaPauseBelowPercent).toBeUndefined();

    // Window labels preserve Cindy "Monthly budget" while showing "Monthly limit" for OpenCode Go
    expect(
      fullWindowLabel({
        id: "opencode-go-monthly",
        name: "Monthly limit",
        window: "monthly",
        remainingFraction: 0.86,
        remainingPercent: 86,
        resetAt: null
      })
    ).toBe("Monthly limit");
    expect(
      fullWindowLabel({
        id: "cindy-monthly",
        name: "Monthly budget",
        window: "monthly",
        remainingFraction: 0.85,
        remainingPercent: 85,
        resetAt: null
      })
    ).toBe("Monthly budget");

    const pools = groupQuotaPools(["ocgo-1", "ocgo-2"], {
      "ocgo-1": {
        providerId: "ocgo-1",
        providerName: "OpenCode Go 1",
        status: "ok",
        groupName: "OpenCode Go",
        fetchedAt: "2026-12-22T10:00:00.000Z",
        cached: false,
        buckets: [
          { id: "opencode-go-rolling", name: "5-hour rolling", window: "5h", remainingFraction: 1, remainingPercent: 100, resetAt: null },
          { id: "opencode-go-monthly", name: "Monthly limit", window: "monthly", remainingFraction: 0.86, remainingPercent: 86, resetAt: null }
        ]
      },
      "ocgo-2": {
        providerId: "ocgo-2",
        providerName: "OpenCode Go 2",
        status: "ok",
        groupName: "OpenCode Go",
        fetchedAt: "2026-12-22T10:00:00.000Z",
        cached: false,
        buckets: [
          { id: "opencode-go-rolling", name: "5-hour rolling", window: "5h", remainingFraction: 0.5, remainingPercent: 50, resetAt: null },
          { id: "opencode-go-monthly", name: "Monthly limit", window: "monthly", remainingFraction: 0.6, remainingPercent: 60, resetAt: null }
        ]
      }
    });
    expect(pools).toHaveLength(1);
    expect(pools[0]!.label).toBe("OpenCode Go");
    expect(pools[0]!.windows.map((w) => w.title)).toEqual(["5-hour pool", "Monthly pool"]);
  });
});
