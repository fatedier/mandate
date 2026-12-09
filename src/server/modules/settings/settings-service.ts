import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  deleteCodexProviderAuth,
  getCodexAuthProfile,
  getCodexAuthStatus,
  type CodexAuthStorage
} from "../codex/codex-auth-store.js";
import {
  cancelCodexBrowserLogin,
  completeCodexBrowserLogin,
  getCodexBrowserLoginStatus,
  signOutCodex,
  startCodexBrowserLogin
} from "../codex/codex-oauth.js";
import {
  systemExternalOpener,
  type ExternalOpener
} from "../../platform/os/external-opener.js";
import type { HttpClient } from "../../platform/http/http-client.js";
import { resolveBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { createProxyHttpClient } from "../../platform/http/proxy-fetch.js";
import { configPath, createConfigStore } from "../../config/config-store.js";
import { loadConfig, providerDisplayName, type Config } from "../../config.js";
import { toolReviewAvailable } from "../../config/model-resolution.js";
import type { JsonStore } from "../../platform/storage/json-store.js";
import {
  PROVIDER_BASE_URL_DEFAULTS,
  PROVIDER_DISPLAY_NAME_MAX,
  TOOL_REVIEW_UNAVAILABLE,
  isValidProviderProxy,
  normalizeProviderDisplayName,
  normalizeProviderProxy,
  providerDisplayNameKey,
  supportsAcpQuota,
  type AcpProviderConfig,
  type ProviderSettings,
  type ProviderType,
  type SettingsConfigPayload
} from "../../../shared/settings.js";
import type { AcpProviderQuotaEntry, ProviderCheckResult } from "../../../shared/api-contracts.js";
import { errorText } from "../../../shared/error-text.js";
import { logError } from "../../platform/logger.js";
import { applySettingsConfigPatch } from "./config-schema.js";
import { applySingleProviderPatch } from "./config-section-patches.js";
import {
  assertValidAcpEnvPatch,
  isJsonObject,
  isValidProviderName,
  normalizeAcpProviderConfig,
  normalizeOptionalString,
  normalizeProviderType,
  type JsonObject
} from "../../config/normalizers.js";
import type { AcpProbeResult } from "../acp/acp-client-manager.js";
import { fetchAcpQuota, type AcpQuotaSnapshot } from "../acp/acp-quota.js";
import {
  fetchProviderModels,
  type ProviderModelsResult
} from "./provider-models.js";
import { buildSettingsConfigPayload } from "./settings-payload.js";
import type { KiloApi } from "../../config/kilo-model-apis.js";
import { ConfigFileError, configFileProblems } from "../../config/file-check.js";
import { fileFromFlat, flatFromFile } from "../../config/file-layout.js";
import {
  ProviderNotFoundError,
  type ProviderStore,
  type StoredProviderConfig
} from "./provider-store.js";
import type { AppSettingsStore } from "./app-settings-store.js";
import {
  ProviderInUseError,
  cleanupDeletedProviderData,
  findProviderReferences
} from "./provider-references.js";

export type SettingsChangeReason =
  | "config"
  | "provider-created"
  | "provider-updated"
  | "provider-renamed"
  | "provider-deleted";

interface SettingsServiceDeps {
  opener?: ExternalOpener;
  configStore?: JsonStore<JsonObject>;
  db?: Database;
  providerStore?: ProviderStore;
  appSettingsStore?: AppSettingsStore;
  codexAuthStore?: CodexAuthStorage;
  httpClient?: HttpClient;
  reloadConfig?: () => Config;
  /** Fast path when only a provider's display name changed: updates in-memory
   *  display name without evicting ACP sessions or clearing model pauses. */
  onProviderRenamed?: (providerId: string, nextName: string) => Config;
  /** Emits an SSE notification whenever settings or providers change. */
  onSettingsChanged?: (event: { reason: SettingsChangeReason; providerId?: string }) => void;
  /** A Kilo listing's per-model API tags, for the registry (a changed tag
   *  reloads the config). */
  onKiloModelApis?: (connection: string, apis: ReadonlyMap<string, KiloApi>) => void;
  /** The sign-in callback's port; 0 for any free one (tests). */
  codexCallbackPort?: number;
  /** Custom ACP prober for tests. */
  probeAcp?: (config: AcpProviderConfig) => Promise<AcpProbeResult>;
  /** Custom agy quota fetcher for tests. */
  fetchAgyQuota?: (config: AcpProviderConfig) => Promise<AcpQuotaSnapshot>;
}

const ACP_QUOTA_CACHE_TTL_MS = 2 * 60 * 1000;

export class SettingsService {
  private providerModelCache = new Map<string, { createdAt: number; result: ProviderModelsResult }>();
  /** Coalesces concurrent live model listings/checks for the same provider key
   *  (prevents double-spawning ACP subprocesses or duplicate upstream calls). */
  private inflightModelListings = new Map<string, Promise<ProviderModelsResult>>();
  private acpQuotaCache = new Map<string, { createdAt: number; entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> }>();
  private inflightAcpQuotas = new Map<string, Promise<AcpProviderQuotaEntry>>();
  private configGeneration = 0;
  /** Each provider's last check, with what it depended on. */
  private providerChecks = new Map<string, { key: string; at: number; result: ProviderCheckResult }>();

  constructor(private deps: SettingsServiceDeps = {}) {}

  private configStore(): JsonStore<JsonObject> {
    return this.deps.configStore ?? createConfigStore();
  }

  private isDbProvidersAuthoritative(): boolean {
    const { providerStore, appSettingsStore } = this.deps;
    if (!providerStore || !appSettingsStore) return false;
    return appSettingsStore.isProvidersManaged() || providerStore.count() > 0;
  }

  private readConfig(configStore = this.configStore()): Config {
    const { providerStore, appSettingsStore } = this.deps;
    if (providerStore && appSettingsStore) {
      const dbProvidersAuthoritative = this.isDbProvidersAuthoritative();
      const dbOverlay = appSettingsStore.toFlatOverlay(
        dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined
      );
      return loadConfig(undefined, configStore, { dbOverlay, dbProvidersAuthoritative });
    }
    return loadConfig(undefined, configStore);
  }

  private currentEffectiveFlat(configStore = this.configStore()): JsonObject {
    const fileFlat = flatFromFile(configStore.read());
    const { providerStore, appSettingsStore } = this.deps;
    if (!providerStore || !appSettingsStore) return fileFlat;
    const dbProvidersAuthoritative = this.isDbProvidersAuthoritative();
    const dbOverlay = appSettingsStore.toFlatOverlay(
      dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined
    );
    return mergeFlatOverlay(fileFlat, dbOverlay, dbProvidersAuthoritative);
  }

  /** Imports any legacy `config.json` providers into SQLite on the first
   *  provider-CRUD write before migration has run, so existing connections are
   *  never hidden when `providers_managed` flips to true. */
  private ensureLegacyProvidersInSqlite(configStore: JsonStore<JsonObject>): void {
    const { providerStore, appSettingsStore } = this.deps;
    if (!providerStore || !appSettingsStore) return;
    if (appSettingsStore.isProvidersManaged() || providerStore.count() > 0) return;
    const fileFlat = flatFromFile(configStore.read());
    const fileModels = isJsonObject(fileFlat.models) ? fileFlat.models : null;
    const fileProviders = fileModels && isJsonObject(fileModels.providers) ? fileModels.providers : null;
    if (!fileProviders || Object.keys(fileProviders).length === 0) return;
    let sortOrder = 0;
    const usedKeys = new Set<string>();
    for (const [id, raw] of Object.entries(fileProviders)) {
      if (!isJsonObject(raw) || typeof raw.type !== "string") continue;
      const displayName = uniqueLegacyDisplayName(raw.name, id, usedKeys);
      providerStore.create({
        id,
        name: displayName,
        type: raw.type,
        config: toStoredProviderConfig(raw),
        sortOrder: sortOrder++
      });
    }
  }

  private invalidateCaches(): void {
    this.configGeneration++;
    this.providerModelCache.clear();
    this.inflightModelListings.clear();
    this.acpQuotaCache.clear();
    this.inflightAcpQuotas.clear();
  }

  private payloadFor(config: Config, restartRequired: boolean, configStore = this.configStore()): SettingsConfigPayload {
    return buildSettingsConfigPayload(restartRequired, {
      config,
      configStore,
      appSettingsStore: this.deps.appSettingsStore,
      codexAuthStore: this.deps.codexAuthStore
    });
  }

  getConfigPayload(restartRequired: boolean): SettingsConfigPayload {
    const configStore = this.configStore();
    return this.payloadFor(this.readConfig(configStore), restartRequired, configStore);
  }

  updateConfig(payload: unknown): SettingsConfigPayload {
    const configStore = this.configStore();
    const before = this.readConfig(configStore);
    if (this.deps.providerStore && this.deps.appSettingsStore) {
      this.writeSqliteSettingsConfig(payload, configStore);
    } else {
      writeSettingsConfig(payload, configStore);
    }
    this.invalidateCaches();
    const after = this.deps.reloadConfig?.() ?? this.readConfig(configStore);
    this.deps.onSettingsChanged?.({ reason: "config" });
    return this.payloadFor(after, restartRequiredForConfigChange(before, after), configStore);
  }

  /** Creates a new provider in SQLite with an immutable `prv_` ID and unique display name. */
  createProvider(payload: unknown): { id: string; provider: ProviderSettings; config: SettingsConfigPayload } {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) {
      throw new Error("SQLite provider store is unavailable.");
    }
    if (!isJsonObject(payload)) throw new Error("provider payload must be an object");
    const displayName = normalizeProviderDisplayName(payload.name);
    if (!displayName) throw new Error("Provider name must be a single line of 1-60 characters.");

    const normalized = applySingleProviderPatch({}, { ...payload, name: displayName }, "provider");
    const configStore = this.configStore();
    const current = this.currentEffectiveFlat(configStore);
    const currentModels = isJsonObject(current.models) ? current.models : {};
    const currentProviders = isJsonObject(currentModels.providers) ? currentModels.providers : {};

    // Validate the resulting provider shape against the full config checker before writing.
    const candidateFlat: JsonObject = {
      ...current,
      models: { ...currentModels, providers: { ...currentProviders, prv_validate: normalized } }
    };
    const problems = configFileProblems(fileFromFlat(candidateFlat));
    if (problems.length > 0) throw ConfigFileError.invalid(configPath(), problems);

    const runTx = () => {
      this.ensureLegacyProvidersInSqlite(configStore);
      const createdRow = providerStore.create({
        name: displayName,
        type: String(normalized.type),
        config: toStoredProviderConfig(normalized)
      });
      this.maybePopulateInitialRoute(createdRow.id, normalized, current, appSettingsStore);
      return createdRow;
    };
    const created = db ? db.transaction(runTx)() : runTx();

    this.invalidateCaches();
    const after = this.deps.reloadConfig?.() ?? this.readConfig(configStore);
    this.deps.onSettingsChanged?.({ reason: "provider-created", providerId: created.id });
    const configPayload = this.payloadFor(after, false, configStore);
    return {
      id: created.id,
      provider: configPayload.models.providers[created.id]!,
      config: configPayload
    };
  }

  /** Updates an existing provider by immutable ID. Rename-only updates take a
   *  fast path that leaves ACP sessions, cache seals, and model pauses intact. */
  updateProvider(
    providerId: string,
    payload: unknown
  ): { id: string; provider: ProviderSettings; config: SettingsConfigPayload } {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) {
      throw new Error("SQLite provider store is unavailable.");
    }
    const id = providerId.trim();
    if (!id || !isValidProviderName(id)) throw new Error("providerId is invalid");
    if (!isJsonObject(payload)) throw new Error("provider payload must be an object");

    const configStore = this.configStore();
    const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
    const renameOnly = keys.length === 1 && keys[0] === "name";

    const runUpdateTx = (): { kind: "renamed"; name: string } | { kind: "updated" } => {
      this.ensureLegacyProvidersInSqlite(configStore);
      const existing = providerStore.getById(id);
      if (!existing) throw new ProviderNotFoundError(id);

      if (renameOnly) {
        const nextName = normalizeProviderDisplayName(payload.name);
        if (!nextName) throw new Error("Provider name must be a single line of 1-60 characters.");
        const renamed = providerStore.rename(id, nextName);
        return { kind: "renamed", name: renamed.name };
      }

      const existingFlat: JsonObject = {
        name: existing.name,
        type: existing.type,
        ...existing.config
      };
      const normalized = applySingleProviderPatch(existingFlat, payload, `models.providers.${id}`);
      const nextName = typeof normalized.name === "string" ? normalized.name : existing.name;
      normalized.name = nextName;

      const current = this.currentEffectiveFlat(configStore);
      const currentModels = isJsonObject(current.models) ? current.models : {};
      const currentProviders = isJsonObject(currentModels.providers) ? currentModels.providers : {};
      const nextFlat: JsonObject = {
        ...current,
        models: {
          ...currentModels,
          providers: { ...currentProviders, [id]: normalized }
        }
      };
      const problems = configFileProblems(fileFromFlat(nextFlat));
      if (problems.length > 0) throw ConfigFileError.invalid(configPath(), problems);

      let turnOffToolReview = false;
      if (
        isJsonObject(nextFlat.agent)
        && nextFlat.agent.toolReviewEnabled === true
        && !toolReviewAvailable(loadConfig(undefined, { read: () => fileFromFlat(nextFlat), write: () => {} }))
      ) {
        turnOffToolReview = true;
        nextFlat.agent = { ...nextFlat.agent, toolReviewEnabled: false };
      }

      providerStore.update(id, {
        name: nextName,
        type: String(normalized.type),
        config: toStoredProviderConfig(normalized)
      });
      if (turnOffToolReview && isJsonObject(nextFlat.agent)) {
        appSettingsStore.setSection("agent", nextFlat.agent);
      }
      this.maybePopulateInitialRoute(id, normalized, nextFlat, appSettingsStore);
      return { kind: "updated" };
    };

    const outcome = db ? db.transaction(runUpdateTx)() : runUpdateTx();
    if (outcome.kind === "renamed") {
      const after = this.deps.onProviderRenamed?.(id, outcome.name) ?? this.readConfig(configStore);
      this.deps.onSettingsChanged?.({ reason: "provider-renamed", providerId: id });
      const configPayload = this.payloadFor(after, false, configStore);
      return {
        id,
        provider: configPayload.models.providers[id]!,
        config: configPayload
      };
    }

    this.invalidateCaches();
    const after = this.deps.reloadConfig?.() ?? this.readConfig(configStore);
    this.deps.onSettingsChanged?.({ reason: "provider-updated", providerId: id });
    const configPayload = this.payloadFor(after, false, configStore);
    return {
      id,
      provider: configPayload.models.providers[id]!,
      config: configPayload
    };
  }

  /** Deletes a provider by ID after confirming no configured route/feature still
   *  references it. Cleans up thread overrides, ACP sessions, cache seal pauses,
   *  idle compaction clocks, pricing_seen entries, Codex auth, and Kilo tags. */
  deleteProvider(providerId: string): { id: string; config: SettingsConfigPayload } {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) {
      throw new Error("SQLite provider store is unavailable.");
    }
    const id = providerId.trim();
    if (!id || !isValidProviderName(id)) throw new Error("providerId is invalid");

    const configStore = this.configStore();
    const runDeleteTx = () => {
      this.ensureLegacyProvidersInSqlite(configStore);
      const existing = providerStore.getById(id);
      if (!existing) throw new ProviderNotFoundError(id);

      const currentConfig = this.readConfig(configStore);
      const rawAgent = appSettingsStore.getSection("agent")
        ?? (isJsonObject(flatFromFile(configStore.read()).agent) ? flatFromFile(configStore.read()).agent as JsonObject : {});
      const references = findProviderReferences(currentConfig, id, rawAgent);
      if (references.length > 0) {
        throw new ProviderInUseError(id, references);
      }

      if (db) cleanupDeletedProviderData(db, id);
      providerStore.delete(id);
      appSettingsStore.markProvidersManaged();
      return existing;
    };
    const existing = db ? db.transaction(runDeleteTx)() : runDeleteTx();

    this.cleanupDeletedProviderArtifacts(id, existing.type);
    this.providerChecks.delete(id);
    this.invalidateCaches();
    const after = this.deps.reloadConfig?.() ?? this.readConfig(configStore);
    this.deps.onSettingsChanged?.({ reason: "provider-deleted", providerId: id });
    return {
      id,
      config: this.payloadFor(after, false, configStore)
    };
  }

  /** When no default route is set yet and a newly created/updated provider is
   *  ready with at least one chat model, populate `models.default.model` so
   *  creating a provider directly in Settings satisfies setup without requiring
   *  a second trip to Routing. */
  private maybePopulateInitialRoute(
    providerId: string,
    normalized: JsonObject,
    effectiveFlat: JsonObject,
    appSettingsStore: AppSettingsStore
  ): void {
    const modelsSection = isJsonObject(effectiveFlat.models) ? effectiveFlat.models : {};
    const defaultSection = isJsonObject(modelsSection.default) ? modelsSection.default : {};
    if (typeof defaultSection.model === "string" && defaultSection.model.trim()) return;

    const firstChatModel = firstReadyChatModel(normalized);
    if (!firstChatModel) return;

    const providerType = typeof normalized.type === "string" ? normalized.type : "";
    if (providerType === "acp") {
      const acp = isJsonObject(normalized.acp) ? normalized.acp : null;
      if (!acp || typeof acp.command !== "string" || !acp.command.trim()) return;
    } else if (providerType === "codex") {
      if (getCodexAuthStatus(providerId, this.deps.codexAuthStore ?? undefined).status !== "authenticated") return;
    } else {
      if (typeof normalized.apiKey !== "string" || !normalized.apiKey.trim()) return;
      if (
        providerType === "openai-compatible"
        && firstChatModel.protocol === "messages"
        && (typeof normalized.baseURL !== "string" || !normalized.baseURL.trim())
      ) {
        return;
      }
    }

    appSettingsStore.setSection("models_default", {
      ...defaultSection,
      model: `${providerId}/${firstChatModel.id}`
    });
  }

  /** Best-effort post-commit artifact cleanup (auth.json / kilo-model-apis.json):
   *  never throws after SQLite commits, so runtime config reload and SSE
   *  notifications always stay synchronized with the database. */
  private cleanupDeletedProviderArtifacts(id: string, type: string): void {
    if (type === "codex") {
      try {
        deleteCodexProviderAuth(id, this.deps.codexAuthStore ?? undefined);
      } catch (error) {
        logError("settings", error, `failed to remove Codex auth for deleted provider ${id}`);
      }
    }
    if (type === "kilo") {
      try {
        this.deps.onKiloModelApis?.(id, new Map());
      } catch (error) {
        logError("settings", error, `failed to clear Kilo model APIs for deleted provider ${id}`);
      }
    }
  }

  private writeSqliteSettingsConfig(payload: unknown, configStore: JsonStore<JsonObject>): void {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) return;
    if (!isJsonObject(payload)) throw new Error("settings payload must be an object");

    const current = this.currentEffectiveFlat(configStore);
    const next = applySettingsConfigPatch(current, payload);
    const problems = configFileProblems(fileFromFlat(next));
    if (problems.length > 0) throw ConfigFileError.invalid(configPath(), problems);

    let toolReviewDisabled = false;
    if (
      isJsonObject(next.agent)
      && next.agent.toolReviewEnabled === true
      && !toolReviewAvailable(loadConfig(undefined, { read: () => fileFromFlat(next), write: () => {} }))
    ) {
      if (turnsToolReviewOn(payload, current)) throw new Error(TOOL_REVIEW_UNAVAILABLE);
      next.agent = { ...next.agent, toolReviewEnabled: false };
      toolReviewDisabled = true;
    }

    // Prepare bootstrap server host/port write, but defer writing config.json until
    // inside the SQLite transaction after all DB constraints pass so a failed update
    // (e.g. duplicate provider name) never leaves config.json partially updated, and
    // a file write failure rolls back SQLite cleanly.
    const nextFileConfig = Object.hasOwn(payload, "server")
      ? (() => {
          const fileFlat = flatFromFile(configStore.read());
          if (Object.hasOwn(next, "host")) fileFlat.host = next.host;
          if (Object.hasOwn(next, "port")) fileFlat.port = next.port;
          return fileFromFlat(fileFlat);
        })()
      : null;

    const removedProviders: Array<{ id: string; type: string }> = [];
    const commitSqlite = () => {
      if (Object.hasOwn(payload, "models") && isJsonObject(payload.models)) {
        const nextModels = isJsonObject(next.models) ? next.models : {};
        if (Object.hasOwn(payload.models, "default") || Object.hasOwn(payload.models, "planModels")) {
          appSettingsStore.setSection("models_default", isJsonObject(nextModels.default) ? nextModels.default : {});
        }
        if (Object.hasOwn(payload.models, "prices")) {
          appSettingsStore.setSection("models_prices", isJsonObject(nextModels.prices) ? nextModels.prices : {});
        }
        if (Object.hasOwn(payload.models, "providers") || Object.hasOwn(payload.models, "planModels")) {
          const nextProviders = isJsonObject(nextModels.providers) ? nextModels.providers : {};
          const rawPatchProviders = isJsonObject(payload.models.providers) ? payload.models.providers : null;
          removedProviders.push(...this.syncProvidersInSqlite(nextProviders, configStore, rawPatchProviders));
        }
      }
      if (Object.hasOwn(payload, "agent") || toolReviewDisabled) {
        appSettingsStore.setSection("agent", isJsonObject(next.agent) ? next.agent : {});
      }
      if (Object.hasOwn(payload, "memory")) {
        appSettingsStore.setSection("memory", isJsonObject(next.memory) ? next.memory : {});
      }
      if (Object.hasOwn(payload, "voice")) {
        appSettingsStore.setSection("voice", isJsonObject(next.voice) ? next.voice : {});
      }
      if (Object.hasOwn(payload, "webSearch")) {
        appSettingsStore.setSection("web_search", isJsonObject(next.webSearch) ? next.webSearch : {});
      }
      if (Object.hasOwn(payload, "notifications")) {
        appSettingsStore.setSection("notifications", isJsonObject(next.notifications) ? next.notifications : {});
      }
      if (Object.hasOwn(payload, "retention")) {
        appSettingsStore.setSection("retention", isJsonObject(next.retention) ? next.retention : {});
      }
      if (Object.hasOwn(payload, "logging")) {
        appSettingsStore.setSection("logging", isJsonObject(next.logging) ? next.logging : {});
      }
      if (Object.hasOwn(payload, "schedules")) {
        appSettingsStore.setSection("schedules", isJsonObject(next.schedules) ? next.schedules : {});
      }
      if (Object.hasOwn(payload, "skills")) {
        appSettingsStore.setSection("skills", isJsonObject(next.skills) ? next.skills : {});
      }
      if (nextFileConfig) {
        configStore.write(nextFileConfig);
      }
    };

    if (db) db.transaction(commitSqlite)();
    else commitSqlite();

    for (const removed of removedProviders) {
      this.cleanupDeletedProviderArtifacts(removed.id, removed.type);
      this.providerChecks.delete(removed.id);
    }
  }

  /** Syncs a full `models.providers` map from legacy `POST /api/settings/config`
   *  calls into `ProviderStore` while preserving existing IDs and sort order. */
  private syncProvidersInSqlite(
    nextProviders: JsonObject,
    configStore: JsonStore<JsonObject>,
    rawPatchProviders: JsonObject | null = null
  ): Array<{ id: string; type: string }> {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) return [];
    this.ensureLegacyProvidersInSqlite(configStore);
    const existing = providerStore.list();
    const existingById = new Map(existing.map((row) => [row.id, row]));
    const keepIds = new Set(Object.keys(nextProviders));
    const removed: Array<{ id: string; type: string }> = [];

    // Delete removed providers first so freed display names do not conflict with
    // newly inserted/renamed providers in the same batch.
    for (const row of existing) {
      if (!keepIds.has(row.id)) {
        if (db) cleanupDeletedProviderData(db, row.id);
        providerStore.delete(row.id);
        removed.push({ id: row.id, type: row.type });
      }
    }

    let sortOrder = 0;
    const usedKeys = new Set<string>();
    for (const [id, raw] of Object.entries(nextProviders)) {
      if (!isJsonObject(raw) || typeof raw.type !== "string") continue;
      const prev = existingById.get(id);
      const rawPatch = rawPatchProviders && isJsonObject(rawPatchProviders[id]) ? rawPatchProviders[id] : null;
      const explicitName = Boolean(rawPatch && Object.hasOwn(rawPatch, "name"));
      // Preserve an existing provider's deconflicted SQLite name unless this
      // request explicitly sent a `name` update for that provider.
      const displayName = explicitName
        ? (normalizeProviderDisplayName(raw.name) ?? normalizeProviderDisplayName(id) ?? id)
        : (prev ? prev.name : uniqueLegacyDisplayName(raw.name, id, usedKeys));
      usedKeys.add(providerDisplayNameKey(displayName));
      const storedConfig = toStoredProviderConfig(raw);
      if (prev) {
        providerStore.update(id, {
          name: displayName,
          type: raw.type,
          config: storedConfig,
          sortOrder: sortOrder++
        });
      } else {
        providerStore.create({
          id,
          name: displayName,
          type: raw.type,
          config: storedConfig,
          sortOrder: sortOrder++
        });
      }
    }
    appSettingsStore.markProvidersManaged();
    return removed;
  }

  private httpClientForProxy(proxy: string | undefined): HttpClient | undefined {
    if (!this.deps.httpClient) return undefined;
    return createProxyHttpClient(resolveBunProxyOption(proxy), this.deps.httpClient);
  }

  async startCodexLogin(payload: unknown) {
    const providerName = providerNameFromPayload(payload);
    const openBrowser = isJsonObject(payload) && typeof payload.openBrowser === "boolean" ? payload.openBrowser : true;
    const saved = this.readConfig().models.providers[providerName];
    let effectiveProxy = saved?.type === "codex" ? normalizeProviderProxy(saved.proxy) : "";
    if (isJsonObject(payload) && payload.proxy !== undefined) {
      if (typeof payload.proxy !== "string" || !isValidProviderProxy(payload.proxy)) {
        throw new Error('proxy must be empty, "direct", or an http(s)/socks5(h) proxy URL');
      }
      effectiveProxy = normalizeProviderProxy(payload.proxy);
    }
    const login = await startCodexBrowserLogin(providerName, {
      httpClient: this.httpClientForProxy(effectiveProxy),
      authStore: this.deps.codexAuthStore,
      ...(this.deps.codexCallbackPort !== undefined ? { callbackPort: this.deps.codexCallbackPort } : {})
    });
    return {
      status: "pending" as const,
      opened: openBrowser ? (this.deps.opener ?? systemExternalOpener).openUrl(login.url) : false,
      ...login
    };
  }

  getCodexLoginStatus(requestId: string) {
    return getCodexBrowserLoginStatus(requestId);
  }

  async completeCodexLogin(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const requestId = normalizeOptionalString(payload.requestId);
    if (!requestId) throw new Error("requestId is required");
    const callbackUrl = normalizeOptionalString(payload.callbackUrl);
    if (!callbackUrl) throw new Error("callbackUrl is required");
    return await completeCodexBrowserLogin(requestId, callbackUrl);
  }

  cancelCodexLogin(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const requestId = normalizeOptionalString(payload.requestId);
    if (!requestId) throw new Error("requestId is required");
    const cancelled = cancelCodexBrowserLogin(requestId);
    if (cancelled) return { cancelled: true };
    const status = getCodexBrowserLoginStatus(requestId);
    return status ? { cancelled: false, status } : { cancelled: false, notFound: true };
  }

  async logoutCodex(payload: unknown) {
    const providerName = providerNameFromPayload(payload);
    const saved = this.readConfig().models.providers[providerName];
    const effectiveProxy = saved?.type === "codex" ? normalizeProviderProxy(saved.proxy) : "";
    const { revoked } = await signOutCodex(providerName, {
      httpClient: this.httpClientForProxy(effectiveProxy),
      authStore: this.deps.codexAuthStore
    });
    return { auth: getCodexAuthStatus(providerName, this.deps.codexAuthStore ?? undefined), revoked };
  }

  /**
   * Lists a provider's live models before saving settings. Never writes
   * config.json, never logs or caches raw keys, and only reuses a saved
   * provider's key when the request targets that same provider's type, URL,
   * and proxy.
   */
  async probeProviderModels(payload: unknown): Promise<Omit<ProviderModelsResult, "kiloApis">> {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const type = normalizeProviderType(payload.type) as ProviderType | "";
    if (!type) throw new Error("provider type is invalid");

    const rawName = normalizeOptionalString(payload.providerName);
    if (rawName && !isValidProviderName(rawName)) {
      throw new Error("providerName is invalid");
    }

    const hasProxyField = payload.proxy !== undefined;
    if (hasProxyField && (typeof payload.proxy !== "string" || !isValidProviderProxy(payload.proxy))) {
      throw new Error('proxy must be empty, "direct", or an http(s)/socks5(h) proxy URL');
    }
    const requestedProxy = hasProxyField ? normalizeProviderProxy(payload.proxy) : "";

    if (type === "codex") {
      const providerName = rawName || "codex";
      const saved = this.readConfig().models.providers[providerName];
      const effectiveProxy = hasProxyField
        ? requestedProxy
        : (saved?.type === "codex" ? normalizeProviderProxy(saved.proxy) : "");
      const { kiloApis: _kiloApis, ...result } = await fetchProviderModels(
        { type: "codex", baseURL: "", apiKey: "", ...(effectiveProxy ? { proxy: effectiveProxy } : {}), models: [] },
        {
          httpClient: this.httpClientForProxy(effectiveProxy),
          providerName,
          authStore: this.deps.codexAuthStore
        }
      );
      return result;
    }

    if (type === "acp") {
      const saved = rawName ? this.readConfig().models.providers[rawName] : undefined;
      if (isJsonObject(payload.acp) && Object.hasOwn(payload.acp, "env")) {
        assertValidAcpEnvPatch(payload.acp.env);
      }
      const mergedAcp = payload.acp !== undefined
        ? normalizeAcpProviderConfig(
            isJsonObject(payload.acp)
              ? { ...(saved?.type === "acp" ? saved.acp : {}), ...payload.acp }
              : payload.acp
          )
        : normalizeAcpProviderConfig(saved?.type === "acp" ? saved.acp : {});
      if (!mergedAcp.command.trim()) {
        throw new Error("ACP command is required");
      }
      const { kiloApis: _kiloApis, ...result } = await fetchProviderModels(
        { type: "acp", baseURL: "", apiKey: "", acp: mergedAcp, models: saved?.models ?? [] },
        {
          httpClient: this.deps.httpClient,
          providerName: rawName || undefined,
          probeAcp: this.deps.probeAcp
        }
      );
      return result;
    }

    const hasBaseUrlField = payload.baseURL !== undefined;
    const requestedUrl = normalizeOptionalString(payload.baseURL);
    const hasOrgField = payload.organizationId !== undefined;
    const saved = rawName ? this.readConfig().models.providers[rawName] : undefined;
    const savedMatchesType = Boolean(saved && saved.type === type);
    const savedProxy = savedMatchesType ? normalizeProviderProxy(saved!.proxy) : "";
    const effectiveProxy = hasProxyField ? requestedProxy : savedProxy;

    // Explicit `baseURL: ""` clears a saved custom URL back to the provider's
    // native default, matching save behavior; only an omitted field reuses the
    // saved provider's baseURL.
    const baseURL = hasBaseUrlField
      ? (requestedUrl || PROVIDER_BASE_URL_DEFAULTS[type].baseURL)
      : ((savedMatchesType ? saved!.baseURL : "") || PROVIDER_BASE_URL_DEFAULTS[type].baseURL);
    if (!baseURL) throw new Error("Base URL is required.");
    assertHttpUrl(baseURL);

    let apiKey = normalizeOptionalString(payload.apiKey);
    let organizationId = type === "kilo" ? normalizeOptionalString(payload.organizationId) : "";
    if (!apiKey && savedMatchesType && saved!.apiKey) {
      // Never send a saved key to a different base URL or proxy than the saved provider's.
      const savedUrl = saved!.baseURL || PROVIDER_BASE_URL_DEFAULTS[type].baseURL;
      if (baseURL.replace(/\/+$/, "") !== savedUrl.replace(/\/+$/, "")) {
        throw new Error("API key is required when changing the Base URL.");
      }
      if (effectiveProxy.replace(/\/+$/, "") !== savedProxy.replace(/\/+$/, "")) {
        throw new Error("API key is required when changing the proxy.");
      }
      apiKey = saved!.apiKey;
      if (type === "kilo" && !hasOrgField && saved!.organizationId) {
        organizationId = saved!.organizationId;
      }
    }
    if (!apiKey) throw new Error("API key is required.");

    const { kiloApis: _kiloApis, ...result } = await fetchProviderModels(
      {
        type,
        baseURL,
        ...(effectiveProxy ? { proxy: effectiveProxy } : {}),
        apiKey,
        ...(organizationId ? { organizationId } : {}),
        models: []
      },
      { httpClient: this.httpClientForProxy(effectiveProxy) }
    );
    return result;
  }

  async listProviderModels(providerName: string, opts: { refresh?: boolean } = {}) {
    if (!providerName || !isValidProviderName(providerName)) {
      throw new Error("providerName is invalid");
    }

    const config = this.readConfig();
    const provider = config.models.providers[providerName];
    if (!provider) throw new Error(`provider not found: ${providerName}`);

    const cacheKey = providerModelCacheKey(providerName, provider, this.signedInAs(providerName, provider));
    const cached = this.providerModelCache.get(cacheKey);
    if (!opts.refresh && cached && Date.now() - cached.createdAt < 60 * 60_000) {
      return {
        providerName,
        ...cached.result,
        cached: true
      };
    }

    const result = await this.fetchLiveProviderModels(providerName, provider, cacheKey);
    return {
      providerName,
      ...result,
      cached: false
    };
  }

  private fetchLiveProviderModels(
    providerName: string,
    provider: Config["models"]["providers"][string],
    cacheKey: string
  ): Promise<ProviderModelsResult> {
    const inflight = this.inflightModelListings.get(cacheKey);
    if (inflight) return inflight;
    const gen = this.configGeneration;
    const promise = (async () => {
      const { kiloApis, ...result } = await fetchProviderModels(provider, {
        httpClient: this.httpClientForProxy(provider.type === "acp" ? undefined : provider.proxy),
        providerName,
        authStore: this.deps.codexAuthStore,
        probeAcp: this.deps.probeAcp
      });
      if (kiloApis) this.deps.onKiloModelApis?.(providerName, kiloApis);
      if (this.configGeneration === gen) {
        // Never cache the configured-only fallback: it may be a transient live
        // failure, and pinning it for an hour turns a blip into "unavailable"
        // until the user finds the Refresh button. Recomputing it is free.
        if (result.source !== "configured") {
          this.providerModelCache.set(cacheKey, { createdAt: Date.now(), result });
        } else {
          this.providerModelCache.delete(cacheKey);
        }
      }
      return result;
    })().finally(() => {
      if (this.inflightModelListings.get(cacheKey) === promise) {
        this.inflightModelListings.delete(cacheKey);
      }
    });
    this.inflightModelListings.set(cacheKey, promise);
    return promise;
  }

  /**
   * Whether the provider answers with its saved settings: its model list,
   * read now or within `maxAgeMs` of the last read for the same settings.
   * No prompt is sent. A replaced key, URL or organization is never
   * answered from an older result.
   */
  async checkProvider(
    providerName: string,
    opts: { maxAgeMs?: number } = {}
  ): Promise<{ providerName: string } & ProviderCheckResult> {
    if (!providerName || !isValidProviderName(providerName)) {
      throw new Error("providerName is invalid");
    }
    const provider = this.readConfig().models.providers[providerName];
    if (!provider) throw new Error(`provider not found: ${providerName}`);
    if (provider.type === "codex") return { providerName, result: "unchecked", reason: "signed-in-only" };
    if (provider.type === "acp") {
      if (!provider.acp?.command.trim()) return { providerName, result: "unchecked", reason: "no-command" };
    } else if (!provider.apiKey) {
      return { providerName, result: "unchecked", reason: "no-key" };
    }

    const key = providerCheckKey(providerName, provider);
    const kept = this.providerChecks.get(providerName);
    // Only a ready answer is reused: a failure may be a passing blip, and
    // kept for an hour it would paint the provider red for that hour.
    if (kept && kept.key === key && kept.result.result === "ready" && Date.now() - kept.at < (opts.maxAgeMs ?? 0)) {
      return { providerName, ...kept.result };
    }
    const cacheKey = providerModelCacheKey(providerName, provider, "");
    const listing = await this.fetchLiveProviderModels(providerName, provider, cacheKey);
    const checkedAt = new Date().toISOString();
    const result: ProviderCheckResult = listing.source === "live"
      ? { result: "ready", modelCount: listing.listedCount ?? listing.models.length, checkedAt }
      : {
          result: "failed",
          message: listing.failure?.message ?? "The provider didn't list its models.",
          ...(listing.failure?.httpStatus ? { httpStatus: listing.failure.httpStatus } : {}),
          checkedAt
        };
    this.providerChecks.set(providerName, { key, at: Date.now(), result });
    return { providerName, ...result };
  }

  /** Lists remaining subscription quota for configured `agy` ACP providers via
   *  the official `agy usage --json` CLI subcommand, with 2-minute TTL caching
   *  and single-flight coalescing per provider config fingerprint. */
  async listAcpQuotas(
    opts: { providerName?: string; refresh?: boolean } = {}
  ): Promise<{ providers: AcpProviderQuotaEntry[] }> {
    const config = this.readConfig();
    const filterName = opts.providerName?.trim() || "";
    const targets: Array<{ providerId: string; displayName: string; acp: AcpProviderConfig }> = [];

    const hasExactIdMatch = Boolean(filterName && Object.hasOwn(config.models.providers, filterName));
    for (const [providerId, provider] of Object.entries(config.models.providers)) {
      const displayName = providerDisplayName(config, providerId);
      if (filterName) {
        const matches = hasExactIdMatch ? providerId === filterName : displayName === filterName;
        if (!matches) continue;
      }
      if (provider.type !== "acp" || !supportsAcpQuota(provider.acp) || !provider.acp?.command.trim()) continue;
      targets.push({ providerId, displayName, acp: provider.acp });
    }

    if (targets.length === 0) {
      return { providers: [] };
    }

    const providers = await Promise.all(
      targets.map(({ providerId, displayName, acp }) =>
        this.fetchCachedAcpQuota(providerId, displayName, acp, Boolean(opts.refresh))
      )
    );
    return { providers };
  }

  private async fetchCachedAcpQuota(
    providerId: string,
    displayName: string,
    acp: AcpProviderConfig,
    refresh: boolean
  ): Promise<AcpProviderQuotaEntry> {
    const cacheKey = `${providerId}\0${acpFingerprint(acp)}`;
    if (refresh) {
      this.acpQuotaCache.delete(cacheKey);
    } else {
      const cached = this.acpQuotaCache.get(cacheKey);
      if (cached && Date.now() - cached.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        return { ...cached.entry, providerId, providerName: displayName, cached: true };
      }
    }
    const existing = this.inflightAcpQuotas.get(cacheKey);
    if (existing) {
      return existing.then((entry) => ({ ...entry, providerId, providerName: displayName }));
    }

    const generation = this.configGeneration;
    const fetcher = this.deps.fetchAgyQuota ?? fetchAcpQuota;
    const work: Promise<AcpProviderQuotaEntry> = (async () => {
      try {
        const snapshot = await fetcher(acp);
        const entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> = {
          providerId,
          providerName: displayName,
          status: "ok",
          groupName: snapshot.groupName,
          buckets: snapshot.buckets,
          fetchedAt: new Date().toISOString(),
          cached: false
        };
        if (this.configGeneration === generation) {
          this.acpQuotaCache.set(cacheKey, { createdAt: Date.now(), entry });
        }
        return entry;
      } catch (err) {
        return {
          providerId,
          providerName: displayName,
          status: "error",
          error: errorText(err),
          fetchedAt: new Date().toISOString()
        };
      }
    })();

    this.inflightAcpQuotas.set(cacheKey, work);
    try {
      return await work;
    } finally {
      if (this.inflightAcpQuotas.get(cacheKey) === work) {
        this.inflightAcpQuotas.delete(cacheKey);
      }
    }
  }

  /** Whose models a ChatGPT plan lists: another account lists others. */
  private signedInAs(providerName: string, provider: Config["models"]["providers"][string]): string {
    if (provider.type !== "codex") return "";
    return getCodexAuthProfile(providerName, this.deps.codexAuthStore ?? undefined)?.subject ?? "";
  }
}

function restartRequiredForConfigChange(before: Config, after: Config): boolean {
  return before.host !== after.host
    || before.port !== after.port;
}


function writeSettingsConfig(payload: unknown, configStore: JsonStore<JsonObject>) {
  // Patched in the app's flat keys, written in the file's groups (file-layout.ts).
  const current = flatFromFile(configStore.read());
  const next = applySettingsConfigPatch(current, payload);
  // Never a file the server would not start on.
  const problems = configFileProblems(fileFromFlat(next));
  if (problems.length > 0) throw ConfigFileError.invalid(configPath(), problems);
  // The review holds calls back only on a second look: turning it on without
  // one is refused, with where to set one. A save that takes its second look
  // away (a route, Decisions, a provider) saves it off, as Settings shows it.
  if (isJsonObject(next.agent) && next.agent.toolReviewEnabled === true
    // A copy: loading applies the serve flags' overrides to what it reads.
    && !toolReviewAvailable(loadConfig(undefined, { read: () => fileFromFlat(next), write: () => {} }))) {
    if (turnsToolReviewOn(payload, current)) throw new Error(TOOL_REVIEW_UNAVAILABLE);
    next.agent = { ...next.agent, toolReviewEnabled: false };
  }
  configStore.write(fileFromFlat(next));
}

function turnsToolReviewOn(payload: unknown, current: JsonObject): boolean {
  const saved = isJsonObject(current.agent) && current.agent.toolReviewEnabled === true;
  return !saved && isJsonObject(payload) && isJsonObject(payload.agent) && payload.agent.toolReviewEnabled === true;
}

function assertHttpUrl(value: string) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Base URL must be an http or https URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Base URL must be an http or https URL.");
  }
}

function providerNameFromPayload(payload: unknown) {
  if (!isJsonObject(payload)) throw new Error("payload must be an object");
  const providerName = typeof payload.providerName === "string" ? payload.providerName.trim() : "";
  if (!providerName || !isValidProviderName(providerName)) {
    throw new Error("providerName is invalid");
  }
  return providerName;
}

function acpFingerprint(acp: AcpProviderConfig | undefined): string {
  if (!acp) return "";
  return createHash("sha256").update(JSON.stringify(acp)).digest("hex").slice(0, 16);
}

function proxyFingerprint(proxy: string | undefined): string {
  const normalized = normalizeProviderProxy(proxy);
  return normalized ? createHash("sha256").update(normalized).digest("hex").slice(0, 16) : "";
}

/** What a check depends on; the key and proxy only as fingerprints, never kept. */
function providerCheckKey(providerName: string, provider: Config["models"]["providers"][string]) {
  return [
    providerName,
    provider.type,
    provider.baseURL,
    proxyFingerprint(provider.proxy),
    provider.organizationId ?? "",
    keyFingerprint(provider.apiKey),
    acpFingerprint(provider.acp)
  ].join("\0");
}

/** A key as a short fingerprint: what a cached answer was for, without the key. */
function keyFingerprint(apiKey: string): string {
  return apiKey ? createHash("sha256").update(apiKey).digest("hex").slice(0, 16) : "public";
}

function providerModelCacheKey(providerName: string, provider: Config["models"]["providers"][string], account: string) {
  return [
    providerName,
    account,
    provider.type,
    provider.baseURL,
    proxyFingerprint(provider.proxy),
    // The key's fingerprint, not just "has one": a listing for an old key
    // landing after the key changed must not be served for the new one.
    keyFingerprint(provider.apiKey),
    acpFingerprint(provider.acp),
    // Kilo lists by organisation.
    provider.organizationId ?? "",
    provider.models
      .map((model) => `${model.id}:${model.input.join("+")}:${String(model.supportsReasoning)}`)
      .join(",")
  ].join("\0");
}

/** Merges SQLite app_settings / model_providers overlay over flat file config
 *  with the same section-replacing semantics as `loadConfig`. */
function mergeFlatOverlay(
  fileFlat: JsonObject,
  dbOverlay: JsonObject,
  dbProvidersAuthoritative: boolean
): JsonObject {
  const out: JsonObject = { ...fileFlat };
  for (const key of [
    "agent",
    "memory",
    "voice",
    "webSearch",
    "notifications",
    "retention",
    "logging",
    "schedules",
    "skills"
  ] as const) {
    if (Object.hasOwn(dbOverlay, key) && isJsonObject(dbOverlay[key])) {
      out[key] = dbOverlay[key];
    }
  }
  const fileModels = isJsonObject(fileFlat.models) ? fileFlat.models : {};
  const dbModels = isJsonObject(dbOverlay.models) ? dbOverlay.models : {};
  const mergedModels: JsonObject = { ...fileModels };
  if (Object.hasOwn(dbModels, "default") && isJsonObject(dbModels.default)) {
    mergedModels.default = dbModels.default;
  }
  if (Object.hasOwn(dbModels, "prices") && isJsonObject(dbModels.prices)) {
    mergedModels.prices = dbModels.prices;
  }
  if (dbProvidersAuthoritative) {
    mergedModels.providers = isJsonObject(dbModels.providers) ? dbModels.providers : {};
  } else if (Object.hasOwn(dbModels, "providers") && isJsonObject(dbModels.providers)) {
    mergedModels.providers = dbModels.providers;
  }
  if (Object.keys(mergedModels).length > 0) out.models = mergedModels;
  return out;
}

function uniqueLegacyDisplayName(rawName: unknown, id: string, usedKeys: Set<string>): string {
  const truncatedId = id.trim().normalize("NFC").slice(0, PROVIDER_DISPLAY_NAME_MAX).trim();
  const base = normalizeProviderDisplayName(rawName)
    ?? normalizeProviderDisplayName(id)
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
    models: Array.isArray(raw.models) ? raw.models as StoredProviderConfig["models"] : [],
    ...(typeof raw.proxy === "string" && raw.proxy ? { proxy: raw.proxy } : {}),
    ...(typeof raw.organizationId === "string" ? { organizationId: raw.organizationId } : {}),
    ...(typeof raw.serviceTier === "string" ? { serviceTier: raw.serviceTier } : {}),
    ...(typeof raw.billing === "string" ? { billing: raw.billing as StoredProviderConfig["billing"] } : {}),
    ...(isJsonObject(raw.acp) ? { acp: raw.acp as unknown as StoredProviderConfig["acp"] } : {})
  };
}

function firstReadyChatModel(normalized: JsonObject): { id: string; protocol?: string } | null {
  if (!Array.isArray(normalized.models)) return null;
  for (const entry of normalized.models) {
    if (!isJsonObject(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || entry.kind === "decision") continue;
    return {
      id,
      ...(typeof entry.protocol === "string" ? { protocol: entry.protocol } : {})
    };
  }
  return null;
}
