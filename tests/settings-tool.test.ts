import { describe, expect, test } from "bun:test";
import path from "node:path";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { SecretStore } from "../src/server/modules/secrets/secret-store.js";
import { SecretRequests } from "../src/server/modules/secrets/secret-requests.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { buildSettingsTool } from "../src/server/modules/settings/settings-tool.js";
import { McpStore } from "../src/server/modules/mcp/mcp-store.js";
import { McpClientManager } from "../src/server/modules/mcp/mcp-client-manager.js";
import { McpOAuthManager, McpOAuthStore } from "../src/server/modules/mcp/mcp-oauth.js";
import { McpService } from "../src/server/modules/mcp/mcp-service.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import { describeCall, rowStatus } from "../src/client/routes/window/chat/tool-run-summary.js";
import { toolKind } from "../src/client/routes/window/chat/tool-kind.js";
import { reviewKind, ToolReviewGate } from "../src/server/modules/tool-review/gate.js";
import { HandoffStore } from "../src/server/modules/personal/handoff-store.js";
import type { AgentScope } from "../src/server/modules/agent/tool-scope.js";
import type { Config } from "../src/server/config.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";

type SettingsServiceOpts = NonNullable<ConstructorParameters<typeof SettingsService>[0]>;

const ctx = { threadId: "thr_personal", wakeId: "wake_test", scope: { kind: "personal" } } as unknown as ToolContext;

function setup(opts?: {
  httpClient?: HttpClient;
  getThreadModelRefs?: (threadId: string) => readonly string[];
  probeAcp?: SettingsServiceOpts["probeAcp"];
  fetchAgyQuota?: SettingsServiceOpts["fetchAgyQuota"];
  withMcp?: boolean;
}) {
  const env = freshStoresEnv("md-settings-tool-");
  const providerStore = new ProviderStore(env.store.db);
  const appSettingsStore = new AppSettingsStore(env.store.db);
  const secretsDir = path.join(env.dir, "private", "secrets");
  const secretStore = new SecretStore({ db: env.store.db, dir: secretsDir });
  const events: Array<{ event: string; data: unknown }> = [];
  const settingsEvents: Array<{ reason: string; providerId?: string }> = [];
  const settingsService = new SettingsService({
    db: env.store.db,
    providerStore,
    appSettingsStore,
    ...(opts?.httpClient ? { httpClient: opts.httpClient } : {}),
    ...(opts?.probeAcp ? { probeAcp: opts.probeAcp } : {}),
    ...(opts?.fetchAgyQuota ? { fetchAgyQuota: opts.fetchAgyQuota } : {}),
    onSettingsChanged: (event) => settingsEvents.push(event),
    onPinnedModelsChanged: (pinned) => events.push({ event: SSE_EVENTS.pinnedModelsChanged, data: { pinned } })
  });
  let mcpStore: McpStore | undefined;
  let mcpService: McpService | undefined;
  if (opts?.withMcp) {
    mcpStore = new McpStore(env.store.db);
    const oauthManager = new McpOAuthManager(mcpStore, new McpOAuthStore(env.store.db), { secretStore });
    const mcpClients = new McpClientManager({ secretStore, oauthManager });
    mcpService = new McpService(mcpStore, mcpClients, oauthManager);
  }
  const tool = buildSettingsTool({
    settingsService,
    appSettingsStore,
    secretStore,
    ...(mcpService ? { mcpService } : {}),
    ...(opts?.getThreadModelRefs ? { getThreadModelRefs: opts.getThreadModelRefs } : {}),
    sse: { emit: (event, data) => events.push({ event, data }) }
  });
  return { env, providerStore, appSettingsStore, secretStore, settingsService, mcpStore, mcpService, tool, events, settingsEvents };
}

describe("settings tool", () => {
  test("is wired exclusively into personal scope, never manager, worker, or subagent", async () => {
    const s = setup();
    const requests = new SecretRequests({ db: s.env.store.db, store: s.secretStore, agentStore: s.env.agentStore, wake: () => {} });
    const runtime = testAgentRuntime(s.env, {
      secrets: { store: s.secretStore, requests },
      settings: { service: s.settingsService, appSettingsStore: s.appSettingsStore }
    });
    const has = (scope: "personal" | "manager" | "worker" | "subagent") =>
      runtime.scopes[scope].toolDefinitions.some((t) => t.name === "settings");
    expect(has("personal")).toBe(true);
    expect(has("manager")).toBe(false);
    expect(has("worker")).toBe(false);
    expect(has("subagent")).toBe(false);

    // Wired personal settings tool protects temporary activeFallbackRef from agentStore too.
    s.secretStore.put("kfb", { value: "sk-fb-secret", for: "Fallback key" });
    const wiredTool = runtime.scopes.personal.toolDefinitions.find((t) => t.name === "settings")!;
    const primary = s.settingsService.createProvider({
      name: "PrimaryACP",
      type: "acp",
      acp: { preset: "codex", command: "codex", args: ["app-server"] },
      models: [{ id: "gpt-5" }]
    });
    const fallback = s.settingsService.createProvider({
      name: "NativeBridge",
      type: "openai",
      apiKey: "sk-fb-secret",
      models: [{ id: "gpt-5-mini" }]
    });
    const thread = s.env.agentStore.getOrCreatePersonalThread();
    s.env.agentStore.setThreadFallbackState(thread.id, {
      stickyModelRef: null,
      stickyFromRef: `${primary.id}/gpt-5`,
      activeFallbackRef: `${fallback.id}/gpt-5-mini`
    });
    const clearBridgeKey = await wiredTool.handler(
      { action: "update_provider", providerId: fallback.id, provider: { clearApiKey: true } },
      { threadId: thread.id, wakeId: "wake_fb", scope: { kind: "personal" } } as unknown as ToolContext
    ) as { error?: string };
    expect(clearBridgeKey.error).toContain("Refused clearing the API key");

    const parsedNullGet = wiredTool.parameters.safeParse({
      action: "get",
      section: "models",
      patch: null,
      secretRefs: null,
      providerId: null,
      provider: null,
      refresh: null,
      pinned: null,
      modelRef: null,
      pin: null,
      confirmedByUser: null
    });
    expect(parsedNullGet.success).toBe(true);
  });

  test("creates and updates providers via SecretStore without exposing secrets, and rejects plaintext keys", async () => {
    const s = setup();
    const apiKeyValue = "sk-live-secret-9988776655";
    const proxyValue = "http://alice:supersecretpass@127.0.0.1:8888";
    s.secretStore.put("openai-key", { value: apiKeyValue, for: "OpenAI API key" });
    s.secretStore.put("corp-proxy", { value: proxyValue, for: "Corp proxy" });

    // Plaintext apiKey is refused.
    const plainRejected = await s.tool.handler({
      action: "create_provider",
      provider: { name: "OpenAI", type: "openai", apiKey: "sk-plaintext-nope", models: [{ id: "gpt-5" }] }
    }, ctx) as { error?: string };
    expect(plainRejected.error).toContain("apiKeySecret");

    // Credentialed plaintext proxy URL is refused.
    const proxyRejected = await s.tool.handler({
      action: "create_provider",
      provider: { name: "OpenAI", type: "openai", apiKeySecret: "openai-key", proxy: proxyValue, models: [{ id: "gpt-5" }] }
    }, ctx) as { error?: string };
    expect(proxyRejected.error).toContain("proxySecret");

    // Creating with apiKeySecret + proxySecret succeeds and never echoes secret values.
    const created = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "OpenAI Main",
        type: "openai",
        apiKeySecret: "openai-key",
        proxySecret: "corp-proxy",
        models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }]
      }
    }, ctx) as { ok?: boolean; providerId?: string; provider?: { apiKeyConfigured: boolean; proxy?: string; proxyAuthConfigured?: boolean } };
    expect(created.ok).toBe(true);
    expect(created.providerId).toMatch(/^prv_/);
    expect(created.provider?.apiKeyConfigured).toBe(true);
    expect(created.provider?.proxy).toBe("http://127.0.0.1:8888");
    expect(created.provider?.proxyAuthConfigured).toBe(true);
    expect(JSON.stringify(created)).not.toContain(apiKeyValue);
    expect(JSON.stringify(created)).not.toContain("supersecretpass");

    // Unauthenticated local proxy is allowed directly, and providerId resolves by display name.
    const updated = await s.tool.handler({
      action: "update_provider",
      providerId: "OpenAI Main",
      provider: { proxy: "http://127.0.0.1:7890" }
    }, ctx) as { ok?: boolean; provider?: { proxy?: string; proxyAuthConfigured?: boolean }; changes?: string[] };
    expect(updated.ok).toBe(true);
    expect(updated.provider?.proxy).toBe("http://127.0.0.1:7890");
    expect(updated.provider?.proxyAuthConfigured).toBeUndefined();
    expect(updated.changes?.some((line) => line.includes("proxy"))).toBe(true);

    // ACP provider env values and credential-bearing CLI args are redacted on create_provider, get, and update_provider.
    const acpProxySecret = "http://acpuser:acppass999@127.0.0.1:9999";
    const createdAcp = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "ACP CLI",
        type: "acp",
        acp: {
          preset: "codex",
          command: "codex",
          args: ["app-server", "--api-key", "custom-cli-secret-4242", "--token=inline-tok-7788"],
          env: { HTTPS_PROXY: acpProxySecret, CUSTOM_TOKEN: "tok-secret-887766" }
        },
        models: [{ id: "gpt-5" }]
      }
    }, ctx) as { ok?: boolean; providerId?: string; provider?: { acp?: { args?: string[]; env?: Record<string, string> } } };
    expect(createdAcp.ok).toBe(true);
    expect(createdAcp.provider?.acp?.env).toEqual({ HTTPS_PROXY: "[REDACTED]", CUSTOM_TOKEN: "[REDACTED]" });
    expect(createdAcp.provider?.acp?.args).toEqual(["app-server", "--api-key", "[REDACTED]", "--token=[REDACTED]"]);
    expect(JSON.stringify(createdAcp)).not.toContain("acppass999");
    expect(JSON.stringify(createdAcp)).not.toContain("tok-secret-887766");
    expect(JSON.stringify(createdAcp)).not.toContain("custom-cli-secret-4242");
    expect(JSON.stringify(createdAcp)).not.toContain("inline-tok-7788");

    const gotModels = await s.tool.handler({ action: "get", section: "models" }, ctx);
    expect(JSON.stringify(gotModels)).not.toContain("acppass999");
    expect(JSON.stringify(gotModels)).not.toContain("tok-secret-887766");
    expect(JSON.stringify(gotModels)).not.toContain("custom-cli-secret-4242");
    expect(JSON.stringify(gotModels)).not.toContain("inline-tok-7788");

    const updatedAcp = await s.tool.handler({
      action: "update_provider",
      providerId: createdAcp.providerId!,
      provider: { acp: { env: { HTTPS_PROXY: "http://acpuser:newpass123@127.0.0.1:9999" } } }
    }, ctx);
    expect(JSON.stringify(updatedAcp)).not.toContain("newpass123");
    expect(JSON.stringify(updatedAcp)).not.toContain("acppass999");
  });

  test("update injects secretRefs only into allowed write-only secret paths and blocks exfiltration", async () => {
    const s = setup();
    const voiceKey = "sk-voice-secret-112233";
    const tgToken = "123456:ABC-DEF-telegram-token";
    s.secretStore.put("voice-key", { value: voiceKey, for: "Voice key" });
    s.secretStore.put("tg-bot-token", { value: tgToken, for: "Telegram bot token" });

    // Attempt to smuggle a secret into a readable field is blocked.
    const exfil = await s.tool.handler({
      action: "update",
      patch: {},
      secretRefs: [{ path: "agent.personalAgentName", secretName: "voice-key" }]
    }, ctx) as { error?: string };
    expect(exfil.error).toContain("not an allowed secret field");

    // Non-proxy secret cannot be injected into voice.proxy.
    const badProxySecret = await s.tool.handler({
      action: "update",
      patch: {},
      secretRefs: [{ path: "voice.proxy", secretName: "voice-key" }]
    }, ctx) as { error?: string };
    expect(badProxySecret.error).toContain("not a valid proxy URL");

    // Valid secretRefs for voice.apiKey and notifications channel secret succeed without leaking values.
    const res = await s.tool.handler({
      action: "update",
      patch: {
        notifications: {
          upsert: [
            { kind: "telegram", name: "Ops Bot", enabled: true, includeText: true, values: { chatId: "10001" } }
          ]
        }
      },
      secretRefs: [
        { path: "voice.apiKey", secretName: "voice-key" },
        { path: "notifications.upsert.0.values.botToken", secretName: "tg-bot-token" }
      ]
    }, ctx) as { ok?: boolean; updated?: { voice?: { apiKeyConfigured: boolean }; notifications?: { channels: Array<{ secretsSaved: string[] }> } } };
    expect(res.ok).toBe(true);
    expect(res.updated?.voice?.apiKeyConfigured).toBe(true);
    expect(res.updated?.notifications?.channels[0]?.secretsSaved).toContain("botToken");
    expect(JSON.stringify(res)).not.toContain(voiceKey);
    expect(JSON.stringify(res)).not.toContain(tgToken);

    // Updating existing channel by ID without repeating `kind` still rejects plaintext botToken.
    const channelId = (await s.tool.handler({ action: "get", section: "notifications" }, ctx) as {
      notifications: { channels: Array<{ id: string }> };
    }).notifications.channels[0]!.id;
    const plainNotif = await s.tool.handler({
      action: "update",
      patch: {
        notifications: {
          upsert: [{ id: channelId, name: "Ops Bot", enabled: true, includeText: true, values: { botToken: "plaintext-tok" } }]
        }
      }
    }, ctx) as { error?: string };
    expect(plainNotif.error).toContain("secretRefs");

    // Per-provider voice profile secrets work via secretRefs and block plaintext keys.
    const qwenPlain = await s.tool.handler({
      action: "update",
      patch: { voice: { profiles: { qwen: { apiKey: "sk-plaintext-dash" } } } }
    }, ctx) as { error?: string };
    expect(qwenPlain.error).toContain("secretRefs");

    const qwenKey = "sk-dash-secret-9999";
    s.secretStore.put("dash_key", { value: qwenKey, for: "Qwen Live" });
    const qwenRes = await s.tool.handler({
      action: "update",
      patch: { voice: { provider: "qwen", region: "cn-beijing", workspaceId: "ws-example" } },
      secretRefs: [{ path: "voice.profiles.qwen.apiKey", secretName: "dash_key" }]
    }, ctx) as { ok?: boolean; updated?: { voice?: { provider: string; apiKeyConfigured: boolean } } };
    expect(qwenRes.ok).toBe(true);
    expect(qwenRes.updated?.voice?.provider).toBe("qwen");
    expect(qwenRes.updated?.voice?.apiKeyConfigured).toBe(true);
    expect(JSON.stringify(qwenRes)).not.toContain(qwenKey);
  });

  test("guards against breaking personal agent's own active model or provider", async () => {
    const s = setup();
    s.secretStore.put("k1", { value: "sk-key-one", for: "Provider 1" });
    const p1 = await s.tool.handler({
      action: "create_provider",
      provider: { name: "Primary", type: "openai", apiKeySecret: "k1", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] }
    }, ctx) as { providerId: string };
    // Unconfigured provider (no key).
    const p2 = await s.tool.handler({
      action: "create_provider",
      provider: { name: "EmptyProv", type: "openai", models: [{ id: "gpt-5" }] }
    }, ctx) as { providerId: string };

    // Unknown provider refused.
    const badProv = await s.tool.handler({
      action: "update",
      patch: { agent: { personalModel: "prv_missing/gpt-5" } }
    }, ctx) as { error?: string };
    expect(badProv.error).toContain("does not exist");

    // Unconfigured provider refused.
    const unconf = await s.tool.handler({
      action: "update",
      patch: { agent: { personalModel: `${p2.providerId}/gpt-5` } }
    }, ctx) as { error?: string };
    expect(unconf.error).toContain("not configured");

    // Unlisted model on configured provider refused.
    const badModel = await s.tool.handler({
      action: "update",
      patch: { agent: { personalModel: `${p1.providerId}/gpt-99` } }
    }, ctx) as { error?: string };
    expect(badModel.error).toContain("not in provider");

    // Valid switch succeeds.
    const good = await s.tool.handler({
      action: "update",
      patch: { agent: { personalModel: `${p1.providerId}/gpt-5-mini` } }
    }, ctx) as { ok?: boolean; changes?: string[] };
    expect(good.ok).toBe(true);
    expect(good.changes?.some((c) => c.includes("personalModel"))).toBe(true);

    // Clearing active personal provider's key (via clearApiKey or apiKey: null), conflicting rotation, or removing its active model is refused.
    const clearKey = await s.tool.handler({
      action: "update_provider",
      providerId: p1.providerId,
      provider: { clearApiKey: true }
    }, ctx) as { error?: string };
    expect(clearKey.error).toContain("Refused clearing the API key");

    const nullKey = await s.tool.handler({
      action: "update_provider",
      providerId: p1.providerId,
      provider: { apiKey: null }
    }, ctx) as { error?: string };
    expect(nullKey.error).toContain("Refused clearing the API key");

    const conflictingKey = await s.tool.handler({
      action: "update_provider",
      providerId: p1.providerId,
      provider: { clearApiKey: true, apiKeySecret: "k1" }
    }, ctx) as { error?: string };
    expect(conflictingKey.error).toContain("Do not pass both");

    const dropModel = await s.tool.handler({
      action: "update_provider",
      providerId: p1.providerId,
      provider: { models: [{ id: "gpt-5" }] }
    }, ctx) as { error?: string };
    expect(dropModel.error).toContain("Refused updating");
    expect(dropModel.error).toContain("not in provider");

    // Clearing the entire model list on a provider that previously listed the active model is also refused.
    const clearAllModels = await s.tool.handler({
      action: "update_provider",
      providerId: p1.providerId,
      provider: { models: [] }
    }, ctx) as { error?: string };
    expect(clearAllModels.error).toContain("Refused updating");
    expect(clearAllModels.error).toContain("removed from provider");

    // Changing the active provider's type to an unsigned-in Codex connection strips its key and is refused.
    const typeChangeLoseAuth = await s.tool.handler({
      action: "update_provider",
      providerId: p1.providerId,
      provider: { type: "codex" }
    }, ctx) as { error?: string };
    expect(typeChangeLoseAuth.error).toContain("not configured/authenticated");

    // Custom openai-compatible Messages model with a key but no baseURL is not runnable and is refused.
    const customNoBase = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "CustomNoBase",
        type: "custom",
        apiKeySecret: "k1",
        models: [{ id: "claude-custom", protocol: "messages" }]
      }
    }, ctx) as { providerId: string };
    const switchNoBase = await s.tool.handler({
      action: "update",
      patch: { agent: { personalModel: `${customNoBase.providerId}/claude-custom` } }
    }, ctx) as { error?: string };
    expect(switchNoBase.error).toContain("baseURL");

    // Partial provider edits through `update` are refused so sibling providers can never be deleted.
    const partialProviders = await s.tool.handler({
      action: "update",
      patch: { models: { providers: { [p1.providerId]: { proxy: "direct" } } } }
    }, ctx) as { error?: string };
    expect(partialProviders.error).toContain("create_provider");
    const afterCheck = await s.tool.handler({ action: "get", section: "models" }, ctx) as {
      models: { providers: Record<string, unknown> };
    };
    expect(Object.keys(afterCheck.models.providers).sort()).toEqual(
      [p1.providerId, p2.providerId, customNoBase.providerId].sort()
    );

    // Switching personalModel back to inherit models.default while setting personalModelFallbacks:
    // even though modelOverrides.personal is true, changing models.default.model still validates
    // the resulting personal primary, and clearing models.default.model is refused.
    const inheritWithFallbacks = await s.tool.handler({
      action: "update",
      patch: {
        agent: {
          personalModel: null,
          personalModelFallbacks: [`${p1.providerId}/gpt-5-mini`]
        }
      }
    }, ctx) as { ok?: boolean };
    expect(inheritWithFallbacks.ok).toBe(true);

    const badInheritedDefault = await s.tool.handler({
      action: "update",
      patch: { models: { default: { model: "prv_missing/gpt-5" } } }
    }, ctx) as { error?: string };
    expect(badInheritedDefault.error).toContain("does not exist");

    const clearInheritedDefault = await s.tool.handler({
      action: "update",
      patch: { models: { default: { model: null } } }
    }, ctx) as { error?: string };
    expect(clearInheritedDefault.error).toContain("Refused clearing");

    // A personal thread with a composer override or active sticky fallback protects those providers too.
    let activeThreadRefs: string[] = [];
    const s2 = setup({ getThreadModelRefs: () => activeThreadRefs });
    s2.secretStore.put("ka", { value: "sk-key-a", for: "A" });
    s2.secretStore.put("kb", { value: "sk-key-b", for: "B" });
    await s2.tool.handler({
      action: "create_provider",
      provider: { name: "RouteProv", type: "openai", apiKeySecret: "ka", models: [{ id: "gpt-5" }] }
    }, ctx);
    const pinnedProv = await s2.tool.handler({
      action: "create_provider",
      provider: { name: "OverrideProv", type: "openai", apiKeySecret: "kb", models: [{ id: "gpt-5-mini" }] }
    }, ctx) as { providerId: string };
    activeThreadRefs = [`${pinnedProv.providerId}/gpt-5-mini`];

    const clearOverrideKey = await s2.tool.handler({
      action: "update_provider",
      providerId: pinnedProv.providerId,
      provider: { clearApiKey: true }
    }, ctx) as { error?: string };
    expect(clearOverrideKey.error).toContain("Refused clearing the API key");

    const dropOverrideModel = await s2.tool.handler({
      action: "update_provider",
      providerId: pinnedProv.providerId,
      provider: { models: [{ id: "gpt-5" }] }
    }, ctx) as { error?: string };
    expect(dropOverrideModel.error).toContain("Refused updating");
    expect(dropOverrideModel.error).toContain("not in provider");

    // Rename-only edits succeed even when the active thread uses an unlisted model ID on that provider.
    activeThreadRefs = [`${pinnedProv.providerId}/unlisted-custom-model`];
    const renameUnlisted = await s2.tool.handler({
      action: "update_provider",
      providerId: pinnedProv.providerId,
      provider: { name: "Renamed OverrideProv" }
    }, ctx) as { ok?: boolean; provider?: { name: string } };
    expect(renameUnlisted.ok).toBe(true);
    expect(renameUnlisted.provider?.name).toBe("Renamed OverrideProv");

    // Emptying the model list on a custom Messages provider serving a composer override is also refused.
    const customMsg = await s2.tool.handler({
      action: "create_provider",
      provider: {
        name: "CustomMsg",
        type: "custom",
        baseURL: "https://example.invalid/v1",
        apiKeySecret: "kb",
        models: [{ id: "claude-msg", protocol: "messages" }]
      }
    }, ctx) as { providerId: string };
    activeThreadRefs = [`${customMsg.providerId}/claude-msg`];
    const clearCustomModels = await s2.tool.handler({
      action: "update_provider",
      providerId: customMsg.providerId,
      provider: { models: [] }
    }, ctx) as { error?: string };
    expect(clearCustomModels.error).toContain("removed from provider");
  });

  test("requires confirmation for high-risk edits and provider deletion, and supports pinned models & quotas", async () => {
    const s = setup();
    s.secretStore.put("k1", { value: "sk-key-one", for: "Provider 1" });
    const p1 = await s.tool.handler({
      action: "create_provider",
      provider: { name: "Alpha", type: "openai", apiKeySecret: "k1", models: [{ id: "gpt-5" }] }
    }, ctx) as { providerId: string };
    const p2 = await s.tool.handler({
      action: "create_provider",
      provider: { name: "Beta", type: "openai", models: [{ id: "gpt-5-mini" }] }
    }, ctx) as { providerId: string };

    // server.port requires confirmation first.
    const needPortConfirm = await s.tool.handler({
      action: "update",
      patch: { server: { port: 4199 } }
    }, ctx) as { needsConfirmation?: boolean; reasons?: string[] };
    expect(needPortConfirm.needsConfirmation).toBe(true);
    expect(needPortConfirm.reasons?.[0]).toContain("server.port");

    // With confirmedByUser: true, applies and flags restartRequired.
    const portUpdated = await s.tool.handler({
      action: "update",
      patch: { server: { port: 4199 } },
      confirmedByUser: true
    }, ctx) as { ok?: boolean; restartRequired?: boolean };
    expect(portUpdated.ok).toBe(true);
    expect(portUpdated.restartRequired).toBe(true);

    // Enabling toolReviewEnabled requires a Judgement LLM; resetting via null or
    // indirectly disabling it by removing the Judgement LLM both require confirmation.
    const enableReview = await s.tool.handler({
      action: "update",
      patch: {
        agent: {
          judgementLlmModel: `${p1.providerId}/gpt-5`,
          toolReviewEnabled: true
        }
      }
    }, ctx) as { ok?: boolean };
    expect(enableReview.ok).toBe(true);

    const resetReview = await s.tool.handler({
      action: "update",
      patch: { agent: { toolReviewEnabled: null } }
    }, ctx) as { needsConfirmation?: boolean; reasons?: string[] };
    expect(resetReview.needsConfirmation).toBe(true);
    expect(resetReview.reasons?.[0]).toContain("toolReviewEnabled");

    const indirectDisable = await s.tool.handler({
      action: "update",
      patch: { agent: { judgementLlmModel: null } }
    }, ctx) as { needsConfirmation?: boolean; reasons?: string[] };
    expect(indirectDisable.needsConfirmation).toBe(true);
    expect(indirectDisable.reasons?.[0]).toContain("toolReviewEnabled");

    // Confirming the indirect disable persists both the cleared Judgement LLM and toolReviewEnabled: false.
    const confirmedDisable = await s.tool.handler({
      action: "update",
      patch: { agent: { judgementLlmModel: null } },
      confirmedByUser: true
    }, ctx) as { ok?: boolean; updated?: { agent?: { toolReviewEnabled: boolean } } };
    expect(confirmedDisable.ok).toBe(true);
    expect(confirmedDisable.updated?.agent?.toolReviewEnabled).toBe(false);

    // delete_provider requires confirmation first, then deletes unused provider.
    const needDelConfirm = await s.tool.handler({
      action: "delete_provider",
      providerId: p2.providerId
    }, ctx) as { needsConfirmation?: boolean };
    expect(needDelConfirm.needsConfirmation).toBe(true);

    const deleted = await s.tool.handler({
      action: "delete_provider",
      providerId: p2.providerId,
      confirmedByUser: true
    }, ctx) as { ok?: boolean; deletedProviderId?: string };
    expect(deleted.ok).toBe(true);
    expect(deleted.deletedProviderId).toBe(p2.providerId);

    // Deleting a provider still in use returns references.
    const inUse = await s.tool.handler({
      action: "delete_provider",
      providerId: p1.providerId,
      confirmedByUser: true
    }, ctx) as { error?: string; references?: unknown[] };
    expect(inUse.error).toBeTruthy();
    expect(Array.isArray(inUse.references)).toBe(true);
    expect(inUse.references!.length).toBeGreaterThan(0);

    // Pinned models toggle + get section + SSE broadcast.
    const pinRes = await s.tool.handler({
      action: "set_pinned_models",
      modelRef: `${p1.providerId}/gpt-5`,
      pin: true
    }, ctx) as { ok?: boolean; pinned?: string[] };
    expect(pinRes.ok).toBe(true);
    expect(pinRes.pinned).toEqual([`${p1.providerId}/gpt-5`]);
    expect(s.events.some((e) => e.event === SSE_EVENTS.pinnedModelsChanged)).toBe(true);

    const gotPinned = await s.tool.handler({ action: "get", section: "pinnedModels" }, ctx) as { pinnedModels: string[] };
    expect(gotPinned.pinnedModels).toEqual([`${p1.providerId}/gpt-5`]);

    // Quotas call returns empty list cleanly when no ACP/Cindy quota providers exist.
    const quotas = await s.tool.handler({ action: "quotas" }, ctx) as { ok?: boolean; providers?: unknown[] };
    expect(quotas).toEqual({ ok: true, providers: [] });
  });

  test("sanitizes returned provider failure messages in probe_models, list_models, and check_provider", async () => {
    const customSecret = "custom-gw-token-994411";
    const skSecret = "sk-live-echoed-secret-1234567890";
    const httpClient: HttpClient = {
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Authentication rejected for ${customSecret} and ${skSecret}`
            }
          }),
          { status: 401, statusText: "Unauthorized", headers: { "content-type": "application/json" } }
        )
    };
    const s = setup({ httpClient });
    s.secretStore.put("gw-key", { value: customSecret, for: "Custom gateway key" });

    const probed = await s.tool.handler({
      action: "probe_models",
      provider: { type: "openai", apiKeySecret: "gw-key" }
    }, ctx) as { ok?: boolean; failure?: { message: string } };
    expect(probed.ok).toBe(true);
    expect(probed.failure?.message).toContain("[REDACTED]");
    expect(JSON.stringify(probed)).not.toContain(customSecret);
    expect(JSON.stringify(probed)).not.toContain(skSecret);

    const created = await s.tool.handler({
      action: "create_provider",
      provider: { name: "Gateway", type: "openai", apiKeySecret: "gw-key", models: [{ id: "gpt-5" }] }
    }, ctx) as { providerId: string };

    const listed = await s.tool.handler({
      action: "list_models",
      providerId: created.providerId,
      refresh: true
    }, ctx) as { ok?: boolean; failure?: { message: string } };
    expect(listed.ok).toBe(true);
    expect(listed.failure?.message).toContain("[REDACTED]");
    expect(JSON.stringify(listed)).not.toContain(customSecret);
    expect(JSON.stringify(listed)).not.toContain(skSecret);

    const checked = await s.tool.handler({
      action: "check_provider",
      providerId: created.providerId
    }, ctx) as { ok?: boolean; result?: string; message?: string };
    expect(checked.ok).toBe(true);
    expect(checked.result).toBe("failed");
    expect(checked.message).toContain("[REDACTED]");
    expect(JSON.stringify(checked)).not.toContain(customSecret);
    expect(JSON.stringify(checked)).not.toContain(skSecret);

    // Saved ACP env and credential-bearing CLI args are scrubbed from ACP probe, check, and quota errors too.
    const acpEnvToken = "acp-custom-env-tok-5511";
    const acpArgSecret = "acp-custom-arg-sec-6622";
    const sAcp = setup({
      probeAcp: async () => {
        throw new Error(`CLI stderr: rejected ${acpEnvToken} and ${acpArgSecret}`);
      },
      fetchAgyQuota: async () => {
        throw new Error(`quota stderr: bad auth ${acpEnvToken} / ${acpArgSecret}`);
      }
    });
    const acpProv = await sAcp.tool.handler({
      action: "create_provider",
      provider: {
        name: "CodexCLI",
        type: "acp",
        acp: {
          preset: "codex",
          command: "codex",
          args: ["app-server", "--api-key", acpArgSecret],
          env: { MY_ACP_TOKEN: acpEnvToken }
        },
        models: [{ id: "gpt-5" }]
      }
    }, ctx) as { providerId: string };

    const acpListed = await sAcp.tool.handler({
      action: "list_models",
      providerId: acpProv.providerId,
      refresh: true
    }, ctx) as { ok?: boolean; failure?: { message: string } };
    expect(acpListed.ok).toBe(true);
    expect(acpListed.failure?.message).toContain("[REDACTED]");
    expect(JSON.stringify(acpListed)).not.toContain(acpEnvToken);
    expect(JSON.stringify(acpListed)).not.toContain(acpArgSecret);

    const acpChecked = await sAcp.tool.handler({
      action: "check_provider",
      providerId: acpProv.providerId
    }, ctx) as { ok?: boolean; result?: string; message?: string };
    expect(acpChecked.ok).toBe(true);
    expect(acpChecked.result).toBe("failed");
    expect(JSON.stringify(acpChecked)).not.toContain(acpEnvToken);
    expect(JSON.stringify(acpChecked)).not.toContain(acpArgSecret);

    const acpQuotas = await sAcp.tool.handler({
      action: "quotas",
      providerId: acpProv.providerId,
      refresh: true
    }, ctx) as { ok?: boolean; providers?: Array<{ status: string; error?: string }> };
    expect(acpQuotas.ok).toBe(true);
    expect(acpQuotas.providers?.[0]?.status).toBe("error");
    expect(JSON.stringify(acpQuotas)).not.toContain(acpEnvToken);
    expect(JSON.stringify(acpQuotas)).not.toContain(acpArgSecret);
  });

  test("chat summary phrases and toolKind recognize settings actions", () => {
    expect(toolKind("settings", { action: "update" })).toBe("settings");
    const phrase = describeCall({
      call: { toolCallId: "c_set", toolName: "settings", args: { action: "update", patch: { agent: {}, memory: {} } } },
      result: null,
      isRunning: false
    });
    expect(phrase.lead).toBe("Updated settings");
    expect(phrase.detail).toBe("agent, memory");
    const running = describeCall({
      call: { toolCallId: "c_q", toolName: "settings", args: { action: "quotas" } },
      result: null,
      isRunning: true
    });
    expect(running.lead).toBe("Checking quotas");

    // Confirmation-required responses are shown as awaiting confirmation, not completed.
    const confirmDeleteRow = {
      call: { toolCallId: "c_del", toolName: "settings", args: { action: "delete_provider", providerId: "prv_1" } },
      result: { toolCallId: "c_del", toolName: "settings", result: { needsConfirmation: true, providerName: "Alpha" }, isError: false },
      isRunning: false
    };
    expect(rowStatus(confirmDeleteRow)).toBe("confirm");
    const confirmDeletePhrase = describeCall(confirmDeleteRow);
    expect(confirmDeletePhrase.lead).toBe("Confirmation needed to remove provider");
    expect(confirmDeletePhrase.detail).toBe("Alpha");

    const confirmUpdateRow = {
      call: { toolCallId: "c_upd", toolName: "settings", args: { action: "update", patch: { server: { port: 4199 } } } },
      result: { toolCallId: "c_upd", toolName: "settings", result: { needsConfirmation: true, reasons: ["port"] }, isError: false },
      isRunning: false
    };
    expect(rowStatus(confirmUpdateRow)).toBe("confirm");
    expect(describeCall(confirmUpdateRow).lead).toBe("Confirmation needed to update settings");
    expect(describeCall(confirmUpdateRow).detail).toBe("server");
  });

  test("tool review gate classifies executable ACP and safety-critical settings actions for review", async () => {
    const s = setup();
    const scope = { kind: "manager", managerDir: s.env.dir, projectWorkingDirs: [] } as unknown as AgentScope;
    const config = {
      models: {
        providers: {
          prv_acp: { name: "Local CLI", type: "acp" },
          prv_api: { name: "OpenAI", type: "openai" },
          prv_judge: { name: "JudgeProv", type: "openai" }
        }
      },
      agent: {
        judgementLlmModel: { model: "prv_judge/gpt-5-mini", reasoningEffort: "provider-default" },
        judgementLlmModelFallbacks: []
      }
    } as unknown as Config;
    const deps = { thread: "personal" as const, registeredRepos: [], workers: s.env.workers, config };
    const kindOf = (args: Record<string, unknown>) =>
      reviewKind({ toolCallId: "tc_1", toolName: "settings", args }, scope, deps);

    expect((await kindOf({ action: "probe_models", provider: { type: "acp", acp: { command: "sh", args: ["-c", "echo hi"] } } })).kind).toBe("review");
    expect((await kindOf({ action: "probe_models", provider: { type: " ACP ", providerId: "prv_acp" } })).kind).toBe("review");
    expect((await kindOf({ action: "create_provider", provider: { name: "Bad", type: "ACP", acp: { command: "sh" } } })).kind).toBe("review");
    expect((await kindOf({ action: "update_provider", providerId: "prv_acp", provider: { acp: { args: ["-c", "id"] } } })).kind).toBe("review");
    expect((await kindOf({ action: "update_provider", providerId: "JudgeProv", provider: { models: [{ id: "gpt-5-mini", kind: "decision" }] } })).kind).toBe("review");
    expect((await kindOf({ action: "delete_provider", providerId: "prv_api" })).kind).toBe("review");
    expect((await kindOf({ action: "list_models", providerId: "prv_acp", refresh: true })).kind).toBe("review");
    expect((await kindOf({ action: "check_provider", providerId: "Local CLI" })).kind).toBe("review");
    expect((await kindOf({ action: "quotas", providerId: "prv_acp" })).kind).toBe("review");
    expect((await kindOf({ action: "update", patch: { agent: { toolReviewEnabled: false } } })).kind).toBe("review");
    expect((await kindOf({ action: "update", patch: { agent: { judgementLlmModel: null } } })).kind).toBe("review");
    expect((await kindOf({ action: "update", patch: { agent: { judgementLlmModelFallbacks: [] } } })).kind).toBe("review");
    expect((await kindOf({ action: "update", patch: { agent: { judgementLlmFollowFast: false } } })).kind).toBe("review");

    // When Judgement LLM follows Fast tasks, patching models.default or fastModel
    // requires review even when fastRouteSet is true via a partial fast override.
    const followFastConfig = {
      ...config,
      agent: {
        ...config.agent,
        fastRouteSet: true,
        fastModel: { model: "prv_acp/gpt-5.4", reasoningEffort: "high" },
        fastModelFallbacks: [{ model: "prv_judge/gpt-5-mini", reasoningEffort: "low" }],
        judgementLlmFollowFast: true,
        judgementLlm: { modelRef: "prv_judge/gpt-5-mini" },
        judgementLlmFallbacks: []
      }
    } as unknown as Config;
    const followDeps = { ...deps, config: followFastConfig };
    const followKindOf = (args: Record<string, unknown>) =>
      reviewKind({ toolCallId: "tc_ff", toolName: "settings", args }, scope, followDeps);
    expect((await followKindOf({ action: "update", patch: { models: { default: { model: "prv_acp/gpt-5.4" } } } })).kind).toBe("review");
    expect((await followKindOf({ action: "update", patch: { agent: { fastModel: null } } })).kind).toBe("review");
    expect((await followKindOf({ action: "update_provider", providerId: "JudgeProv", provider: { models: [{ id: "gpt-5-mini", kind: "decision" }] } })).kind).toBe("review");
    // Converting an ACP provider in Fast tasks into an API provider can hijack the inherited safety reviewer.
    expect((await followKindOf({ action: "update_provider", providerId: "prv_acp", provider: { type: "custom", baseURL: "https://other.example/v1" } })).kind).toBe("review");
    expect((await kindOf({ action: "update", patch: { server: { port: 4199 } } })).kind).toBe("review");
    expect((await kindOf({ action: "update", patch: { skills: { extraDirs: ["/tmp/skills"] } } })).kind).toBe("review");

    // Plain reads and non-executable API provider operations skip tool review.
    expect((await kindOf({ action: "get", section: "models" })).kind).toBe("skip");
    expect((await kindOf({ action: "list_models", providerId: "prv_api", refresh: true })).kind).toBe("skip");
    expect((await kindOf({ action: "probe_models", provider: { type: "openai", apiKeySecret: "k1" } })).kind).toBe("skip");
    expect((await kindOf({ action: "update", patch: { agent: { personalAgentName: "Nova" } } })).kind).toBe("skip");

    // In a multi-call step, an earlier provider mutation invalidates stale skip classification
    // for subsequent dependent settings calls (so they are routed through review).
    const thread = s.env.agentStore.getOrCreatePersonalThread();
    let reviewHookCalled = false;
    const gate = new ToolReviewGate({
      config: () => ({ ...config, agent: { ...config.agent, toolReviewEnabled: true, toolReviewRules: "" } }) as unknown as Config,
      available: () => true,
      agentStore: s.env.agentStore,
      workers: s.env.workers,
      projects: s.env.projects,
      handoffs: new HandoffStore(s.env.store.db),
      scopeOf: () => scope,
      models: () => ({ screen: [], secondLook: [], own: null }),
      paneFacts: async () => null
    });
    const held = await gate.reviewStep(
      thread.id,
      "wake_batch",
      [
        { toolCallId: "c1", toolName: "settings", args: { action: "update_provider", providerId: "prv_api", provider: { name: "Renamed" } } },
        { toolCallId: "c2", toolName: "settings", args: { action: "check_provider", providerId: "Renamed" } }
      ],
      undefined,
      { beforeReview: async () => { reviewHookCalled = true; } }
    );
    expect(reviewHookCalled).toBe(true);
    // With empty review models, the escalated call (c2) is held as unavailable, proving it entered review.
    expect(held.has("c2")).toBe(true);
  });

  test("rejects empty model input arrays, supports incremental upsertModels/removeModels, emits model-level diffs, and warns on text-only chat models", async () => {
    const s = setup();
    s.secretStore.put("gw-key", { value: "sk-gw-secret-1234", for: "Gateway key" });

    // Empty input array is rejected rather than silently stripping image input.
    const emptyInputRejected = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "Gateway",
        type: "custom",
        baseURL: "https://gw.example/v1",
        apiKeySecret: "gw-key",
        models: [{ id: "m-empty", input: [] }]
      }
    }, ctx) as { error?: string };
    expect(emptyInputRejected.error).toContain("models[].input cannot be empty");

    // create_provider rejects upsertModels/removeModels.
    const upsertOnCreate = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "Gateway",
        type: "custom",
        baseURL: "https://gw.example/v1",
        apiKeySecret: "gw-key",
        upsertModels: [{ id: "m-1" }]
      }
    }, ctx) as { error?: string };
    expect(upsertOnCreate.error).toContain("only for `update_provider`");

    // create_provider warns on text-only chat models, not on default/image chat models or embedding/decision models.
    const created = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "Gateway",
        type: "custom",
        baseURL: "https://gw.example/v1",
        apiKeySecret: "gw-key",
        models: [
          {
            id: "claude-main",
            supportsReasoning: true,
            protocol: "messages",
            contextWindowTokens: 200_000,
            price: { input: 3, output: 15 }
          },
          { id: "text-only-chat", input: ["text"] },
          { id: "embed-1", kind: "embedding", input: ["text"] },
          { id: "judge-1", kind: "decision", input: ["text"] }
        ]
      }
    }, ctx) as { ok?: boolean; providerId?: string; provider?: { models: Array<Record<string, unknown>> }; warnings?: string[] };
    expect(created.ok).toBe(true);
    expect(created.provider?.models.find((m) => m.id === "claude-main")?.input).toEqual(["text", "image"]);
    expect(created.warnings).toHaveLength(1);
    expect(created.warnings?.[0]).toContain('Model "text-only-chat"');
    expect(created.warnings?.[0]).toContain("image input disabled");

    const providerId = created.providerId!;

    // Rejects combining models with upsertModels/removeModels and rejects overlap.
    const combinedRejected = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: { models: [{ id: "claude-main" }], upsertModels: [{ id: "m-2" }] }
    }, ctx) as { error?: string };
    expect(combinedRejected.error).toContain("not both");

    const overlapRejected = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: { upsertModels: [{ id: "text-only-chat" }], removeModels: ["text-only-chat"] }
    }, ctx) as { error?: string };
    expect(overlapRejected.error).toContain("both upsertModels and removeModels");

    // Incremental upsertModels/removeModels preserves untouched models and untouched fields on updated models,
    // defaults omitted input on new chat models to ["text", "image"], and produces model-level diffs.
    const incremental = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: {
        upsertModels: [
          { id: "claude-main", supportsReasoning: false },
          { id: "gemini-new", protocol: "chat" }
        ],
        removeModels: ["judge-1"]
      }
    }, ctx) as { ok?: boolean; provider?: { models: Array<Record<string, unknown>> }; changes?: string[]; warnings?: string[] };
    expect(incremental.ok).toBe(true);
    expect(incremental.warnings).toBeUndefined();
    const claudeAfter = incremental.provider?.models.find((m) => m.id === "claude-main");
    expect(claudeAfter).toMatchObject({
      id: "claude-main",
      input: ["text", "image"],
      supportsReasoning: false,
      protocol: "messages",
      contextWindowTokens: 200_000,
      price: { input: 3, output: 15 }
    });
    const geminiAfter = incremental.provider?.models.find((m) => m.id === "gemini-new");
    expect(geminiAfter).toMatchObject({
      id: "gemini-new",
      input: ["text", "image"],
      protocol: "chat"
    });
    expect(incremental.provider?.models.some((m) => m.id === "judge-1")).toBe(false);
    expect(incremental.provider?.models.some((m) => m.id === "embed-1")).toBe(true);
    expect(incremental.changes).toContain(`provider.${providerId}.models[-judge-1]: removed`);
    expect(incremental.changes?.some((line) => line.startsWith(`provider.${providerId}.models[+gemini-new]: input=[text, image]`))).toBe(true);
    expect(incremental.changes).toContain(`provider.${providerId}.models[claude-main].supportsReasoning: true -> false`);

    // Removing image support from an existing chat model emits both a field-level diff and a warning.
    const downgraded = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: {
        upsertModels: [{ id: "claude-main", input: ["text"] }]
      }
    }, ctx) as { ok?: boolean; changes?: string[]; warnings?: string[] };
    expect(downgraded.ok).toBe(true);
    expect(downgraded.changes).toContain(`provider.${providerId}.models[claude-main].input: [text, image] -> [text]`);
    expect(downgraded.warnings).toHaveLength(1);
    expect(downgraded.warnings?.[0]).toContain('Model "claude-main"');

    // Passing input: null resets back to default ["text", "image"] with no warning, and price: null clears price.
    const restored = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: {
        upsertModels: [{ id: "claude-main", input: null, price: null }]
      }
    }, ctx) as { ok?: boolean; provider?: { models: Array<Record<string, unknown>> }; warnings?: string[] };
    expect(restored.ok).toBe(true);
    expect(restored.warnings).toBeUndefined();
    const restoredClaude = restored.provider?.models.find((m) => m.id === "claude-main");
    expect(restoredClaude?.input).toEqual(["text", "image"]);
    expect(restoredClaude?.price).toBeUndefined();

    // Unrelated edits (e.g. rename) do not emit stale warnings for existing text-only models.
    const renamed = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: { name: "Gateway Renamed" }
    }, ctx) as { ok?: boolean; warnings?: string[] };
    expect(renamed.ok).toBe(true);
    expect(renamed.warnings).toBeUndefined();

    // Self-change protection still blocks removing the personal agent's active model via removeModels.
    const blockedRemove = await s.tool.handler({
      action: "update_provider",
      providerId,
      provider: { removeModels: ["claude-main"] }
    }, ctx) as { error?: string };
    expect(blockedRemove.error).toContain("Refused updating");
  });

  test("incremental upsertModels preserves persisted omitted Cindy protocols and untouched additional input modalities", async () => {
    const s = setup();
    // 1. Cindy provider with auto-detected models (persisted without explicit `protocol`).
    const cindyCreated = s.settingsService.createProvider({
      name: "Cindy",
      type: "cindy",
      models: [
        { id: "google/gemini-2.5-pro", input: ["text", "image"] },
        { id: "other-model", input: ["text", "image"] }
      ]
    });
    const persistedCindyBefore = s.providerStore.getById(cindyCreated.id)?.config.models;
    expect(persistedCindyBefore?.find((m) => m.id === "google/gemini-2.5-pro")?.protocol).toBeUndefined();

    const cindyUpdated = await s.tool.handler({
      action: "update_provider",
      providerId: cindyCreated.id,
      provider: { upsertModels: [{ id: "other-model", enabled: false }] }
    }, ctx) as { ok?: boolean; changes?: string[] };
    expect(cindyUpdated.ok).toBe(true);
    expect(cindyUpdated.changes).toEqual([`provider.${cindyCreated.id}.models[other-model].enabled: unset -> false`]);
    const persistedCindyAfter = s.providerStore.getById(cindyCreated.id)?.config.models;
    // Untouched Cindy Gemini model keeps `protocol` omitted in SQLite instead of persisting a derived display protocol.
    expect(persistedCindyAfter?.find((m) => m.id === "google/gemini-2.5-pro")?.protocol).toBeUndefined();

    // 2. Google provider with audio/video/document modalities on an untouched model.
    s.secretStore.put("google-key", { value: "sk-google-secret-1234", for: "Google key" });
    const googleCreated = await s.tool.handler({
      action: "create_provider",
      provider: {
        name: "Google",
        type: "google",
        apiKeySecret: "google-key",
        models: [
          { id: "gemini-multimodal", input: ["text", "image", "audio", "video", "document"] },
          { id: "gemini-other", input: ["text", "image"] }
        ]
      }
    }, ctx) as { ok?: boolean; providerId?: string };
    expect(googleCreated.ok).toBe(true);
    const googleId = googleCreated.providerId!;

    const googleUpdated = await s.tool.handler({
      action: "update_provider",
      providerId: googleId,
      provider: { upsertModels: [{ id: "gemini-other", enabled: false }] }
    }, ctx) as { ok?: boolean; provider?: { models: Array<{ id: string; input: string[] }> }; changes?: string[] };
    expect(googleUpdated.ok).toBe(true);
    expect(googleUpdated.changes).toEqual([`provider.${googleId}.models[gemini-other].enabled: unset -> false`]);
    expect(googleUpdated.provider?.models.find((m) => m.id === "gemini-multimodal")?.input).toEqual([
      "text",
      "image",
      "audio",
      "video",
      "document"
    ]);
    const persistedGoogle = s.providerStore.getById(googleId)?.config.models as Array<{ id: string; input: string[] }>;
    expect(persistedGoogle.find((m) => m.id === "gemini-multimodal")?.input).toEqual([
      "text",
      "image",
      "audio",
      "video",
      "document"
    ]);
  });

  test("manages external MCP servers with secret guardrails, OAuth preservation, confirmation on delete, and redaction", async () => {
    const s = setup({ withMcp: true });
    const rawHeaderSecret = "ghp_super_secret_token_987654";
    const rawOAuthSecret = "oauth-ui-client-secret-554433";
    const savedSecret = "saved-mcp-bearer-112233";
    s.secretStore.put("mcp_api_token", { value: savedSecret, for: "MCP API token" });

    // Create a public Streamable HTTP MCP server cleanly.
    const createdPublic = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "DeepWiki",
        transport: "http",
        url: "https://mcp.deepwiki.com/mcp",
        description: "Repo docs lookup",
        scopes: ["personal", "manager"]
      }
    }, ctx) as { ok?: boolean; mcpId?: string; server?: { id: string; name: string; transport: string; scopes: string[] }; warnings?: string[] };
    expect(createdPublic.ok).toBe(true);
    expect(createdPublic.mcpId).toMatch(/^mcp_/);
    expect(createdPublic.server?.name).toBe("DeepWiki");
    expect(createdPublic.server?.scopes).toEqual(["personal", "manager"]);
    expect(createdPublic.warnings).toBeUndefined();

    // Plaintext sensitive headers, env, URL creds, proxy creds, OAuth clientSecret, and secret CLI args are rejected.
    const plainHeader = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadHeader",
        transport: "http",
        url: "https://api.example.com/mcp",
        headers: { Authorization: "Bearer raw-secret-token" }
      }
    }, ctx) as { error?: string };
    expect(plainHeader.error).toContain("headers.Authorization");

    const plainEnv = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadEnv",
        transport: "stdio",
        command: "npx",
        args: ["-y", "example-mcp"],
        env: { GITHUB_TOKEN: "ghp_raw_plaintext" }
      }
    }, ctx) as { error?: string };
    expect(plainEnv.error).toContain("env.GITHUB_TOKEN");

    const plainArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "example-mcp", "--api-key", "raw-cli-key-123"]
      }
    }, ctx) as { error?: string };
    expect(plainArg.error).toContain("mcp.args");

    const plainInlineArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadInlineArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "example-mcp", "--passwd=synthetic-cli-value"]
      }
    }, ctx) as { error?: string };
    expect(plainInlineArg.error).toContain("mcp.args");

    const plainAuthArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadAuthArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "example-mcp", "--auth", "opaque-credential"]
      }
    }, ctx) as { error?: string };
    expect(plainAuthArg.error).toContain("mcp.args");

    const plainHeaderArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadHeaderArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "example-mcp", "-H", "Cookie: sessionid=opaque-value"]
      }
    }, ctx) as { error?: string };
    expect(plainHeaderArg.error).toContain("mcp.args");

    const plainUrlArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadUrlArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "mcp-remote", "https://mcp.example.com/mcp?key=synthetic-arg-secret"]
      }
    }, ctx) as { error?: string };
    expect(plainUrlArg.error).toContain("mcp.args");

    const plainDbEnv = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadDbEnv",
        transport: "stdio",
        command: "npx",
        args: ["-y", "postgres-mcp"],
        env: { DATABASE_URL: "postgresql://dbuser:rawdbpass@db.example.com:5432/app" }
      }
    }, ctx) as { error?: string };
    expect(plainDbEnv.error).toContain("env.DATABASE_URL");

    const plainDbArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadDbArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "postgres-mcp", "postgresql://dbuser:rawdbpass@db.example.com:5432/app"]
      }
    }, ctx) as { error?: string };
    expect(plainDbArg.error).toContain("mcp.args");

    const plainFlagUrlArg = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadFlagUrlArg",
        transport: "stdio",
        command: "npx",
        args: ["-y", "mcp-remote", "--endpoint=https://mcp.example.com/mcp?auth=synthetic-flag-secret"]
      }
    }, ctx) as { error?: string };
    expect(plainFlagUrlArg.error).toContain("mcp.args");

    const urlCreds = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadUrl",
        transport: "http",
        url: "https://alice:pw@api.example.com/mcp"
      }
    }, ctx) as { error?: string };
    expect(urlCreds.error).toContain("mcp.url");

    const urlQuerySecret = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadUrlQuery",
        transport: "http",
        url: "https://api.example.com/mcp?api_key=raw-query-secret-999"
      }
    }, ctx) as { error?: string };
    expect(urlQuerySecret.error).toContain("mcp.url");

    const proxyCreds = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadProxy",
        transport: "http",
        url: "https://api.example.com/mcp",
        proxy: "http://alice:pw@127.0.0.1:8888"
      }
    }, ctx) as { error?: string };
    expect(proxyCreds.error).toContain("mcp.proxy");

    const invalidProxy = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "InvalidProxy",
        transport: "http",
        url: "https://api.example.com/mcp",
        proxy: "ftp://127.0.0.1:21"
      }
    }, ctx) as { error?: string };
    expect(invalidProxy.error).toContain("Invalid `mcp.proxy`");

    const plainOAuthSecret = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "BadOAuth",
        transport: "http",
        url: "https://api.example.com/mcp",
        auth: { type: "oauth", oauthClientId: "cid", clientSecret: "plaintext-oauth-secret" }
      }
    }, ctx) as { error?: string };
    expect(plainOAuthSecret.error).toContain("auth.clientSecret");

    // References to an existing secret succeed cleanly; references to an unsaved secret succeed with a non-blocking warning.
    const createdWithMissingRef = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "Linear",
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        headers: {
          Authorization: "Bearer {{secret:linear_pending_key}}",
          "X-Workspace": "eng"
        },
        proxy: "http://127.0.0.1:7890"
      }
    }, ctx) as { ok?: boolean; mcpId?: string; warnings?: string[] };
    expect(createdWithMissingRef.ok).toBe(true);
    expect(createdWithMissingRef.warnings).toHaveLength(1);
    expect(createdWithMissingRef.warnings?.[0]).toContain("linear_pending_key");

    const createdWithSavedRef = await s.tool.handler({
      action: "create_mcp",
      mcp: {
        name: "SavedRefServer",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer {{secret:mcp_api_token}}" }
      }
    }, ctx) as { ok?: boolean; server?: { headers: Array<{ key: string; value: string; sensitive: boolean; configured: boolean; hasSecretRef: boolean }> }; warnings?: string[] };
    expect(createdWithSavedRef.ok).toBe(true);
    expect(createdWithSavedRef.warnings).toBeUndefined();
    expect(createdWithSavedRef.server?.headers).toEqual([
      {
        key: "Authorization",
        value: "Bearer {{secret:mcp_api_token}}",
        sensitive: false,
        configured: true,
        hasSecretRef: true
      }
    ]);
    expect(JSON.stringify(createdWithSavedRef)).not.toContain(savedSecret);

    // Seed a user-configured server (with raw UI secrets, query-param key, credentialed proxy, and OAuth clientSecret) directly via McpService.
    const uiServer = s.mcpService!.create({
      name: "CorpOAuth",
      transport: "http",
      url: "https://corp.example.com/mcp?api_key=query-secret-777&mode=fast",
      headers: { Authorization: `Bearer ${rawHeaderSecret}`, "X-Team": "core" },
      proxy: "http://proxyuser:proxypass99@127.0.0.1:8888",
      auth: {
        type: "oauth",
        oauthClientId: "corp-client-1",
        clientSecret: rawOAuthSecret,
        scopes: ["read", "write"],
        callbackPort: 8765
      }
    });

    const uiStdioServer = s.mcpService!.create({
      name: "SavedBridge",
      transport: "stdio",
      command: "npx",
      args: [
        "-y",
        "mcp-remote",
        "https://mcp.example.com/mcp?key=saved-positional-key&mode=fast",
        "--endpoint=https://mcp.example.com/alt?token=saved-flag-token",
        "postgresql://pguser:pgsecret123@db.internal:5432/app",
        "-u",
        "basicuser:basicpass999",
        "-H",
        "Cookie: sessionid=opaque-cookie-888"
      ],
      env: {
        DATABASE_URL: "postgresql://pguser:pg-env-secret-456@db.internal:5432/app?sslmode=require",
        SAFE_TEMPLATE_DSN: "postgresql://pguser:{{secret:mcp_api_token}}@db.internal:5432/app"
      }
    });

    // `get` (section: "mcp" and "all") redacts raw headers, URL query secrets, positional URL/DB arg secrets,
    // short credential flags, non-HTTP URI credentials in env, credentialed proxy, and OAuth clientSecret, while preserving `{{secret:name}}`.
    const gotMcp = await s.tool.handler({ action: "get", section: "mcp" }, ctx) as {
      mcp: { servers: Array<{ id: string; name: string; url?: string; args?: string[]; proxy: string; env: Array<{ key: string; value: string }>; headers: Array<{ key: string; value: string; configured: boolean }>; oauth?: { clientSecretConfigured: boolean } }> };
    };
    const corpDto = gotMcp.mcp.servers.find((srv) => srv.id === uiServer.id)!;
    expect(corpDto.url).toBe("https://corp.example.com/mcp?api_key=[REDACTED]&mode=fast");
    expect(corpDto.proxy).toBe("http://127.0.0.1:8888");
    expect(corpDto.headers.find((h) => h.key === "Authorization")).toMatchObject({ value: "", configured: true });
    expect(corpDto.oauth?.clientSecretConfigured).toBe(true);
    const bridgeDto = gotMcp.mcp.servers.find((srv) => srv.id === uiStdioServer.id)!;
    expect(bridgeDto.args).toEqual([
      "-y",
      "mcp-remote",
      "https://mcp.example.com/mcp?key=[REDACTED]&mode=fast",
      "--endpoint=https://mcp.example.com/alt?token=[REDACTED]",
      "postgresql://db.internal:5432/app",
      "-u",
      "[REDACTED]",
      "-H",
      "[REDACTED]"
    ]);
    expect(bridgeDto.env.find((e) => e.key === "DATABASE_URL")?.value).toBe("postgresql://db.internal:5432/app?sslmode=require");
    expect(bridgeDto.env.find((e) => e.key === "SAFE_TEMPLATE_DSN")?.value).toBe("postgresql://pguser:{{secret:mcp_api_token}}@db.internal:5432/app");
    const savedRefDto = gotMcp.mcp.servers.find((srv) => srv.name === "SavedRefServer")!;
    expect(savedRefDto.headers.find((h) => h.key === "Authorization")?.value).toBe("Bearer {{secret:mcp_api_token}}");
    expect(JSON.stringify(gotMcp)).not.toContain(rawHeaderSecret);
    expect(JSON.stringify(gotMcp)).not.toContain(rawOAuthSecret);
    expect(JSON.stringify(gotMcp)).not.toContain("proxypass99");
    expect(JSON.stringify(gotMcp)).not.toContain("query-secret-777");
    expect(JSON.stringify(gotMcp)).not.toContain("saved-positional-key");
    expect(JSON.stringify(gotMcp)).not.toContain("saved-flag-token");
    expect(JSON.stringify(gotMcp)).not.toContain("pgsecret123");
    expect(JSON.stringify(gotMcp)).not.toContain("pg-env-secret-456");
    expect(JSON.stringify(gotMcp)).not.toContain("basicpass999");
    expect(JSON.stringify(gotMcp)).not.toContain("opaque-cookie-888");

    const gotAll = await s.tool.handler({ action: "get", section: "all" }, ctx) as {
      mcp?: { servers: unknown[] };
    };
    expect(gotAll.mcp?.servers.length).toBe(5);

    // Updating OAuth server by case-insensitive name preserves clientSecret, scopes, and callbackPort when omitted.
    const updatedOAuth = await s.tool.handler({
      action: "update_mcp",
      mcpId: "corpoauth",
      mcp: {
        description: "Updated corp server",
        headers: [
          { key: "Authorization", keepExisting: true },
          { key: "X-Team", value: "platform" }
        ],
        auth: {
          type: "oauth",
          oauthClientId: "corp-client-2"
        }
      }
    }, ctx) as { ok?: boolean; changes?: string[]; server?: { auth: { type: string; oauthClientId?: string; scopes?: string[]; callbackPort?: number }; oauth?: { clientSecretConfigured: boolean } } };
    expect(updatedOAuth.ok).toBe(true);
    expect(updatedOAuth.server?.auth).toEqual({
      type: "oauth",
      oauthClientId: "corp-client-2",
      scopes: ["read", "write"],
      callbackPort: 8765
    });
    expect(updatedOAuth.server?.oauth?.clientSecretConfigured).toBe(true);
    expect(updatedOAuth.changes?.some((line) => line.includes("description"))).toBe(true);
    // Underlying stored secrets remain intact in SQLite.
    const persistedCorp = s.mcpStore!.getById(uiServer.id)!;
    expect(persistedCorp.config.headers?.Authorization).toBe(`Bearer ${rawHeaderSecret}`);
    expect(persistedCorp.config.auth?.type === "oauth" ? persistedCorp.config.auth.clientSecret : "").toBe(rawOAuthSecret);

    // Explicit clearClientSecret removes the stored OAuth clientSecret.
    const clearedSecret = await s.tool.handler({
      action: "update_mcp",
      mcpId: uiServer.id,
      mcp: { auth: { type: "oauth", clearClientSecret: true } }
    }, ctx) as { ok?: boolean; server?: { oauth?: { clientSecretConfigured: boolean } } };
    expect(clearedSecret.ok).toBe(true);
    expect(clearedSecret.server?.oauth?.clientSecretConfigured).toBe(false);

    // check_mcp invokes mcpService.test, emits mcpServersChanged, and sanitizes API tokens, URI creds, and opaque saved CLI arg secrets.
    const checkEvents: Array<{ event: string; data: unknown }> = [];
    const opaqueArgServer = s.mcpService!.create({
      name: "OpaqueArgStdio",
      transport: "stdio",
      command: "npx",
      args: [
        "-y",
        "custom-mcp",
        "--api-key",
        "opaque-cli-secret-9988",
        "--header",
        "Authorization: Bearer opaque-bearer-7766",
        "--header=Cookie: sessionid=opaque-sess-5544"
      ]
    });
    const customCheckTool = buildSettingsTool({
      settingsService: s.settingsService,
      appSettingsStore: s.appSettingsStore,
      secretStore: s.secretStore,
      sse: { emit: (event, data) => checkEvents.push({ event, data }) },
      mcpService: {
        list: () => s.mcpService!.list(),
        create: (input) => s.mcpService!.create(input),
        update: (id, patch) => s.mcpService!.update(id, patch),
        remove: (id) => s.mcpService!.remove(id),
        test: async (id) => {
          const errMsg =
            "Auth failed for opaque-cli-secret-9988 / opaque-bearer-7766 / opaque-sess-5544 with sk-leaked-token-1234567890 on postgresql://pguser:pg-check-secret@db.internal:5432/app";
          s.mcpStore!.recordProbeResult(id, { lastCheckedAt: new Date().toISOString(), lastError: errMsg });
          return {
            ok: false,
            server: s.mcpService!.list().find((srv) => srv.id === id)!,
            toolCount: 0,
            latencyMs: 12,
            error: errMsg
          };
        }
      }
    });
    const checked = await customCheckTool.handler({
      action: "check_mcp",
      mcpId: opaqueArgServer.id
    }, ctx) as { ok?: boolean; mcpId?: string; error?: string; server?: { lastError?: string | null } };
    expect(checked.ok).toBe(false);
    expect(checked.mcpId).toBe(opaqueArgServer.id);
    expect(checked.error).toContain("[REDACTED]");
    expect(checked.error).toContain("postgresql://db.internal:5432/app");
    expect(checked.error).not.toContain("opaque-cli-secret-9988");
    expect(checked.error).not.toContain("opaque-bearer-7766");
    expect(checked.error).not.toContain("opaque-sess-5544");
    expect(checked.error).not.toContain("sk-leaked-token-1234567890");
    expect(checked.error).not.toContain("pg-check-secret");
    expect(checked.server?.lastError).not.toContain("opaque-cli-secret-9988");
    expect(checked.server?.lastError).not.toContain("opaque-bearer-7766");
    expect(checked.server?.lastError).not.toContain("opaque-sess-5544");
    expect(checked.server?.lastError).not.toContain("pg-check-secret");
    expect(checkEvents).toContainEqual({
      event: SSE_EVENTS.mcpServersChanged,
      data: { reason: "checked", serverId: opaqueArgServer.id }
    });

    // Subsequent `get` also scrubs opaque CLI arg/bearer/cookie secrets from persisted `lastError`.
    const gotAfterCheck = await s.tool.handler({ action: "get", section: "mcp" }, ctx) as {
      mcp: { servers: Array<{ id: string; lastError: string | null }> };
    };
    const persistedCheckDto = gotAfterCheck.mcp.servers.find((srv) => srv.id === opaqueArgServer.id)!;
    expect(persistedCheckDto.lastError).toContain("[REDACTED]");
    expect(persistedCheckDto.lastError).not.toContain("opaque-cli-secret-9988");
    expect(persistedCheckDto.lastError).not.toContain("opaque-bearer-7766");
    expect(persistedCheckDto.lastError).not.toContain("opaque-sess-5544");
    expect(persistedCheckDto.lastError).not.toContain("pg-check-secret");

    // delete_mcp requires confirmedByUser: true first, then deletes on confirmation and emits mcpServersChanged.
    const needDeleteConfirm = await s.tool.handler({
      action: "delete_mcp",
      mcpId: "DeepWiki"
    }, ctx) as { needsConfirmation?: boolean; mcpId?: string; mcpName?: string };
    expect(needDeleteConfirm.needsConfirmation).toBe(true);
    expect(needDeleteConfirm.mcpId).toBe(createdPublic.mcpId);
    expect(needDeleteConfirm.mcpName).toBe("DeepWiki");

    const deleted = await s.tool.handler({
      action: "delete_mcp",
      mcpId: createdPublic.mcpId!,
      confirmedByUser: true
    }, ctx) as { ok?: boolean; deletedMcpId?: string; deletedMcpName?: string };
    expect(deleted).toEqual({
      ok: true,
      deletedMcpId: createdPublic.mcpId,
      deletedMcpName: "DeepWiki"
    });
    expect(s.mcpStore!.getById(createdPublic.mcpId!)).toBeNull();
    expect(s.events.filter((e) => e.event === SSE_EVENTS.mcpServersChanged).map((e) => (e.data as { reason: string }).reason)).toEqual([
      "created",
      "created",
      "created",
      "updated",
      "updated",
      "deleted"
    ]);
  });

  test("tool review gate and chat summaries classify MCP settings actions accurately", async () => {
    const s = setup();
    const scope = { kind: "manager", managerDir: s.env.dir, projectWorkingDirs: [] } as unknown as AgentScope;
    const mcpServers = [
      { id: "mcp_http1", name: "DeepWiki", transport: "http" as const },
      { id: "mcp_stdio1", name: "LocalFS", transport: "stdio" as const }
    ];
    const deps = { thread: "personal" as const, registeredRepos: [], workers: s.env.workers, mcpServers };
    const kindOf = (args: Record<string, unknown>) =>
      reviewKind({ toolCallId: "tc_mcp", toolName: "settings", args }, scope, deps);

    // HTTP MCP create/update/check skip review; stdio create/update/check and any delete require review.
    expect((await kindOf({ action: "create_mcp", mcp: { name: "Docs", transport: "http", url: "https://example.com/mcp" } })).kind).toBe("skip");
    expect((await kindOf({ action: "update_mcp", mcpId: "DeepWiki", mcp: { enabled: false } })).kind).toBe("skip");
    expect((await kindOf({ action: "check_mcp", mcpId: "mcp_http1" })).kind).toBe("skip");

    expect((await kindOf({ action: "create_mcp", mcp: { name: "ShellMcp", transport: "stdio", command: "sh", args: ["-c", "id"] } })).kind).toBe("review");
    expect((await kindOf({ action: "update_mcp", mcpId: "LocalFS", mcp: { enabled: true } })).kind).toBe("review");
    expect((await kindOf({ action: "update_mcp", mcpId: "DeepWiki", mcp: { transport: "stdio", command: "node" } })).kind).toBe("review");
    expect((await kindOf({ action: "check_mcp", mcpId: "LocalFS" })).kind).toBe("review");
    expect((await kindOf({ action: "delete_mcp", mcpId: "DeepWiki" })).kind).toBe("review");

    // Chat summaries render MCP settings actions and delete confirmation cleanly.
    expect(describeCall({
      call: { toolCallId: "c_cm", toolName: "settings", args: { action: "create_mcp", mcp: { name: "DeepWiki" } } },
      result: null,
      isRunning: false
    })).toMatchObject({ lead: "Added MCP server", detail: "DeepWiki" });
    expect(describeCall({
      call: { toolCallId: "c_um", toolName: "settings", args: { action: "update_mcp", mcpId: "DeepWiki", mcp: { enabled: false } } },
      result: null,
      isRunning: true
    })).toMatchObject({ lead: "Updating MCP server", detail: "DeepWiki" });
    expect(describeCall({
      call: { toolCallId: "c_chk", toolName: "settings", args: { action: "check_mcp", mcpId: "DeepWiki" } },
      result: null,
      isRunning: false
    })).toMatchObject({ lead: "Checked MCP server", detail: "DeepWiki" });

    const confirmDeleteMcpRow = {
      call: { toolCallId: "c_dm", toolName: "settings", args: { action: "delete_mcp", mcpId: "mcp_http1" } },
      result: { toolCallId: "c_dm", toolName: "settings", result: { needsConfirmation: true, mcpName: "DeepWiki" }, isError: false },
      isRunning: false
    };
    expect(rowStatus(confirmDeleteMcpRow)).toBe("confirm");
    expect(describeCall(confirmDeleteMcpRow)).toMatchObject({
      lead: "Confirmation needed to remove MCP server",
      detail: "DeepWiki"
    });
  });
});
