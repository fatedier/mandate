import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import {
  PROVIDER_DISPLAY_NAME_MAX,
  normalizeProviderDisplayName,
  providerDisplayNameKey
} from "../../shared/settings.js";
import { MandateStore } from "./store.js";
import { configPath, createConfigStore } from "../config/config-store.js";
import { ConfigFileError, configFileProblems } from "../config/file-check.js";
import { ROUTES, fileFromFlat, flatFromFile } from "../config/file-layout.js";
import { withoutNulls } from "../config/json.js";
import { loadConfig } from "../config/load-config.js";
import {
  isJsonObject,
  isValidProviderName,
  normalizeAcpProviderConfig,
  normalizeProviderType
} from "../config/normalizers.js";
import type { JsonObject } from "../config/types.js";
import { expandHome, resolveDataDir } from "../platform/fs/data-dir.js";
import { lockDataDir, type DataDirLock } from "../platform/fs/data-dir-lock.js";
import { newId } from "../platform/ids.js";
import { acpBackendKey } from "../modules/acp/acp-session-store.js";
import { SEARCH_KINDS } from "../modules/web/kinds/index.js";
import { AppSettingsStore, PROVIDERS_MANAGED_SECTION, type AppSettingsSection } from "../modules/settings/app-settings-store.js";
import { ProviderStore, type StoredProviderConfig } from "../modules/settings/provider-store.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const MIGRATION_JOURNAL_FILE = "migration-in-progress.json";
const MIGRATION_TX_SECTION = "migration_tx";

interface MigrationJournal {
  txToken: string;
  idMap: Array<[string, string]>;
  trimConfig: boolean;
}

/** Top-level `config.json` keys that belong to bootstrap/ops and remain on disk. */
export const BOOTSTRAP_CONFIG_KEYS = [
  "server",
  "runtime"
] as const;

/** Top-level `config.json` keys that belong to application settings in SQLite. */
export const APP_CONFIG_FILE_KEYS = [
  "models",
  "agent",
  "memory",
  "retention",
  "webSearch",
  "notifications",
  "voice",
  "schedules",
  "skills"
] as const;

/** Legacy `config.json` keys no longer managed as user config; removed on migration. */
export const DROPPED_LEGACY_CONFIG_KEYS = [
  "panes",
  "logging"
] as const;

const BOOTSTRAP_KEY_SET: ReadonlySet<string> = new Set(BOOTSTRAP_CONFIG_KEYS);
const APP_FILE_KEY_SET: ReadonlySet<string> = new Set(APP_CONFIG_FILE_KEYS);
const DROPPED_LEGACY_KEY_SET: ReadonlySet<string> = new Set(DROPPED_LEGACY_CONFIG_KEYS);

export interface MigrateDataDirOptions {
  dataDir?: string;
  dryRun?: boolean;
  backup?: boolean;
  /** Injectable ID generator for deterministic tests. */
  generateId?: () => string;
  /** Injectable atomic file writer for rollback testing. */
  writeFileAtomic?: (filePath: string, content: string) => void;
}

export interface ProviderMigrationMapping {
  oldId: string;
  newId: string;
  displayName: string;
  type: string;
}

export interface MigrationTableCounts {
  agentThreads: number;
  agentCacheSealState: number;
  agentIdleCompactionClocks: number;
  agentMessages: number;
  llmCalls: number;
  pricingSeen: number;
  activitySlicesCleared: number;
  agentAcpSessions: number;
  memoryEmbeddings: number;
}

export interface MigrationFileCounts {
  authJsonUpdated: boolean;
  kiloModelApisUpdated: boolean;
  configJsonTrimmed: boolean;
  appSectionsWritten: AppSettingsSection[];
}

export interface MigrationResult {
  dataDir: string;
  dryRun: boolean;
  alreadyMigrated: boolean;
  backupDir: string | null;
  providers: ProviderMigrationMapping[];
  tables: MigrationTableCounts;
  files: MigrationFileCounts;
}

function secureMode(target: string, mode: number): void {
  try {
    if ((fs.statSync(target).mode & 0o077) !== 0) fs.chmodSync(target, mode);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
}

function defaultWriteFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: DIR_MODE });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: FILE_MODE });
  try {
    secureMode(tmpPath, FILE_MODE);
    fs.renameSync(tmpPath, filePath);
    secureMode(filePath, FILE_MODE);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of temp file.
    }
    throw error;
  }
}

function readJsonFileIfPresent(filePath: string): { exists: boolean; raw: string; data: unknown } {
  if (!fs.existsSync(filePath)) return { exists: false, raw: "", data: null };
  const raw = fs.readFileSync(filePath, "utf8");
  return { exists: true, raw, data: JSON.parse(raw) };
}

function tableExists(db: Database, name: string): boolean {
  const row = db
    .prepare("select 1 as ok from sqlite_master where type = 'table' and name = ?")
    .get(name) as { ok: number } | undefined;
  return Boolean(row);
}

function columnExists(db: Database, table: string, column: string): boolean {
  if (!tableExists(db, table)) return false;
  const rows = db.prepare(`pragma table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function uniqueLegacyDisplayName(rawName: unknown, fallbackId: string, usedKeys: Set<string>): string {
  const truncatedId = fallbackId.trim().normalize("NFC").slice(0, PROVIDER_DISPLAY_NAME_MAX).trim();
  const base =
    normalizeProviderDisplayName(rawName)
    ?? normalizeProviderDisplayName(fallbackId)
    ?? normalizeProviderDisplayName(truncatedId)
    ?? "Provider";
  let candidate = base;
  let suffix = 2;
  while (usedKeys.has(providerDisplayNameKey(candidate))) {
    const tag = ` (${suffix++})`;
    const stem = base.slice(0, Math.max(1, PROVIDER_DISPLAY_NAME_MAX - tag.length)).trimEnd();
    candidate = `${stem}${tag}`;
  }
  usedKeys.add(providerDisplayNameKey(candidate));
  return candidate;
}

function toStoredProviderConfig(raw: JsonObject): StoredProviderConfig {
  return {
    baseURL: typeof raw.baseURL === "string" ? raw.baseURL : "",
    apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
    models: Array.isArray(raw.models) ? (raw.models as StoredProviderConfig["models"]) : [],
    ...(typeof raw.proxy === "string" && raw.proxy ? { proxy: raw.proxy } : {}),
    ...(typeof raw.organizationId === "string" ? { organizationId: raw.organizationId } : {}),
    ...(typeof raw.serviceTier === "string" ? { serviceTier: raw.serviceTier } : {}),
    ...(typeof raw.billing === "string" ? { billing: raw.billing as StoredProviderConfig["billing"] } : {}),
    ...(isJsonObject(raw.acp) ? { acp: raw.acp as unknown as StoredProviderConfig["acp"] } : {}),
    ...(typeof raw.quotaPauseBelowPercent === "number" ? { quotaPauseBelowPercent: raw.quotaPauseBelowPercent } : {})
  };
}

function mergeFlatOverlay(fileFlat: JsonObject, dbOverlay: JsonObject, dbProvidersAuthoritative: boolean): JsonObject {
  const merged: JsonObject = { ...fileFlat };
  if (isJsonObject(dbOverlay.models)) {
    const baseModels = isJsonObject(merged.models) ? { ...merged.models } : {};
    if (Object.hasOwn(dbOverlay.models, "default")) baseModels.default = dbOverlay.models.default;
    if (Object.hasOwn(dbOverlay.models, "prices")) baseModels.prices = dbOverlay.models.prices;
    if (dbProvidersAuthoritative || Object.hasOwn(dbOverlay.models, "providers")) {
      baseModels.providers = isJsonObject(dbOverlay.models.providers) ? dbOverlay.models.providers : {};
    }
    merged.models = baseModels;
  } else if (dbProvidersAuthoritative) {
    const baseModels = isJsonObject(merged.models) ? { ...merged.models } : {};
    baseModels.providers = {};
    merged.models = baseModels;
  }
  for (const key of [
    "agent",
    "memory",
    "voice",
    "webSearch",
    "notifications",
    "retention",
    "schedules",
    "skills"
  ] as const) {
    if (Object.hasOwn(dbOverlay, key)) merged[key] = dbOverlay[key];
  }
  return merged;
}

function rewriteModelRef(value: unknown, idMap: ReadonlyMap<string, string>): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return value;
  const oldId = trimmed.slice(0, slash).trim();
  const modelPart = trimmed.slice(slash + 1).trim();
  if (!oldId || !modelPart) return value;
  const newIdVal = idMap.get(oldId);
  if (!newIdVal) return value;
  return `${newIdVal}/${modelPart}`;
}

function rewriteSelection(value: unknown, idMap: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return rewriteModelRef(value, idMap);
  if (!isJsonObject(value)) return value;
  if (typeof value.model !== "string") return { ...value };
  return { ...value, model: rewriteModelRef(value.model, idMap) };
}

function rewriteSelectionArray(value: unknown, idMap: ReadonlyMap<string, string>): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => rewriteSelection(item, idMap));
}

function rewriteConfigRefs(
  flat: JsonObject,
  idMap: ReadonlyMap<string, string>,
  migratedProviders: JsonObject
): JsonObject {
  const next: JsonObject = structuredClone(flat);

  const models = isJsonObject(next.models) ? { ...next.models } : {};
  if (isJsonObject(models.default)) {
    const def = { ...models.default };
    if (typeof def.model === "string") def.model = rewriteModelRef(def.model, idMap);
    if (Array.isArray(def.modelFallbacks)) def.modelFallbacks = rewriteSelectionArray(def.modelFallbacks, idMap);
    if (Array.isArray(def.fallbacks)) def.fallbacks = rewriteSelectionArray(def.fallbacks, idMap);
    models.default = def;
  }
  models.providers = migratedProviders;
  next.models = models;

  if (isJsonObject(next.agent)) {
    const agent = { ...next.agent };
    for (const [route] of ROUTES) {
      const modelKey = `${route}Model`;
      const fallbacksKey = `${route}ModelFallbacks`;
      if (Object.hasOwn(agent, modelKey)) {
        agent[modelKey] = rewriteSelection(agent[modelKey], idMap);
      }
      if (Object.hasOwn(agent, fallbacksKey)) {
        agent[fallbacksKey] = rewriteSelectionArray(agent[fallbacksKey], idMap);
      }
    }
    next.agent = agent;
  }

  if (isJsonObject(next.memory) && isJsonObject(next.memory.embedding)) {
    const memory = { ...next.memory };
    const embedding = { ...next.memory.embedding };
    if (typeof embedding.model === "string") {
      embedding.model = rewriteModelRef(embedding.model, idMap);
    }
    memory.embedding = embedding;
    next.memory = memory;
  }

  if (isJsonObject(next.webSearch) && isJsonObject(next.webSearch.kinds)) {
    const webSearch = { ...next.webSearch };
    const kinds: JsonObject = { ...next.webSearch.kinds };
    for (const kind of SEARCH_KINDS) {
      const rawKind = kinds[kind.id];
      if (!isJsonObject(rawKind)) continue;
      const updatedKind: JsonObject = { ...rawKind };
      for (const field of kind.fields) {
        const val = updatedKind[field.key];
        if (typeof val !== "string" || !val.trim()) continue;
        if (field.type === "model") {
          updatedKind[field.key] = rewriteModelRef(val, idMap);
        } else if (field.type === "provider") {
          const mapped = idMap.get(val.trim());
          if (mapped) updatedKind[field.key] = mapped;
        }
      }
      kinds[kind.id] = updatedKind;
    }
    webSearch.kinds = kinds;
    next.webSearch = webSearch;
  }

  return next;
}

function collectAppSections(flat: JsonObject): Array<[AppSettingsSection, JsonObject]> {
  const sections: Array<[AppSettingsSection, JsonObject]> = [];
  if (isJsonObject(flat.models)) {
    if (isJsonObject(flat.models.default)) {
      sections.push(["models_default", flat.models.default]);
    }
    if (isJsonObject(flat.models.prices)) {
      sections.push(["models_prices", flat.models.prices]);
    }
  }
  const map: ReadonlyArray<readonly [keyof JsonObject & string, AppSettingsSection]> = [
    ["agent", "agent"],
    ["memory", "memory"],
    ["voice", "voice"],
    ["webSearch", "web_search"],
    ["notifications", "notifications"],
    ["retention", "retention"],
    ["schedules", "schedules"],
    ["skills", "skills"]
  ];
  for (const [flatKey, section] of map) {
    const val = flat[flatKey];
    if (isJsonObject(val)) sections.push([section, val]);
  }
  return sections;
}

function trimBootstrapConfig(rawFileConfig: JsonObject): { trimmed: JsonObject; removedAppKeys: boolean } {
  const trimmed: JsonObject = {};
  let removedAppKeys = false;
  for (const [key, value] of Object.entries(rawFileConfig)) {
    if (BOOTSTRAP_KEY_SET.has(key)) {
      trimmed[key] = value;
    } else if (APP_FILE_KEY_SET.has(key) || DROPPED_LEGACY_KEY_SET.has(key)) {
      removedAppKeys = true;
    }
  }
  return { trimmed, removedAppKeys };
}

function rewriteAuthJson(data: unknown, idMap: ReadonlyMap<string, string>): { updated: boolean; next: JsonObject } {
  if (!isJsonObject(data)) return { updated: false, next: {} };
  const next: JsonObject = structuredClone(data);
  let updated = false;

  if (isJsonObject(next.registrations)) {
    const regs: JsonObject = {};
    for (const [key, val] of Object.entries(next.registrations)) {
      const mapped = idMap.get(key);
      if (mapped) {
        if (!Object.hasOwn(next.registrations, mapped)) {
          regs[mapped] = val;
        }
        updated = true;
      } else {
        regs[key] = val;
      }
    }
    next.registrations = regs;
  }

  if (isJsonObject(next.profiles)) {
    const profiles: JsonObject = {};
    for (const [key, val] of Object.entries(next.profiles)) {
      const suffix = ":default";
      if (key.endsWith(suffix)) {
        const oldProvider = key.slice(0, -suffix.length);
        const mapped = idMap.get(oldProvider);
        if (mapped) {
          const targetKey = `${mapped}${suffix}`;
          if (!Object.hasOwn(next.profiles, targetKey)) {
            profiles[targetKey] = val;
          }
          updated = true;
          continue;
        }
      }
      profiles[key] = val;
    }
    next.profiles = profiles;
  }

  return { updated, next };
}

function rewriteKiloModelApisJson(data: unknown, idMap: ReadonlyMap<string, string>): { updated: boolean; next: JsonObject } {
  if (!isJsonObject(data)) return { updated: false, next: {} };
  const next: JsonObject = structuredClone(data);
  let updated = false;
  if (isJsonObject(next.apis)) {
    const apis: JsonObject = {};
    for (const [key, val] of Object.entries(next.apis)) {
      const mapped = idMap.get(key);
      if (mapped) {
        if (!Object.hasOwn(next.apis, mapped)) {
          apis[mapped] = val;
        }
        updated = true;
      } else {
        apis[key] = val;
      }
    }
    next.apis = apis;
  }
  return { updated, next };
}

function rewritePricingSeenKey(key: string, idMap: ReadonlyMap<string, string>): string | null {
  if (key.startsWith("conn:")) {
    const oldId = key.slice("conn:".length);
    const mapped = idMap.get(oldId);
    return mapped ? `conn:${mapped}` : null;
  }
  if (key.startsWith("clear:")) {
    try {
      const parsed = JSON.parse(key.slice("clear:".length)) as unknown;
      if (isJsonObject(parsed) && typeof parsed.name === "string") {
        const mapped = idMap.get(parsed.name);
        if (mapped) return `clear:${JSON.stringify({ ...parsed, name: mapped })}`;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function countDatabaseChanges(db: Database | null, idMap: ReadonlyMap<string, string>): MigrationTableCounts {
  const counts: MigrationTableCounts = {
    agentThreads: 0,
    agentCacheSealState: 0,
    agentIdleCompactionClocks: 0,
    agentMessages: 0,
    llmCalls: 0,
    pricingSeen: 0,
    activitySlicesCleared: 0,
    agentAcpSessions: 0,
    memoryEmbeddings: 0
  };
  if (!db || idMap.size === 0) return counts;

  if (tableExists(db, "activity_slices")) {
    counts.activitySlicesCleared = (db.prepare("select count(*) as n from activity_slices").get() as { n: number }).n;
  }

  if (tableExists(db, "agent_threads")) {
    const rows = db
      .prepare("select model_override from agent_threads where model_override is not null")
      .all() as Array<{ model_override: string }>;
    for (const row of rows) {
      if (rewriteModelRef(row.model_override, idMap) !== row.model_override) counts.agentThreads += 1;
    }
  }

  if (tableExists(db, "agent_cache_seal_state")) {
    const rows = db.prepare("select connection from agent_cache_seal_state").all() as Array<{ connection: string }>;
    for (const row of rows) {
      if (idMap.has(row.connection)) counts.agentCacheSealState += 1;
    }
  }

  if (tableExists(db, "agent_idle_compaction_clocks")) {
    const rows = db
      .prepare("select candidate_key from agent_idle_compaction_clocks")
      .all() as Array<{ candidate_key: string }>;
    for (const row of rows) {
      const nul = row.candidate_key.indexOf("\0");
      if (nul > 0 && idMap.has(row.candidate_key.slice(0, nul))) counts.agentIdleCompactionClocks += 1;
    }
  }

  if (tableExists(db, "agent_messages")) {
    const stmt = db.prepare(
      "select count(*) as n from agent_messages where role = 'assistant' and json_valid(content) = 1 and json_type(content, '$.writtenBy.provider') = 'text' and json_extract(content, '$.writtenBy.provider') = ?"
    );
    for (const oldId of idMap.keys()) {
      counts.agentMessages += (stmt.get(oldId) as { n: number }).n;
    }
  }

  if (tableExists(db, "llm_calls")) {
    const hasProviderId = columnExists(db, "llm_calls", "provider_id");
    const stmt = hasProviderId
      ? db.prepare("select count(*) as n from llm_calls where coalesce(provider_id, provider_name) = ?")
      : db.prepare("select count(*) as n from llm_calls where provider_name = ?");
    for (const oldId of idMap.keys()) {
      counts.llmCalls += (stmt.get(oldId) as { n: number }).n;
    }
  }

  if (tableExists(db, "pricing_seen")) {
    const rows = db.prepare("select key from pricing_seen").all() as Array<{ key: string }>;
    for (const row of rows) {
      if (rewritePricingSeenKey(row.key, idMap) !== null) counts.pricingSeen += 1;
    }
  }

  if (tableExists(db, "agent_acp_sessions")) {
    const rows = db.prepare("select backend_key from agent_acp_sessions").all() as Array<{ backend_key: string }>;
    for (const row of rows) {
      const colon = row.backend_key.indexOf(":");
      if (colon > 0 && idMap.has(row.backend_key.slice(0, colon))) counts.agentAcpSessions += 1;
    }
  }

  if (tableExists(db, "memory_embeddings")) {
    const rows = db.prepare("select model from memory_embeddings").all() as Array<{ model: string }>;
    for (const row of rows) {
      if (rewriteModelRef(row.model, idMap) !== row.model) counts.memoryEmbeddings += 1;
    }
  }

  return counts;
}

function applyDatabaseMigrations(
  db: Database,
  idMap: ReadonlyMap<string, string>,
  acpBackendKeyMap: ReadonlyMap<string, string>
): MigrationTableCounts {
  const counts: MigrationTableCounts = {
    agentThreads: 0,
    agentCacheSealState: 0,
    agentIdleCompactionClocks: 0,
    agentMessages: 0,
    llmCalls: 0,
    pricingSeen: 0,
    activitySlicesCleared: 0,
    agentAcpSessions: 0,
    memoryEmbeddings: 0
  };

  if (idMap.size === 0) return counts;

  if (tableExists(db, "activity_slices")) {
    counts.activitySlicesCleared = db.prepare("delete from activity_slices").run().changes;
  }
  if (tableExists(db, "activity_slice_changes")) {
    db.prepare("delete from activity_slice_changes").run();
  }
  if (tableExists(db, "activity_rollup_state")) {
    db.prepare("update activity_rollup_state set checked = null where id = 1").run();
  }

  if (tableExists(db, "agent_threads")) {
    const rows = db
      .prepare("select id, model_override from agent_threads where model_override is not null")
      .all() as Array<{ id: string; model_override: string }>;
    const update = db.prepare("update agent_threads set model_override = ? where id = ?");
    for (const row of rows) {
      const next = rewriteModelRef(row.model_override, idMap);
      if (typeof next === "string" && next !== row.model_override) {
        update.run(next, row.id);
        counts.agentThreads += 1;
      }
    }
  }

  if (tableExists(db, "agent_cache_seal_state")) {
    const rows = db
      .prepare("select connection, model, updated_at from agent_cache_seal_state")
      .all() as Array<{ connection: string; model: string; updated_at: number }>;
    const existsTarget = db.prepare(
      "select updated_at from agent_cache_seal_state where connection = ? and model = ?"
    );
    const delRow = db.prepare("delete from agent_cache_seal_state where connection = ? and model = ?");
    const moveRow = db.prepare(
      "update agent_cache_seal_state set connection = ? where connection = ? and model = ?"
    );
    for (const row of rows) {
      const mapped = idMap.get(row.connection);
      if (!mapped) continue;
      const target = existsTarget.get(mapped, row.model) as { updated_at: number } | undefined;
      if (target) {
        if (row.updated_at > target.updated_at) {
          delRow.run(mapped, row.model);
          moveRow.run(mapped, row.connection, row.model);
        } else {
          delRow.run(row.connection, row.model);
        }
      } else {
        moveRow.run(mapped, row.connection, row.model);
      }
      counts.agentCacheSealState += 1;
    }
  }

  if (tableExists(db, "agent_idle_compaction_clocks")) {
    const rows = db
      .prepare("select thread_id, candidate_key from agent_idle_compaction_clocks")
      .all() as Array<{ thread_id: string; candidate_key: string }>;
    const update = db.prepare("update agent_idle_compaction_clocks set candidate_key = ? where thread_id = ?");
    for (const row of rows) {
      const nul = row.candidate_key.indexOf("\0");
      if (nul <= 0) continue;
      const mapped = idMap.get(row.candidate_key.slice(0, nul));
      if (!mapped) continue;
      update.run(`${mapped}${row.candidate_key.slice(nul)}`, row.thread_id);
      counts.agentIdleCompactionClocks += 1;
    }
  }

  if (tableExists(db, "agent_messages")) {
    const update = db.prepare(
      "update agent_messages set content = json_set(content, '$.writtenBy.provider', ?) where role = 'assistant' and json_valid(content) = 1 and json_type(content, '$.writtenBy.provider') = 'text' and json_extract(content, '$.writtenBy.provider') = ?"
    );
    for (const [oldId, newIdVal] of idMap) {
      counts.agentMessages += update.run(newIdVal, oldId).changes;
    }
  }

  if (tableExists(db, "llm_calls")) {
    const update = db.prepare(
      "update llm_calls set provider_id = ? where coalesce(provider_id, provider_name) = ?"
    );
    for (const [oldId, newIdVal] of idMap) {
      counts.llmCalls += update.run(newIdVal, oldId).changes;
    }
  }

  if (tableExists(db, "pricing_seen")) {
    const rows = db.prepare("select key, value from pricing_seen").all() as Array<{ key: string; value: string }>;
    const del = db.prepare("delete from pricing_seen where key = ?");
    const upsert = db.prepare("insert or replace into pricing_seen (key, value) values (?, ?)");
    for (const row of rows) {
      const nextKey = rewritePricingSeenKey(row.key, idMap);
      if (nextKey !== null) {
        del.run(row.key);
        upsert.run(nextKey, row.value);
        counts.pricingSeen += 1;
      }
    }
  }

  if (tableExists(db, "agent_acp_sessions")) {
    const rows = db
      .prepare("select thread_id, backend_key from agent_acp_sessions")
      .all() as Array<{ thread_id: string; backend_key: string }>;
    const update = db.prepare("update agent_acp_sessions set backend_key = ? where thread_id = ?");
    const del = db.prepare("delete from agent_acp_sessions where thread_id = ?");
    for (const row of rows) {
      const colon = row.backend_key.indexOf(":");
      if (colon <= 0) continue;
      const oldProviderId = row.backend_key.slice(0, colon);
      if (!idMap.has(oldProviderId)) continue;
      // Only sessions matching the provider's current normalized ACP config are
      // recomputed to the new hash; stale sessions from older CLI configs are
      // removed rather than falsely promoted.
      const recomputed = acpBackendKeyMap.get(row.backend_key);
      if (recomputed) {
        update.run(recomputed, row.thread_id);
      } else {
        del.run(row.thread_id);
      }
      counts.agentAcpSessions += 1;
    }
  }

  if (tableExists(db, "memory_embeddings")) {
    const rows = db
      .prepare("select entry_id, model from memory_embeddings")
      .all() as Array<{ entry_id: string; model: string }>;
    const existsTarget = db.prepare("select 1 as ok from memory_embeddings where entry_id = ? and model = ?");
    const del = db.prepare("delete from memory_embeddings where entry_id = ? and model = ?");
    const update = db.prepare("update memory_embeddings set model = ? where entry_id = ? and model = ?");
    for (const row of rows) {
      const nextModel = rewriteModelRef(row.model, idMap);
      if (typeof nextModel !== "string" || nextModel === row.model) continue;
      if (existsTarget.get(row.entry_id, nextModel)) {
        del.run(row.entry_id, row.model);
      } else {
        update.run(nextModel, row.entry_id, row.model);
      }
      counts.memoryEmbeddings += 1;
    }
  }

  return counts;
}

function readMigrationJournal(journalPath: string): MigrationJournal | null {
  if (!fs.existsSync(journalPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Found unreadable migration journal at ${journalPath}: ${error instanceof Error ? error.message : String(error)}. Restore from backup before retrying.`
    );
  }
  if (
    !isJsonObject(parsed)
    || typeof parsed.txToken !== "string"
    || !parsed.txToken.trim()
    || !Array.isArray(parsed.idMap)
    || typeof parsed.trimConfig !== "boolean"
  ) {
    throw new Error(`Found invalid migration journal at ${journalPath}. Restore from backup before retrying.`);
  }
  const idMap: Array<[string, string]> = [];
  for (const entry of parsed.idMap) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || typeof entry[1] !== "string") {
      throw new Error(`Found invalid migration journal idMap at ${journalPath}. Restore from backup before retrying.`);
    }
    idMap.push([entry[0], entry[1]]);
  }
  return { txToken: parsed.txToken, idMap, trimConfig: parsed.trimConfig };
}

function readCommittedMigrationTxToken(db: Database): string | null {
  if (!tableExists(db, "app_settings")) return null;
  const row = db
    .prepare("select value_json from app_settings where section = ?")
    .get(MIGRATION_TX_SECTION) as { value_json: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value_json) as unknown;
    return isJsonObject(parsed) && typeof parsed.token === "string" ? parsed.token : null;
  } catch {
    return null;
  }
}

function setCommittedMigrationTxToken(db: Database, token: string): void {
  db.prepare(`
    insert into app_settings (section, value_json, updated_at)
    values (?, ?, ?)
    on conflict (section) do update set value_json = excluded.value_json, updated_at = excluded.updated_at
  `).run(MIGRATION_TX_SECTION, JSON.stringify({ token }), new Date().toISOString());
}

function clearCommittedMigrationTxToken(db: Database): void {
  if (!tableExists(db, "app_settings")) return;
  db.prepare("delete from app_settings where section = ?").run(MIGRATION_TX_SECTION);
}

function createBackup(dataDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(dataDir, "backups", `pre-sqlite-migration-${stamp}`);
  fs.mkdirSync(path.join(dataDir, "backups"), { recursive: true, mode: DIR_MODE });
  secureMode(path.join(dataDir, "backups"), DIR_MODE);
  fs.mkdirSync(backupDir, { recursive: true, mode: DIR_MODE });
  secureMode(backupDir, DIR_MODE);

  const candidates = [
    "config.json",
    "mandate.db",
    "mandate.db-wal",
    "mandate.db-shm",
    "auth.json",
    "cindy-auth.json",
    "kilo-model-apis.json"
  ];
  for (const name of candidates) {
    const src = path.join(dataDir, name);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(backupDir, name);
    fs.copyFileSync(src, dst);
    secureMode(dst, FILE_MODE);
  }
  return backupDir;
}

function verifyPostMigrationIntegrity(
  dataDir: string,
  db: Database,
  providerStore: ProviderStore,
  appSettingsStore: AppSettingsStore,
  idMap: ReadonlyMap<string, string>
): void {
  if (readCommittedMigrationTxToken(db) !== null) {
    throw new Error(`Post-migration app_settings still contains "${MIGRATION_TX_SECTION}".`);
  }
  const journalFile = path.join(dataDir, MIGRATION_JOURNAL_FILE);
  if (fs.existsSync(journalFile)) {
    throw new Error(`Post-migration journal "${MIGRATION_JOURNAL_FILE}" was not removed.`);
  }

  const configFile = configPath(dataDir);
  if (fs.existsSync(configFile)) {
    const parsedConfig = JSON.parse(fs.readFileSync(configFile, "utf8")) as unknown;
    if (!isJsonObject(parsedConfig)) throw new Error("Post-migration config.json is not a JSON object.");
    const problems = configFileProblems(parsedConfig);
    if (problems.length > 0) throw ConfigFileError.invalid(configFile, problems);
    for (const appKey of APP_CONFIG_FILE_KEYS) {
      if (Object.hasOwn(parsedConfig, appKey)) {
        throw new Error(`Post-migration config.json still contains application key "${appKey}".`);
      }
    }
    for (const droppedKey of DROPPED_LEGACY_CONFIG_KEYS) {
      if (Object.hasOwn(parsedConfig, droppedKey)) {
        throw new Error(`Post-migration config.json still contains dropped legacy key "${droppedKey}".`);
      }
    }
  }

  if (!appSettingsStore.isProvidersManaged()) {
    throw new Error(`Post-migration app_settings is missing "${PROVIDERS_MANAGED_SECTION}" authority marker.`);
  }

  const dbOverlay = appSettingsStore.toFlatOverlay(providerStore.toConfigRecord(), providerStore.orderedIds());
  loadConfig(dataDir, createConfigStore(dataDir), {
    dbOverlay,
    dbProvidersAuthoritative: true
  });

  if (idMap.size > 0) {
    const residual = countDatabaseChanges(db, idMap);
    const leaked = Object.entries(residual).filter(([key, value]) => key !== "activitySlicesCleared" && value > 0);
    if (leaked.length > 0) {
      throw new Error(
        `Post-migration integrity check found remaining legacy references: ${leaked.map(([k, v]) => `${k}=${v}`).join(", ")}`
      );
    }

    const authFile = readJsonFileIfPresent(path.join(dataDir, "auth.json"));
    if (authFile.exists && rewriteAuthJson(authFile.data, idMap).updated) {
      throw new Error("Post-migration auth.json still contains legacy provider keys.");
    }

    const cindyAuthFile = readJsonFileIfPresent(path.join(dataDir, "cindy-auth.json"));
    if (cindyAuthFile.exists && rewriteAuthJson(cindyAuthFile.data, idMap).updated) {
      throw new Error("Post-migration cindy-auth.json still contains legacy provider keys.");
    }

    const kiloFile = readJsonFileIfPresent(path.join(dataDir, "kilo-model-apis.json"));
    if (kiloFile.exists && rewriteKiloModelApisJson(kiloFile.data, idMap).updated) {
      throw new Error("Post-migration kilo-model-apis.json still contains legacy provider keys.");
    }
  }
}

function openReadOnlySqlite(dbPath: string): { db: Database; close: () => void } {
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  let walHasData = false;
  try {
    walHasData = fs.statSync(walPath).size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // A checkpointed WAL-mode database without a non-empty `-wal` fails plain
  // `SQLITE_OPEN_READONLY` with SQLITE_CANTOPEN unless opened with `immutable=1`.
  // Only use `immutable=1` when no non-empty `-wal` exists so uncheckpointed WAL
  // frames are never skipped.
  if (!walHasData) {
    const db = new Database(`${pathToFileURL(dbPath).href}?immutable=1`, { readonly: true });
    let closed = false;
    return {
      db,
      close: () => {
        if (closed) return;
        closed = true;
        db.close();
      }
    };
  }

  // When a non-empty `-wal` exists without a writable `-shm` sidecar, opening
  // `dbPath` directly either creates `-shm` inside `dataDir` (violating
  // dry-run's read-only guarantee) or fails on read-only snapshots. Inspect a
  // private temporary copy so WAL frames remain visible without writing to
  // `dataDir`.
  let shmWritable = false;
  try {
    fs.accessSync(shmPath, fs.constants.R_OK | fs.constants.W_OK);
    shmWritable = true;
  } catch {
    shmWritable = false;
  }
  if (!shmWritable) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-migrate-ro-"));
    fs.chmodSync(tmpDir, DIR_MODE);
    const cleanup = () => fs.rmSync(tmpDir, { recursive: true, force: true });
    try {
      const tmpDbPath = path.join(tmpDir, "mandate.db");
      const tmpWalPath = `${tmpDbPath}-wal`;
      fs.copyFileSync(dbPath, tmpDbPath);
      fs.copyFileSync(walPath, tmpWalPath);
      fs.chmodSync(tmpDbPath, FILE_MODE);
      fs.chmodSync(tmpWalPath, FILE_MODE);
      const db = new Database(tmpDbPath, { readonly: true });
      let closed = false;
      return {
        db,
        close: () => {
          if (closed) return;
          closed = true;
          try {
            db.close();
          } finally {
            cleanup();
          }
        }
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  const db = new Database(dbPath, { readonly: true });
  let closed = false;
  return {
    db,
    close: () => {
      if (closed) return;
      closed = true;
      db.close();
    }
  };
}

function readExistingSqliteStateReadOnly(dbPath: string): {
  db: Database | null;
  close: () => void;
  providersManaged: boolean;
  dbOverlay: JsonObject;
  existingProviderOrder: string[];
} {
  if (!fs.existsSync(dbPath)) {
    return { db: null, close: () => {}, providersManaged: false, dbOverlay: {}, existingProviderOrder: [] };
  }
  const handle = openReadOnlySqlite(dbPath);
  const { db, close } = handle;
  try {
    const hasProvidersTable = tableExists(db, "model_providers");
    const hasSettingsTable = tableExists(db, "app_settings");
    const providerStore = hasProvidersTable ? new ProviderStore(db) : null;
    const appSettingsStore = hasSettingsTable ? new AppSettingsStore(db) : null;
    const providersManaged = Boolean(
      appSettingsStore?.isProvidersManaged() || (providerStore && providerStore.count() > 0)
    );
    const existingProviderOrder = providerStore ? providerStore.orderedIds() : [];
    const providersRecord = providersManaged && providerStore ? providerStore.toConfigRecord() : undefined;
    const dbOverlay = appSettingsStore
      ? appSettingsStore.toFlatOverlay(providersRecord, providersManaged ? existingProviderOrder : undefined)
      : (providersRecord ? { models: { providers: providersRecord, providerOrder: existingProviderOrder } } : {});
    return { db, close, providersManaged, dbOverlay, existingProviderOrder };
  } catch (error) {
    close();
    throw error;
  }
}

/**
 * Migrates a Mandate data directory from legacy `config.json` (and legacy-keyed
 * SQLite provider rows) to SQLite-backed application settings + immutable `prv_`
 * provider IDs with mutable display names.
 */
export async function migrateDataDirToSqlite(options: MigrateDataDirOptions = {}): Promise<MigrationResult> {
  const rawDir = options.dataDir !== undefined ? expandHome(options.dataDir.trim()) : resolveDataDir();
  if (!rawDir) {
    throw new Error("dataDir must be a non-empty directory path");
  }
  const dataDir = path.resolve(rawDir);
  const dryRun = options.dryRun === true;
  const backup = options.backup !== false;
  const generateId = options.generateId ?? (() => newId("prv"));
  const writeFileAtomic = options.writeFileAtomic ?? defaultWriteFileAtomic;

  const cfgPath = configPath(dataDir);
  const dbPath = path.join(dataDir, "mandate.db");
  const authPath = path.join(dataDir, "auth.json");
  const cindyAuthPath = path.join(dataDir, "cindy-auth.json");
  const kiloPath = path.join(dataDir, "kilo-model-apis.json");
  const journalPath = path.join(dataDir, MIGRATION_JOURNAL_FILE);

  const readValidatedConfig = (): { exists: boolean; raw: string; data: JsonObject } => {
    let parsed: { exists: boolean; raw: string; data: unknown };
    try {
      parsed = readJsonFileIfPresent(cfgPath);
    } catch (error) {
      if (error instanceof SyntaxError) throw ConfigFileError.syntax(cfgPath, error.message);
      throw error;
    }
    if (parsed.exists) {
      if (!isJsonObject(parsed.data)) {
        throw ConfigFileError.notAnObject(cfgPath);
      }
      const problems = configFileProblems(parsed.data);
      if (problems.length > 0) throw ConfigFileError.invalid(cfgPath, problems);
    }
    return { exists: parsed.exists, raw: parsed.raw, data: isJsonObject(parsed.data) ? parsed.data : {} };
  };

  // Validate config.json before acquiring the lock so invalid files fail fast
  // without creating server.lock or directories.
  readValidatedConfig();

  let dirLock: DataDirLock | null = null;
  if (!dryRun) {
    dirLock = await lockDataDir(dataDir, { waitMs: 0 });
    if (!dirLock) {
      throw new Error(
        `Data directory "${dataDir}" is locked by another Mandate process. Stop Mandate before migrating.`
      );
    }
  }

  try {
    // Check for an interrupted previous migration before reading/planning.
    const existingJournal = readMigrationJournal(journalPath);
    if (existingJournal) {
      const checkRo = readExistingSqliteStateReadOnly(dbPath);
      let committedToken: string | null;
      try {
        committedToken = checkRo.db ? readCommittedMigrationTxToken(checkRo.db) : null;
      } finally {
        checkRo.close();
      }

      if (committedToken === existingJournal.txToken) {
        if (dryRun) {
          throw new Error(
            `Found an interrupted migration in ${journalPath} whose SQLite transaction already committed. Re-run without --dry-run to complete companion file cleanup.`
          );
        }
        // Resume post-commit companion file rewrites idempotently using the
        // persisted journal idMap.
        const resumeIdMap = new Map<string, string>(existingJournal.idMap);
        const resumeAuth = readJsonFileIfPresent(authPath);
        const resumeCindyAuth = readJsonFileIfPresent(cindyAuthPath);
        const resumeKilo = readJsonFileIfPresent(kiloPath);
        const resumeConfig = readValidatedConfig();
        const authRes = resumeAuth.exists && resumeIdMap.size > 0
          ? rewriteAuthJson(resumeAuth.data, resumeIdMap)
          : { updated: false, next: {} as JsonObject };
        const cindyAuthRes = resumeCindyAuth.exists && resumeIdMap.size > 0
          ? rewriteAuthJson(resumeCindyAuth.data, resumeIdMap)
          : { updated: false, next: {} as JsonObject };
        const kiloRes = resumeKilo.exists && resumeIdMap.size > 0
          ? rewriteKiloModelApisJson(resumeKilo.data, resumeIdMap)
          : { updated: false, next: {} as JsonObject };
        const cfgTrim = resumeConfig.exists
          ? trimBootstrapConfig(resumeConfig.data)
          : { trimmed: resumeConfig.data, removedAppKeys: false };

        const resumeStore = new MandateStore(dataDir);
        try {
          const providerStore = new ProviderStore(resumeStore.db);
          const appSettingsStore = new AppSettingsStore(resumeStore.db);

          // An interrupted journal from an older version may not have imported
          // sections newly moved out of config.json (schedules, skills).
          // Backfill any missing sections into SQLite BEFORE trimming config.json.
          const backfilledSections: AppSettingsSection[] = [];
          if (cfgTrim.removedAppKeys && resumeConfig.exists) {
            const resumeFlat = flatFromFile(withoutNulls(resumeConfig.data));
            const movedSections: ReadonlyArray<readonly [string, AppSettingsSection]> = [
              ["schedules", "schedules"],
              ["skills", "skills"]
            ];
            const missing: Array<[AppSettingsSection, JsonObject]> = [];
            for (const [flatKey, section] of movedSections) {
              const val = resumeFlat[flatKey];
              if (isJsonObject(val) && appSettingsStore.getSection(section) === null) {
                missing.push([section, val]);
              }
            }
            if (missing.length > 0) {
              resumeStore.db.transaction(() => {
                for (const [section, val] of missing) {
                  appSettingsStore.setSection(section, val);
                  backfilledSections.push(section);
                }
              }).immediate();
            }
          }

          if (authRes.updated) {
            writeFileAtomic(authPath, `${JSON.stringify(authRes.next, null, 2)}\n`);
          }
          if (cindyAuthRes.updated) {
            writeFileAtomic(cindyAuthPath, `${JSON.stringify(cindyAuthRes.next, null, 2)}\n`);
          }
          if (kiloRes.updated) {
            writeFileAtomic(kiloPath, JSON.stringify(kiloRes.next));
          }
          if (cfgTrim.removedAppKeys && resumeConfig.exists) {
            writeFileAtomic(cfgPath, `${JSON.stringify(cfgTrim.trimmed, null, 2)}\n`);
          }

          clearCommittedMigrationTxToken(resumeStore.db);
          fs.rmSync(journalPath, { force: true });
          resumeStore.db.exec("pragma wal_checkpoint(truncate)");
          secureMode(dataDir, DIR_MODE);
          secureMode(dbPath, FILE_MODE);
          secureMode(`${dbPath}-wal`, FILE_MODE);
          secureMode(`${dbPath}-shm`, FILE_MODE);
          verifyPostMigrationIntegrity(
            dataDir,
            resumeStore.db,
            providerStore,
            appSettingsStore,
            resumeIdMap
          );
          const reverseOldByNew = new Map<string, string>(
            existingJournal.idMap.map(([oldId, newIdVal]) => [newIdVal, oldId])
          );
          return {
            dataDir,
            dryRun: false,
            alreadyMigrated: false,
            backupDir: null,
            providers: providerStore.list().map((row) => ({
              oldId: reverseOldByNew.get(row.id) ?? row.id,
              newId: row.id,
              displayName: row.name,
              type: row.type
            })),
            tables: {
              agentThreads: 0,
              agentCacheSealState: 0,
              agentIdleCompactionClocks: 0,
              agentMessages: 0,
              llmCalls: 0,
              pricingSeen: 0,
              activitySlicesCleared: 0,
              agentAcpSessions: 0,
              memoryEmbeddings: 0
            },
            files: {
              authJsonUpdated: authRes.updated,
              kiloModelApisUpdated: kiloRes.updated,
              configJsonTrimmed: cfgTrim.removedAppKeys && resumeConfig.exists,
              appSectionsWritten: backfilledSections
            }
          };
        } finally {
          resumeStore.db.close();
        }
      }

      // Journal exists, but SQLite never committed that transaction (crash
      // happened before COMMIT, so no companion files were touched). Clean up
      // the stale journal when running live and proceed with a fresh plan.
      if (!dryRun) {
        fs.rmSync(journalPath, { force: true });
      }
    }

    // Re-read every input under the directory lock so planning cannot observe
    // a stale snapshot from an overlapping migration or server run.
    const configFile = readValidatedConfig();
    const rawFileConfig: JsonObject = configFile.data;
    const fileFlat = flatFromFile(withoutNulls(rawFileConfig));
    const { trimmed: trimmedFileConfig, removedAppKeys } = trimBootstrapConfig(rawFileConfig);

    const authFile = readJsonFileIfPresent(authPath);
    const cindyAuthFile = readJsonFileIfPresent(cindyAuthPath);
    const kiloFile = readJsonFileIfPresent(kiloPath);

    const ro = readExistingSqliteStateReadOnly(dbPath);
    try {
    const effectiveFlat = mergeFlatOverlay(fileFlat, ro.dbOverlay, ro.providersManaged);
    const effectiveModels = isJsonObject(effectiveFlat.models) ? effectiveFlat.models : {};
    const effectiveProviders = isJsonObject(effectiveModels.providers) ? effectiveModels.providers : {};

    const allocatedIds = new Set<string>(Object.keys(effectiveProviders));
    const usedNameKeys = new Set<string>();
    const idMap = new Map<string, string>();
    const acpBackendKeyMap = new Map<string, string>();
    const providersPlan: Array<{
      mapping: ProviderMigrationMapping;
      config: StoredProviderConfig;
      sortOrder: number;
    }> = [];
    const migratedProvidersFlat: JsonObject = {};

    const orderedOldIds = [
      ...ro.existingProviderOrder.filter((id) => Object.hasOwn(effectiveProviders, id)),
      ...Object.keys(effectiveProviders).filter((id) => !ro.existingProviderOrder.includes(id))
    ];

    for (let i = 0; i < orderedOldIds.length; i++) {
      const oldId = orderedOldIds[i]!;
      const raw = effectiveProviders[oldId];
      if (!isJsonObject(raw) || typeof raw.type !== "string") continue;
      const type = normalizeProviderType(raw.type);
      if (!type) continue;

      let targetId = oldId;
      if (!oldId.startsWith("prv_")) {
        do {
          targetId = generateId();
        } while (!isValidProviderName(targetId) || allocatedIds.has(targetId));
        allocatedIds.add(targetId);
        idMap.set(oldId, targetId);
      }
      const displayName = uniqueLegacyDisplayName(raw.name, oldId, usedNameKeys);
      const storedConfig = toStoredProviderConfig(raw);
      if (type === "acp" && oldId !== targetId) {
        const normalizedAcp = normalizeAcpProviderConfig(storedConfig.acp);
        acpBackendKeyMap.set(
          acpBackendKey(oldId, normalizedAcp),
          acpBackendKey(targetId, normalizedAcp)
        );
      }
      providersPlan.push({
        mapping: { oldId, newId: targetId, displayName, type },
        config: storedConfig,
        sortOrder: i
      });
      migratedProvidersFlat[targetId] = {
        name: displayName,
        type,
        ...storedConfig
      };
    }

    const rewrittenFlat = rewriteConfigRefs(
      effectiveFlat,
      idMap,
      migratedProvidersFlat
    );
    const appSections = collectAppSections(rewrittenFlat);
    const authRewrite = authFile.exists && idMap.size > 0
      ? rewriteAuthJson(authFile.data, idMap)
      : { updated: false, next: {} as JsonObject };
    const cindyAuthRewrite = cindyAuthFile.exists && idMap.size > 0
      ? rewriteAuthJson(cindyAuthFile.data, idMap)
      : { updated: false, next: {} as JsonObject };
    const kiloRewrite = kiloFile.exists && idMap.size > 0
      ? rewriteKiloModelApisJson(kiloFile.data, idMap)
      : { updated: false, next: {} as JsonObject };

    const alreadyMigrated =
      ro.providersManaged
      && idMap.size === 0
      && !removedAppKeys
      && !authRewrite.updated
      && !cindyAuthRewrite.updated
      && !kiloRewrite.updated;

    if (alreadyMigrated) {
      return {
        dataDir,
        dryRun,
        alreadyMigrated: true,
        backupDir: null,
        providers: providersPlan.map((p) => p.mapping),
        tables: {
          agentThreads: 0,
          agentCacheSealState: 0,
          agentIdleCompactionClocks: 0,
          agentMessages: 0,
          llmCalls: 0,
          pricingSeen: 0,
          activitySlicesCleared: 0,
          agentAcpSessions: 0,
          memoryEmbeddings: 0
        },
        files: {
          authJsonUpdated: false,
          kiloModelApisUpdated: false,
          configJsonTrimmed: false,
          appSectionsWritten: []
        }
      };
    }

    // Validate the post-migration config shape before making any changes.
    const candidateProblems = configFileProblems(fileFromFlat(rewrittenFlat));
    if (candidateProblems.length > 0) {
      throw ConfigFileError.invalid(cfgPath, candidateProblems);
    }

    if (dryRun) {
      const tableCounts = countDatabaseChanges(ro.db, idMap);
      return {
        dataDir,
        dryRun: true,
        alreadyMigrated: false,
        backupDir: null,
        providers: providersPlan.map((p) => p.mapping),
        tables: tableCounts,
        files: {
          authJsonUpdated: authRewrite.updated,
          kiloModelApisUpdated: kiloRewrite.updated,
          configJsonTrimmed: removedAppKeys,
          appSectionsWritten: appSections.map(([section]) => section)
        }
      };
    }

    // Close the read-only handle before taking backup and opening read-write.
    ro.close();
    const backupDir = backup ? createBackup(dataDir) : null;

    const store = new MandateStore(dataDir);
    try {
      const providerStore = new ProviderStore(store.db);
      const appSettingsStore = new AppSettingsStore(store.db);

      const txToken = crypto.randomUUID();
      const journal: MigrationJournal = {
        txToken,
        idMap: [...idMap.entries()],
        trimConfig: removedAppKeys && configFile.exists
      };
      // Persist the recovery journal (containing no secrets) BEFORE committing
      // SQLite or modifying any companion files.
      defaultWriteFileAtomic(journalPath, `${JSON.stringify(journal, null, 2)}\n`);

      let tableCounts!: MigrationTableCounts;
      const runTx = store.db.transaction(() => {
        // Rewrite provider rows cleanly (clear first so case-colliding or
        // renamed legacy rows never violate name_key uniqueness mid-loop).
        store.db.prepare("delete from model_providers").run();
        for (const item of providersPlan) {
          providerStore.create({
            id: item.mapping.newId,
            name: item.mapping.displayName,
            type: item.mapping.type,
            config: item.config,
            sortOrder: item.sortOrder
          });
        }
        appSettingsStore.markProvidersManaged();
        for (const [section, value] of appSections) {
          appSettingsStore.setSection(section, value);
        }

        tableCounts = applyDatabaseMigrations(store.db, idMap, acpBackendKeyMap);
        setCommittedMigrationTxToken(store.db, txToken);
      });

      // Phase 1: Commit SQLite BEFORE modifying any companion JSON files. If
      // COMMIT fails or the process is killed beforehand, SQLite rolls back and
      // every companion file remains completely untouched.
      try {
        runTx.immediate();
      } catch (txError) {
        try {
          fs.rmSync(journalPath, { force: true });
        } catch {
          // Stale journal without matching SQLite token is safely discarded on retry.
        }
        throw txError;
      }

      // Phase 2: Rewrite companion JSON files now that SQLite has durably
      // committed. If interrupted here (exception or SIGKILL), the journal +
      // committed txToken let the next run finish these idempotent writes cleanly.
      if (authRewrite.updated) {
        writeFileAtomic(authPath, `${JSON.stringify(authRewrite.next, null, 2)}\n`);
      }
      if (cindyAuthRewrite.updated) {
        writeFileAtomic(cindyAuthPath, `${JSON.stringify(cindyAuthRewrite.next, null, 2)}\n`);
      }
      if (kiloRewrite.updated) {
        writeFileAtomic(kiloPath, JSON.stringify(kiloRewrite.next));
      }
      if (removedAppKeys && configFile.exists) {
        writeFileAtomic(cfgPath, `${JSON.stringify(trimmedFileConfig, null, 2)}\n`);
      }

      // Phase 3: Clear recovery marker and journal once all files are updated.
      clearCommittedMigrationTxToken(store.db);
      fs.rmSync(journalPath, { force: true });

      store.db.exec("pragma wal_checkpoint(truncate)");
      secureMode(dataDir, DIR_MODE);
      secureMode(dbPath, FILE_MODE);
      secureMode(`${dbPath}-wal`, FILE_MODE);
      secureMode(`${dbPath}-shm`, FILE_MODE);

      verifyPostMigrationIntegrity(
        dataDir,
        store.db,
        providerStore,
        appSettingsStore,
        idMap
      );

      return {
        dataDir,
        dryRun: false,
        alreadyMigrated: false,
        backupDir,
        providers: providersPlan.map((p) => p.mapping),
        tables: tableCounts,
        files: {
          authJsonUpdated: authRewrite.updated,
          kiloModelApisUpdated: kiloRewrite.updated,
          configJsonTrimmed: removedAppKeys && configFile.exists,
          appSectionsWritten: appSections.map(([section]) => section)
        }
      };
    } finally {
      store.db.close();
    }
    } finally {
      ro.close();
    }
  } finally {
    dirLock?.release();
  }
}
