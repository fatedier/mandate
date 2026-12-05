import { createHash } from "node:crypto";
import {
  getCodexAuthProfile,
  getCodexAuthStatus,
  type CodexAuthStorage
} from "../codex/codex-auth-store.js";
import { getCodexBrowserLoginStatus, signOutCodex, startCodexBrowserLogin } from "../codex/codex-oauth.js";
import {
  systemExternalOpener,
  type ExternalOpener
} from "../../platform/os/external-opener.js";
import type { HttpClient } from "../../platform/http/http-client.js";
import { configPath, createConfigStore } from "../../config/config-store.js";
import { loadConfig, type Config } from "../../config.js";
import { toolReviewAvailable } from "../../config/model-resolution.js";
import type { JsonStore } from "../../platform/storage/json-store.js";
import {
  PROVIDER_BASE_URL_DEFAULTS,
  TOOL_REVIEW_UNAVAILABLE,
  supportsAcpQuota,
  type AcpProviderConfig,
  type ProviderType,
  type SettingsConfigPayload
} from "../../../shared/settings.js";
import type { AcpProviderQuotaEntry, ProviderCheckResult } from "../../../shared/api-contracts.js";
import { errorText } from "../../../shared/error-text.js";
import {
  applySettingsConfigPatch,
  isJsonObject,
  isValidProviderName,
  normalizeAcpProviderConfig,
  normalizeOptionalString,
  normalizeProviderType,
  type JsonObject
} from "./config-schema.js";
import { assertValidAcpEnvPatch } from "./config-normalizers.js";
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

interface SettingsServiceDeps {
  opener?: ExternalOpener;
  configStore?: JsonStore<JsonObject>;
  codexAuthStore?: CodexAuthStorage;
  httpClient?: HttpClient;
  reloadConfig?: () => Config;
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

  getConfigPayload(restartRequired: boolean): SettingsConfigPayload {
    return buildSettingsConfigPayload(restartRequired, {
      configStore: this.deps.configStore,
      codexAuthStore: this.deps.codexAuthStore
    });
  }

  updateConfig(payload: unknown): SettingsConfigPayload {
    const configStore = this.deps.configStore ?? createConfigStore();
    const before = loadConfig(undefined, configStore);
    writeSettingsConfig(payload, configStore);
    this.configGeneration++;
    this.providerModelCache.clear();
    this.inflightModelListings.clear();
    this.acpQuotaCache.clear();
    this.inflightAcpQuotas.clear();
    const after = this.deps.reloadConfig?.() ?? loadConfig(undefined, configStore);
    return buildSettingsConfigPayload(restartRequiredForConfigChange(before, after), {
      config: after,
      configStore,
      codexAuthStore: this.deps.codexAuthStore
    });
  }

  async startCodexLogin(payload: unknown) {
    const providerName = providerNameFromPayload(payload);
    const login = await startCodexBrowserLogin(providerName, {
      httpClient: this.deps.httpClient,
      authStore: this.deps.codexAuthStore,
      ...(this.deps.codexCallbackPort !== undefined ? { callbackPort: this.deps.codexCallbackPort } : {})
    });
    return {
      status: "pending" as const,
      opened: (this.deps.opener ?? systemExternalOpener).openUrl(login.url),
      ...login
    };
  }

  getCodexLoginStatus(requestId: string) {
    return getCodexBrowserLoginStatus(requestId);
  }

  async logoutCodex(payload: unknown) {
    const providerName = providerNameFromPayload(payload);
    const { revoked } = await signOutCodex(providerName, {
      httpClient: this.deps.httpClient,
      authStore: this.deps.codexAuthStore
    });
    return { auth: getCodexAuthStatus(providerName, this.deps.codexAuthStore ?? undefined), revoked };
  }

  /**
   * Lists a provider's live models before saving settings. Never writes
   * config.json, never logs or caches raw keys, and only reuses a saved
   * provider's key when the request targets that same provider's type and URL.
   */
  async probeProviderModels(payload: unknown): Promise<Omit<ProviderModelsResult, "kiloApis">> {
    if (!isJsonObject(payload)) throw new Error("payload must be an object");
    const type = normalizeProviderType(payload.type) as ProviderType | "";
    if (!type) throw new Error("provider type is invalid");

    const rawName = normalizeOptionalString(payload.providerName);
    if (rawName && !isValidProviderName(rawName)) {
      throw new Error("providerName is invalid");
    }

    if (type === "codex") {
      const providerName = rawName || "codex";
      const { kiloApis: _kiloApis, ...result } = await fetchProviderModels(
        { type: "codex", baseURL: "", apiKey: "", models: [] },
        {
          httpClient: this.deps.httpClient,
          providerName,
          authStore: this.deps.codexAuthStore
        }
      );
      return result;
    }

    if (type === "acp") {
      const configStore = this.deps.configStore ?? createConfigStore();
      const saved = rawName ? loadConfig(undefined, configStore).models.providers[rawName] : undefined;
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
    const configStore = this.deps.configStore ?? createConfigStore();
    const saved = rawName ? loadConfig(undefined, configStore).models.providers[rawName] : undefined;
    const savedMatchesType = Boolean(saved && saved.type === type);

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
      // Never send a saved key to a different base URL than the saved provider's.
      const savedUrl = saved!.baseURL || PROVIDER_BASE_URL_DEFAULTS[type].baseURL;
      if (baseURL.replace(/\/+$/, "") !== savedUrl.replace(/\/+$/, "")) {
        throw new Error("API key is required when changing the Base URL.");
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
        apiKey,
        ...(organizationId ? { organizationId } : {}),
        models: []
      },
      { httpClient: this.deps.httpClient }
    );
    return result;
  }

  async listProviderModels(providerName: string, opts: { refresh?: boolean } = {}) {
    if (!providerName || !isValidProviderName(providerName)) {
      throw new Error("providerName is invalid");
    }

    const configStore = this.deps.configStore ?? createConfigStore();
    const config = loadConfig(undefined, configStore);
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
        httpClient: this.deps.httpClient,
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
    const configStore = this.deps.configStore ?? createConfigStore();
    const provider = loadConfig(undefined, configStore).models.providers[providerName];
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
    const configStore = this.deps.configStore ?? createConfigStore();
    const config = loadConfig(undefined, configStore);
    const filterName = opts.providerName?.trim() || "";
    const targets: Array<{ providerName: string; acp: AcpProviderConfig }> = [];

    for (const [providerName, provider] of Object.entries(config.models.providers)) {
      if (filterName && providerName !== filterName) continue;
      if (provider.type !== "acp" || !supportsAcpQuota(provider.acp) || !provider.acp?.command.trim()) continue;
      targets.push({ providerName, acp: provider.acp });
    }

    if (targets.length === 0) {
      return { providers: [] };
    }

    const providers = await Promise.all(
      targets.map(({ providerName, acp }) => this.fetchCachedAcpQuota(providerName, acp, Boolean(opts.refresh)))
    );
    return { providers };
  }

  private async fetchCachedAcpQuota(
    providerName: string,
    acp: AcpProviderConfig,
    refresh: boolean
  ): Promise<AcpProviderQuotaEntry> {
    const cacheKey = `${providerName}\0${acpFingerprint(acp)}`;
    if (refresh) {
      this.acpQuotaCache.delete(cacheKey);
    } else {
      const cached = this.acpQuotaCache.get(cacheKey);
      if (cached && Date.now() - cached.createdAt < ACP_QUOTA_CACHE_TTL_MS) {
        return { ...cached.entry, cached: true };
      }
    }
    const existing = this.inflightAcpQuotas.get(cacheKey);
    if (existing) return existing;

    const generation = this.configGeneration;
    const fetcher = this.deps.fetchAgyQuota ?? fetchAcpQuota;
    const work: Promise<AcpProviderQuotaEntry> = (async () => {
      try {
        const snapshot = await fetcher(acp);
        const entry: Extract<AcpProviderQuotaEntry, { status: "ok" }> = {
          providerName,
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
          providerName,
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

/** What a check depends on; the key only as a fingerprint, never kept. */
function providerCheckKey(providerName: string, provider: Config["models"]["providers"][string]) {
  return [providerName, provider.type, provider.baseURL, provider.organizationId ?? "", keyFingerprint(provider.apiKey), acpFingerprint(provider.acp)].join("\0");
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
