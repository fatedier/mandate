import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PROVIDER_DISPLAY_NAME_MAX,
  normalizeProviderDisplayName,
  providerDisplayNameKey
} from "../src/shared/settings.js";
import { loadConfig, providerDisplayName, type JsonObject } from "../src/server/config.js";
import { MandateStore } from "../src/server/app/store.js";
import { initializeSettingsSchema } from "../src/server/modules/settings/schema.js";
import {
  ProviderNameConflictError,
  ProviderNotFoundError,
  ProviderStore
} from "../src/server/modules/settings/provider-store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { applyModelsPatch } from "../src/server/modules/settings/config-section-patches.js";
import { buildSettingsConfigPayload } from "../src/server/modules/settings/settings-payload.js";
import { initializeActivitySchema } from "../src/server/modules/activity/schema.js";
import type { JsonStore } from "../src/server/platform/storage/json-store.js";

function memoryJsonStore(initial: JsonObject = {}): JsonStore<JsonObject> {
  let value = initial;
  return {
    read: () => value,
    write: (next) => { value = next; }
  };
}

function freshSettingsDb(): Database {
  const db = new Database(":memory:");
  initializeSettingsSchema(db);
  return db;
}

describe("normalizeProviderDisplayName", () => {
  test("trims valid names including Unicode, spaces, and punctuation", () => {
    expect(normalizeProviderDisplayName("  公司 Gateway (主账号)  ")).toBe("公司 Gateway (主账号)");
    expect(normalizeProviderDisplayName("a".repeat(PROVIDER_DISPLAY_NAME_MAX))).toBe("a".repeat(PROVIDER_DISPLAY_NAME_MAX));
  });

  test("rejects empty, overly long, or multiline/control-character names", () => {
    expect(normalizeProviderDisplayName("")).toBeNull();
    expect(normalizeProviderDisplayName("   ")).toBeNull();
    expect(normalizeProviderDisplayName("a".repeat(PROVIDER_DISPLAY_NAME_MAX + 1))).toBeNull();
    expect(normalizeProviderDisplayName("line1\nline2")).toBeNull();
    expect(normalizeProviderDisplayName("bad\u0000name")).toBeNull();
    expect(normalizeProviderDisplayName(123)).toBeNull();
  });
});

describe("ProviderStore", () => {
  test("creates immutable prv_ IDs, preserves sort order, and allows renaming without changing ID", () => {
    const db = freshSettingsDb();
    try {
      const store = new ProviderStore(db);
      const first = store.create({
        name: "Primary OpenAI",
        type: "openai",
        config: { baseURL: "https://api.openai.com/v1", apiKey: "sk-1", models: [{ id: "gpt-6.2-sol", input: ["text"] }] }
      });
      const second = store.create({
        name: "公司代理",
        type: "openai-compatible",
        config: { baseURL: "https://proxy.example/v1", apiKey: "sk-2", models: [{ id: "anthropic/claude-opus-5-5", input: ["text"] }] }
      });

      expect(first.id).toMatch(/^prv_/);
      expect(second.id).toMatch(/^prv_/);
      expect(first.id).not.toBe(second.id);
      expect(store.count()).toBe(2);
      expect(store.list().map((p) => [p.id, p.name, p.sortOrder])).toEqual([
        [first.id, "Primary OpenAI", 0],
        [second.id, "公司代理", 1]
      ]);
      expect(store.getByName("primary openai")?.id).toBe(first.id);

      const renamed = store.rename(second.id, "生产 Gateway");
      expect(renamed.id).toBe(second.id);
      expect(renamed.name).toBe("生产 Gateway");
      expect(renamed.config.baseURL).toBe("https://proxy.example/v1");
      expect(store.displayNameMap()).toEqual(new Map([
        [first.id, "Primary OpenAI"],
        [second.id, "生产 Gateway"]
      ]));
      expect(Object.keys(store.toConfigRecord())).toEqual([first.id, second.id]);
      expect(store.toConfigRecord()[second.id]?.name).toBe("生产 Gateway");

      expect(store.delete(first.id)).toBe(true);
      expect(store.delete(first.id)).toBe(false);
      expect(store.count()).toBe(1);
    } finally {
      db.close();
    }
  });

  test("enforces case-insensitive unique display names on create and rename", () => {
    const db = freshSettingsDb();
    try {
      const store = new ProviderStore(db);
      const a = store.create({
        name: "Work Proxy",
        type: "openai-compatible",
        config: { baseURL: "https://a.example/v1", apiKey: "k1", models: [] }
      });
      const b = store.create({
        name: "Backup Proxy",
        type: "openai-compatible",
        config: { baseURL: "https://b.example/v1", apiKey: "k2", models: [] }
      });

      expect(() => store.create({
        name: "work proxy",
        type: "openai",
        config: { baseURL: "", apiKey: "k3", models: [] }
      })).toThrow(ProviderNameConflictError);

      expect(() => store.rename(b.id, "WORK PROXY")).toThrow(ProviderNameConflictError);
      // Renaming the same provider to a different casing of its own name succeeds.
      expect(store.rename(a.id, "WORK PROXY").name).toBe("WORK PROXY");
      expect(() => store.rename("prv_missing", "New Name")).toThrow(ProviderNotFoundError);
    } finally {
      db.close();
    }
  });

  test("enforces Unicode case-folding and NFC uniqueness on create, rename, and getByName", () => {
    const db = freshSettingsDb();
    try {
      const store = new ProviderStore(db);
      const team = store.create({
        name: "Équipe",
        type: "openai",
        config: { baseURL: "https://a.example/v1", apiKey: "k1", models: [] }
      });
      const cafe = store.create({
        name: "Cafe\u0301",
        type: "openai",
        config: { baseURL: "https://b.example/v1", apiKey: "k2", models: [] }
      });

      expect(cafe.name).toBe("Café");
      expect(providerDisplayNameKey("Équipe")).toBe(providerDisplayNameKey("équipe"));
      expect(store.getByName("équipe")?.id).toBe(team.id);
      expect(store.getByName("CAFÉ")?.id).toBe(cafe.id);

      expect(() => store.create({
        name: "équipe",
        type: "openai",
        config: { baseURL: "", apiKey: "k3", models: [] }
      })).toThrow(ProviderNameConflictError);

      expect(() => store.create({
        name: "café",
        type: "openai",
        config: { baseURL: "", apiKey: "k4", models: [] }
      })).toThrow(ProviderNameConflictError);

      expect(() => store.rename(cafe.id, "ÉQUIPE")).toThrow(ProviderNameConflictError);
      expect(store.rename(team.id, "équipe").name).toBe("équipe");

      // Multi-character and contextual Unicode case folds (Straße/STRASSE, Σ/ς, ß/ẞ).
      const street = store.create({
        name: "Straße",
        type: "openai",
        config: { baseURL: "", apiKey: "k5", models: [] }
      });
      const sigma = store.create({
        name: "Σ",
        type: "openai",
        config: { baseURL: "", apiKey: "k6", models: [] }
      });
      expect(store.getByName("STRASSE")?.id).toBe(street.id);
      expect(store.getByName("STRAẞE")?.id).toBe(street.id);
      expect(store.getByName("ς")?.id).toBe(sigma.id);
      expect(() => store.create({
        name: "STRASSE",
        type: "openai",
        config: { baseURL: "", apiKey: "k7", models: [] }
      })).toThrow(ProviderNameConflictError);
      expect(() => store.rename(sigma.id, "STRASSE")).toThrow(ProviderNameConflictError);
      expect(() => store.create({
        name: "ς",
        type: "openai",
        config: { baseURL: "", apiKey: "k8", models: [] }
      })).toThrow(ProviderNameConflictError);
    } finally {
      db.close();
    }
  });

  test("marks providers_managed in app_settings and keeps it true after deleting the last provider", () => {
    const db = freshSettingsDb();
    try {
      const providers = new ProviderStore(db);
      const settings = new AppSettingsStore(db);

      expect(settings.isProvidersManaged()).toBe(false);
      const only = providers.create({
        name: "Sole Provider",
        type: "openai",
        config: { baseURL: "", apiKey: "sk-1", models: [] }
      });
      expect(settings.isProvidersManaged()).toBe(true);
      expect(providers.delete(only.id)).toBe(true);
      expect(providers.count()).toBe(0);
      expect(settings.isProvidersManaged()).toBe(true);

      const fileStore = memoryJsonStore({
        models: {
          providers: {
            legacy: { type: "openai", apiKey: "sk-old", models: [{ id: "gpt-6.1-sol" }] }
          }
        }
      });
      const loaded = loadConfig("/tmp/mandate-test-dir", fileStore, {
        dbOverlay: settings.toFlatOverlay(providers.toConfigRecord()),
        dbProvidersAuthoritative: settings.isProvidersManaged()
      });
      expect(loaded.models.providers).toEqual({});
    } finally {
      db.close();
    }
  });
});

describe("ProviderSettings.name contract wiring", () => {
  test("applies, preserves, clears, and emits models.providers.<key>.name", () => {
    const root: JsonObject = {};
    applyModelsPatch(root, {
      providers: {
        work: {
          name: "  公司主账号  ",
          type: "openai",
          apiKey: "sk-test",
          models: [{ id: "gpt-6.2-sol", input: ["text"] }]
        }
      }
    });

    const configStore = memoryJsonStore(root);
    const payload = buildSettingsConfigPayload(false, { configStore });
    expect(payload.models.providers.work?.name).toBe("公司主账号");

    // Empty/null name clears the display override and falls back to the provider key.
    applyModelsPatch(root, {
      providers: {
        work: {
          name: "",
          type: "openai",
          models: [{ id: "gpt-6.2-sol", input: ["text"] }]
        }
      }
    });
    const cleared = buildSettingsConfigPayload(false, { configStore: memoryJsonStore(root) });
    expect(cleared.models.providers.work?.name).toBe("work");

    // Multiline or overly long display names are rejected.
    expect(() => applyModelsPatch(root, {
      providers: {
        work: {
          name: "bad\nname",
          type: "openai",
          models: []
        }
      }
    })).toThrow(/single line of 1-60 characters/);
  });
});

describe("MandateStore database permission hardening", () => {
  test("sets 0700 on dbDir and 0600 on mandate.db and WAL/SHM files, tightening pre-existing modes", () => {
    const rootDir = mkdtempSync(join(tmpdir(), "mandate-perm-test-"));
    try {
      chmodSync(rootDir, 0o755);
      const first = new MandateStore(rootDir);
      const dbPath = join(rootDir, "mandate.db");
      try {
        expect(statSync(rootDir).mode & 0o777).toBe(0o700);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
        for (const suffix of ["-wal", "-shm"]) {
          if (existsSync(`${dbPath}${suffix}`)) {
            expect(statSync(`${dbPath}${suffix}`).mode & 0o777).toBe(0o600);
          }
        }
      } finally {
        first.db.close();
      }

      // Loosen permissions like a legacy installation and verify reopening tightens them back.
      chmodSync(rootDir, 0o755);
      chmodSync(dbPath, 0o644);
      const reopened = new MandateStore(rootDir);
      try {
        expect(statSync(rootDir).mode & 0o777).toBe(0o700);
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      } finally {
        reopened.db.close();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

describe("AppSettingsStore and SQLite loadConfig overlay", () => {
  test("assembles SQLite providers and sections over bootstrap config.json without leaking stale file sections", () => {
    const db = freshSettingsDb();
    try {
      const providers = new ProviderStore(db);
      const settings = new AppSettingsStore(db);

      const prv = providers.create({
        name: "主模型代理",
        type: "openai-compatible",
        config: {
          baseURL: "https://gw.example/v1",
          apiKey: "sk-db",
          models: [{ id: "claude-opus-5-5", input: ["text"] }, { id: "text-embedding-3-small", input: ["text"] }]
        }
      });

      settings.setSection("models_default", {
        model: `${prv.id}/claude-opus-5-5`,
        reasoningEffort: "high",
        modelFallbacks: []
      });
      settings.setSection("agent", {
        personalAgentName: "Juno",
        managerModel: { model: `${prv.id}/claude-opus-5-5`, reasoningEffort: "medium" }
      });
      settings.setSection("memory", {
        embedding: { model: `${prv.id}/text-embedding-3-small` },
        dream: { enabled: false }
      });

      const fileStore = memoryJsonStore({
        server: { host: "127.0.0.1", port: 4321 },
        logging: { level: "debug", stacks: true },
        schedules: { enabled: false },
        models: {
          providers: {
            stale: { type: "openai", apiKey: "sk-old", models: [{ id: "gpt-6.1-sol" }] }
          },
          default: { model: "stale/gpt-6.1-sol" }
        },
        agent: {
          routes: {
            subagent: { model: "stale/gpt-6.1-sol" }
          }
        }
      });

      const loaded = loadConfig("/tmp/mandate-test-dir", fileStore, {
        dbOverlay: settings.toFlatOverlay(providers.toConfigRecord()),
        dbProvidersAuthoritative: true
      });

      // Bootstrap settings stay from config.json.
      expect(loaded.host).toBe("127.0.0.1");
      expect(loaded.port).toBe(4321);
      expect(loaded.logging.level).toBe("debug");
      expect(loaded.logging.stacks).toBe(true);
      expect(loaded.schedules.enabled).toBe(false);

      // SQLite providers & app sections completely supersede stale file values.
      expect(Object.keys(loaded.models.providers)).toEqual([prv.id]);
      expect(providerDisplayName(loaded, prv.id)).toBe("主模型代理");
      expect(providerDisplayName(loaded, "prv_unknown")).toBe("prv_unknown");
      expect(loaded.models.default.model).toBe(`${prv.id}/claude-opus-5-5`);
      expect(loaded.models.default.reasoningEffort).toBe("high");
      expect(loaded.agent.personalAgentName).toBe("Juno");
      expect(loaded.agent.manager.providerName).toBe(prv.id);
      expect(loaded.agent.manager.model).toBe("claude-opus-5-5");
      // Stale subagent route from config.json must not leak when SQLite agent section is present.
      expect(loaded.agent.subagentRouteSet).toBe(false);
      expect(loaded.memory.embedding.model).toBe(`${prv.id}/text-embedding-3-small`);
      expect(loaded.memory.dream.enabled).toBe(false);
    } finally {
      db.close();
    }
  });

  test("authoritative empty SQLite provider map replaces file providers", () => {
    const fileStore = memoryJsonStore({
      models: {
        providers: {
          legacy: { type: "openai", apiKey: "sk-old", models: [{ id: "gpt-6.1-sol" }] }
        }
      }
    });
    const loaded = loadConfig("/tmp/mandate-test-dir", fileStore, {
      dbOverlay: {},
      dbProvidersAuthoritative: true
    });
    expect(loaded.models.providers).toEqual({});
  });
});

describe("initializeActivitySchema provider_id column", () => {
  test("creates provider_id column and covering index on both fresh and legacy databases", () => {
    const fresh = new Database(":memory:");
    try {
      initializeActivitySchema(fresh);
      const cols = (fresh.prepare("pragma table_info(llm_calls)").all() as Array<{ name: string }>).map((c) => c.name);
      const idxs = (fresh.prepare("pragma index_list(llm_calls)").all() as Array<{ name: string }>).map((i) => i.name);
      expect(cols).toContain("provider_id");
      expect(idxs).toContain("idx_llm_calls_provider_models");
    } finally {
      fresh.close();
    }

    const legacy = new Database(":memory:");
    try {
      legacy.exec(`
        create table llm_calls (
          id text primary key,
          purpose text not null,
          scope_type text not null default '',
          scope_id text not null default '',
          provider text not null default '',
          model text not null default '',
          base_url text not null default '',
          api_mode text not null default '',
          status text not null,
          started_at text not null,
          created_at text not null,
          updated_at text not null,
          provider_name text,
          cost_source text
        )
      `);
      initializeActivitySchema(legacy);
      const cols = (legacy.prepare("pragma table_info(llm_calls)").all() as Array<{ name: string }>).map((c) => c.name);
      const idxs = (legacy.prepare("pragma index_list(llm_calls)").all() as Array<{ name: string }>).map((i) => i.name);
      expect(cols).toContain("provider_id");
      expect(idxs).toContain("idx_llm_calls_provider_models");
    } finally {
      legacy.close();
    }
  });
});
