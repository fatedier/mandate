import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrateCli } from "../scripts/migrate-config-to-sqlite.js";
import { normalizeAcpProviderConfig } from "../src/server/config/normalizers.js";
import { lockDataDir } from "../src/server/platform/fs/data-dir-lock.js";
import { MandateStore } from "../src/server/app/store.js";
import { createConfigStore } from "../src/server/config/config-store.js";
import { loadConfig } from "../src/server/config/load-config.js";
import { acpBackendKey } from "../src/server/modules/acp/acp-session-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import {
  APP_CONFIG_FILE_KEYS,
  migrateDataDirToSqlite
} from "../src/server/app/migrate-config-to-sqlite.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-migrate-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function deterministicIds() {
  let seq = 0;
  return () => `prv_0000000${++seq}`;
}

function seedLegacyDataDir(dataDir: string): void {
  const config = {
    server: { host: "127.0.0.1", port: 4175, checkOrigin: true },
    panes: { pollIntervalMs: 3000, captureLines: 500 },
    logging: { level: "info", stacks: false, streamTrace: true },
    schedules: { enabled: true },
    skills: { extraDirs: ["/tmp/extra-skills"] },
    runtime: { provider: { maxRetries: 2 } },
    models: {
      default: {
        model: "work/gpt-5",
        reasoningEffort: "high",
        fallbacks: [{ model: "kilo/anthropic/claude-sonnet-4-5" }, { model: "proxy/judge-1", reasoningEffort: "low" }]
      },
      prices: { autoUpdate: false },
      providers: {
        work: {
          type: "openai",
          baseURL: "https://api.openai.com/v1",
          apiKey: "sk-work-secret",
          models: [
            { id: "gpt-5", input: ["text", "image"] },
            { id: "text-embedding-3-small", input: ["text"] }
          ]
        },
        Work: {
          type: "custom",
          baseURL: "https://case-collide.example/v1",
          apiKey: "sk-collide",
          models: [{ id: "gpt-5", input: ["text"] }]
        },
        kilo: {
          type: "kilo",
          baseURL: "https://api.kilo.ai/api/gateway",
          apiKey: "sk-kilo-secret",
          organizationId: "org_123",
          models: [{ id: "anthropic/claude-sonnet-4-5", input: ["text", "image"] }]
        },
        codex: {
          type: "codex",
          serviceTier: "priority",
          models: [{ id: "gpt-5.4", input: ["text", "image"] }]
        },
        "codex-cli": {
          type: "acp",
          acp: {
            preset: "codex",
            command: "codex",
            args: ["app-server", "--listen", "stdio://"],
            modelProvider: "openai",
            env: {}
          },
          models: [{ id: "gpt-5.4", input: ["text", "image"] }]
        },
        proxy: {
          type: "custom",
          baseURL: "https://proxy.example/v1",
          apiKey: "sk-proxy-secret",
          models: [
            { id: "judge-1", input: ["text"], kind: "decision" },
            { id: "chat-1", input: ["text"], protocol: "messages" }
          ]
        }
      }
    },
    agent: {
      personalAgentName: "Juno",
      preferences: "Keep it brief",
      routes: {
        manager: { model: "work/gpt-5", reasoningEffort: "medium", fallbacks: [{ model: "kilo/anthropic/claude-sonnet-4-5" }] },
        worker: { model: "codex-cli/gpt-5.4", fallbacks: [{ model: "codex/gpt-5.4" }] },
        personal: { model: "Work/gpt-5" },
        voiceAssistant: { model: "work/gpt-5" },
        dream: { model: "kilo/anthropic/claude-sonnet-4-5" },
        extraction: { model: "proxy/chat-1" },
        subagent: { model: "work/gpt-5" },
        page: { model: "kilo/anthropic/claude-sonnet-4-5" },
        skillReview: { model: "codex/gpt-5.4" }
      },
      quickJudgements: {
        decision: { model: "proxy/judge-1" },
        llm: { model: "work/gpt-5" }
      },
      toolReview: {
        enabled: true,
        rules: "Ask before rm"
      },
      compaction: {
        thresholdTokens: 180000,
        idle: { enabled: true, leadMinutes: 5, minTokens: 50000 }
      }
    },
    memory: {
      embedding: { model: "work/text-embedding-3-small" },
      dream: { enabled: true }
    },
    voice: {
      provider: "work",
      model: "gpt-live-1",
      voice: "marin"
    },
    webSearch: {
      use: "model",
      kinds: {
        model: { model: "work/gpt-5" },
        tavily: { apiKey: "tvly-secret" }
      }
    },
    notifications: {
      linkBase: "http://127.0.0.1:4175",
      desktopApp: false,
      channels: []
    },
    retention: {
      chatRetentionDays: 30
    }
  };
  fs.writeFileSync(path.join(dataDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");

  fs.writeFileSync(
    path.join(dataDir, "auth.json"),
    `${JSON.stringify({
      agentHost: "host-1",
      registrations: {
        codex: { oauthClient: "client-1", email: "dev@example.com" },
        stale: { oauthClient: "client-stale" }
      },
      profiles: {
        "codex:default": {
          oauthClient: "client-1",
          subject: "sub-1",
          access: "tok-a",
          refresh: "tok-r",
          expiresAt: 9999999999,
          scopes: ["chatgpt.tokens.use.direct"],
          updatedAt: "2026-01-01T00:00:00.000Z"
        },
        "stale:default": { access: "old" }
      }
    }, null, 2)}\n`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(dataDir, "kilo-model-apis.json"),
    JSON.stringify({
      savedAt: "2026-01-01T00:00:00.000Z",
      apis: {
        kilo: { "anthropic/claude-sonnet-4-5": "messages" },
        deleted: { "x-ai/grok": "responses" }
      }
    }),
    "utf8"
  );

  const store = new MandateStore(dataDir);
  try {
    const db = store.db;
    const now = "2026-01-01T00:00:00.000Z";
    // 1. agent_threads
    db.prepare(`
      insert into agent_threads (id, scope, scope_id, created_at, updated_at, model_override)
      values (?, 'personal', null, ?, ?, ?), (?, 'worker', 'w1', ?, ?, ?)
    `).run("thr_1", now, now, "work/gpt-5", "thr_2", now, now, "deleted/old-model");

    // 2. agent_cache_seal_state
    db.prepare(`
      insert into agent_cache_seal_state (connection, model, active_since, updated_at)
      values (?, ?, 100, 200), (?, ?, 100, 200)
    `).run("kilo", "anthropic/claude-sonnet-4-5", "deleted", "m1");

    // 3. agent_idle_compaction_clocks
    db.prepare(`
      insert into agent_idle_compaction_clocks (thread_id, candidate_key, kept_at, lifetime_minutes, system_fingerprint, tools_fingerprint, updated_at)
      values (?, ?, 100, 60, 'sys', 'tools', 200)
    `).run("thr_1", "work\0gpt-5\0high");

    // 4. agent_messages
    db.prepare(`
      insert into agent_messages (id, thread_id, seq, role, content, created_at)
      values (?, ?, 1, 'assistant', ?, ?), (?, ?, 2, 'user', ?, ?)
    `).run(
      "msg_1",
      "thr_1",
      JSON.stringify({ type: "assistant", text: "hi", writtenBy: { provider: "work", model: "gpt-5" } }),
      now,
      "msg_2",
      "thr_1",
      JSON.stringify({ type: "user", text: "hello" }),
      now
    );

    // 5. llm_calls (migrated provider + deleted historical provider)
    db.prepare(`
      insert into llm_calls (id, provider, provider_id, provider_name, model, base_url, purpose, scope_type, status, started_at, created_at, updated_at)
      values
        ('call_1', 'openai', null, 'work', 'gpt-5', 'https://api.openai.com/v1', 'turn', 'personal', 'ok', ?, ?, ?),
        ('call_2', 'openai', 'work', 'work', 'gpt-5', 'https://api.openai.com/v1', 'turn', 'personal', 'ok', ?, ?, ?),
        ('call_3', 'openai', null, 'historical-gone', 'gpt-4', 'https://old.example/v1', 'turn', 'personal', 'ok', ?, ?, ?)
    `).run(now, now, now, now, now, now, now, now, now);

    // 6. pricing_seen
    db.prepare("insert into pricing_seen (key, value) values (?, ?), (?, ?), (?, ?)").run(
      "conn:work",
      JSON.stringify({ type: "openai", baseURL: "https://api.openai.com/v1", billing: "usage", prices: [] }),
      `clear:${JSON.stringify({ name: "kilo", model: "anthropic/claude-sonnet-4-5" })}`,
      JSON.stringify({ cursor: 0, end: 10 }),
      "data:version",
      "2026-01-01"
    );

    // 7. activity_slices
    db.prepare(`
      insert into activity_slices (start, built_seq, inputs, spend_micros, spend_calls, facts, vals)
      values ('2026-01-01T00', 1, '{}', 100, 1, '[]', ?)
    `).run(Buffer.from([0, 0, 0, 0]));

    // 8. agent_acp_sessions (one matching live ACP config hash, one stale hash)
    const acpConfig = normalizeAcpProviderConfig({
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: "openai",
      env: {}
    });
    const liveBackendKey = acpBackendKey("codex-cli", acpConfig);
    db.prepare(`
      insert into agent_acp_sessions (thread_id, backend_key, acp_session_id, created_at, updated_at)
      values ('thr_1', ?, 'sess_1', ?, ?), ('thr_stale', 'codex-cli:stalehash0000000', 'sess_stale', ?, ?)
    `).run(liveBackendKey, now, now, now, now);

    // 9. memory_embeddings (requires memory_entries FK row)
    db.prepare(`
      insert into memory_entries (id, scope, project_id, type, source, content, status, created_at, updated_at)
      values ('mem_1', 'user', null, 'knowledge', 'user', 'Body', 'available', ?, ?)
    `).run(now, now);
    db.prepare(`
      insert into memory_embeddings (entry_id, model, vector_blob, revision)
      values ('mem_1', 'work/text-embedding-3-small', ?, 1)
    `).run(Buffer.from([1, 2, 3, 4]));
  } finally {
    store.db.close();
  }
}

describe("migrateDataDirToSqlite", () => {
  test("dry-run reports exact plan without modifying files, database, or creating backups", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const configBefore = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
    const authBefore = fs.readFileSync(path.join(dataDir, "auth.json"), "utf8");
    const kiloBefore = fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8");

    const result = await migrateDataDirToSqlite({ dataDir, dryRun: true, generateId: deterministicIds() });

    expect(result.dryRun).toBe(true);
    expect(result.alreadyMigrated).toBe(false);
    expect(result.backupDir).toBeNull();
    expect(result.providers).toEqual([
      { oldId: "work", newId: "prv_00000001", displayName: "work", type: "openai" },
      { oldId: "Work", newId: "prv_00000002", displayName: "Work (2)", type: "custom" },
      { oldId: "kilo", newId: "prv_00000003", displayName: "kilo", type: "kilo" },
      { oldId: "codex", newId: "prv_00000004", displayName: "codex", type: "codex" },
      { oldId: "codex-cli", newId: "prv_00000005", displayName: "codex-cli", type: "acp" },
      { oldId: "proxy", newId: "prv_00000006", displayName: "proxy", type: "custom" }
    ]);
    expect(result.tables).toEqual({
      agentThreads: 1,
      agentCacheSealState: 1,
      agentIdleCompactionClocks: 1,
      agentMessages: 1,
      llmCalls: 2,
      pricingSeen: 2,
      activitySlicesCleared: 1,
      agentAcpSessions: 2,
      memoryEmbeddings: 1
    });
    expect(result.files.configJsonTrimmed).toBe(true);
    expect(result.files.authJsonUpdated).toBe(true);
    expect(result.files.kiloModelApisUpdated).toBe(true);

    // Nothing touched on disk.
    expect(fs.existsSync(path.join(dataDir, "backups"))).toBe(false);
    expect(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).toBe(configBefore);
    expect(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8")).toBe(authBefore);
    expect(fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8")).toBe(kiloBefore);
  });

  test("migrates config, all 9 SQLite tables, auth.json, kilo-model-apis.json, creates backup, and is idempotent", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);

    const result = await migrateDataDirToSqlite({ dataDir, generateId: deterministicIds() });

    expect(result.dryRun).toBe(false);
    expect(result.alreadyMigrated).toBe(false);
    expect(result.backupDir).not.toBeNull();
    expect(fs.existsSync(path.join(result.backupDir!, "config.json"))).toBe(true);
    expect(fs.existsSync(path.join(result.backupDir!, "mandate.db"))).toBe(true);
    expect(fs.existsSync(path.join(result.backupDir!, "auth.json"))).toBe(true);
    expect(fs.existsSync(path.join(result.backupDir!, "kilo-model-apis.json"))).toBe(true);

    const idOf = new Map(result.providers.map((p) => [p.oldId, p.newId]));
    const workId = idOf.get("work")!;
    const workCaseId = idOf.get("Work")!;
    const kiloId = idOf.get("kilo")!;
    const codexId = idOf.get("codex")!;
    const acpId = idOf.get("codex-cli")!;
    const proxyId = idOf.get("proxy")!;

    // config.json contains only bootstrap/ops keys, zero secrets or app settings.
    const trimmedConfig = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(trimmedConfig).sort()).toEqual(["runtime", "server"]);
    for (const appKey of APP_CONFIG_FILE_KEYS) {
      expect(Object.hasOwn(trimmedConfig, appKey)).toBe(false);
    }

    // auth.json & kilo-model-apis.json migrated cleanly, leaving unrelated entries intact.
    const auth = JSON.parse(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8")) as {
      registrations: Record<string, unknown>;
      profiles: Record<string, unknown>;
    };
    expect(Object.keys(auth.registrations).sort()).toEqual([codexId, "stale"].sort());
    expect(Object.keys(auth.profiles).sort()).toEqual([`${codexId}:default`, "stale:default"].sort());

    const kilo = JSON.parse(fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8")) as {
      apis: Record<string, unknown>;
    };
    expect(Object.keys(kilo.apis).sort()).toEqual(["deleted", kiloId].sort());

    // Permissions hardened.
    expect(fs.statSync(dataDir).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(dataDir, "mandate.db")).mode & 0o077).toBe(0);
    expect(fs.statSync(path.join(dataDir, "config.json")).mode & 0o077).toBe(0);

    // Inspect SQLite tables & loadConfig overlay.
    const store = new MandateStore(dataDir);
    try {
      const db = store.db;
      const providerStore = new ProviderStore(db);
      const appSettingsStore = new AppSettingsStore(db);

      expect(appSettingsStore.isProvidersManaged()).toBe(true);
      expect(providerStore.list().map((row) => [row.id, row.name])).toEqual([
        [workId, "work"],
        [workCaseId, "Work (2)"],
        [kiloId, "kilo"],
        [codexId, "codex"],
        [acpId, "codex-cli"],
        [proxyId, "proxy"]
      ]);

      const loaded = loadConfig(dataDir, createConfigStore(dataDir), {
        dbOverlay: appSettingsStore.toFlatOverlay(providerStore.toConfigRecord()),
        dbProvidersAuthoritative: true
      });
      expect(loaded.models.default.model).toBe(`${workId}/gpt-5`);
      expect(loaded.models.default.modelFallbacks.map((f) => f.model)).toEqual([
        `${kiloId}/anthropic/claude-sonnet-4-5`,
        `${proxyId}/judge-1`
      ]);
      expect(loaded.agent.managerModel.model).toBe(`${workId}/gpt-5`);
      expect(loaded.agent.workerModel.model).toBe(`${acpId}/gpt-5.4`);
      expect(loaded.agent.workerModelFallbacks.map((f) => f.model)).toEqual([`${codexId}/gpt-5.4`]);
      expect(loaded.agent.personalModel.model).toBe(`${workCaseId}/gpt-5`);
      expect(loaded.agent.decisionModel.model).toBe(`${proxyId}/judge-1`);
      expect(loaded.agent.judgementLlmModel.model).toBe(`${workId}/gpt-5`);
      expect(loaded.voice.provider).toBe("openai");
      expect(loaded.voice.providerName).toBe("");
      expect(loaded.memory.embedding.model).toBe(`${workId}/text-embedding-3-small`);
      expect(loaded.webSearch.kinds.model?.model).toBe(`${workId}/gpt-5`);
      expect(loaded.webSearch.kinds.tavily?.apiKey).toBe("tvly-secret");
      expect(loaded.schedules).toEqual({ enabled: true });
      expect(loaded.skills).toEqual({ extraDirs: ["/tmp/extra-skills"] });

      // Check all 9 SQLite tables.
      expect(
        db.prepare("select id, model_override from agent_threads order by id").all()
      ).toEqual([
        { id: "thr_1", model_override: `${workId}/gpt-5` },
        { id: "thr_2", model_override: "deleted/old-model" }
      ]);
      expect(
        db.prepare("select connection, model from agent_cache_seal_state order by connection").all()
      ).toEqual([
        { connection: "deleted", model: "m1" },
        { connection: kiloId, model: "anthropic/claude-sonnet-4-5" }
      ]);
      expect(
        db.prepare("select candidate_key from agent_idle_compaction_clocks where thread_id = 'thr_1'").get()
      ).toEqual({ candidate_key: `${workId}\0gpt-5\0high` });

      const msgRow = db.prepare("select content from agent_messages where id = 'msg_1'").get() as { content: string };
      expect((JSON.parse(msgRow.content) as { writtenBy: { provider: string } }).writtenBy.provider).toBe(workId);
      const versionRow = db.prepare("select version from agent_message_versions where thread_id = 'thr_1'").get() as { version: number };
      expect(versionRow.version).toBeGreaterThanOrEqual(1);

      expect(
        db.prepare("select id, provider_id, provider_name from llm_calls order by id").all()
      ).toEqual([
        { id: "call_1", provider_id: workId, provider_name: "work" },
        { id: "call_2", provider_id: workId, provider_name: "work" },
        { id: "call_3", provider_id: null, provider_name: "historical-gone" }
      ]);

      expect(
        (db.prepare("select key from pricing_seen order by key").all() as Array<{ key: string }>).map((r) => r.key)
      ).toEqual([
        `clear:${JSON.stringify({ name: kiloId, model: "anthropic/claude-sonnet-4-5" })}`,
        `conn:${workId}`,
        "data:version"
      ]);

      expect(
        (db.prepare("select count(*) as n from activity_slices").get() as { n: number }).n
      ).toBe(0);

      const expectedAcpKey = acpBackendKey(
        acpId,
        normalizeAcpProviderConfig({
          preset: "codex",
          command: "codex",
          args: ["app-server", "--listen", "stdio://"],
          modelProvider: "openai",
          env: {}
        })
      );
      expect(
        db.prepare("select thread_id, backend_key from agent_acp_sessions order by thread_id").all()
      ).toEqual([{ thread_id: "thr_1", backend_key: expectedAcpKey }]);

      expect(
        db.prepare("select model from memory_embeddings where entry_id = 'mem_1'").get()
      ).toEqual({ model: `${workId}/text-embedding-3-small` });
    } finally {
      store.db.close();
    }

    // Running a second time is an idempotent no-op with no new backup.
    const backupEntriesBefore = fs.readdirSync(path.join(dataDir, "backups"));
    const second = await migrateDataDirToSqlite({ dataDir, generateId: deterministicIds() });
    expect(second.alreadyMigrated).toBe(true);
    expect(second.backupDir).toBeNull();
    expect(fs.readdirSync(path.join(dataDir, "backups"))).toEqual(backupEntriesBefore);
  });

  test("preserves existing prv_ providers while migrating remaining legacy-keyed SQLite rows", async () => {
    const dataDir = makeTempDir();
    const store = new MandateStore(dataDir);
    try {
      const providerStore = new ProviderStore(store.db);
      const appSettingsStore = new AppSettingsStore(store.db);
      providerStore.create({
        id: "prv_keep0001",
        name: "Already Modern",
        type: "google",
        config: { baseURL: "https://generativelanguage.googleapis.com/v1beta", apiKey: "sk-google", models: [{ id: "gemini-2.5-pro", input: ["text"] }] },
        sortOrder: 0
      });
      providerStore.create({
        id: "legacy",
        name: "Legacy Name",
        type: "openai",
        config: { baseURL: "https://api.openai.com/v1", apiKey: "sk-old", models: [{ id: "gpt-5", input: ["text"] }] },
        sortOrder: 1
      });
      appSettingsStore.setSection("models_default", {
        model: "legacy/gpt-5",
        reasoningEffort: "provider-default",
        modelFallbacks: [{ model: "prv_keep0001/gemini-2.5-pro", reasoningEffort: "provider-default" }]
      });
    } finally {
      store.db.close();
    }

    const result = await migrateDataDirToSqlite({ dataDir, backup: false, generateId: deterministicIds() });
    expect(result.alreadyMigrated).toBe(false);
    expect(result.providers).toEqual([
      { oldId: "prv_keep0001", newId: "prv_keep0001", displayName: "Already Modern", type: "google" },
      { oldId: "legacy", newId: "prv_00000001", displayName: "Legacy Name", type: "openai" }
    ]);

    const verifyStore = new MandateStore(dataDir);
    try {
      const appSettingsStore = new AppSettingsStore(verifyStore.db);
      expect(appSettingsStore.getSection("models_default")).toEqual({
        model: "prv_00000001/gpt-5",
        reasoningEffort: "provider-default",
        modelFallbacks: [{ model: "prv_keep0001/gemini-2.5-pro", reasoningEffort: "provider-default" }]
      });
    } finally {
      verifyStore.db.close();
    }
  });

  test("resumes and completes companion file rewrites cleanly when interrupted after SQLite commit", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const originalConfig = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
    const originalKilo = fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8");

    let writes = 0;
    await expect(
      migrateDataDirToSqlite({
        dataDir,
        backup: false,
        generateId: deterministicIds(),
        writeFileAtomic: (filePath, content) => {
          writes += 1;
          if (writes === 2) throw new Error("simulated disk full");
          fs.writeFileSync(filePath, content, "utf8");
        }
      })
    ).rejects.toThrow("simulated disk full");

    // SQLite already committed Phase 1; auth.json was updated, kilo-model-apis.json
    // and config.json were not yet rewritten, and migration-in-progress.json persists
    // so the next run can finish Phase 2 idempotently.
    const journalPath = path.join(dataDir, "migration-in-progress.json");
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8")).toBe(originalKilo);
    expect(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).toBe(originalConfig);

    // Dry-run refuses to mask an interrupted post-commit migration.
    await expect(migrateDataDirToSqlite({ dataDir, dryRun: true })).rejects.toThrow(
      /interrupted migration/i
    );

    // Live re-run resumes Phase 2, updates remaining companion files, removes the
    // journal & migration_tx marker, and leaves all 6 providers intact.
    const recovered = await migrateDataDirToSqlite({ dataDir, backup: false });
    expect(recovered.alreadyMigrated).toBe(false);
    expect(recovered.providers).toHaveLength(6);
    expect(recovered.files.authJsonUpdated).toBe(false);
    expect(recovered.files.kiloModelApisUpdated).toBe(true);
    expect(recovered.files.configJsonTrimmed).toBe(true);
    expect(fs.existsSync(journalPath)).toBe(false);

    const trimmedConfig = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(Object.keys(trimmedConfig).sort()).toEqual(["runtime", "server"]);

    const idOf = new Map(recovered.providers.map((p) => [p.oldId, p.newId]));
    const auth = JSON.parse(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8")) as {
      registrations: Record<string, unknown>;
      profiles: Record<string, unknown>;
    };
    expect(Object.keys(auth.registrations).sort()).toEqual([idOf.get("codex")!, "stale"].sort());
    expect(Object.keys(auth.profiles).sort()).toEqual([`${idOf.get("codex")!}:default`, "stale:default"].sort());

    const kilo = JSON.parse(fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8")) as {
      apis: Record<string, unknown>;
    };
    expect(Object.keys(kilo.apis).sort()).toEqual(["deleted", idOf.get("kilo")!].sort());

    const store = new MandateStore(dataDir);
    try {
      expect(new ProviderStore(store.db).count()).toBe(6);
      expect(new AppSettingsStore(store.db).isProvidersManaged()).toBe(true);
      expect(
        store.db.prepare("select 1 from app_settings where section = 'migration_tx'").get()
      ).toBeNull();
    } finally {
      store.db.close();
    }

    // Subsequent run is an idempotent no-op.
    const nextRun = await migrateDataDirToSqlite({ dataDir, backup: false });
    expect(nextRun.alreadyMigrated).toBe(true);
  });

  test("backfills logging, schedules, and skills when recovering an older committed migration journal", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const cfgPath = path.join(dataDir, "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.logging = { level: "debug", streamTrace: false };
    cfg.schedules = { enabled: false };
    cfg.skills = { extraDirs: ["~/legacy-skills"] };
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");

    // Simulate an interrupted migration committed by the earlier version that
    // wrote providers & core sections but did not yet import logging/schedules/skills.
    let writes = 0;
    await expect(
      migrateDataDirToSqlite({
        dataDir,
        backup: false,
        generateId: deterministicIds(),
        writeFileAtomic: (filePath, content) => {
          writes += 1;
          if (writes === 2) throw new Error("interrupted before config trim");
          fs.writeFileSync(filePath, content, "utf8");
        }
      })
    ).rejects.toThrow("interrupted before config trim");

    // Also verify the case where the older journal recorded `trimConfig: false`
    // (because config.json originally had only bootstrap/logging/schedules/skills/panes).
    const journalPath = path.join(dataDir, "migration-in-progress.json");
    const journalData = JSON.parse(fs.readFileSync(journalPath, "utf8")) as {
      txToken: string;
      idMap: Array<[string, string]>;
      trimConfig: boolean;
    };
    fs.writeFileSync(journalPath, JSON.stringify({ ...journalData, trimConfig: false }), "utf8");

    const stripStore = new MandateStore(dataDir);
    try {
      const appSettingsStore = new AppSettingsStore(stripStore.db);
      appSettingsStore.deleteSection("schedules");
      appSettingsStore.deleteSection("skills");
    } finally {
      stripStore.db.close();
    }

    const recovered = await migrateDataDirToSqlite({ dataDir, backup: false });
    expect(recovered.files.configJsonTrimmed).toBe(true);
    expect(recovered.files.appSectionsWritten.sort()).toEqual(["schedules", "skills"]);

    const checkStore = new MandateStore(dataDir);
    try {
      const loaded = loadConfig(dataDir, createConfigStore(dataDir), {
        dbOverlay: new AppSettingsStore(checkStore.db).toFlatOverlay(new ProviderStore(checkStore.db).toConfigRecord()),
        dbProvidersAuthoritative: true
      });
      expect(loaded.schedules.enabled).toBe(false);
      expect(loaded.skills.extraDirs).toEqual(["~/legacy-skills"]);
    } finally {
      checkStore.db.close();
    }
  });

  test("leaves companion files untouched and removes journal when SQLite fails at COMMIT", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const originalConfig = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
    const originalAuth = fs.readFileSync(path.join(dataDir, "auth.json"), "utf8");
    const originalKilo = fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8");

    // Inject a deferred foreign-key violation that fails only at COMMIT.
    const setupStore = new MandateStore(dataDir);
    try {
      setupStore.db.exec(`
        create table test_commit_parent (id text primary key);
        create table test_commit_child (id text references test_commit_parent(id) deferrable initially deferred);
        create trigger test_fail_at_commit after insert on model_providers begin
          insert into test_commit_child values ('missing-parent');
        end;
      `);
    } finally {
      setupStore.db.close();
    }

    let companionWrites = 0;
    await expect(
      migrateDataDirToSqlite({
        dataDir,
        backup: false,
        generateId: deterministicIds(),
        writeFileAtomic: (filePath, content) => {
          companionWrites += 1;
          fs.writeFileSync(filePath, content, "utf8");
        }
      })
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);

    expect(companionWrites).toBe(0);
    expect(fs.existsSync(path.join(dataDir, "migration-in-progress.json"))).toBe(false);
    expect(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).toBe(originalConfig);
    expect(fs.readFileSync(path.join(dataDir, "auth.json"), "utf8")).toBe(originalAuth);
    expect(fs.readFileSync(path.join(dataDir, "kilo-model-apis.json"), "utf8")).toBe(originalKilo);

    const checkStore = new MandateStore(dataDir);
    try {
      expect(new ProviderStore(checkStore.db).count()).toBe(0);
      expect(new AppSettingsStore(checkStore.db).isProvidersManaged()).toBe(false);
    } finally {
      checkStore.db.close();
    }
  });

  test("discards stale migration-in-progress.json from a pre-COMMIT crash and migrates cleanly", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const journalPath = path.join(dataDir, "migration-in-progress.json");
    fs.writeFileSync(
      journalPath,
      JSON.stringify({ txToken: "mig_never_committed", idMap: [["work", "prv_stale001"]], trimConfig: true }),
      "utf8"
    );

    const result = await migrateDataDirToSqlite({ dataDir, backup: false, generateId: deterministicIds() });
    expect(result.alreadyMigrated).toBe(false);
    expect(result.providers).toHaveLength(6);
    expect(result.providers[0]!.newId).toBe("prv_00000001");
    expect(fs.existsSync(journalPath)).toBe(false);
  });

  test("rejects corrupt migration-in-progress.json without modifying data", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const originalConfig = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");
    fs.writeFileSync(path.join(dataDir, "migration-in-progress.json"), "{ bad json", "utf8");

    await expect(migrateDataDirToSqlite({ dataDir, backup: false })).rejects.toThrow(
      /unreadable migration journal/i
    );
    expect(fs.readFileSync(path.join(dataDir, "config.json"), "utf8")).toBe(originalConfig);
  });

  test("normalizes whitespace-padded model references before mapping provider IDs", async () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(
      path.join(dataDir, "config.json"),
      JSON.stringify({
        models: {
          default: {
            model: " legacy / gpt-5 ",
            fallbacks: [{ model: " legacy / gpt-4.1 " }]
          },
          providers: {
            legacy: {
              type: "openai",
              baseURL: "https://api.openai.com/v1",
              apiKey: "sk-test",
              models: [{ id: "gpt-5", input: ["text"] }, { id: "gpt-4.1", input: ["text"] }]
            }
          }
        },
        memory: { embedding: { model: " legacy / gpt-4.1 " } }
      }),
      "utf8"
    );

    const store = new MandateStore(dataDir);
    try {
      const now = "2026-01-01T00:00:00.000Z";
      store.db.prepare(`
        insert into agent_threads (id, scope, scope_id, created_at, updated_at, model_override)
        values ('thr_ws', 'personal', null, ?, ?, ' legacy / gpt-5 ')
      `).run(now, now);
    } finally {
      store.db.close();
    }

    const result = await migrateDataDirToSqlite({ dataDir, backup: false, generateId: deterministicIds() });
    const newId = result.providers[0]!.newId;

    const verifyStore = new MandateStore(dataDir);
    try {
      const loaded = loadConfig(dataDir, createConfigStore(dataDir), {
        dbOverlay: new AppSettingsStore(verifyStore.db).toFlatOverlay(new ProviderStore(verifyStore.db).toConfigRecord()),
        dbProvidersAuthoritative: true
      });
      expect(loaded.models.default.model).toBe(`${newId}/gpt-5`);
      expect(loaded.models.default.modelFallbacks.map((f) => f.model)).toEqual([`${newId}/gpt-4.1`]);
      expect(loaded.memory.embedding.model).toBe(`${newId}/gpt-4.1`);
      expect(
        verifyStore.db.prepare("select model_override from agent_threads where id = 'thr_ws'").get()
      ).toEqual({ model_override: `${newId}/gpt-5` });
    } finally {
      verifyStore.db.close();
    }
  });

  test("keeps voice standalone after migrating OpenAI providers", async () => {
    // Case 1: absent voice section stays standalone and does not borrow provider credentials.
    const defaultDir = makeTempDir();
    fs.writeFileSync(
      path.join(defaultDir, "config.json"),
      JSON.stringify({
        models: {
          default: { model: "openai/gpt-5" },
          providers: {
            openai: {
              type: "openai",
              baseURL: "https://api.openai.com/v1",
              apiKey: "sk-default-voice",
              models: [{ id: "gpt-5", input: ["text"] }]
            }
          }
        }
      }),
      "utf8"
    );
    const res1 = await migrateDataDirToSqlite({ dataDir: defaultDir, backup: false, generateId: deterministicIds() });
    const openaiId = res1.providers[0]!.newId;
    const store1 = new MandateStore(defaultDir);
    try {
      const loaded = loadConfig(defaultDir, createConfigStore(defaultDir), {
        dbOverlay: new AppSettingsStore(store1.db).toFlatOverlay(new ProviderStore(store1.db).toConfigRecord()),
        dbProvidersAuthoritative: true
      });
      expect(loaded.voice.providerName).toBe("");
      expect(loaded.voice.provider).toBe("openai");
      expect(loaded.voice.apiKey).toBe("");
      expect(loaded.models.providers[openaiId]?.apiKey).toBe("sk-default-voice");
    } finally {
      store1.db.close();
    }

    // Case 2: legacy voice.provider ("work") still migrates cleanly while voice stays standalone.
    const caseDir = makeTempDir();
    fs.writeFileSync(
      path.join(caseDir, "config.json"),
      JSON.stringify({
        models: {
          default: { model: "Work/gpt-5" },
          providers: {
            Work: {
              type: "openai",
              baseURL: "https://api.openai.com/v1",
              apiKey: "sk-case-voice",
              models: [{ id: "gpt-5", input: ["text"] }]
            }
          }
        },
        voice: { provider: "work", apiKey: "sk-own-voice", model: "gpt-live-1" }
      }),
      "utf8"
    );
    await migrateDataDirToSqlite({ dataDir: caseDir, backup: false, generateId: deterministicIds() });
    const store2 = new MandateStore(caseDir);
    try {
      const loaded = loadConfig(caseDir, createConfigStore(caseDir), {
        dbOverlay: new AppSettingsStore(store2.db).toFlatOverlay(new ProviderStore(store2.db).toConfigRecord()),
        dbProvidersAuthoritative: true
      });
      expect(loaded.voice.providerName).toBe("");
      expect(loaded.voice.provider).toBe("openai");
      expect(loaded.voice.apiKey).toBe("sk-own-voice");
    } finally {
      store2.db.close();
    }
  });

  test("refuses migration when another Mandate process holds the data directory lock", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const lock = await lockDataDir(dataDir, { waitMs: 0 });
    expect(lock?.guarded).toBe(true);
    try {
      await expect(
        migrateDataDirToSqlite({ dataDir, backup: false, generateId: deterministicIds() })
      ).rejects.toThrow(/locked by another Mandate process/);
    } finally {
      lock?.release();
    }
  });

  test("expands ~/ in explicit dataDir", async () => {
    const relName = `.mandate-nonexistent-dryrun-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const expectedDir = path.join(os.homedir(), relName);
    const result = await migrateDataDirToSqlite({ dataDir: `~/${relName}`, dryRun: true, generateId: deterministicIds() });
    expect(result.dataDir).toBe(expectedDir);
    expect(fs.existsSync(expectedDir)).toBe(false);
  });

  test("rejects invalid config.json without creating backups or database", async () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(path.join(dataDir, "config.json"), "{ invalid json", "utf8");
    await expect(migrateDataDirToSqlite({ dataDir })).rejects.toThrow();
    expect(fs.existsSync(path.join(dataDir, "backups"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "mandate.db"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "server.lock"))).toBe(false);
  });

  test("supports checkpointed WAL databases without sidecar files and reads uncheckpointed WAL frames", async () => {
    // Case 1: checkpointed WAL DB with no -wal/-shm sidecars on disk (e.g. after
    // a normal SQLite client closes it cleanly or a copy of the checkpointed DB).
    const seededDir = makeTempDir();
    seedLegacyDataDir(seededDir);
    const checkpointStore = new MandateStore(seededDir);
    try {
      checkpointStore.db.exec("pragma wal_checkpoint(truncate)");
    } finally {
      checkpointStore.db.close();
    }
    const cleanWalDir = makeTempDir();
    for (const file of ["config.json", "auth.json", "kilo-model-apis.json", "mandate.db"]) {
      fs.copyFileSync(path.join(seededDir, file), path.join(cleanWalDir, file));
    }
    const dbPath = path.join(cleanWalDir, "mandate.db");
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

    const dry = await migrateDataDirToSqlite({ dataDir: cleanWalDir, dryRun: true, generateId: deterministicIds() });
    expect(dry.providers).toHaveLength(6);
    expect(dry.tables.agentThreads).toBe(1);
    expect(dry.tables.llmCalls).toBe(2);
    // Dry-run must not recreate WAL/SHM sidecars.
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

    const live = await migrateDataDirToSqlite({ dataDir: cleanWalDir, backup: false, generateId: deterministicIds() });
    expect(live.alreadyMigrated).toBe(false);
    expect(live.providers).toHaveLength(6);
    expect(live.tables.agentThreads).toBe(1);

    // Case 2: uncheckpointed rows living only in -wal must still be visible to dry-run.
    const uncheckpointedDir = makeTempDir();
    seedLegacyDataDir(uncheckpointedDir);
    const uncheckpointedStore = new MandateStore(uncheckpointedDir);
    try {
      const now = "2026-01-01T00:00:00.000Z";
      uncheckpointedStore.db.exec("pragma wal_autocheckpoint = 0");
      uncheckpointedStore.db.exec("pragma wal_checkpoint(truncate)");
      uncheckpointedStore.db.prepare(`
        insert into agent_threads (id, scope, scope_id, created_at, updated_at, model_override)
        values ('thr_wal_only', 'worker', 'w2', ?, ?, 'work/gpt-5')
      `).run(now, now);
      // Verify the WAL actually has uncheckpointed frames while still open.
      expect(fs.statSync(path.join(uncheckpointedDir, "mandate.db-wal")).size).toBeGreaterThan(0);
      const dryWal = await migrateDataDirToSqlite({
        dataDir: uncheckpointedDir,
        dryRun: true,
        generateId: deterministicIds()
      });
      expect(dryWal.tables.agentThreads).toBe(2);

      // Case 3: non-empty -wal WITHOUT -shm on a read-only snapshot must succeed
      // in dry-run, preserve WAL visibility, and never create -shm in dataDir.
      const roSnapshotDir = makeTempDir();
      for (const file of ["config.json", "auth.json", "kilo-model-apis.json", "mandate.db", "mandate.db-wal"]) {
        fs.copyFileSync(path.join(uncheckpointedDir, file), path.join(roSnapshotDir, file));
        fs.chmodSync(path.join(roSnapshotDir, file), 0o400);
      }
      fs.chmodSync(roSnapshotDir, 0o500);
      try {
        const dryRoWal = await migrateDataDirToSqlite({
          dataDir: roSnapshotDir,
          dryRun: true,
          generateId: deterministicIds()
        });
        expect(dryRoWal.providers).toHaveLength(6);
        expect(dryRoWal.tables.agentThreads).toBe(2);
        expect(fs.existsSync(path.join(roSnapshotDir, "mandate.db-shm"))).toBe(false);
      } finally {
        fs.chmodSync(roSnapshotDir, 0o700);
        for (const file of fs.readdirSync(roSnapshotDir)) {
          fs.chmodSync(path.join(roSnapshotDir, file), 0o600);
        }
      }
    } finally {
      uncheckpointedStore.db.close();
    }
  });

  test("CLI dry-run runs cleanly against a legacy dataDir and rejects empty --data-dir=", async () => {
    const dataDir = makeTempDir();
    seedLegacyDataDir(dataDir);
    const outLines: string[] = [];
    const errLines: string[] = [];
    const exitCode = await runMigrateCli(["--data-dir", dataDir, "--dry-run"], {
      stdout: (line) => outLines.push(line),
      stderr: (line) => errLines.push(line)
    });
    expect(exitCode).toBe(0);
    expect(errLines).toEqual([]);
    const out = outLines.join("\n");
    expect(out).toContain("[DRY RUN]");
    expect(out).toContain("Providers (6):");
    expect(out).toContain("config.json trimmed=true");

    const emptyOut: string[] = [];
    const emptyErr: string[] = [];
    const emptyExit = await runMigrateCli(["--data-dir=", "--no-backup"], {
      stdout: (line) => emptyOut.push(line),
      stderr: (line) => emptyErr.push(line)
    });
    expect(emptyExit).toBe(1);
    expect(emptyOut).toEqual([]);
    expect(emptyErr.join("\n")).toContain("--data-dir requires a non-empty directory path");
  });

  test("upgrades stored SQLite and config.json openai-compatible providers to custom without losing them during migration", async () => {
    const dir = makeTempDir();
    const initial = new MandateStore(dir);
    try {
      new AppSettingsStore(initial.db).markProvidersManaged();
      initial.db.prepare(`
        insert into model_providers (id, name, name_key, type, config_json, sort_order, created_at, updated_at)
        values ('prv_legacy1', 'llm-proxy', 'llm-proxy', 'openai-compatible', ?, 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `).run(JSON.stringify({ baseURL: "https://proxy.example/v1", apiKey: "sk-1", models: [{ id: "m1", input: ["text"] }] }));
    } finally {
      initial.db.close();
    }
    // Config file still carries an app section + legacy type, exercising both read-only planning and config check.
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
      models: { default: { model: "prv_legacy1/m1" }, providers: { legacyFile: { type: "openai-compatible", baseURL: "https://f.example/v1", apiKey: "sk-f" } } }
    }));
    const migrated = await migrateDataDirToSqlite({ dataDir: dir, backup: false, generateId: deterministicIds() });
    expect(migrated.providers).toEqual([
      { oldId: "prv_legacy1", newId: "prv_legacy1", displayName: "llm-proxy", type: "custom" }
    ]);
    const reopened = new MandateStore(dir);
    try {
      const row = new ProviderStore(reopened.db).getById("prv_legacy1");
      expect(row?.type).toBe("custom");
      expect(row?.config.baseURL).toBe("https://proxy.example/v1");
    } finally {
      reopened.db.close();
    }
  });
});
