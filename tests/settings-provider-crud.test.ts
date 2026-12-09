import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { loadConfig, type Config, type JsonObject } from "../src/server/config.js";
import { setStartOverrides } from "../src/server/config/start-overrides.js";
import type { JsonStore } from "../src/server/platform/storage/json-store.js";
import { MandateStore } from "../src/server/app/store.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { SettingsService, type SettingsChangeReason } from "../src/server/modules/settings/settings-service.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { mountActivityRoutes } from "../src/server/modules/activity/activity-routes.js";
import type { AuthStoreFile, CodexAuthStorage } from "../src/server/modules/codex/codex-auth-store.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { latestWarmNativeModelRefForThread } from "../src/server/runtime/agent-compression-planning.js";
import { CacheSealLedger } from "../src/server/modules/agent/cache-seal/seal-ledger.js";
import { SqliteSealLedgerStore } from "../src/server/modules/agent/cache-seal/seal-ledger-store.js";
import { reviewKind } from "../src/server/modules/tool-review/gate.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { buildApp } from "../src/server/app/http-app.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { AppDeps } from "../src/server/app/deps.js";
import { stub } from "./helpers/typed.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import type {
  ActivityFilterOptionsResponse,
  ActivitySummaryResponse,
  DeleteProviderResponseEnvelope,
  LlmCallDetailResponse,
  LlmCallsResponse,
  ProviderMutationResponseEnvelope,
  SettingsConfigResponseEnvelope
} from "../src/shared/api-contracts.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function memoryJsonStore<T>(initial: T): JsonStore<T> & { writeCount: number } {
  let value = initial;
  const store = {
    writeCount: 0,
    read: () => value,
    write: (next: T) => {
      value = next;
      store.writeCount++;
    }
  };
  return store;
}

function setupSqliteSettings(initialFile: JsonObject = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mandate-prv-crud-"));
  const store = new MandateStore(dir);
  const providerStore = new ProviderStore(store.db);
  const appSettingsStore = new AppSettingsStore(store.db);
  const configStore = memoryJsonStore<JsonObject>(initialFile);
  const authStore = memoryJsonStore<AuthStoreFile>({});
  const kiloClears: string[] = [];
  const sseEvents: Array<{ reason: SettingsChangeReason; providerId?: string }> = [];
  let reloadCount = 0;
  let renameFastPathCount = 0;

  const loadLive = (): Config => {
    const dbProvidersAuthoritative = appSettingsStore.isProvidersManaged() || providerStore.count() > 0;
    return loadConfig(dir, configStore, {
      dbOverlay: appSettingsStore.toFlatOverlay(
        dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined
      ),
      dbProvidersAuthoritative
    });
  };
  let liveConfig = loadLive();

  const service = new SettingsService({
    db: store.db,
    providerStore,
    appSettingsStore,
    configStore,
    codexAuthStore: authStore as CodexAuthStorage,
    reloadConfig: () => {
      reloadCount++;
      liveConfig = loadLive();
      return liveConfig;
    },
    onProviderRenamed: (providerId, nextName) => {
      renameFastPathCount++;
      const provider = liveConfig.models.providers[providerId];
      if (provider) provider.name = nextName;
      return liveConfig;
    },
    onSettingsChanged: (event) => sseEvents.push(event),
    onKiloModelApis: (connection, apis) => {
      if (apis.size === 0) kiloClears.push(connection);
    }
  });

  const app = new Hono();
  mountSettingsRoutes(app, {
    store,
    providerStore,
    appSettingsStore,
    config: liveConfig,
    reloadConfig: () => {
      reloadCount++;
      liveConfig = loadLive();
      return liveConfig;
    },
    onProviderRenamed: (providerId, nextName) => {
      renameFastPathCount++;
      const provider = liveConfig.models.providers[providerId];
      if (provider) provider.name = nextName;
      return liveConfig;
    },
    onSettingsChanged: (event) => sseEvents.push(event),
    onKiloModelApis: (connection, apis) => {
      if (apis.size === 0) kiloClears.push(connection);
    }
  });

  const cleanup = () => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    store,
    providerStore,
    appSettingsStore,
    configStore,
    authStore,
    service,
    app,
    getConfig: () => liveConfig,
    getReloadCount: () => reloadCount,
    getRenameFastPathCount: () => renameFastPathCount,
    sseEvents,
    kiloClears,
    cleanup
  };
}

describe("Provider CRUD API and SQLite SettingsService", () => {
  test("creates providers with immutable prv_ IDs in SQLite without writing secrets to config.json", () => {
    const env = setupSqliteSettings();
    try {
      const created = env.service.createProvider({
        name: "公司主代理",
        type: "openai-compatible",
        baseURL: "https://gw.example/v1",
        apiKey: "sk-secret-1",
        models: [{ id: "claude-opus-5-5", input: ["text", "image"], supportsReasoning: true }]
      });

      expect(created.id).toMatch(/^prv_/);
      expect(created.provider.name).toBe("公司主代理");
      expect(created.provider.apiKeyConfigured).toBe(true);
      expect(env.configStore.writeCount).toBe(0);
      expect(env.getReloadCount()).toBe(1);
      expect(env.sseEvents).toEqual([{ reason: "provider-created", providerId: created.id }]);

      // Duplicate name (case-folded Unicode) fails.
      expect(() => env.service.createProvider({
        name: "公司主代理",
        type: "openai",
        apiKey: "sk-2",
        models: []
      })).toThrow(/already exists/);
    } finally {
      env.cleanup();
    }
  });

  test("rename-only PATCH takes the fast path without full reload and updates live config in place", () => {
    const env = setupSqliteSettings();
    try {
      const created = env.service.createProvider({
        name: "Straße Proxy",
        type: "openai",
        apiKey: "sk-1",
        models: [{ id: "gpt-6.2-sol", input: ["text"] }]
      });
      const reloadsBefore = env.getReloadCount();

      const renamed = env.service.updateProvider(created.id, { name: "生产 Gateway" });
      expect(renamed.id).toBe(created.id);
      expect(renamed.provider.name).toBe("生产 Gateway");
      expect(env.getConfig().models.providers[created.id]?.name).toBe("生产 Gateway");
      expect(env.getRenameFastPathCount()).toBe(1);
      expect(env.getReloadCount()).toBe(reloadsBefore);
      expect(env.sseEvents.at(-1)).toEqual({ reason: "provider-renamed", providerId: created.id });

      // Full config update (changing models) takes the normal reload path.
      const updated = env.service.updateProvider(created.id, {
        name: "生产 Gateway v2",
        type: "openai",
        models: [
          { id: "gpt-6.2-sol", input: ["text"] },
          { id: "gpt-6.2-mini", input: ["text"] }
        ]
      });
      expect(updated.provider.name).toBe("生产 Gateway v2");
      expect(updated.provider.models.map((m) => m.id)).toEqual(["gpt-6.2-sol", "gpt-6.2-mini"]);
      expect(env.getReloadCount()).toBe(reloadsBefore + 1);
      expect(env.sseEvents.at(-1)).toEqual({ reason: "provider-updated", providerId: created.id });
    } finally {
      env.cleanup();
    }
  });

  test("DELETE blocks when referenced in routes/embedding/voice and cleans up all dependent tables & auth/kilo files once unused", () => {
    const env = setupSqliteSettings({
      models: {
        providers: {
          stale_legacy: { type: "openai", apiKey: "sk-stale", models: [{ id: "gpt-old" }] }
        }
      }
    });
    try {
      const codex = env.service.createProvider({
        name: "My ChatGPT",
        type: "codex",
        models: [{ id: "gpt-6.2-sol", input: ["text"] }]
      });
      const kilo = env.service.createProvider({
        name: "Kilo Gateway",
        type: "kilo",
        apiKey: "sk-kilo",
        models: [{ id: "anthropic/claude-opus-5-5", input: ["text"] }]
      });

      // Reference codex in default + explicit manager override.
      env.service.updateConfig({
        models: { default: { model: `${codex.id}/gpt-6.2-sol` } },
        agent: { managerModel: { model: `${codex.id}/gpt-6.2-sol`, reasoningEffort: "high" } }
      });

      expect(() => env.service.deleteProvider(codex.id)).toThrow(/Default model.*Manager/);

      // Move default & manager to kilo; codex is now unreferenced.
      env.service.updateConfig({
        models: { default: { model: `${kilo.id}/anthropic/claude-opus-5-5` } },
        agent: { managerModel: null }
      });

      // Seed dependent runtime tables and auth.json for codex.
      const agentStore = new AgentStore(env.store.db);
      const thread = agentStore.createManagerThread("Thread with override");
      agentStore.setThreadModelOverride(thread.id, `${codex.id}/gpt-6.2-sol`);
      const now = new Date().toISOString();
      env.store.db.prepare(
        "insert into agent_acp_sessions (thread_id, backend_key, acp_session_id, created_at, updated_at) values (?, ?, ?, ?, ?)"
      ).run(thread.id, `${codex.id}:hash123`, "acp_1", now, now);
      env.store.db.prepare(
        "insert into agent_cache_seal_state (connection, model, active_since, updated_at) values (?, ?, ?, ?)"
      ).run(codex.id, "gpt-6.2-sol", Date.now(), Date.now());
      env.store.db.prepare(
        "insert into agent_idle_compaction_clocks (thread_id, candidate_key, kept_at, lifetime_minutes, system_fingerprint, tools_fingerprint, updated_at) values (?, ?, ?, ?, ?, ?, ?)"
      ).run(thread.id, `${codex.id}\0gpt-6.2-sol`, Date.now(), 5, "fp", "tfp", Date.now());
      env.store.db.prepare(
        "insert into pricing_seen (key, value) values (?, ?), (?, ?)"
      ).run(
        `conn:${codex.id}`,
        "{}",
        `clear:${JSON.stringify({ name: codex.id, model: "gpt-6.2-sol" })}`,
        JSON.stringify({ cursor: 0, end: 10 })
      );
      env.authStore.write({
        registrations: { [codex.id]: { oauthClient: "cli_1" } },
        profiles: { [`${codex.id}:default`]: { oauthClient: "cli_1", subject: "sub_1", access: "a", refresh: "r", expiresAt: 1, scopes: [], updatedAt: "" } }
      });

      const deleted = env.service.deleteProvider(codex.id);
      expect(deleted.id).toBe(codex.id);
      expect(deleted.config.models.providers[codex.id]).toBeUndefined();

      // Dependent runtime tables & auth.json cleaned up atomically; pricing_seen stays intact for PricingPass.noticeChanges().
      expect(agentStore.threadModelOverride(thread.id)).toBeNull();
      expect(env.store.db.prepare("select count(*) as n from agent_acp_sessions").get()).toEqual({ n: 0 });
      expect(env.store.db.prepare("select count(*) as n from agent_cache_seal_state").get()).toEqual({ n: 0 });
      expect(env.store.db.prepare("select count(*) as n from agent_idle_compaction_clocks").get()).toEqual({ n: 0 });
      expect(env.store.db.prepare("select count(*) as n from pricing_seen").get()).toEqual({ n: 2 });
      expect(env.authStore.read().registrations?.[codex.id]).toBeUndefined();
      expect(env.authStore.read().profiles?.[`${codex.id}:default`]).toBeUndefined();

      // Clear default and delete remaining kilo + legacy imported provider -> stale config.json never resurrects.
      env.service.updateConfig({ models: { default: { model: "" } } });
      env.service.deleteProvider(kilo.id);
      expect(env.kiloClears).toEqual([kilo.id]);
      env.service.deleteProvider("stale_legacy");
      expect(env.getConfig().models.providers).toEqual({});
    } finally {
      env.cleanup();
    }
  });

  test("HTTP provider routes return 201, 200, 404, and 409 with references", async () => {
    const env = setupSqliteSettings();
    try {
      const createRes = await env.app.request("/api/settings/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "OpenAI Main",
          type: "openai",
          apiKey: "sk-http",
          models: [{ id: "gpt-6.2-sol", input: ["text"] }]
        })
      });
      expect(createRes.status).toBe(201);
      const created = await createRes.json() as ProviderMutationResponseEnvelope;
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // Duplicate name -> 409
      const dupRes = await env.app.request("/api/settings/providers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "openai main", type: "openai", apiKey: "sk-2", models: [] })
      });
      expect(dupRes.status).toBe(409);

      // Rename -> 200
      const renameRes = await env.app.request(`/api/settings/providers/${encodeURIComponent(created.id)}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "OpenAI Renamed" })
      });
      expect(renameRes.status).toBe(200);
      const renamed = await renameRes.json() as ProviderMutationResponseEnvelope;
      expect(renamed.ok && renamed.provider.name).toBe("OpenAI Renamed");

      // Missing provider -> 404
      const missingRes = await env.app.request("/api/settings/providers/prv_missing", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Nope" })
      });
      expect(missingRes.status).toBe(404);

      // Reference in default -> DELETE returns 409 with references
      await env.app.request("/api/settings/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ models: { default: { model: `${created.id}/gpt-6.2-sol` } } })
      });
      const blockedRes = await env.app.request(`/api/settings/providers/${encodeURIComponent(created.id)}`, {
        method: "DELETE"
      });
      expect(blockedRes.status).toBe(409);
      const blocked = await blockedRes.json() as DeleteProviderResponseEnvelope;
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.references).toEqual(["Default model"]);
      }

      // Verify GET /api/settings/config reads agent.modelOverrides from SQLite app_settings.
      const cfgRes = await env.app.request("/api/settings/config");
      const cfgBody = await cfgRes.json() as SettingsConfigResponseEnvelope;
      expect(cfgBody.ok).toBe(true);
      if (cfgBody.ok) {
        expect(cfgBody.models.providers[created.id]?.name).toBe("OpenAI Renamed");
        expect(cfgBody.agent.modelOverrides.manager).toBe(false);
      }
    } finally {
      env.cleanup();
    }
  });

  test("ThreadModels and Activity reflect provider display names live on rename and fall back to snapshot after delete", async () => {
    const env = setupSqliteSettings();
    try {
      const created = env.service.createProvider({
        name: "初始代理",
        type: "openai-compatible",
        baseURL: "https://gw.example/v1",
        apiKey: "sk-1",
        models: [{ id: "claude-opus-5-5", input: ["text"] }]
      });
      env.service.updateConfig({
        models: { default: { model: `${created.id}/claude-opus-5-5` } }
      });

      // ThreadModels shows stable providerId and user-facing providerName.
      const agentStore = new AgentStore(env.store.db);
      const thread = agentStore.createManagerThread("Rename test");
      const router = createAgentModelRouter({
        config: env.getConfig,
        providers: () => createAgentRuntimeProviders(env.getConfig()),
        recorders: () => createAgentRuntimeLlmRecorders({ config: env.getConfig(), store: env.store }),
        store: env.store,
        ...threadRouteSources({ agentStore, backgroundTasks: new BackgroundTaskStore(env.store.db) })
      });
      const threadModels = createThreadModels({
        config: env.getConfig,
        agentStore,
        router
      });

      expect(threadModels.state(thread.id)?.default).toMatchObject({
        ref: `${created.id}/claude-opus-5-5`,
        providerId: created.id,
        providerName: "初始代理",
        model: "claude-opus-5-5"
      });

      // Record an LLM call with the initial display name snapshot.
      const recorder = new AgentLlmCallRecorder({
        store: env.store,
        provider: "openai-compatible",
        providerId: created.id,
        providerName: created.id,
        providerDisplayName: () => env.getConfig().models.providers[created.id]?.name ?? created.id,
        model: "claude-opus-5-5",
        baseURL: "https://gw.example/v1",
        apiMode: "streamText"
      });
      const callId = recorder.startCall({ purpose: "agent_step", scopeType: "agent_thread", scopeId: thread.id })!;
      recorder.finishCall(callId, { status: "succeeded", latencyMs: 100, usage: { inputTokens: 10, outputTokens: 5 } });

      // Rename the provider -> ThreadModels and Activity immediately show the new display name!
      env.service.updateProvider(created.id, { name: "改名后的代理" });
      expect(threadModels.state(thread.id)?.default.providerName).toBe("改名后的代理");

      const activityApp = new Hono();
      mountActivityRoutes(activityApp, {
        store: env.store,
        config: {
          get models() {
            return env.getConfig().models;
          }
        }
      });

      const callsWhileActive = await (await activityApp.request(`/api/activity/calls?provider=${encodeURIComponent(created.id)}`)).json() as LlmCallsResponse;
      expect(callsWhileActive.calls).toHaveLength(1);
      expect(callsWhileActive.calls[0]).toMatchObject({
        id: callId,
        providerId: created.id,
        providerName: "改名后的代理"
      });

      const summaryWhileActive = await (await activityApp.request("/api/activity/summary?days=7&group=model")).json() as ActivitySummaryResponse;
      expect(summaryWhileActive.models?.[0]).toMatchObject({
        provider: created.id,
        providerName: "改名后的代理",
        model: "claude-opus-5-5"
      });
      expect(summaryWhileActive.groups[0]).toMatchObject({
        provider: created.id,
        providerName: "改名后的代理",
        label: "改名后的代理 / claude-opus-5-5"
      });

      const filterOptionsWhileActive = await (await activityApp.request("/api/activity/filter-options")).json() as ActivityFilterOptionsResponse;
      expect(filterOptionsWhileActive.models[0]).toMatchObject({
        provider: created.id,
        providerName: "改名后的代理",
        model: "claude-opus-5-5"
      });

      // Now delete the provider (after clearing default) -> Activity falls back to stored snapshot ("初始代理") instead of raw prv_ ID!
      env.service.updateConfig({ models: { default: { model: "" } } });
      env.service.deleteProvider(created.id);

      const detailAfterDelete = await (await activityApp.request(`/api/activity/calls/${encodeURIComponent(callId)}`)).json() as LlmCallDetailResponse;
      expect("call" in detailAfterDelete).toBe(true);
      if ("call" in detailAfterDelete) {
        expect(detailAfterDelete.call).toMatchObject({
          id: callId,
          providerId: created.id,
          providerName: "初始代理"
        });
      }

      const summaryAfterDelete = await (await activityApp.request("/api/activity/summary?days=7&group=model")).json() as ActivitySummaryResponse;
      expect(summaryAfterDelete.models?.[0]).toMatchObject({
        provider: created.id,
        providerName: "初始代理"
      });
    } finally {
      env.cleanup();
    }
  });

  test("preserves individual historical snapshots per call after rename and delete", async () => {
    const env = setupSqliteSettings();
    try {
      // Also covers a legacy provider whose initial display name equals its ID ("work").
      const created = env.providerStore.create({
        id: "work",
        name: "work",
        type: "openai-compatible",
        config: {
          baseURL: "https://gw.example/v1",
          apiKey: "sk-1",
          models: [{ id: "claude-opus-5-5", input: ["text"] }]
        }
      });
      const agentStore = new AgentStore(env.store.db);
      const thread = agentStore.createManagerThread("Snapshots");
      const recorder = new AgentLlmCallRecorder({
        store: env.store,
        provider: "openai-compatible",
        providerId: created.id,
        providerName: created.id,
        providerDisplayName: () => env.providerStore.getById(created.id)?.name ?? created.id,
        model: "claude-opus-5-5",
        baseURL: "https://gw.example/v1",
        apiMode: "streamText"
      });
      const call1 = recorder.startCall({ purpose: "agent_step", scopeType: "agent_thread", scopeId: thread.id })!;
      recorder.finishCall(call1, { status: "succeeded", latencyMs: 50 });

      env.service.updateProvider(created.id, { name: "Renamed Work" });
      const call2 = recorder.startCall({ purpose: "agent_step", scopeType: "agent_thread", scopeId: thread.id })!;
      recorder.finishCall(call2, { status: "succeeded", latencyMs: 60 });

      env.service.deleteProvider(created.id);

      const activityApp = new Hono();
      mountActivityRoutes(activityApp, {
        store: env.store,
        config: {
          get models() {
            return env.getConfig().models;
          }
        }
      });
      const list = await (await activityApp.request(`/api/activity/calls?provider=${encodeURIComponent(created.id)}`)).json() as LlmCallsResponse;
      const byId = new Map(list.calls.map((c) => [c.id, c.providerName]));
      expect(byId.get(call1)).toBe("work");
      expect(byId.get(call2)).toBe("Renamed Work");

      // Deleted legacy IDs matching Object.prototype keys ("constructor") must not resolve to inherited function names.
      const protoCall = env.store.startLlmCall({
        purpose: "agent_step",
        provider: "openai",
        providerId: "constructor",
        providerName: "Legacy Builder",
        model: "gpt-6.2-sol"
      });
      env.store.finishLlmCall(protoCall.id, { status: "succeeded", latencyMs: 10 });
      const protoList = await (await activityApp.request("/api/activity/calls?provider=constructor")).json() as LlmCallsResponse;
      expect(protoList.calls[0]?.providerName).toBe("Legacy Builder");
    } finally {
      env.cleanup();
    }
  });

  test("imports legacy config.json providers with case-colliding or >60-char keys cleanly", () => {
    const longKey = "p".repeat(70);
    const env = setupSqliteSettings({
      models: {
        providers: {
          Work: { type: "openai", apiKey: "k1", models: [] },
          work: { type: "openai", apiKey: "k2", models: [] },
          [longKey]: { type: "openai", apiKey: "k3", models: [] }
        }
      }
    });
    try {
      const created = env.service.createProvider({
        name: "Brand New",
        type: "openai",
        apiKey: "k4",
        models: []
      });
      const ids = env.providerStore.list().map((p) => p.id);
      expect(ids).toEqual(["Work", "work", longKey, created.id]);
      expect(env.providerStore.getById("Work")?.name).toBe("Work");
      expect(env.providerStore.getById("work")?.name).toBe("work (2)");
      expect(env.providerStore.getById(longKey)?.name.length).toBe(60);
    } finally {
      env.cleanup();
    }
  });

  test("listAcpQuotas prefers exact providerId match when another provider's display name collides", async () => {
    const env = setupSqliteSettings();
    try {
      const first = env.providerStore.create({
        id: "prv_first",
        name: "prv_second",
        type: "acp",
        config: {
          baseURL: "",
          apiKey: "",
          models: [],
          acp: { preset: "agy", command: "agy", args: [], appDataDir: "a" }
        }
      });
      const second = env.providerStore.create({
        id: "prv_second",
        name: "Real Second",
        type: "acp",
        config: {
          baseURL: "",
          apiKey: "",
          models: [],
          acp: { preset: "agy", command: "agy", args: [], appDataDir: "b" }
        }
      });
      const quotaService = new SettingsService({
        db: env.store.db,
        providerStore: env.providerStore,
        appSettingsStore: env.appSettingsStore,
        configStore: env.configStore,
        fetchAgyQuota: async (acp) => ({
          groupName: acp.appDataDir ?? "",
          buckets: []
        })
      });
      const res = await quotaService.listAcpQuotas({ providerName: second.id });
      expect(res.providers).toHaveLength(1);
      expect(res.providers[0]).toMatchObject({
        providerId: second.id,
        providerName: "Real Second",
        status: "ok",
        groupName: "b"
      });
      expect(first.id).not.toBe(second.id);
    } finally {
      env.cleanup();
    }
  });

  test("deletion cleanup is case-sensitive on provider IDs and leaves sibling IDs intact", () => {
    const env = setupSqliteSettings();
    try {
      const upper = env.providerStore.create({
        id: "Work",
        name: "Work Upper",
        type: "openai",
        config: { baseURL: "", apiKey: "k1", models: [{ id: "gpt-6.2-sol", input: ["text"] }] }
      });
      const lower = env.providerStore.create({
        id: "work",
        name: "Work Lower",
        type: "openai",
        config: { baseURL: "", apiKey: "k2", models: [{ id: "gpt-6.2-sol", input: ["text"] }] }
      });
      const agentStore = new AgentStore(env.store.db);
      const tUpper = agentStore.createManagerThread("Upper");
      const tLower = agentStore.createManagerThread("Lower");
      agentStore.setThreadModelOverride(tUpper.id, `${upper.id}/gpt-6.2-sol`);
      agentStore.setThreadModelOverride(tLower.id, `${lower.id}/gpt-6.2-sol`);
      const now = new Date().toISOString();
      env.store.db.prepare(
        "insert into agent_acp_sessions (thread_id, backend_key, acp_session_id, created_at, updated_at) values (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)"
      ).run(tUpper.id, "Work:h1", "s1", now, now, tLower.id, "work:h2", "s2", now, now);
      env.store.db.prepare(
        "insert into agent_idle_compaction_clocks (thread_id, candidate_key, kept_at, lifetime_minutes, system_fingerprint, tools_fingerprint, updated_at) values (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)"
      ).run(tUpper.id, "Work\0gpt-6.2-sol", 1, 5, "a", "b", 1, tLower.id, "work\0gpt-6.2-sol", 1, 5, "a", "b", 1);

      env.service.deleteProvider("Work");

      expect(agentStore.threadModelOverride(tUpper.id)).toBeNull();
      expect(agentStore.threadModelOverride(tLower.id)).toBe("work/gpt-6.2-sol");
      expect(env.store.db.prepare("select thread_id from agent_acp_sessions").all()).toEqual([{ thread_id: tLower.id }]);
      expect(env.store.db.prepare("select thread_id from agent_idle_compaction_clocks").all()).toEqual([{ thread_id: tLower.id }]);
    } finally {
      env.cleanup();
    }
  });

  test("rejected mixed server + provider settings update leaves config.json untouched", () => {
    const env = setupSqliteSettings({ server: { host: "127.0.0.1", port: 4175 } });
    try {
      expect(() => env.service.updateConfig({
        server: { port: 4999 },
        models: {
          providers: {
            prv_a: { name: "Shared Name", type: "openai", apiKey: "k1", models: [] },
            prv_b: { name: "shared name", type: "openai", apiKey: "k2", models: [] }
          }
        }
      })).toThrow(/already exists/);

      expect(env.configStore.writeCount).toBe(0);
      expect(env.providerStore.count()).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("listActivityFilterOptions uses the coalesced expression index without a temp B-tree", () => {
    const env = setupSqliteSettings();
    try {
      const plan = env.store.db.prepare(`
        explain query plan
        select coalesce(provider_id, provider_name) provider, model, max(created_at) last
        from llm_calls
        group by 1, 2
      `).all() as Array<{ detail: string }>;
      const details = plan.map((row) => row.detail).join(" | ");
      expect(details).toContain("COVERING INDEX idx_llm_calls_provider_key_models");
      expect(details).not.toContain("TEMP B-TREE");

      // Deleted-provider latest-snapshot lookup uses the (provider_id, created_at desc) partial index.
      const snapshotPlan = env.store.db.prepare(`
        explain query plan
        select provider_name from llm_calls
        where provider_id = ? and provider_name is not null and provider_name <> ''
        order by created_at desc
        limit 1
      `).all("prv_deleted") as Array<{ detail: string }>;
      const snapshotDetails = snapshotPlan.map((row) => row.detail).join(" | ");
      expect(snapshotDetails).toContain("idx_llm_calls_provider_created");
      expect(snapshotDetails).not.toContain("TEMP B-TREE");
    } finally {
      env.cleanup();
    }
  });

  test("preserves deconflicted legacy names during updateConfig and resolves warm native ref by provider_id", () => {
    const env = setupSqliteSettings({
      models: {
        providers: {
          a: { type: "openai", name: "Shared", apiKey: "k1", models: [] },
          b: { type: "openai", name: "shared", apiKey: "k2", models: [] }
        }
      }
    });
    try {
      // Saving through /api/settings/config without explicit `name` preserves deconflicted SQLite names.
      const saved = env.service.updateConfig({
        models: {
          providers: {
            a: { type: "openai", models: [{ id: "gpt-6.2-sol", input: ["text"] }] },
            b: { type: "openai", models: [] }
          }
        }
      });
      expect(saved.models.providers.a?.name).toBe("Shared");
      expect(saved.models.providers.b?.name).toBe("shared (2)");

      // latestWarmNativeModelRefForThread returns stable provider_id/model, not display name.
      const agentStore = new AgentStore(env.store.db);
      const thread = agentStore.createManagerThread("Warm ref");
      const recorder = new AgentLlmCallRecorder({
        store: env.store,
        provider: "openai",
        providerId: "prv_warm123",
        providerName: "prv_warm123",
        providerDisplayName: "Main Gateway",
        model: "gpt-6.2-sol",
        baseURL: "https://api.openai.com/v1",
        apiMode: "streamText"
      });
      const callId = recorder.startCall({ purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: thread.id })!;
      recorder.finishCall(callId, { status: "succeeded", latencyMs: 10 });
      expect(latestWarmNativeModelRefForThread(env.store, thread.id, [], [])).toBe("prv_warm123/gpt-6.2-sol");

      // CacheSealLedger.pruneConnections clears both in-memory and persisted pauses for removed providers.
      const ledgerStore = new SqliteSealLedgerStore(env.store.db);
      ledgerStore.save({
        connection: "prv_gone",
        model: "claude-opus-5-5",
        failures: 1,
        activeSince: 1_000,
        errorStreak: 0,
        pause: { failure: "output", nextTryAt: 99_999, outputTokens: 120 },
        renewalToShow: false
      }, 10_000);
      const ledger = new CacheSealLedger(() => 10_000, ledgerStore);
      expect(ledger.pauses()).toHaveLength(1);
      ledger.pruneConnections(new Set(["prv_kept"]));
      expect(ledger.pauses()).toHaveLength(0);
      expect(ledgerStore.loadAll()).toHaveLength(0);
    } finally {
      env.cleanup();
    }
  });

  test("rejected deleteProvider or updateProvider rolls back legacy config.json import", () => {
    const env = setupSqliteSettings({
      models: {
        default: { model: "legacy/gpt-6.2-sol" },
        providers: {
          legacy: { type: "openai", apiKey: "sk-1", models: [{ id: "gpt-6.2-sol", input: ["text"] }] }
        }
      }
    });
    try {
      expect(env.appSettingsStore.isProvidersManaged()).toBe(false);
      expect(() => env.service.deleteProvider("legacy")).toThrow(/Default model/);
      expect(env.appSettingsStore.isProvidersManaged()).toBe(false);
      expect(env.providerStore.count()).toBe(0);

      expect(() => env.service.updateProvider("legacy", { name: "bad\nname" })).toThrow(/1-60 characters/);
      expect(env.appSettingsStore.isProvidersManaged()).toBe(false);
      expect(env.providerStore.count()).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  test("blocks deletion when bare memory.embedding.model resolves to the provider and relabels coalesced quota fetches after rename", async () => {
    const env = setupSqliteSettings();
    try {
      const embedProvider = env.service.createProvider({
        name: "Embedding Host",
        type: "openai",
        apiKey: "sk-embed",
        models: []
      });
      env.service.updateConfig({
        memory: { embedding: { model: "text-embedding-3-small" } }
      });
      expect(() => env.service.deleteProvider(embedProvider.id)).toThrow(/Memory embedding model/);

      // Coalesced inflight ACP quota fetch adopts the new display name if renamed mid-flight.
      const agy = env.providerStore.create({
        name: "Before Rename",
        type: "acp",
        config: {
          baseURL: "",
          apiKey: "",
          models: [],
          acp: { preset: "agy", command: "agy", args: [], appDataDir: "c" }
        }
      });
      let resolveFetch!: (value: { groupName: string; buckets: [] }) => void;
      const quotaService = new SettingsService({
        db: env.store.db,
        providerStore: env.providerStore,
        appSettingsStore: env.appSettingsStore,
        configStore: env.configStore,
        fetchAgyQuota: () => new Promise((resolve) => { resolveFetch = resolve; })
      });
      const first = quotaService.listAcpQuotas({ providerName: agy.id });
      env.providerStore.rename(agy.id, "After Rename");
      const second = quotaService.listAcpQuotas({ providerName: agy.id });
      resolveFetch({ groupName: "Gemini", buckets: [] });
      const [, secondResult] = await Promise.all([first, second]);
      expect(secondResult.providers[0]?.providerName).toBe("After Rename");
    } finally {
      env.cleanup();
    }
  });

  test("tool-call review gate treats mandate.db and its WAL/SHM/journal sidecars as secret files", async () => {
    const env = setupSqliteSettings();
    try {
      const workers = new WorkersStore(env.store.db);
      const deps = { thread: "worker" as const, registeredRepos: [], workers, dataDir: env.dir };
      const scope = { kind: "worker" as const, worker: { workingDir: env.dir }, project: { workingDir: env.dir } };
      for (const file of ["mandate.db", "mandate.db-wal", "mandate.db-shm", "mandate.db-journal"]) {
        const verdict = await reviewKind(
          { toolCallId: "tc_1", toolName: "bash", args: { command: `grep -a apiKey ${join(env.dir, file)}`, cwd: env.dir } },
          scope,
          deps
        );
        expect(verdict).toEqual({ kind: "review", fastPath: "secret-path" });
      }
    } finally {
      env.cleanup();
    }
  });

  test("CORS preflight authorizes PATCH on /api/settings/providers/:providerId for allowed desktop origins", async () => {
    const env = setupSqliteSettings();
    try {
      const { app } = buildApp(stub<AppDeps>({
        config: env.getConfig(),
        agentStore: new AgentStore(env.store.db),
        store: env.store,
        scopes: stub<AppDeps["scopes"]>({ manager: stub<AppDeps["scopes"]["manager"]>({}) }),
        sse: new AgentSseEmitter(),
        getSnapshot: () => null,
        getProjectsState: async () => [],
        heartbeatMs: 60_000
      }));
      const res = await app.request("http://127.0.0.1:4175/api/settings/providers/prv_example", {
        method: "OPTIONS",
        headers: {
          Origin: "tauri://localhost",
          "Access-Control-Request-Method": "PATCH",
          "Access-Control-Request-Headers": "Content-Type"
        }
      });
      expect(res.status).toBe(204);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("tauri://localhost");
      expect(res.headers.get("Access-Control-Allow-Methods")?.split(",")).toContain("PATCH");
    } finally {
      env.cleanup();
    }
  });

  test("persists logging, schedules, and skills settings in SQLite without writing to config.json", () => {
    const env = setupSqliteSettings();
    try {
      const updated = env.service.updateConfig({
        logging: { level: "debug", streamTrace: false },
        schedules: { enabled: false },
        skills: { extraDirs: ["  ~/team-skills ", "/srv/shared-skills", "~/team-skills"] }
      });
      expect(updated.restartRequired).toBe(false);
      expect(updated.logging).toEqual({ level: "debug", streamTrace: false });
      expect(updated.schedules).toEqual({ enabled: false });
      expect(updated.skills).toEqual({ extraDirs: ["~/team-skills", "/srv/shared-skills"] });
      expect(env.configStore.read()).toEqual({});

      expect(env.appSettingsStore.getSection("logging")).toEqual({ level: "debug", streamTrace: false });
      expect(env.appSettingsStore.getSection("schedules")).toEqual({ enabled: false });
      expect(env.appSettingsStore.getSection("skills")).toEqual({ extraDirs: ["~/team-skills", "/srv/shared-skills"] });

      // Reloaded runtime config picks up SQLite sections cleanly.
      const reloaded = env.getConfig();
      expect(reloaded.logging.level).toBe("debug");
      expect(reloaded.logging.streamTrace).toBe(false);
      expect(reloaded.schedules.enabled).toBe(false);
      expect(reloaded.skills.extraDirs).toEqual(["~/team-skills", "/srv/shared-skills"]);

      // Invalid values are rejected cleanly.
      expect(() => env.service.updateConfig({ logging: { level: "verbose" } })).toThrow(/logging\.level/);
      expect(() => env.service.updateConfig({ schedules: { enabled: "no" } })).toThrow(/schedules\.enabled/);
      expect(() => env.service.updateConfig({ skills: { extraDirs: ["   "] } })).toThrow(/skills\.extraDirs/);
    } finally {
      env.cleanup();
    }
  });

  test("exposes persisted logging.level instead of CLI --log-level override in settings payload", () => {
    const env = setupSqliteSettings();
    try {
      // Case 1: no logging section saved yet — CLI --log-level must not leak into Settings default ("info").
      setStartOverrides({ logLevel: "debug" });
      try {
        const unsetPayload = env.service.getConfigPayload(false);
        expect(unsetPayload.logging).toEqual({ level: "info", streamTrace: true });
        const afterUnsetToggle = env.service.updateConfig({
          logging: { level: unsetPayload.logging!.level, streamTrace: false }
        });
        expect(afterUnsetToggle.logging).toEqual({ level: "info", streamTrace: false });
        expect(env.appSettingsStore.getSection("logging")).toEqual({ level: "info", streamTrace: false });
        expect(env.getConfig().logging.level).toBe("debug");
      } finally {
        setStartOverrides({});
      }

      // Case 2: explicit saved level ("warn") is preserved under CLI --log-level=debug.
      env.service.updateConfig({ logging: { level: "warn", streamTrace: true } });
      setStartOverrides({ logLevel: "debug" });
      try {
        const payload = env.service.getConfigPayload(false);
        expect(payload.logging).toEqual({ level: "warn", streamTrace: true });

        const afterToggle = env.service.updateConfig({
          logging: { level: payload.logging!.level, streamTrace: false }
        });
        expect(afterToggle.logging).toEqual({ level: "warn", streamTrace: false });
        expect(env.appSettingsStore.getSection("logging")).toEqual({ level: "warn", streamTrace: false });
        expect(env.getConfig().logging.level).toBe("debug");
      } finally {
        setStartOverrides({});
      }
    } finally {
      env.cleanup();
    }
  });

  test("creating or updating a ready provider in Settings populates the initial route when none is set", () => {
    const env = setupSqliteSettings();
    try {
      // Keyless provider or decision-only model does not set default.
      const keyless = env.service.createProvider({
        name: "Keyless",
        type: "openai-compatible",
        baseURL: "https://gw.example/v1",
        models: [{ id: "gpt-4.1-mini", input: ["text"] }]
      });
      expect(env.getConfig().models.default.model).toBe("");

      // Adding an API key + chat model later via PATCH populates models.default.model (skipping decision-only models).
      env.service.updateProvider(keyless.id, {
        type: "openai-compatible",
        baseURL: "https://gw.example/v1",
        apiKey: "sk-ready",
        models: [
          { id: "judge-only", input: ["text"], kind: "decision" },
          { id: "gpt-4.1-mini", input: ["text"] }
        ]
      });
      expect(env.getConfig().models.default.model).toBe(`${keyless.id}/gpt-4.1-mini`);

      // Creating a second ready provider never overwrites an existing default model.
      env.service.createProvider({
        name: "Second",
        type: "anthropic",
        apiKey: "sk-second",
        models: [{ id: "claude-sonnet-4-6", input: ["text"] }]
      });
      expect(env.getConfig().models.default.model).toBe(`${keyless.id}/gpt-4.1-mini`);
    } finally {
      env.cleanup();
    }

    // ACP provider on a fresh setup populates models.default.model directly so every ACP-capable route inherits it.
    const acpEnv = setupSqliteSettings();
    try {
      const acp = acpEnv.service.createProvider({
        name: "Antigravity CLI",
        type: "acp",
        acp: { preset: "agy", command: "agy", args: ["acp"] },
        models: [{ id: "gemini-3-pro", input: ["text", "image"] }]
      });
      expect(acpEnv.getConfig().models.default.model).toBe(`${acp.id}/gemini-3-pro`);
      expect(acpEnv.getConfig().agent.personalModel.model).toBe(`${acp.id}/gemini-3-pro`);
      expect(acpEnv.getConfig().agent.managerModel.model).toBe(`${acp.id}/gemini-3-pro`);
      expect(acpEnv.getConfig().agent.workerModel.model).toBe(`${acp.id}/gemini-3-pro`);
      const payload = acpEnv.service.getConfigPayload(false);
      expect(payload.agent.modelOverrides.personal).toBe(false);
      expect(payload.agent.modelOverrides.manager).toBe(false);
      expect(payload.agent.modelOverrides.worker).toBe(false);
      expect(payload.agent.modelOverrides.voiceAssistant).toBe(false);
      expect(payload.agent.voiceAssistantModel.model).toBe("");
    } finally {
      acpEnv.cleanup();
    }
  });
});
