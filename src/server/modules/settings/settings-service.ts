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
  deleteCindyAuthProfile,
  getCindyAuthProfile,
  getCindyAuthStatus,
  type CindyAuthStorage
} from "../cindy/cindy-auth-store.js";
import {
  discoverCindySsoOrg,
  fetchCindyAuthProviders,
  fetchCindyBalance,
  requestCindyPhoneCode
} from "../cindy/cindy-api.js";
import {
  cancelCindyBrowserLogin,
  completeCindySelectAccount,
  getCindyBrowserLoginStatus,
  handleCindySsoVerification,
  invalidateCindyProviderLogins,
  signOutCindy,
  startCindyBrowserLogin,
  verifyCindyPhoneLogin
} from "../cindy/cindy-login.js";
import { isCindyAuthRealm } from "../cindy/cindy-endpoints.js";
import {
  systemExternalOpener,
  type ExternalOpener
} from "../../platform/os/external-opener.js";
import type { HttpClient } from "../../platform/http/http-client.js";
import { resolveBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { createProxyHttpClient } from "../../platform/http/proxy-fetch.js";
import { configPath, createConfigStore } from "../../config/config-store.js";
import { DEFAULT_CONFIG } from "../../config/defaults.js";
import { loadConfig, providerDisplayName, type Config, type ProviderConfig } from "../../config.js";
import {
  monitorCheckSecondLookChain,
  resolveModelSelection,
  toolReviewAvailable,
  toolReviewSecondLookChain
} from "../../config/model-resolution.js";
import type { JsonStore } from "../../platform/storage/json-store.js";
import {
  PROVIDER_BASE_URL_DEFAULTS,
  PROVIDER_DISPLAY_NAME_MAX,
  TOOL_REVIEW_UNAVAILABLE,
  isOpenCodeProviderType,
  isValidProviderProxy,
  normalizeProviderDisplayName,
  normalizeProviderProxy,
  orderedProviderEntries,
  providerDisplayNameKey,
  providerSupportsOrganizationId,
  supportsAcpQuota,
  type AcpProviderConfig,
  type ProviderSettings,
  type ProviderType,
  type SettingsConfigPayload
} from "../../../shared/settings.js";
import {
  CINDY_DAILY_SOFT_LIMIT_FACTOR,
  type AcpProviderQuotaEntry,
  type AcpQuotaBucketDto,
  type CindyBalanceDto,
  type ProviderCheckResult
} from "../../../shared/api-contracts.js";
import { errorText } from "../../../shared/error-text.js";
import { logError } from "../../platform/logger.js";
import { applySettingsConfigPatch } from "./config-schema.js";
import { applySingleProviderPatch } from "./config-section-patches.js";
import {
  assertValidAcpEnvPatch,
  assertValidCodexClientNamePatch,
  isJsonObject,
  isValidProviderName,
  normalizeAcpProviderConfig,
  normalizeOptionalString,
  normalizeProviderType,
  type JsonObject
} from "../../config/normalizers.js";
import type { AcpProbeResult } from "../acp/acp-client-manager.js";
import { fetchAcpQuota, type AcpQuotaSnapshot } from "../acp/acp-quota.js";
import { fetchOpenCodeGoQuota, opencodeRootBaseUrl } from "../opencode/opencode-api.js";
import {
  fetchProviderModels,
  type ProviderModelsResult
} from "./provider-models.js";
import { buildSettingsConfigPayload } from "./settings-payload.js";
import type { KiloApi } from "../../config/kilo-model-apis.js";
import type { OpenCodeWireApi } from "../../config/opencode-model-apis.js";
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
import { resolveEmbeddingModel } from "../memory/embedding-provider.js";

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
  cindyAuthStore?: CindyAuthStorage;
  httpClient?: HttpClient;
  reloadConfig?: () => Config;
  /** Fast path when only a provider's display name changed: updates in-memory
   *  display name without evicting ACP sessions or clearing model pauses. */
  onProviderRenamed?: (providerId: string, nextName: string) => Config;
  /** Fast path when only provider display order changed: updates key order
   *  (and any bare embedding ref pinned before reordering) in place without
   *  evicting ACP sessions or clearing model pauses. */
  onProvidersReordered?: (ids: readonly string[], pinnedEmbeddingModel?: string | null) => Config;
  /** Emits an SSE notification whenever settings or providers change. */
  onSettingsChanged?: (event: { reason: SettingsChangeReason; providerId?: string }) => void;
  /** Emits an SSE notification whenever a single subscription provider's quota snapshot updates. */
  onQuotaUpdated?: (entry: AcpProviderQuotaEntry) => void;
  /** Emits an SSE notification whenever model picker pinned models change (e.g. provider deletion). */
  onPinnedModelsChanged?: (pinned: string[]) => void;
  /** A Kilo listing's per-model API tags, for the registry (a changed tag
   *  reloads the config). */
  onKiloModelApis?: (connection: string, apis: ReadonlyMap<string, KiloApi>) => void;
  /** An OpenCode listing's per-model wire API tags, for the registry (a changed tag
   *  reloads the config). */
  onOpenCodeModelApis?: (
    connection: string,
    apis: ReadonlyMap<string, OpenCodeWireApi>,
    provider?: ProviderConfig
  ) => void;
  /** The sign-in callback's port; 0 for any free one (tests). */
  codexCallbackPort?: number;
  /** Custom ACP prober for tests. */
  probeAcp?: (config: AcpProviderConfig) => Promise<AcpProbeResult>;
  /** Custom agy quota fetcher for tests. */
  fetchAgyQuota?: (config: AcpProviderConfig) => Promise<AcpQuotaSnapshot>;
  /** Custom Cindy balance/quota fetcher for tests. */
  fetchCindyBalance?: (providerName: string, proxy: string) => Promise<CindyBalanceDto>;
  /** Custom OpenCode Go quota fetcher for tests. */
  fetchOpenCodeGoQuota?: (cfg: {
    baseURL: string;
    apiKey: string;
    organizationId: string;
    proxy: string;
  }) => Promise<AcpQuotaSnapshot>;
  /** Maximum concurrent live quota fetches during multi-provider refresh (default 2). */
  quotaRefreshConcurrency?: number;
  /** Cooldown between automatic server-side single-provider quota refreshes (default 5m). */
  quotaAutoRefreshCooldownMs?: number;
  /** Burst debounce for forced server-side quota refreshes on quota pauses (default 15s). */
  quotaForceRefreshDebounceMs?: number;
  /** Max age before a cached quota snapshot is silently refreshed in the background (default 1h). */
  quotaStaleRefreshMs?: number;
  /** Backoff before retrying a failed silent stale-quota refresh (default 15m). */
  quotaStaleErrorBackoffMs?: number;
  /** Minimum interval between silent retries after a reset window crosses (default 1m). */
  quotaStaleResetCooldownMs?: number;
  /** Clock override for deterministic tests (defaults to `Date.now`). */
  now?: () => number;
}

const ACP_QUOTA_CACHE_TTL_MS = 2 * 60 * 1000;
const ACP_QUOTA_REFRESH_CONCURRENCY = 2;
const ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS = 5 * 60 * 1000;
const ACP_QUOTA_FORCE_DEBOUNCE_MS = 15 * 1000;
export const ACP_QUOTA_STALE_REFRESH_MS = 60 * 60 * 1000;
export const ACP_QUOTA_STALE_ERROR_BACKOFF_MS = 15 * 60 * 1000;
export const ACP_QUOTA_STALE_RESET_COOLDOWN_MS = 60 * 1000;

type QuotaTarget =
  | { kind: "acp"; providerId: string; displayName: string; acp: AcpProviderConfig; fingerprint: string; cacheKey: string }
  | { kind: "cindy"; providerId: string; displayName: string; identity: string; proxy: string; fingerprint: string; cacheKey: string }
  | { kind: "opencode-go"; providerId: string; displayName: string; baseURL: string; apiKey: string; organizationId: string; proxy: string; fingerprint: string; cacheKey: string };

async function runBounded<T, R>(items: readonly T[], concurrency: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length <= 1) {
    return items.length === 1 ? [await worker(items[0]!)] : [];
  }
  const limit = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function defaultQuotaGroupName(target: QuotaTarget): string {
  if (target.kind === "cindy") return "Cindy";
  if (target.kind === "opencode-go") return "OpenCode Go";
  const preset = target.acp.preset?.trim().toLowerCase();
  if (preset === "agy") return "Gemini Models";
  if (preset === "codex") return "Codex";
  if (preset === "grok") return "Grok";
  return target.displayName;
}

/** True when any bucket's `resetAt` transitioned from future to past after the
 *  snapshot was fetched. Requiring `resetMs > fetchedAtMs` avoids spin loops
 *  when an upstream reports a historical or clock-skewed `resetAt`. */
function hasCrossedResetWindow(
  entry: Extract<AcpProviderQuotaEntry, { status: "ok" }>,
  fetchedAtMs: number,
  nowMs: number
): boolean {
  for (const bucket of entry.buckets) {
    if (typeof bucket.resetAt !== "string" || !bucket.resetAt) continue;
    const resetMs = Date.parse(bucket.resetAt);
    if (Number.isFinite(resetMs) && resetMs > fetchedAtMs && resetMs <= nowMs) {
      return true;
    }
  }
  return false;
}

export class SettingsService {
  private providerModelCache = new Map<string, { createdAt: number; result: ProviderModelsResult }>();
  /** Coalesces concurrent live model listings/checks for the same provider key
   *  (prevents double-spawning ACP subprocesses or duplicate upstream calls). */
  private inflightModelListings = new Map<string, Promise<ProviderModelsResult>>();
  private acpQuotaCache = new Map<string, { createdAt: number; entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> }>();
  private inflightAcpQuotas = new Map<string, Promise<AcpProviderQuotaEntry>>();
  private inflightCindyBalances = new Map<string, Promise<CindyBalanceDto>>();
  private inflightStaleRefresh: Promise<{ providers: AcpProviderQuotaEntry[] }> | null = null;
  /** Tracks cache keys whose latest explicit live fetch errored so non-cachedOnly
   *  callers retry instead of serving an older persisted snapshot within TTL. */
  private failedQuotaKeys = new Set<string>();
  private lastAutoQuotaRefreshAt = new Map<string, number>();
  private lastStaleAttemptAt = new Map<string, number>();
  private lastStaleErrorAt = new Map<string, number>();
  private configGeneration = 0;
  /** Each provider's last check, with what it depended on. */
  private providerChecks = new Map<string, { key: string; at: number; result: ProviderCheckResult }>();
  /** Recently probed OpenCode per-model wire APIs keyed by connection fingerprint,
   *  so creating/updating a provider right after onboarding probe applies them immediately. */
  private probedOpenCodeApis = new Map<string, ReadonlyMap<string, OpenCodeWireApi>>();

  constructor(private deps: SettingsServiceDeps = {}) {}

  private configStore(): JsonStore<JsonObject> {
    return this.deps.configStore ?? createConfigStore();
  }

  private isDbProvidersAuthoritative(): boolean {
    const { providerStore, appSettingsStore } = this.deps;
    if (!providerStore || !appSettingsStore) return false;
    return appSettingsStore.isProvidersManaged() || providerStore.count() > 0;
  }

  /** Whether each two-stage decision screen currently has at least one usable
   *  native-chat second-look model configured at runtime. */
  getDecisionScreenSecondLook(): { monitorCheck: boolean; toolReview: boolean } {
    try {
      const config = this.readConfig();
      return {
        monitorCheck: monitorCheckSecondLookChain(config).length > 0,
        toolReview: toolReviewSecondLookChain(config).length > 0
      };
    } catch {
      return { monitorCheck: false, toolReview: false };
    }
  }

  private readConfig(configStore = this.configStore()): Config {
    const { providerStore, appSettingsStore } = this.deps;
    if (providerStore && appSettingsStore) {
      const dbProvidersAuthoritative = this.isDbProvidersAuthoritative();
      const dbOverlay = appSettingsStore.toFlatOverlay(
        dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined,
        dbProvidersAuthoritative ? providerStore.orderedIds() : undefined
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
      dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined,
      dbProvidersAuthoritative ? providerStore.orderedIds() : undefined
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
    this.failedQuotaKeys.clear();
    this.lastAutoQuotaRefreshAt.clear();
    this.lastStaleAttemptAt.clear();
    this.lastStaleErrorAt.clear();
    this.inflightStaleRefresh = null;
  }

  private payloadFor(config: Config, restartRequired: boolean, configStore = this.configStore()): SettingsConfigPayload {
    return buildSettingsConfigPayload(restartRequired, {
      config,
      configStore,
      appSettingsStore: this.deps.appSettingsStore,
      codexAuthStore: this.deps.codexAuthStore,
      cindyAuthStore: this.deps.cindyAuthStore
    });
  }

  getConfigPayload(restartRequired: boolean): SettingsConfigPayload {
    const configStore = this.configStore();
    return this.payloadFor(this.readConfig(configStore), restartRequired, configStore);
  }

  /** Dry-runs a config patch in memory without writing to SQLite, `config.json`,
   *  or invalidating caches. Returns the effective redacted payload, persisted
   *  bootstrap host/port, and a model-readiness checker against the resulting
   *  resolved config so callers can enforce routing and confirmation guards. */
  previewUpdateConfig(payload: unknown): {
    payload: SettingsConfigPayload;
    beforePersistedHost: string;
    beforePersistedPort: number;
    persistedHost: string;
    persistedPort: number;
    checkModelReady: (modelRef: string, opts?: { requireListed?: boolean; checkListed?: boolean }) => string | null;
  } {
    if (!isJsonObject(payload)) throw new Error("settings payload must be an object");
    const configStore = this.configStore();
    const current = this.currentEffectiveFlat(configStore);
    const next = applySettingsConfigPatch(current, payload);
    const nextFile = fileFromFlat(next);
    const problems = configFileProblems(nextFile);
    if (problems.length > 0) throw ConfigFileError.invalid(configPath(), problems);

    let effectiveNext = next;
    let effectiveFile = nextFile;
    let nextConfig = loadConfig(undefined, { read: () => effectiveFile, write: () => {} });
    if (
      isJsonObject(effectiveNext.agent)
      && effectiveNext.agent.toolReviewEnabled === true
      && !toolReviewAvailable(nextConfig)
    ) {
      if (turnsToolReviewOn(payload, current)) throw new Error(TOOL_REVIEW_UNAVAILABLE);
      effectiveNext = {
        ...effectiveNext,
        agent: { ...effectiveNext.agent, toolReviewEnabled: false }
      };
      effectiveFile = fileFromFlat(effectiveNext);
      nextConfig = loadConfig(undefined, { read: () => effectiveFile, write: () => {} });
    }
    const previewStore: JsonStore<JsonObject> = { read: () => effectiveFile, write: () => {} };
    const hostOf = (flat: JsonObject): string =>
      typeof flat.host === "string" && flat.host.trim() ? flat.host.trim() : DEFAULT_CONFIG.host;
    const portOf = (flat: JsonObject): number =>
      typeof flat.port === "number" && Number.isFinite(flat.port) ? flat.port : DEFAULT_CONFIG.port;
    const nextPayload = buildSettingsConfigPayload(false, {
      config: nextConfig,
      configStore: previewStore,
      codexAuthStore: this.deps.codexAuthStore,
      cindyAuthStore: this.deps.cindyAuthStore
    });
    return {
      payload: nextPayload,
      beforePersistedHost: hostOf(current),
      beforePersistedPort: portOf(current),
      persistedHost: hostOf(effectiveNext),
      persistedPort: portOf(effectiveNext),
      checkModelReady: (modelRef, opts) => checkModelReadyInPreview(nextConfig, nextPayload, modelRef, opts)
    };
  }

  /** Dry-runs a single-provider update in memory to return the normalized
   *  resulting provider payload, a model-readiness checker against the resulting
   *  resolved config, and whether it would automatically turn off
   *  `agent.toolReviewEnabled`. */
  previewUpdateProvider(
    providerId: string,
    payload: unknown
  ): {
    disablesToolReview: boolean;
    provider: ProviderSettings | null;
    checkModelReady: (modelRef: string, opts?: { requireListed?: boolean; checkListed?: boolean }) => string | null;
  } {
    const id = providerId.trim();
    if (!id || !isValidProviderName(id)) throw new Error("providerId is invalid");
    if (!isJsonObject(payload)) throw new Error("provider payload must be an object");
    const keys = Object.keys(payload).filter((k) => payload[k] !== undefined);
    const configStore = this.configStore();
    if (keys.length === 1 && keys[0] === "name") {
      const currentConfig = this.readConfig(configStore);
      const currentPayload = this.payloadFor(currentConfig, false, configStore);
      return {
        disablesToolReview: false,
        provider: currentPayload.models.providers[id] ?? null,
        checkModelReady: (modelRef, opts) => checkModelReadyInPreview(currentConfig, currentPayload, modelRef, opts)
      };
    }

    const current = this.currentEffectiveFlat(configStore);
    const currentModels = isJsonObject(current.models) ? current.models : {};
    const currentProviders = isJsonObject(currentModels.providers) ? currentModels.providers : {};
    const existing = this.deps.providerStore?.getById(id);
    const existingFlat: JsonObject | null = existing
      ? { name: existing.name, type: existing.type, ...existing.config }
      : isJsonObject(currentProviders[id])
        ? currentProviders[id]
        : null;
    if (!existingFlat) {
      return { disablesToolReview: false, provider: null, checkModelReady: () => null };
    }

    const normalized = applySingleProviderPatch(existingFlat, payload, `models.providers.${id}`);
    const nextFlat: JsonObject = {
      ...current,
      models: {
        ...currentModels,
        providers: { ...currentProviders, [id]: normalized }
      }
    };
    const nextFile = fileFromFlat(nextFlat);
    const problems = configFileProblems(nextFile);
    if (problems.length > 0) throw ConfigFileError.invalid(configPath(), problems);

    const nextConfig = loadConfig(undefined, { read: () => nextFile, write: () => {} });
    const disablesToolReview =
      isJsonObject(nextFlat.agent)
      && nextFlat.agent.toolReviewEnabled === true
      && !toolReviewAvailable(nextConfig);
    const previewStore: JsonStore<JsonObject> = { read: () => nextFile, write: () => {} };
    const nextPayload = buildSettingsConfigPayload(false, {
      config: nextConfig,
      configStore: previewStore,
      codexAuthStore: this.deps.codexAuthStore,
      cindyAuthStore: this.deps.cindyAuthStore
    });
    return {
      disablesToolReview,
      provider: nextPayload.models.providers[id] ?? null,
      checkModelReady: (modelRef, opts) => checkModelReadyInPreview(nextConfig, nextPayload, modelRef, opts)
    };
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
    const pendingConfig = this.readConfig(configStore);
    const touchedIds = new Set([
      ...Object.keys(before.models.providers),
      ...Object.keys(pendingConfig.models.providers)
    ]);
    this.syncSavedOpenCodeApis([...touchedIds], pendingConfig, before);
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
    this.syncSavedOpenCodeApis([created.id], this.readConfig(configStore));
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
    const before = this.readConfig(configStore);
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
    this.syncSavedOpenCodeApis([id], this.readConfig(configStore), before);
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

      const cleanup = db ? cleanupDeletedProviderData(db, id) : { pinnedModelsAfter: null };
      providerStore.delete(id);
      appSettingsStore.markProvidersManaged();
      return { existing, pinnedModelsAfter: cleanup.pinnedModelsAfter };
    };
    const { existing, pinnedModelsAfter } = db ? db.transaction(runDeleteTx)() : runDeleteTx();

    this.cleanupDeletedProviderArtifacts(id, existing.type);
    this.providerChecks.delete(id);
    this.invalidateCaches();
    const after = this.deps.reloadConfig?.() ?? this.readConfig(configStore);
    this.deps.onSettingsChanged?.({ reason: "provider-deleted", providerId: id });
    if (pinnedModelsAfter !== null) {
      this.deps.onPinnedModelsChanged?.(pinnedModelsAfter);
    }
    return {
      id,
      config: this.payloadFor(after, false, configStore)
    };
  }

  /** Sets the providers' display order (Settings, model menus) to `ids`, which
   *  must name every provider exactly once. Nothing a provider runs on changes,
   *  so caches, sessions and pauses are left alone. */
  reorderProviders(payload: unknown): { config: SettingsConfigPayload } {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) {
      throw new Error("SQLite provider store is unavailable.");
    }
    if (!isJsonObject(payload) || !Array.isArray(payload.ids) || payload.ids.some((id) => typeof id !== "string")) {
      throw new Error("ids must be an array of provider ids");
    }
    const ids = (payload.ids as string[]).map((id) => id.trim());
    const configStore = this.configStore();
    const runTx = () => {
      this.ensureLegacyProvidersInSqlite(configStore);
      // A bare memory.embedding.model resolves to the first embedding-capable
      // provider. Pin it to its current provider before reordering so moving
      // providers in Settings never silently switches the embedding endpoint
      // or invalidates the vector namespace.
      const before = this.readConfig(configStore);
      const rawEmbedding = before.memory.embedding.model.trim();
      const slash = rawEmbedding.indexOf("/");
      const isExplicitRef = slash > 0 && slash < rawEmbedding.length - 1;
      let pinnedEmbeddingModel: string | null = null;
      if (rawEmbedding && !isExplicitRef) {
        const resolved = resolveEmbeddingModel(before, rawEmbedding);
        if (resolved) {
          pinnedEmbeddingModel = `${resolved.providerName}/${resolved.model}`;
        }
      }
      providerStore.reorder(ids);
      appSettingsStore.markProvidersManaged();
      if (pinnedEmbeddingModel !== null) {
        const current = this.currentEffectiveFlat(configStore);
        const currentMemory = isJsonObject(current.memory) ? current.memory : {};
        const currentEmbedding = isJsonObject(currentMemory.embedding) ? currentMemory.embedding : {};
        appSettingsStore.setSection("memory", {
          ...currentMemory,
          embedding: { ...currentEmbedding, model: pinnedEmbeddingModel }
        });
      }
      return { pinnedEmbeddingModel };
    };
    const { pinnedEmbeddingModel } = db ? db.transaction(runTx)() : runTx();

    const after = this.deps.onProvidersReordered?.(ids, pinnedEmbeddingModel) ?? this.readConfig(configStore);
    this.deps.onSettingsChanged?.({ reason: "config" });
    return { config: this.payloadFor(after, false, configStore) };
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
    } else if (providerType === "cindy") {
      if (getCindyAuthStatus(providerId, this.deps.cindyAuthStore ?? undefined).status !== "authenticated") return;
    } else {
      if (typeof normalized.apiKey !== "string" || !normalized.apiKey.trim()) return;
      if (
        providerType === "custom"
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
    if (type === "cindy") {
      try {
        invalidateCindyProviderLogins(id);
        deleteCindyAuthProfile(id, this.deps.cindyAuthStore ?? undefined);
      } catch (error) {
        logError("settings", error, `failed to remove Cindy auth for deleted provider ${id}`);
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
    let pinnedModelsAfterBulkDelete: string[] | null = null;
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
          const synced = this.syncProvidersInSqlite(nextProviders, configStore, rawPatchProviders);
          removedProviders.push(...synced.removed);
          if (synced.pinnedModelsAfter !== null) pinnedModelsAfterBulkDelete = synced.pinnedModelsAfter;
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
    if (pinnedModelsAfterBulkDelete !== null) {
      this.deps.onPinnedModelsChanged?.(pinnedModelsAfterBulkDelete);
    }
  }

  /** Syncs a full `models.providers` map from legacy `POST /api/settings/config`
   *  calls into `ProviderStore` while preserving existing IDs and sort order. */
  private syncProvidersInSqlite(
    nextProviders: JsonObject,
    configStore: JsonStore<JsonObject>,
    rawPatchProviders: JsonObject | null = null
  ): { removed: Array<{ id: string; type: string }>; pinnedModelsAfter: string[] | null } {
    const { providerStore, appSettingsStore, db } = this.deps;
    if (!providerStore || !appSettingsStore) return { removed: [], pinnedModelsAfter: null };
    this.ensureLegacyProvidersInSqlite(configStore);
    const existing = providerStore.list();
    const existingById = new Map(existing.map((row) => [row.id, row]));
    const keepIds = new Set(Object.keys(nextProviders));
    const removed: Array<{ id: string; type: string }> = [];
    let pinnedModelsAfter: string[] | null = null;

    // Delete removed providers first so freed display names do not conflict with
    // newly inserted/renamed providers in the same batch.
    for (const row of existing) {
      if (!keepIds.has(row.id)) {
        if (db) {
          const cleanup = cleanupDeletedProviderData(db, row.id);
          if (cleanup.pinnedModelsAfter !== null) pinnedModelsAfter = cleanup.pinnedModelsAfter;
        }
        providerStore.delete(row.id);
        removed.push({ id: row.id, type: row.type });
      }
    }

    let sortOrder = 0;
    const usedKeys = new Set<string>();
    const existingOrder = existing.map((row) => row.id);
    for (const [id, raw] of orderedProviderEntries(nextProviders, existingOrder)) {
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
    return { removed, pinnedModelsAfter };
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
      opened: openBrowser ? await (this.deps.opener ?? systemExternalOpener).openUrl(login.url) : false,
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

  private resolveCindyProxy(providerName: string, payload?: unknown): string {
    const saved = providerName ? this.readConfig().models.providers[providerName] : undefined;
    let effectiveProxy = saved?.type === "cindy" ? normalizeProviderProxy(saved.proxy) : "";
    if (isJsonObject(payload) && payload.proxy !== undefined) {
      if (typeof payload.proxy !== "string" || !isValidProviderProxy(payload.proxy)) {
        throw new Error('proxy must be empty, "direct", or an http(s)/socks5(h) proxy URL');
      }
      effectiveProxy = normalizeProviderProxy(payload.proxy);
    }
    return effectiveProxy;
  }

  async getCindyAuthProviders(opts: { realm: string; providerName?: string }) {
    if (!isCindyAuthRealm(opts.realm)) throw new Error('realm must be "cn" or "global"');
    const proxy = opts.providerName ? this.resolveCindyProxy(opts.providerName) : "";
    const providers = await fetchCindyAuthProviders(opts.realm, this.httpClientForProxy(proxy));
    return { providers };
  }

  async sendCindyPhoneCode(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const providerName = providerNameFromPayload(payload);
    const realm = isCindyAuthRealm(payload.realm) ? payload.realm : "cn";
    const phone = normalizeOptionalString(payload.phone);
    if (!phone) throw new Error("phone is required");
    const proxy = this.resolveCindyProxy(providerName, payload);
    await requestCindyPhoneCode(realm, phone, this.httpClientForProxy(proxy));
    return { sent: true as const };
  }

  private handleCindySignedIn(providerName: string): void {
    // Cindy accounts often expose dozens of models across vendors; leave model
    // selection to the picker rather than auto-importing the entire catalog.
    this.invalidateCaches();
    this.deps.reloadConfig?.();
    this.deps.onSettingsChanged?.({ reason: "provider-updated", providerId: providerName });
  }

  async verifyCindyPhoneCode(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const providerName = providerNameFromPayload(payload);
    const realm = isCindyAuthRealm(payload.realm) ? payload.realm : "cn";
    const phone = normalizeOptionalString(payload.phone);
    const code = normalizeOptionalString(payload.code);
    if (!phone) throw new Error("phone is required");
    if (!code) throw new Error("code is required");
    const proxy = this.resolveCindyProxy(providerName, payload);
    const result = await verifyCindyPhoneLogin(
      { providerName, realm, phone, code },
      {
        httpClient: this.httpClientForProxy(proxy),
        authStore: this.deps.cindyAuthStore,
        onSignedIn: (signedInProvider) => {
          this.handleCindySignedIn(signedInProvider);
        }
      }
    );
    return result;
  }

  async discoverCindySso(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const providerName = normalizeOptionalString(payload.providerName);
    const org = normalizeOptionalString(payload.org);
    if (!org) throw new Error("org is required");
    const proxy = this.resolveCindyProxy(providerName, payload);
    const discovery = await discoverCindySsoOrg(org, this.httpClientForProxy(proxy));
    return { discovery };
  }

  async startCindyBrowserLogin(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const providerName = providerNameFromPayload(payload);
    if (!isCindyAuthRealm(payload.realm)) throw new Error('realm must be "cn" or "global"');
    const kind = payload.kind === "social" || payload.kind === "sso" ? payload.kind : null;
    if (!kind) throw new Error('kind must be "social" or "sso"');
    const providerOrConnectionId = normalizeOptionalString(payload.providerOrConnectionId);
    if (!providerOrConnectionId) throw new Error("providerOrConnectionId is required");
    const openBrowser = typeof payload.openBrowser === "boolean" ? payload.openBrowser : true;
    const proxy = this.resolveCindyProxy(providerName, payload);
    const login = startCindyBrowserLogin(
      { providerName, realm: payload.realm, kind, providerOrConnectionId },
      {
        httpClient: this.httpClientForProxy(proxy),
        authStore: this.deps.cindyAuthStore,
        onSignedIn: (signedInProvider) => {
          this.handleCindySignedIn(signedInProvider);
        }
      }
    );
    return {
      status: "pending" as const,
      opened: openBrowser ? await (this.deps.opener ?? systemExternalOpener).openUrl(login.url) : false,
      ...login
    };
  }

  getCindyBrowserLoginStatus(requestId: string) {
    return getCindyBrowserLoginStatus(requestId);
  }

  cancelCindyBrowserLogin(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const requestId = normalizeOptionalString(payload.requestId);
    if (!requestId) throw new Error("requestId is required");
    return cancelCindyBrowserLogin(requestId);
  }

  async selectCindyAccount(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const sessionId = normalizeOptionalString(payload.sessionId);
    const accountId = normalizeOptionalString(payload.accountId);
    if (!sessionId) throw new Error("sessionId is required");
    if (!accountId) throw new Error("accountId is required");
    return completeCindySelectAccount(sessionId, accountId);
  }

  async verifyCindySso(payload: unknown) {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const sessionId = normalizeOptionalString(payload.sessionId);
    if (!sessionId) throw new Error("sessionId is required");
    const action = payload.action === "send" || payload.action === "verify" ? payload.action : null;
    if (!action) throw new Error('action must be "send" or "verify"');
    const code = normalizeOptionalString(payload.code);
    if (action === "verify" && !code) throw new Error("code is required");
    return handleCindySsoVerification(sessionId, action, code);
  }

  async logoutCindy(payload: unknown) {
    const providerName = providerNameFromPayload(payload);
    const proxy = this.resolveCindyProxy(providerName);
    await signOutCindy(providerName, {
      httpClient: this.httpClientForProxy(proxy),
      authStore: this.deps.cindyAuthStore
    });
    this.invalidateCaches();
    this.deps.reloadConfig?.();
    this.deps.onSettingsChanged?.({ reason: "provider-updated", providerId: providerName });
    return { cindyAuth: getCindyAuthStatus(providerName, this.deps.cindyAuthStore ?? undefined) };
  }

  async getCindyBalance(providerName: string) {
    if (!providerName || !isValidProviderName(providerName)) {
      throw new Error("providerName is invalid");
    }
    const generation = this.configGeneration;
    const saved = this.readConfig().models.providers[providerName];
    if (!saved || saved.type !== "cindy") {
      throw new Error(`Cindy provider not found: ${providerName}`);
    }
    const target = this.resolveQuotaTargets(providerName).find(
      (item): item is Extract<QuotaTarget, { kind: "cindy" }> =>
        item.kind === "cindy" && item.providerId === providerName
    );
    if (target) {
      const entryPromise = this.fetchCachedCindyQuota(target, true, generation);
      const rawPromise = this.inflightCindyBalances.get(target.cacheKey);
      if (rawPromise) {
        const balance = await rawPromise;
        await entryPromise;
        return { balance };
      }
      const entry = await entryPromise;
      if (entry.status === "ok" && entry.balance) {
        return { balance: entry.balance };
      }
      throw new Error(entry.status === "error" ? entry.error : "Cindy balance unavailable.");
    }
    const proxy = normalizeProviderProxy(saved.proxy);
    const balance = this.deps.fetchCindyBalance
      ? await this.deps.fetchCindyBalance(providerName, proxy)
      : await fetchCindyBalance(providerName, {
          httpClient: this.httpClientForProxy(proxy),
          authStore: this.deps.cindyAuthStore
        });
    return { balance };
  }

  /**
   * Lists a provider's live models before saving settings. Never writes
   * config.json, never logs or caches raw keys, and only reuses a saved
   * provider's key when the request targets that same provider's type, URL,
   * and proxy.
   */
  async probeProviderModels(payload: unknown): Promise<Omit<ProviderModelsResult, "kiloApis" | "cindyApisChanged">> {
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

    if (type === "cindy") {
      const providerName = rawName || "cindy";
      const saved = this.readConfig().models.providers[providerName];
      const effectiveProxy = hasProxyField
        ? requestedProxy
        : (saved?.type === "cindy" ? normalizeProviderProxy(saved.proxy) : "");
      const { kiloApis: _kiloApis, cindyApisChanged, ...result } = await fetchProviderModels(
        { type: "cindy", baseURL: "", apiKey: "", ...(effectiveProxy ? { proxy: effectiveProxy } : {}), models: [] },
        {
          httpClient: this.httpClientForProxy(effectiveProxy),
          providerName,
          cindyAuthStore: this.deps.cindyAuthStore
        }
      );
      if (cindyApisChanged) this.deps.reloadConfig?.();
      return result;
    }

    if (type === "acp") {
      const saved = rawName ? this.readConfig().models.providers[rawName] : undefined;
      if (isJsonObject(payload.acp) && Object.hasOwn(payload.acp, "env")) {
        assertValidAcpEnvPatch(payload.acp.env);
      }
      if (isJsonObject(payload.acp) && Object.hasOwn(payload.acp, "clientName")) {
        assertValidCodexClientNamePatch(payload.acp.clientName);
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
      const { kiloApis: _kiloApis, opencodeApis: _opencodeApis, ...result } = await fetchProviderModels(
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
    const supportsOrg = providerSupportsOrganizationId(type);
    let organizationId = supportsOrg ? normalizeOptionalString(payload.organizationId) : "";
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
      if (supportsOrg && !hasOrgField && saved!.organizationId) {
        organizationId = saved!.organizationId;
      }
    }
    if (!apiKey) throw new Error("API key is required.");

    const gen = this.configGeneration;
    const probeKey = isOpenCodeProviderType(type)
      ? openCodeProbeKey({ type, baseURL, apiKey, organizationId, proxy: effectiveProxy })
      : null;
    const matchesSavedConnection = Boolean(
      probeKey && savedMatchesType && rawName && saved && openCodeProbeKey(saved) === probeKey
    );
    const { kiloApis: _kiloApis, opencodeApis, ...result } = await fetchProviderModels(
      {
        type,
        baseURL,
        ...(effectiveProxy ? { proxy: effectiveProxy } : {}),
        apiKey,
        ...(organizationId ? { organizationId } : {}),
        models: []
      },
      {
        httpClient: this.httpClientForProxy(effectiveProxy),
        ...(matchesSavedConnection && rawName ? { providerName: rawName } : {})
      }
    );
    if (probeKey && opencodeApis && opencodeApis.size > 0) {
      if (matchesSavedConnection) {
        if (rawName && saved && this.configGeneration === gen) {
          this.probedOpenCodeApis.delete(probeKey);
          this.deps.onOpenCodeModelApis?.(rawName, opencodeApis, saved);
        }
      } else {
        this.rememberProbedOpenCodeApis(probeKey, opencodeApis);
      }
    }
    return result;
  }

  private rememberProbedOpenCodeApis(key: string, apis: ReadonlyMap<string, OpenCodeWireApi>): void {
    this.probedOpenCodeApis.delete(key);
    this.probedOpenCodeApis.set(key, apis);
    while (this.probedOpenCodeApis.size > 16) {
      const oldest = this.probedOpenCodeApis.keys().next().value;
      if (oldest === undefined) break;
      this.probedOpenCodeApis.delete(oldest);
    }
  }

  /** Transfers recently probed OpenCode wire APIs onto a newly created/updated
   *  provider synchronously (consuming the one-shot probe entry so later saves
   *  never overwrite newer live refreshes), or triggers a non-blocking
   *  background listing refresh when saved without a prior probe. */
  private syncSavedOpenCodeApis(
    providerIds: readonly string[],
    config: Config,
    previousConfig?: Config
  ): void {
    if (!this.deps.onOpenCodeModelApis) return;
    for (const providerId of providerIds) {
      const prev = previousConfig?.models.providers[providerId];
      const provider = config.models.providers[providerId];
      if (!provider || !isOpenCodeProviderType(provider.type) || !provider.apiKey.trim()) {
        if (prev && isOpenCodeProviderType(prev.type)) {
          this.deps.onOpenCodeModelApis(providerId, new Map());
        }
        continue;
      }
      const key = openCodeProbeKey(provider);
      const cached = this.probedOpenCodeApis.get(key);
      if (cached) {
        this.probedOpenCodeApis.delete(key);
        this.deps.onOpenCodeModelApis(providerId, cached, provider);
        continue;
      }
      if (prev && isOpenCodeProviderType(prev.type) && openCodeProbeKey(prev) !== key) {
        this.deps.onOpenCodeModelApis(providerId, new Map(), provider);
      }
      if (this.deps.httpClient) {
        const cacheKey = providerModelCacheKey(providerId, provider, "");
        void this.fetchLiveProviderModels(providerId, provider, cacheKey).catch(() => {});
      }
    }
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
      const { kiloApis, opencodeApis, cindyApisChanged, ...result } = await fetchProviderModels(provider, {
        httpClient: this.httpClientForProxy(provider.type === "acp" ? undefined : provider.proxy),
        providerName,
        authStore: this.deps.codexAuthStore,
        cindyAuthStore: this.deps.cindyAuthStore,
        probeAcp: this.deps.probeAcp
      });
      if (cindyApisChanged) this.deps.reloadConfig?.();
      if (this.configGeneration === gen) {
        if (kiloApis) this.deps.onKiloModelApis?.(providerName, kiloApis);
        if (opencodeApis) {
          if (isOpenCodeProviderType(provider.type)) {
            this.probedOpenCodeApis.delete(openCodeProbeKey(provider));
          }
          this.deps.onOpenCodeModelApis?.(providerName, opencodeApis, provider);
        }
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
    if (provider.type === "codex" || provider.type === "cindy") return { providerName, result: "unchecked", reason: "signed-in-only" };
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

  private resolveQuotaTargets(filterName = ""): QuotaTarget[] {
    const config = this.readConfig();
    const trimmed = filterName.trim();
    const targets: QuotaTarget[] = [];

    const hasExactIdMatch = Boolean(trimmed && Object.hasOwn(config.models.providers, trimmed));
    // Match Settings -> Providers visual groups: Local agent CLIs (ACP) first,
    // then API & subscriptions (e.g. Cindy), preserving providerOrder within each group.
    const acpTargets: QuotaTarget[] = [];
    const apiTargets: QuotaTarget[] = [];
    for (const [providerId, provider] of orderedProviderEntries(config.models.providers, config.models.providerOrder)) {
      const displayName = providerDisplayName(config, providerId);
      if (trimmed) {
        const matches = hasExactIdMatch ? providerId === trimmed : displayName === trimmed;
        if (!matches) continue;
      }
      if (provider.type === "acp" && supportsAcpQuota(provider.acp) && provider.acp?.command.trim()) {
        const fingerprint = `acp:${acpFingerprint(provider.acp)}`;
        acpTargets.push({
          kind: "acp",
          providerId,
          displayName,
          acp: provider.acp,
          fingerprint,
          cacheKey: `${providerId}\0${fingerprint}`
        });
      } else if (
        provider.type === "cindy" &&
        getCindyAuthStatus(providerId, this.deps.cindyAuthStore ?? undefined).status === "authenticated"
      ) {
        const identity = this.signedInAs(providerId, provider);
        const proxy = normalizeProviderProxy(provider.proxy);
        const fingerprint = `cindy:${createHash("sha256").update(`${identity}\0${proxy}`).digest("hex").slice(0, 16)}`;
        apiTargets.push({
          kind: "cindy",
          providerId,
          displayName,
          identity,
          proxy,
          fingerprint,
          cacheKey: `${providerId}\0${fingerprint}`
        });
      } else if (provider.type === "opencode-go" && provider.apiKey.trim()) {
        const baseURL = provider.baseURL || PROVIDER_BASE_URL_DEFAULTS["opencode-go"].baseURL;
        const organizationId = provider.organizationId?.trim() ?? "";
        const proxy = normalizeProviderProxy(provider.proxy);
        const fingerprint = `opencode-go:${createHash("sha256").update(`${baseURL}\0${keyFingerprint(provider.apiKey)}\0${organizationId}\0${proxy}`).digest("hex").slice(0, 16)}`;
        apiTargets.push({
          kind: "opencode-go",
          providerId,
          displayName,
          baseURL,
          apiKey: provider.apiKey,
          organizationId,
          proxy,
          fingerprint,
          cacheKey: `${providerId}\0${fingerprint}`
        });
      }
    }

    targets.push(...acpTargets, ...apiTargets);
    return targets;
  }

  private readPersistedQuotaSnapshot(
    providerId: string,
    fingerprint: string
  ): { createdAt: number; entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> } | null {
    const db = this.deps.db;
    if (!db) return null;
    try {
      const row = db
        .prepare(
          "select entry_json, fetched_at_ms from provider_quota_snapshots where provider_id = ? and cache_fingerprint = ?"
        )
        .get(providerId, fingerprint) as { entry_json: string; fetched_at_ms: number } | undefined;
      if (!row || !Number.isFinite(row.fetched_at_ms)) return null;
      const parsed = JSON.parse(row.entry_json) as unknown;
      if (
        !isJsonObject(parsed) ||
        parsed.status !== "ok" ||
        !Array.isArray(parsed.buckets) ||
        typeof parsed.fetchedAt !== "string" ||
        typeof parsed.groupName !== "string"
      ) {
        return null;
      }
      return {
        createdAt: row.fetched_at_ms,
        entry: parsed as unknown as Extract<AcpProviderQuotaEntry, { status: "ok" }>
      };
    } catch {
      return null;
    }
  }

  private writePersistedQuotaSnapshot(
    providerId: string,
    fingerprint: string,
    entry: Extract<AcpProviderQuotaEntry, { status: "ok" }>,
    fetchedAtMs: number
  ): void {
    const db = this.deps.db;
    if (!db) return;
    try {
      const nowIso = new Date(fetchedAtMs).toISOString();
      const stored: Extract<AcpProviderQuotaEntry, { status: "ok" }> = { ...entry, cached: false };
      db.prepare(
        `insert into provider_quota_snapshots (provider_id, cache_fingerprint, entry_json, fetched_at_ms, updated_at)
         values (?, ?, ?, ?, ?)
         on conflict(provider_id) do update set
           cache_fingerprint = excluded.cache_fingerprint,
           entry_json = excluded.entry_json,
           fetched_at_ms = excluded.fetched_at_ms,
           updated_at = excluded.updated_at`
      ).run(providerId, fingerprint, JSON.stringify(stored), fetchedAtMs, nowIso);
    } catch {
      // Snapshot persistence is best-effort; never fail a live quota read.
    }
  }

  private readCachedTargetSnapshot(target: QuotaTarget): AcpProviderQuotaEntry {
    const inMemory = this.acpQuotaCache.get(target.cacheKey);
    if (inMemory) {
      return { ...inMemory.entry, providerId: target.providerId, providerName: target.displayName, cached: true };
    }
    const persisted = this.readPersistedQuotaSnapshot(target.providerId, target.fingerprint);
    if (persisted) {
      this.acpQuotaCache.set(target.cacheKey, persisted);
      return { ...persisted.entry, providerId: target.providerId, providerName: target.displayName, cached: true };
    }
    return {
      providerId: target.providerId,
      providerName: target.displayName,
      status: "unfetched",
      groupName: defaultQuotaGroupName(target),
      isCindy: target.kind === "cindy"
    };
  }

  /** Lists remaining subscription quota for configured ACP quota providers
   *  (`agy`, `grok`, `codex`) and signed-in Cindy providers.
   *  - `cachedOnly: true`: pure read-only snapshot lookup (memory + SQLite,
   *    zero upstream CLI/HTTP calls; unfetched targets return `status: "unfetched"`).
   *  - `refreshStale: true`: silently refreshes only targets that are unfetched,
   *    older than `quotaStaleRefreshMs` (1h), or past a bucket's `resetAt`
   *    (crossed since `fetchedAt`); preserves the last known snapshot on error
   *    with a 15m backoff and skips fresh targets with zero upstream calls.
   *  - `refresh: true` or default live read: runs with bounded concurrency (max 2),
   *    persists `"ok"` snapshots to SQLite, and emits `onQuotaUpdated` as each
   *    provider settles so clients update progressively. */
  async listAcpQuotas(
    opts: { providerName?: string; refresh?: boolean; cachedOnly?: boolean; refreshStale?: boolean } = {}
  ): Promise<{ providers: AcpProviderQuotaEntry[] }> {
    const targets = this.resolveQuotaTargets(opts.providerName);
    if (targets.length === 0) {
      return { providers: [] };
    }

    if (opts.cachedOnly && !opts.refresh && !opts.refreshStale) {
      return { providers: targets.map((target) => this.readCachedTargetSnapshot(target)) };
    }

    const batchGeneration = this.configGeneration;
    const concurrency = this.deps.quotaRefreshConcurrency ?? ACP_QUOTA_REFRESH_CONCURRENCY;

    if (opts.refreshStale && !opts.refresh) {
      if (!opts.providerName && this.inflightStaleRefresh) {
        const currentNames = new Map(targets.map((target) => [target.providerId, target.displayName]));
        const targetRank = new Map(targets.map((target, index) => [target.providerId, index]));
        return this.inflightStaleRefresh.then(({ providers }) => ({
          providers: providers
            .map((entry) => {
              const renamed = entry.providerId ? currentNames.get(entry.providerId) : undefined;
              return renamed && renamed !== entry.providerName ? { ...entry, providerName: renamed } : entry;
            })
            .sort((a, b) => {
              const rankA = a.providerId ? (targetRank.get(a.providerId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
              const rankB = b.providerId ? (targetRank.get(b.providerId) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
              return rankA - rankB;
            })
        }));
      }
      const runStale = async (): Promise<{ providers: AcpProviderQuotaEntry[] }> => {
        const nowMs = this.nowMs();
        const snapshots = targets.map((target) => ({
          target,
          snapshot: this.readCachedTargetSnapshot(target)
        }));
        const staleIndices: number[] = [];
        for (let i = 0; i < snapshots.length; i += 1) {
          const { target, snapshot } = snapshots[i]!;
          if (this.shouldRefreshStaleTarget(target, snapshot, nowMs)) {
            staleIndices.push(i);
          }
        }
        if (staleIndices.length === 0) {
          return { providers: snapshots.map((item) => item.snapshot) };
        }

        const out: Array<AcpProviderQuotaEntry | null> = snapshots.map((item) => item.snapshot);
        await runBounded(staleIndices, concurrency, async (idx) => {
          if (this.configGeneration !== batchGeneration) {
            out[idx] = null;
            return;
          }
          const { target } = snapshots[idx]!;
          const currentNow = this.nowMs();
          const currentSnapshot = this.readCachedTargetSnapshot(target);
          if (!this.shouldRefreshStaleTarget(target, currentSnapshot, currentNow)) {
            out[idx] = currentSnapshot;
            return;
          }
          this.lastStaleAttemptAt.set(target.cacheKey, currentNow);
          const fresh = await this.fetchCachedQuotaTarget(target, true, batchGeneration, true);
          if (this.configGeneration !== batchGeneration) {
            out[idx] = null;
            return;
          }
          // Silent stale refresh never overwrites a previously known snapshot with a transient error.
          out[idx] = fresh.status === "ok" ? fresh : currentSnapshot;
        });
        return { providers: out.filter((entry): entry is AcpProviderQuotaEntry => entry !== null) };
      };
      if (opts.providerName) return runStale();
      const batch = runStale();
      this.inflightStaleRefresh = batch;
      try {
        return await batch;
      } finally {
        if (this.inflightStaleRefresh === batch) {
          this.inflightStaleRefresh = null;
        }
      }
    }

    const settled = await runBounded(targets, concurrency, async (target): Promise<AcpProviderQuotaEntry | null> => {
      if (this.configGeneration !== batchGeneration) {
        return null;
      }
      return this.fetchCachedQuotaTarget(target, Boolean(opts.refresh), batchGeneration);
    });
    return { providers: settled.filter((entry): entry is AcpProviderQuotaEntry => entry !== null) };
  }

  private nowMs(): number {
    return (this.deps.now ?? Date.now)();
  }

  private shouldRefreshStaleTarget(
    target: QuotaTarget,
    snapshot: AcpProviderQuotaEntry,
    nowMs: number
  ): boolean {
    const errorBackoffMs = this.deps.quotaStaleErrorBackoffMs ?? ACP_QUOTA_STALE_ERROR_BACKOFF_MS;
    const lastErr = this.lastStaleErrorAt.get(target.cacheKey) ?? 0;
    if (lastErr > 0 && nowMs - lastErr < errorBackoffMs) return false;
    if (snapshot.status === "unfetched") return true;
    if (snapshot.status !== "ok") return false;

    const staleMs = this.deps.quotaStaleRefreshMs ?? ACP_QUOTA_STALE_REFRESH_MS;
    const fetchedMs = Date.parse(snapshot.fetchedAt);
    if (!Number.isFinite(fetchedMs) || nowMs - fetchedMs >= staleMs) return true;
    if (hasCrossedResetWindow(snapshot, fetchedMs, nowMs)) {
      const resetCooldownMs = this.deps.quotaStaleResetCooldownMs ?? ACP_QUOTA_STALE_RESET_COOLDOWN_MS;
      const lastAttempt = Math.max(fetchedMs, this.lastStaleAttemptAt.get(target.cacheKey) ?? 0);
      return nowMs - lastAttempt >= resetCooldownMs;
    }
    return false;
  }

  /** Event-driven single-provider quota refresh triggered after an LLM call
   *  finishes. Never fans out to other accounts; respects a 5-minute
   *  per-provider cooldown (or 15s burst guard when `force: true`), persists
   *  `"ok"` snapshots, and pushes SSE updates. */
  async noteProviderActivity(
    providerId: string,
    opts: { force?: boolean } = {}
  ): Promise<boolean> {
    try {
      const trimmed = providerId.trim();
      if (!trimmed) return false;
      const generation = this.configGeneration;
      const targets = this.resolveQuotaTargets(trimmed);
      const target = targets.find((t) => t.providerId === trimmed) ?? targets[0];
      if (!target) return false;
      if (this.inflightAcpQuotas.has(target.cacheKey)) return false;

      const nowMs = Date.now();
      const lastAttempt = this.lastAutoQuotaRefreshAt.get(target.cacheKey) ?? 0;
      if (opts.force) {
        const debounceMs = this.deps.quotaForceRefreshDebounceMs ?? ACP_QUOTA_FORCE_DEBOUNCE_MS;
        if (nowMs - lastAttempt < debounceMs) return false;
      } else {
        const cooldownMs = this.deps.quotaAutoRefreshCooldownMs ?? ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS;
        const inMemoryAt = this.acpQuotaCache.get(target.cacheKey)?.createdAt ?? 0;
        const persistedAt = inMemoryAt > 0
          ? 0
          : (this.readPersistedQuotaSnapshot(target.providerId, target.fingerprint)?.createdAt ?? 0);
        const latestAt = Math.max(lastAttempt, inMemoryAt, persistedAt);
        if (latestAt > 0 && nowMs - latestAt < cooldownMs) return false;
      }

      this.lastAutoQuotaRefreshAt.set(target.cacheKey, nowMs);
      await this.fetchCachedQuotaTarget(target, true, generation);
      return true;
    } catch {
      return false;
    }
  }

  private fetchCachedQuotaTarget(
    target: QuotaTarget,
    refresh: boolean,
    expectedGeneration?: number,
    silentError = false
  ): Promise<AcpProviderQuotaEntry> {
    if (target.kind === "acp") {
      return this.fetchCachedAcpQuota(target, refresh, expectedGeneration, silentError);
    }
    if (target.kind === "opencode-go") {
      return this.fetchCachedOpenCodeGoQuota(target, refresh, expectedGeneration, silentError);
    }
    return this.fetchCachedCindyQuota(target, refresh, expectedGeneration, silentError);
  }

  private async fetchCachedOpenCodeGoQuota(
    target: Extract<QuotaTarget, { kind: "opencode-go" }>,
    refresh: boolean,
    expectedGeneration?: number,
    silentError = false
  ): Promise<AcpProviderQuotaEntry> {
    const { providerId, displayName, baseURL, apiKey, organizationId, proxy, fingerprint, cacheKey } = target;
    if (refresh && !silentError) {
      this.acpQuotaCache.delete(cacheKey);
    } else if (!refresh && !this.failedQuotaKeys.has(cacheKey)) {
      const now = this.nowMs();
      const cached = this.acpQuotaCache.get(cacheKey);
      if (cached && now - cached.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        return { ...cached.entry, providerId, providerName: displayName, cached: true };
      }
      const persisted = this.readPersistedQuotaSnapshot(providerId, fingerprint);
      if (persisted && now - persisted.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        this.acpQuotaCache.set(cacheKey, persisted);
        return { ...persisted.entry, providerId, providerName: displayName, cached: true };
      }
    }
    const existing = this.inflightAcpQuotas.get(cacheKey);
    if (existing) {
      return existing.then((entry) => {
        const mapped = { ...entry, providerId, providerName: displayName };
        if (!silentError && mapped.status === "error" && (expectedGeneration === undefined || this.configGeneration === expectedGeneration)) {
          this.failedQuotaKeys.add(cacheKey);
          this.deps.onQuotaUpdated?.(mapped);
        }
        return mapped;
      });
    }

    const generation = expectedGeneration ?? this.configGeneration;
    const work: Promise<AcpProviderQuotaEntry> = (async () => {
      try {
        const snapshot = this.deps.fetchOpenCodeGoQuota
          ? await this.deps.fetchOpenCodeGoQuota({ baseURL, apiKey, organizationId, proxy })
          : await fetchOpenCodeGoQuota({
              baseURL,
              apiKey,
              organizationId,
              httpClient: this.httpClientForProxy(proxy)
            });
        const nowMs = this.nowMs();
        const entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> = {
          providerId,
          providerName: displayName,
          status: "ok",
          groupName: snapshot.groupName,
          buckets: snapshot.buckets,
          fetchedAt: new Date(nowMs).toISOString(),
          cached: false
        };
        if (this.configGeneration === generation) {
          this.failedQuotaKeys.delete(cacheKey);
          this.lastStaleErrorAt.delete(cacheKey);
          this.acpQuotaCache.set(cacheKey, { createdAt: nowMs, entry });
          this.writePersistedQuotaSnapshot(providerId, fingerprint, entry, nowMs);
          this.deps.onQuotaUpdated?.(entry);
        }
        return entry;
      } catch (err) {
        const nowMs = this.nowMs();
        const entry: Extract<AcpProviderQuotaEntry, { status: "error" }> = {
          providerId,
          providerName: displayName,
          status: "error",
          error: errorText(err),
          fetchedAt: new Date(nowMs).toISOString()
        };
        if (this.configGeneration === generation) {
          this.lastStaleErrorAt.set(cacheKey, nowMs);
          if (!silentError) {
            this.failedQuotaKeys.add(cacheKey);
            this.deps.onQuotaUpdated?.(entry);
          }
        }
        return entry;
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

  private async fetchCachedAcpQuota(
    target: Extract<QuotaTarget, { kind: "acp" }>,
    refresh: boolean,
    expectedGeneration?: number,
    silentError = false
  ): Promise<AcpProviderQuotaEntry> {
    const { providerId, displayName, acp, fingerprint, cacheKey } = target;
    if (refresh && !silentError) {
      this.acpQuotaCache.delete(cacheKey);
    } else if (!refresh && !this.failedQuotaKeys.has(cacheKey)) {
      const now = this.nowMs();
      const cached = this.acpQuotaCache.get(cacheKey);
      if (cached && now - cached.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        return { ...cached.entry, providerId, providerName: displayName, cached: true };
      }
      const persisted = this.readPersistedQuotaSnapshot(providerId, fingerprint);
      if (persisted && now - persisted.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        this.acpQuotaCache.set(cacheKey, persisted);
        return { ...persisted.entry, providerId, providerName: displayName, cached: true };
      }
    }
    const existing = this.inflightAcpQuotas.get(cacheKey);
    if (existing) {
      return existing.then((entry) => {
        const mapped = { ...entry, providerId, providerName: displayName };
        if (!silentError && mapped.status === "error" && (expectedGeneration === undefined || this.configGeneration === expectedGeneration)) {
          this.failedQuotaKeys.add(cacheKey);
          this.deps.onQuotaUpdated?.(mapped);
        }
        return mapped;
      });
    }

    const generation = expectedGeneration ?? this.configGeneration;
    const fetcher = this.deps.fetchAgyQuota ?? fetchAcpQuota;
    const work: Promise<AcpProviderQuotaEntry> = (async () => {
      try {
        const snapshot = await fetcher(acp);
        const nowMs = this.nowMs();
        const entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> = {
          providerId,
          providerName: displayName,
          status: "ok",
          groupName: snapshot.groupName,
          buckets: snapshot.buckets,
          fetchedAt: new Date(nowMs).toISOString(),
          cached: false
        };
        if (this.configGeneration === generation) {
          this.failedQuotaKeys.delete(cacheKey);
          this.lastStaleErrorAt.delete(cacheKey);
          this.acpQuotaCache.set(cacheKey, { createdAt: nowMs, entry });
          this.writePersistedQuotaSnapshot(providerId, fingerprint, entry, nowMs);
          this.deps.onQuotaUpdated?.(entry);
        }
        return entry;
      } catch (err) {
        const nowMs = this.nowMs();
        const entry: Extract<AcpProviderQuotaEntry, { status: "error" }> = {
          providerId,
          providerName: displayName,
          status: "error",
          error: errorText(err),
          fetchedAt: new Date(nowMs).toISOString()
        };
        if (this.configGeneration === generation) {
          this.lastStaleErrorAt.set(cacheKey, nowMs);
          if (!silentError) {
            this.failedQuotaKeys.add(cacheKey);
            this.deps.onQuotaUpdated?.(entry);
          }
        }
        return entry;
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

  private async fetchCachedCindyQuota(
    target: Extract<QuotaTarget, { kind: "cindy" }>,
    refresh: boolean,
    expectedGeneration?: number,
    silentError = false
  ): Promise<AcpProviderQuotaEntry> {
    const { providerId, displayName, proxy, fingerprint, cacheKey } = target;
    if (refresh && !silentError) {
      this.acpQuotaCache.delete(cacheKey);
    } else if (!refresh && !this.failedQuotaKeys.has(cacheKey)) {
      const now = this.nowMs();
      const cached = this.acpQuotaCache.get(cacheKey);
      if (cached && now - cached.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        return { ...cached.entry, providerId, providerName: displayName, cached: true };
      }
      const persisted = this.readPersistedQuotaSnapshot(providerId, fingerprint);
      if (persisted && now - persisted.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        this.acpQuotaCache.set(cacheKey, persisted);
        return { ...persisted.entry, providerId, providerName: displayName, cached: true };
      }
    }
    const existing = this.inflightAcpQuotas.get(cacheKey);
    if (existing) {
      return existing.then((entry) => {
        const mapped = { ...entry, providerId, providerName: displayName };
        if (!silentError && mapped.status === "error" && (expectedGeneration === undefined || this.configGeneration === expectedGeneration)) {
          this.failedQuotaKeys.add(cacheKey);
          this.deps.onQuotaUpdated?.(mapped);
        }
        return mapped;
      });
    }

    const generation = expectedGeneration ?? this.configGeneration;
    const balancePromise: Promise<CindyBalanceDto> = this.deps.fetchCindyBalance
      ? this.deps.fetchCindyBalance(providerId, proxy)
      : fetchCindyBalance(providerId, {
          httpClient: this.httpClientForProxy(proxy),
          authStore: this.deps.cindyAuthStore
        });
    // Prevent unhandled rejection when `work` handles the failure independently.
    balancePromise.catch(() => {});
    this.inflightCindyBalances.set(cacheKey, balancePromise);

    const work: Promise<AcpProviderQuotaEntry> = (async () => {
      try {
        const balance = await balancePromise;
        const nowMs = this.nowMs();
        const entry = cindyBalanceToQuotaEntry(providerId, displayName, balance, new Date(nowMs).toISOString());
        if (this.configGeneration === generation) {
          if (entry.status === "ok") {
            this.failedQuotaKeys.delete(cacheKey);
            this.lastStaleErrorAt.delete(cacheKey);
            this.acpQuotaCache.set(cacheKey, { createdAt: nowMs, entry });
            this.writePersistedQuotaSnapshot(providerId, fingerprint, entry, nowMs);
            this.deps.onQuotaUpdated?.(entry);
          } else {
            this.lastStaleErrorAt.set(cacheKey, nowMs);
            if (!silentError) {
              this.failedQuotaKeys.add(cacheKey);
              this.deps.onQuotaUpdated?.(entry);
            }
          }
        }
        return entry;
      } catch (err) {
        const nowMs = this.nowMs();
        const entry: Extract<AcpProviderQuotaEntry, { status: "error" }> = {
          providerId,
          providerName: displayName,
          status: "error",
          error: errorText(err),
          fetchedAt: new Date(nowMs).toISOString()
        };
        if (this.configGeneration === generation) {
          this.lastStaleErrorAt.set(cacheKey, nowMs);
          if (!silentError) {
            this.failedQuotaKeys.add(cacheKey);
            this.deps.onQuotaUpdated?.(entry);
          }
        }
        return entry;
      }
    })();

    this.inflightAcpQuotas.set(cacheKey, work);
    try {
      return await work;
    } finally {
      if (this.inflightAcpQuotas.get(cacheKey) === work) {
        this.inflightAcpQuotas.delete(cacheKey);
      }
      if (this.inflightCindyBalances.get(cacheKey) === balancePromise) {
        this.inflightCindyBalances.delete(cacheKey);
      }
    }
  }

  /** Whose models a signed-in plan lists: another account lists others. */
  private signedInAs(providerName: string, provider: Config["models"]["providers"][string]): string {
    if (provider.type === "codex") {
      return getCodexAuthProfile(providerName, this.deps.codexAuthStore ?? undefined)?.subject ?? "";
    }
    if (provider.type === "cindy") {
      const profile = getCindyAuthProfile(providerName, this.deps.cindyAuthStore ?? undefined);
      return profile ? `${profile.realm}:${profile.membership.id}` : "";
    }
    return "";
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

/** Checks whether `modelRef` resolves to a runnable chat model in a previewed
 *  config (valid format, existing configured/authenticated provider, listed
 *  non-decision model, and required baseURL/API key after `resolveModelSelection`). */
function checkModelReadyInPreview(
  config: Config,
  payload: SettingsConfigPayload,
  modelRef: string,
  opts: { requireListed?: boolean; checkListed?: boolean } = {}
): string | null {
  const trimmed = modelRef.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash >= trimmed.length - 1) {
    return `model "${trimmed}" must be in "providerId/modelId" format.`;
  }
  const providerId = trimmed.slice(0, slash);
  const modelId = trimmed.slice(slash + 1);
  const provider = payload.models.providers[providerId];
  const providerCfg = config.models.providers[providerId];
  if (!provider || !providerCfg) {
    return `provider "${providerId}" does not exist. Create the provider first.`;
  }
  if (!provider.apiKeyConfigured) {
    return `provider "${provider.name}" (${providerId}) is not configured/authenticated yet.`;
  }
  const enforceListed = opts.checkListed !== false && (provider.models.length > 0 || opts.requireListed);
  if (enforceListed) {
    const matched = provider.models.find((m) => m.id === modelId);
    if (!matched) {
      const listed = provider.models.slice(0, 8).map((m) => m.id).join(", ");
      return listed
        ? `model "${modelId}" is not in provider "${provider.name}"'s configured models (${listed}${provider.models.length > 8 ? ", …" : ""}). Add the model to the provider first or check \`list_models\`.`
        : `model "${modelId}" was removed from provider "${provider.name}"'s configured models.`;
    }
    if (matched.kind === "decision") {
      return `model "${modelId}" is configured as a decision model, not a chat model.`;
    }
    if (matched.kind === "embedding") {
      return `model "${modelId}" is configured as an embedding model, not a chat model.`;
    }
  }
  const resolved = resolveModelSelection(config, { model: trimmed, reasoningEffort: "provider-default" });
  if (resolved.kind === "decision") {
    return `model "${modelId}" is configured as a decision model, not a chat model.`;
  }
  if (resolved.kind === "embedding") {
    return `model "${modelId}" is configured as an embedding model, not a chat model.`;
  }
  if (providerCfg.type === "custom" && !resolved.baseURL.trim()) {
    return `provider "${provider.name}" (${providerId}) has no baseURL configured, so "${trimmed}" cannot be reached.`;
  }
  if (
    providerCfg.type !== "codex"
    && providerCfg.type !== "cindy"
    && providerCfg.type !== "acp"
    && !resolved.apiKey.trim()
  ) {
    return `model "${trimmed}" has no usable API key or endpoint on provider "${provider.name}" (${providerId}).`;
  }
  return null;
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

function openCodeProbeKey(provider: {
  type: string;
  baseURL?: string;
  apiKey: string;
  organizationId?: string;
  proxy?: string;
}): string {
  const kind = provider.type === "opencode-go" ? "opencode-go" : "opencode";
  return [
    kind,
    opencodeRootBaseUrl(provider.baseURL, kind),
    keyFingerprint(provider.apiKey),
    provider.organizationId?.trim() ?? "",
    proxyFingerprint(provider.proxy)
  ].join("\0");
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
    ...(isJsonObject(raw.acp) ? { acp: raw.acp as unknown as StoredProviderConfig["acp"] } : {}),
    ...(typeof raw.quotaPauseBelowPercent === "number" ? { quotaPauseBelowPercent: raw.quotaPauseBelowPercent } : {})
  };
}

function cindyBalanceToQuotaEntry(
  providerId: string,
  displayName: string,
  balance: CindyBalanceDto,
  fetchedAt: string
): AcpProviderQuotaEntry {
  if (balance.kind === "unavailable") {
    return {
      providerId,
      providerName: displayName,
      status: "error",
      error: balance.reason || "Cindy balance unavailable.",
      fetchedAt
    };
  }
  if (balance.kind === "personal") {
    return {
      providerId,
      providerName: displayName,
      status: "ok",
      groupName: "Cindy",
      buckets: [],
      balance,
      fetchedAt,
      cached: false
    };
  }
  const buckets: AcpQuotaBucketDto[] = [];
  if (!balance.unlimited && balance.maxBudget !== null && balance.maxBudget > 0) {
    if (balance.dailyLimitEnabled && balance.todaySpend !== null) {
      const dailyLimit = (balance.maxBudget / 30) * CINDY_DAILY_SOFT_LIMIT_FACTOR;
      const dailyRem = Math.max(0, dailyLimit - balance.todaySpend);
      const dailyFraction = Math.min(1, Math.max(0, dailyRem / dailyLimit));
      buckets.push({
        id: "cindy-daily",
        name: "Today",
        window: "daily",
        remainingFraction: dailyFraction,
        remainingPercent: Math.round(Math.min(100, Math.max(0, (dailyRem * 100) / dailyLimit))),
        resetAt: null
      });
    }
    const moRem = Math.max(0, balance.maxBudget - balance.spend);
    const moFraction = Math.min(1, Math.max(0, moRem / balance.maxBudget));
    buckets.push({
      id: "cindy-monthly",
      name: "Monthly budget",
      window: "monthly",
      remainingFraction: moFraction,
      remainingPercent: Math.round(Math.min(100, Math.max(0, (moRem * 100) / balance.maxBudget))),
      resetAt: balance.budgetResetAt
    });
  }
  return {
    providerId,
    providerName: displayName,
    status: "ok",
    groupName: "Cindy organization",
    buckets,
    balance,
    fetchedAt,
    cached: false
  };
}

function firstReadyChatModel(normalized: JsonObject): { id: string; protocol?: string } | null {
  if (!Array.isArray(normalized.models)) return null;
  for (const entry of normalized.models) {
    if (!isJsonObject(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!id || entry.enabled === false || entry.kind === "decision" || entry.kind === "embedding") continue;
    return {
      id,
      ...(typeof entry.protocol === "string" ? { protocol: entry.protocol } : {})
    };
  }
  return null;
}
