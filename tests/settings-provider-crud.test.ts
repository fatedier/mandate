import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { loadConfig, type Config, type JsonObject } from "../src/server/config.js";
import type { JsonStore } from "../src/server/platform/storage/json-store.js";
import { MandateStore } from "../src/server/app/store.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { SettingsService, type SettingsChangeReason } from "../src/server/modules/settings/settings-service.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { AuthStoreFile, CodexAuthStorage } from "../src/server/modules/codex/codex-auth-store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { latestWarmNativeModelRefForThread } from "../src/server/runtime/agent-compression-planning.js";
import { CacheSealLedger } from "../src/server/modules/agent/cache-seal/seal-ledger.js";
import { SqliteSealLedgerStore } from "../src/server/modules/agent/cache-seal/seal-ledger-store.js";
import { reviewKind } from "../src/server/modules/tool-review/gate.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { resolveEmbeddingModel } from "../src/server/modules/memory/embedding-provider.js";
import { chatModelChoices, listedChatModelRef } from "../src/server/config/model-resolution.js";
import { listedModelRefs } from "../src/server/modules/web/kinds/model-search.js";
import type {
  DeleteProviderResponseEnvelope, ProviderMutationResponseEnvelope, SettingsConfigResponseEnvelope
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
  let reorderFastPathCount = 0;

  const loadLive = (): Config => {
    const dbProvidersAuthoritative = appSettingsStore.isProvidersManaged() || providerStore.count() > 0;
    return loadConfig(dir, configStore, {
      dbOverlay: appSettingsStore.toFlatOverlay(
        dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined,
        dbProvidersAuthoritative ? providerStore.orderedIds() : undefined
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
    onProvidersReordered: (ids, pinnedEmbeddingModel) => {
      reorderFastPathCount++;
      const nextProviders: typeof liveConfig.models.providers = {};
      const nextOrder: string[] = [];
      for (const id of ids) {
        if (Object.hasOwn(liveConfig.models.providers, id)) {
          nextProviders[id] = liveConfig.models.providers[id]!;
          nextOrder.push(id);
        }
      }
      liveConfig.models.providers = nextProviders;
      liveConfig.models.providerOrder = nextOrder;
      if (pinnedEmbeddingModel) liveConfig.memory.embedding.model = pinnedEmbeddingModel;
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
    onProvidersReordered: (ids, pinnedEmbeddingModel) => {
      reorderFastPathCount++;
      const nextProviders: typeof liveConfig.models.providers = {};
      const nextOrder: string[] = [];
      for (const id of ids) {
        if (Object.hasOwn(liveConfig.models.providers, id)) {
          nextProviders[id] = liveConfig.models.providers[id]!;
          nextOrder.push(id);
        }
      }
      liveConfig.models.providers = nextProviders;
      liveConfig.models.providerOrder = nextOrder;
      if (pinnedEmbeddingModel) liveConfig.memory.embedding.model = pinnedEmbeddingModel;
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
    getReorderFastPathCount: () => reorderFastPathCount,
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
        type: "custom",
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

  test("PUT order sets the providers' order in the config and model menus, and refuses a list that is not every provider once", async () => {
    const env = setupSqliteSettings();
    try {
      const make = (name: string) => env.service.createProvider({
        name, type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test", models: [{ id: "m-1", input: ["text"] }]
      }).id;
      const a = make("Alpha");
      const b = make("Beta");
      const c = make("Gamma");
      const reloadsBefore = env.getReloadCount();
      const put = (ids: unknown) => env.app.request("/api/settings/providers/order", {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids })
      });

      const res = await put([c, a, b]);
      expect(res.status).toBe(200);
      const body = await res.json() as { ok: true; config: { models: { providers: Record<string, { name: string }> } } };
      expect(Object.values(body.config.models.providers).map((p) => p.name)).toEqual(["Gamma", "Alpha", "Beta"]);
      expect(Object.keys(env.getConfig().models.providers)).toEqual([c, a, b]);
      expect(env.providerStore.list().map((row) => row.id)).toEqual([c, a, b]);
      expect(env.getReloadCount()).toBe(reloadsBefore);
      expect(env.getReorderFastPathCount()).toBe(1);

      // Missing one, naming one twice, or naming one that is not there: nothing moves.
      for (const ids of [[c, a], [c, a, a], [c, a, "prv_missing"], "not-a-list"]) {
        const refused = await put(ids);
        expect(refused.status).toBe(400);
      }
      expect(env.providerStore.list().map((row) => row.id)).toEqual([c, a, b]);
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

  test("persists schedules and skills settings in SQLite without writing to config.json", () => {
    const env = setupSqliteSettings();
    try {
      const updated = env.service.updateConfig({
        schedules: { enabled: false },
        skills: { extraDirs: ["  ~/team-skills ", "/srv/shared-skills", "~/team-skills"] }
      });
      expect(updated.restartRequired).toBe(false);
      expect(updated.schedules).toEqual({ enabled: false });
      expect(updated.skills).toEqual({ extraDirs: ["~/team-skills", "/srv/shared-skills"] });
      expect(env.configStore.read()).toEqual({});

      expect(env.appSettingsStore.getSection("schedules")).toEqual({ enabled: false });
      expect(env.appSettingsStore.getSection("skills")).toEqual({ extraDirs: ["~/team-skills", "/srv/shared-skills"] });

      // Reloaded runtime config picks up SQLite sections cleanly.
      const reloaded = env.getConfig();
      expect(reloaded.schedules.enabled).toBe(false);
      expect(reloaded.skills.extraDirs).toEqual(["~/team-skills", "/srv/shared-skills"]);

      // Invalid values are rejected cleanly.
      expect(() => env.service.updateConfig({ schedules: { enabled: "no" } })).toThrow(/schedules\.enabled/);
      expect(() => env.service.updateConfig({ skills: { extraDirs: ["   "] } })).toThrow(/skills\.extraDirs/);
    } finally {
      env.cleanup();
    }
  });

  test("reordering providers preserves bare embedding resolution and uses the order-only fast path without reloading runtime pauses", () => {
    const env = setupSqliteSettings();
    try {
      const first = env.service.createProvider({
        name: "First Embed",
        type: "openai",
        apiKey: "sk-1",
        models: [{ id: "text-embedding-3-small", input: ["text"], kind: "embedding" }]
      });
      const second = env.service.createProvider({
        name: "Second Embed",
        type: "custom",
        baseURL: "https://embed2.example/v1",
        apiKey: "sk-2",
        models: [{ id: "text-embedding-3-small", input: ["text"], kind: "embedding" }]
      });
      env.service.updateConfig({ memory: { embedding: { model: "text-embedding-3-small" } } });
      expect(resolveEmbeddingModel(env.getConfig(), env.getConfig().memory.embedding.model)?.providerName).toBe(first.id);

      const reloadsBefore = env.getReloadCount();
      const reordered = env.service.reorderProviders({ ids: [second.id, first.id] });
      expect(Object.keys(reordered.config.models.providers)).toEqual([second.id, first.id]);
      // Order-only fast path: runtime reload (which clears modelPauses) is NOT called.
      expect(env.getReloadCount()).toBe(reloadsBefore);
      expect(env.getReorderFastPathCount()).toBe(1);
      // Bare embedding model was pinned to its original provider before reordering.
      expect(reordered.config.memory.embedding.model).toBe(`${first.id}/text-embedding-3-small`);
      expect(resolveEmbeddingModel(env.getConfig(), env.getConfig().memory.embedding.model)?.providerName).toBe(first.id);
      expect(env.appSettingsStore.getSection("memory")).toMatchObject({
        embedding: { model: `${first.id}/text-embedding-3-small` }
      });
    } finally {
      env.cleanup();
    }
  });

  test("reordering numeric legacy provider IDs preserves explicit providerOrder across API payload and chatModelChoices", () => {
    const env = setupSqliteSettings({
      models: {
        providers: {
          "1": { type: "openai", apiKey: "sk-1", models: [{ id: "m-1", input: ["text"] }] },
          "2": { type: "openai", apiKey: "sk-2", models: [{ id: "m-2", input: ["text"] }] }
        }
      }
    });
    try {
      const reordered = env.service.reorderProviders({ ids: ["2", "1"] });
      expect(env.providerStore.orderedIds()).toEqual(["2", "1"]);
      expect(reordered.config.models.providerOrder).toEqual(["2", "1"]);
      expect(chatModelChoices(env.getConfig()).map((g) => g.providerName)).toEqual(["2", "1"]);
      // Reloading from SQLite preserves ["2", "1"] despite JS numeric key sorting.
      const fresh = env.service.getConfigPayload(false);
      expect(fresh.models.providerOrder).toEqual(["2", "1"]);

      // Legacy config updates (e.g. planModels sync) preserve existing SQLite sort_order for numeric IDs.
      const afterPlan = env.service.updateConfig({
        models: { planModels: { provider: "1", models: ["m-1", "m-3"] } }
      });
      expect(env.providerStore.orderedIds()).toEqual(["2", "1"]);
      expect(afterPlan.models.providerOrder).toEqual(["2", "1"]);
    } finally {
      env.cleanup();
    }
  });

  test("disabling a model preserves its saved settings while hiding it from chat, web search, and default auto-pick without rerouting bare embeddings", () => {
    const env = setupSqliteSettings();
    try {
      const created = env.service.createProvider({
        name: "Gateway",
        type: "custom",
        baseURL: "https://gw.example/v1",
        apiKey: "sk-gw",
        models: [
          { id: "disabled-first", input: ["text", "image"], enabled: false, protocol: "messages", contextWindowTokens: 128000 },
          { id: "active-chat", input: ["text", "image"], protocol: "chat" },
          { id: "disabled-embed", input: ["text"], enabled: false, kind: "embedding" }
        ]
      });
      env.service.createProvider({
        name: "Embed Backup",
        type: "custom",
        baseURL: "https://embed2.example/v1",
        apiKey: "sk-gw2",
        models: [{ id: "disabled-embed", input: ["text"], kind: "embedding" }]
      });

      // Default auto-pick skips disabled-first and chooses active-chat.
      expect(created.config.models.default.model).toBe(`${created.id}/active-chat`);
      const cfg = env.getConfig();
      // Chat choices, listedChatModelRef, and listedModelRefs exclude disabled models.
      expect(chatModelChoices(cfg)).toEqual([{ providerName: created.id, models: ["active-chat"] }]);
      expect(listedChatModelRef(cfg, `${created.id}/disabled-first`)).toBeNull();
      expect(listedChatModelRef(cfg, `${created.id}/active-chat`)).toBe(`${created.id}/active-chat`);
      expect(listedModelRefs(cfg)).not.toContain(`${created.id}/disabled-first`);
      expect(listedModelRefs(cfg)).toContain(`${created.id}/active-chat`);
      // Legacy bare embedding resolution stays pinned to the first embedding provider (never silently switches).
      expect(resolveEmbeddingModel(cfg, "disabled-embed")?.providerName).toBe(created.id);

      // Re-enabling disabled-first restores it with its saved protocol and contextWindowTokens intact.
      const reenabled = env.service.updateProvider(created.id, {
        models: [
          { id: "disabled-first", input: ["text", "image"], enabled: true, protocol: "messages", contextWindowTokens: 128000 },
          { id: "active-chat", input: ["text", "image"], protocol: "chat" },
          { id: "disabled-embed", input: ["text"], enabled: false, kind: "embedding" }
        ]
      });
      const savedModel = reenabled.provider.models.find((m) => m.id === "disabled-first")!;
      expect(savedModel.enabled).toBeUndefined();
      expect(savedModel.protocol).toBe("messages");
      expect(savedModel.contextWindowTokens).toBe(128000);
      expect(listedChatModelRef(env.getConfig(), `${created.id}/disabled-first`)).toBe(`${created.id}/disabled-first`);
    } finally {
      env.cleanup();
    }
  });

});
