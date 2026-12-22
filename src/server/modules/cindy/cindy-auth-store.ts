import crypto from "node:crypto";
import path from "node:path";
import { resolveDataDir } from "../../platform/fs/data-dir.js";
import { isJsonRecord, JsonFileStore, type JsonStore } from "../../platform/storage/json-store.js";
import { globalHttpClient, type HttpClient } from "../../platform/http/http-client.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import { isRecord } from "../../../shared/guards.js";
import type { CindyAccountKind, CindyAuthRealm, CindyAuthSettings, CindyAuthState } from "../../../shared/settings.js";
import type { LlmApi } from "../../../shared/llm-api.js";
import { replaceCindyModelApis } from "../../config/cindy-model-apis.js";
import { cindyEndpointsForRealm, isCindyAuthRealm, normalizeGatewayBaseUrl } from "./cindy-endpoints.js";

export const CINDY_AUTH_MESSAGES = {
  notSignedIn: (providerName: string) => `Cindy "${providerName}" is not signed in. Sign in to Cindy in Settings.`,
  signInAgain: (providerName: string) => `Cindy "${providerName}" needs you to sign in again in Settings.`,
  changedDuringRefresh: "Cindy sign-in changed while it was being renewed. Retry the request."
} as const;

export const CINDY_BYOK_PROVIDERS_PATHS = [
  "/api/model-access/byok/providers?schemaVersion=3",
  "/api/model-access/byok/providers?schemaVersion=2",
  "/api/model-access/byok/providers?schemaVersion=1"
] as const;
export const CINDY_BYOK_PLUGIN_ENGINES_CAPABILITY = "byok_plugin_engines";
export const CINDY_BYOK_CREDENTIALS_PATH = "/api/model-access/byok/credentials?schemaVersion=1";

/** Cindy BYOK model IDs live under a `byok-<slug|id>/<model>` namespace. */
export function isCindyByokModelId(modelId: string): boolean {
  return /^byok-[a-z0-9][a-z0-9-]*\//i.test(modelId.trim());
}

/** Cindy `auto/*` routing-group models are ignored by Mandate (neither listed
 *  nor dispatched). */
export function isCindyAutoGroupModelId(modelId: string): boolean {
  return /^auto\/.+$/i.test(modelId.trim());
}

export function mapCindyWireProtocol(raw: unknown): LlmApi | undefined {
  switch (raw) {
    case "anthropic-messages":
      return "messages";
    case "openai-responses":
      return "responses";
    case "openai-completions":
    case "openai-chat":
      return "chat";
    case "google-generative-ai":
      return "gemini";
    default:
      return undefined;
  }
}

export function extractCindyModelWireApi(entry: Record<string, unknown>): LlmApi | undefined {
  const perAgent = isRecord(entry.perAgent) ? entry.perAgent : null;
  const pi = perAgent && isRecord(perAgent.pi) ? perAgent.pi : null;
  const piWire = mapCindyWireProtocol(pi?.wireProtocol);
  if (piWire) return piWire;
  const nativeApi = mapCindyWireProtocol(entry.nativeApi);
  if (nativeApi) return nativeApi;
  const pluginEngine = isRecord(entry.pluginEngine) ? entry.pluginEngine : null;
  const pluginWire = mapCindyWireProtocol(pluginEngine?.wireProtocol);
  if (pluginWire) return pluginWire;
  if (perAgent) {
    for (const key of ["codex", "claude-code"] as const) {
      const agentCfg = isRecord(perAgent[key]) ? perAgent[key] : null;
      const wire = mapCindyWireProtocol(agentCfg?.wireProtocol);
      if (wire) return wire;
    }
  }
  return undefined;
}

export interface CindyByokGatewayCredential {
  endpoint: string;
  apiKey: string;
  connectionRevision?: number;
}

export interface CindyMembership {
  id: string;
  kind: CindyAccountKind;
  displayName: string;
  email?: string;
  orgId?: string;
  orgName?: string;
}

export interface CindyAuthProfile {
  realm: CindyAuthRealm;
  deviceId: string;
  /** Unique per sign-in generation so stale refreshes/syncs from a replaced
   *  session (even for the same account) cannot overwrite a newer sign-in. */
  sessionId?: string;
  accessToken: string;
  refreshToken: string;
  membership: CindyMembership;
  gatewayEndpoint?: string;
  gatewayApiKey?: string;
  /** Per-BYOK-provider gateway credentials from `/api/model-access/byok/credentials`. */
  byokCredentials?: Record<string, CindyByokGatewayCredential>;
  /** Authoritative `modelId -> byokProviderId` map from `/api/model-access/byok/providers`. */
  byokModelProviders?: Record<string, string>;
  /** Authoritative `byokProviderId -> connectionRevision` map from `/api/model-access/byok/providers`. */
  byokProviderRevisions?: Record<string, number>;
  accountTier?: string;
  modelApis?: Record<string, LlmApi>;
  updatedAt: string;
  refreshRejected?: boolean;
}

export interface CindyAuthStoreFile {
  profiles?: Record<string, unknown>;
}

export type CindyAuthStorage = JsonStore<CindyAuthStoreFile>;
export type CindyAuthStoreSource = string | CindyAuthStorage;

interface CindyAccessDeps {
  httpClient?: HttpClient;
  /** Force refreshing the access token when this token was rejected by upstream. */
  rejectedAccessToken?: string;
  /** Override upstream refresh fetch timeout in tests. */
  timeoutMs?: number;
}

interface CindyGatewayDeps {
  httpClient?: HttpClient;
  /** Force re-syncing gateway credentials when this gateway API key was rejected. */
  rejectedApiKey?: string;
  /** Override upstream credentials fetch timeout in tests. */
  timeoutMs?: number;
}

const SHARED_FETCH_TIMEOUT_MS = 20_000;

async function fetchJsonWithTimeout(
  httpClient: HttpClient,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal
): Promise<{ status: number; ok: boolean; body: unknown }> {
  externalSignal?.throwIfAborted();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onExternalAbort: (() => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Cindy request timed out after ${timeoutMs}ms.`);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
    if (externalSignal) {
      onExternalAbort = () => {
        const reason = externalSignal.reason !== undefined
          ? externalSignal.reason
          : new DOMException("The operation was aborted.", "AbortError");
        controller.abort(reason);
        reject(reason);
      };
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  });
  try {
    return await Promise.race([
      (async () => {
        const res = await httpClient.fetch(url, { ...init, signal: controller.signal });
        const body = await res.json().catch(() => null);
        return { status: res.status, ok: res.ok, body };
      })(),
      abortPromise
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

interface CindyByokSyncResult {
  profile: CindyAuthProfile;
  statuses: Map<string, { status: "ready" | "pending" | "error" | "stale"; code?: string; connectionRevision?: number }>;
}

const pendingTokenRefreshes = new Map<CindyAuthStoreSource, Map<string, Promise<CindyAuthProfile>>>();
const pendingGatewaySyncs = new Map<CindyAuthStoreSource, Map<string, Promise<CindyAuthProfile>>>();
const pendingByokGatewaySyncs = new Map<CindyAuthStoreSource, Map<string, Promise<CindyByokSyncResult>>>();

function cindyProfileId(providerName: string): string {
  return `${providerName}:default`;
}

function isLlmApi(value: unknown): value is LlmApi {
  return value === "messages" || value === "responses" || value === "chat" || value === "gemini";
}

function isMembership(value: unknown): value is CindyMembership {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" && value.id.length > 0 &&
    (value.kind === "personal" || value.kind === "org") &&
    typeof value.displayName === "string"
  );
}

function isProfile(value: unknown): value is CindyAuthProfile {
  if (!isRecord(value)) return false;
  return (
    isCindyAuthRealm(value.realm) &&
    typeof value.deviceId === "string" && value.deviceId.length > 0 &&
    typeof value.accessToken === "string" && value.accessToken.length > 0 &&
    typeof value.refreshToken === "string" && value.refreshToken.length > 0 &&
    isMembership(value.membership)
  );
}

function readAuthStore(source: CindyAuthStoreSource): CindyAuthStoreFile {
  if (typeof source !== "string") {
    return source.read() ?? {};
  }
  const store = new JsonFileStore<CindyAuthStoreFile>({
    filePath: path.join(source, "cindy-auth.json"),
    defaultValue: () => ({}),
    validate: isJsonRecord
  });
  return store.read() ?? {};
}

function writeAuthStore(file: CindyAuthStoreFile, source: CindyAuthStoreSource): void {
  if (typeof source !== "string") {
    source.write(file);
    return;
  }
  const store = new JsonFileStore<CindyAuthStoreFile>({
    filePath: path.join(source, "cindy-auth.json"),
    defaultValue: () => ({}),
    validate: isJsonRecord,
    mode: 0o600
  });
  store.write(file);
}

export function newCindyDeviceId(): string {
  return crypto.randomUUID();
}

export function warmCindyModelApis(source: CindyAuthStoreSource = resolveDataDir()): void {
  const profiles = readAuthStore(source).profiles;
  if (!profiles || !isRecord(profiles)) return;
  for (const [key, entry] of Object.entries(profiles)) {
    if (!key.endsWith(":default")) continue;
    if (!isProfile(entry) || !entry.modelApis) continue;
    const providerName = key.slice(0, -":default".length);
    if (!providerName) continue;
    replaceCindyModelApis(providerName, entry.modelApis);
  }
}

export function getCindyAuthProfile(
  providerName: string,
  source: CindyAuthStoreSource = resolveDataDir()
): CindyAuthProfile | null {
  const entry = readAuthStore(source).profiles?.[cindyProfileId(providerName)];
  if (!isProfile(entry)) return null;
  if (entry.modelApis) replaceCindyModelApis(providerName, entry.modelApis);
  return entry;
}

export function getCindyAuthStatus(
  providerName: string,
  source: CindyAuthStoreSource = resolveDataDir()
): CindyAuthSettings {
  const entry = readAuthStore(source).profiles?.[cindyProfileId(providerName)];
  if (entry === undefined) {
    return { status: "missing", configured: false };
  }
  if (!isProfile(entry)) {
    return { status: "reauth", configured: false };
  }
  if (entry.modelApis) replaceCindyModelApis(providerName, entry.modelApis);
  const status: CindyAuthState = entry.refreshRejected ? "reauth" : "authenticated";
  return {
    status,
    configured: status === "authenticated",
    realm: entry.realm,
    kind: entry.membership.kind,
    displayName: entry.membership.displayName,
    ...(entry.membership.email ? { email: entry.membership.email } : {}),
    ...(entry.membership.orgName ? { orgName: entry.membership.orgName } : {}),
    ...(entry.accountTier ? { accountTier: entry.accountTier } : {})
  };
}

function normalizeByokCredentialsMap(
  raw: Record<string, CindyByokGatewayCredential> | undefined
): Record<string, CindyByokGatewayCredential> | undefined {
  if (!raw) return undefined;
  const out: Record<string, CindyByokGatewayCredential> = {};
  for (const [providerId, entry] of Object.entries(raw)) {
    const id = providerId.trim();
    if (!id || !entry || typeof entry.endpoint !== "string" || !entry.endpoint.trim() || typeof entry.apiKey !== "string" || !entry.apiKey.trim()) {
      continue;
    }
    out[id] = {
      endpoint: normalizeGatewayBaseUrl(entry.endpoint),
      apiKey: entry.apiKey.trim(),
      ...(typeof entry.connectionRevision === "number" && Number.isFinite(entry.connectionRevision)
        ? { connectionRevision: entry.connectionRevision }
        : {})
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeByokModelProvidersMap(
  raw: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [modelId, providerId] of Object.entries(raw)) {
    const m = modelId.trim();
    const p = typeof providerId === "string" ? providerId.trim() : "";
    if (m && p && !isCindyAutoGroupModelId(m)) out[m] = p;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeByokProviderRevisionsMap(
  raw: Record<string, number> | undefined
): Record<string, number> | undefined {
  if (!raw) return undefined;
  const out: Record<string, number> = {};
  for (const [providerId, rev] of Object.entries(raw)) {
    const id = providerId.trim();
    if (id && typeof rev === "number" && Number.isFinite(rev)) {
      out[id] = rev;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function saveCindyAuthProfile(
  providerName: string,
  profile: Omit<CindyAuthProfile, "updatedAt"> & { updatedAt?: string },
  source: CindyAuthStoreSource = resolveDataDir()
): CindyAuthProfile {
  const store = readAuthStore(source);
  const byokCredentials = normalizeByokCredentialsMap(profile.byokCredentials);
  const byokModelProviders = normalizeByokModelProvidersMap(profile.byokModelProviders);
  const byokProviderRevisions = normalizeByokProviderRevisionsMap(profile.byokProviderRevisions);
  const saved: CindyAuthProfile = {
    ...profile,
    sessionId: profile.sessionId || crypto.randomUUID(),
    ...(profile.gatewayEndpoint ? { gatewayEndpoint: normalizeGatewayBaseUrl(profile.gatewayEndpoint) } : {}),
    updatedAt: profile.updatedAt ?? new Date().toISOString()
  };
  if (byokCredentials) saved.byokCredentials = byokCredentials;
  else delete saved.byokCredentials;
  if (byokModelProviders) saved.byokModelProviders = byokModelProviders;
  else delete saved.byokModelProviders;
  if (byokProviderRevisions) saved.byokProviderRevisions = byokProviderRevisions;
  else delete saved.byokProviderRevisions;
  delete saved.refreshRejected;
  store.profiles = { ...(store.profiles ?? {}), [cindyProfileId(providerName)]: saved };
  writeAuthStore(store, source);
  replaceCindyModelApis(providerName, saved.modelApis ?? null);
  return saved;
}

export function sameCindySignIn(
  a: Pick<CindyAuthProfile, "realm" | "deviceId" | "membership" | "sessionId">,
  b: Pick<CindyAuthProfile, "realm" | "deviceId" | "membership" | "sessionId">
): boolean {
  return (
    a.realm === b.realm &&
    a.deviceId === b.deviceId &&
    a.membership.id === b.membership.id &&
    a.sessionId === b.sessionId
  );
}

type CindyProfilePatch = Partial<
  Pick<
    CindyAuthProfile,
    "gatewayEndpoint" | "gatewayApiKey" | "byokCredentials" | "byokModelProviders" | "byokProviderRevisions" | "accountTier" | "modelApis" | "refreshRejected"
  >
>;

export function updateCindyAuthProfile(
  providerName: string,
  patch: CindyProfilePatch,
  source: CindyAuthStoreSource = resolveDataDir(),
  expected?: Pick<CindyAuthProfile, "realm" | "deviceId" | "membership" | "sessionId">
): CindyAuthProfile | null {
  const existing = getCindyAuthProfile(providerName, source);
  if (!existing) return null;
  if (expected && !sameCindySignIn(existing, expected)) return null;
  const store = readAuthStore(source);
  const next: CindyAuthProfile = {
    ...existing,
    ...patch,
    ...(patch.gatewayEndpoint !== undefined
      ? { gatewayEndpoint: patch.gatewayEndpoint ? normalizeGatewayBaseUrl(patch.gatewayEndpoint) : undefined }
      : {}),
    updatedAt: new Date().toISOString()
  };
  if ("byokCredentials" in patch) {
    const normalized = normalizeByokCredentialsMap(patch.byokCredentials);
    if (normalized) next.byokCredentials = normalized;
    else delete next.byokCredentials;
  }
  if ("byokModelProviders" in patch) {
    const normalized = normalizeByokModelProvidersMap(patch.byokModelProviders);
    if (normalized) next.byokModelProviders = normalized;
    else delete next.byokModelProviders;
  }
  if ("byokProviderRevisions" in patch) {
    const normalized = normalizeByokProviderRevisionsMap(patch.byokProviderRevisions);
    if (normalized) next.byokProviderRevisions = normalized;
    else delete next.byokProviderRevisions;
  }
  if (patch.refreshRejected === false) delete next.refreshRejected;
  store.profiles = { ...(store.profiles ?? {}), [cindyProfileId(providerName)]: next };
  writeAuthStore(store, source);
  if (patch.modelApis !== undefined) replaceCindyModelApis(providerName, next.modelApis);
  return next;
}

/** Updates a Cindy profile only if `expected` is still the active sign-in;
 *  throws `changedDuringRefresh` or `notSignedIn` otherwise. */
export function updateCindyAuthProfileChecked(
  providerName: string,
  patch: CindyProfilePatch,
  expected: Pick<CindyAuthProfile, "realm" | "deviceId" | "membership" | "sessionId">,
  source: CindyAuthStoreSource = resolveDataDir()
): CindyAuthProfile {
  const updated = updateCindyAuthProfile(providerName, patch, source, expected);
  if (updated) return updated;
  const stillSignedIn = getCindyAuthProfile(providerName, source);
  throw new Error(
    stillSignedIn
      ? CINDY_AUTH_MESSAGES.changedDuringRefresh
      : CINDY_AUTH_MESSAGES.notSignedIn(providerName)
  );
}

/** Calls a Cindy model-access GET endpoint with bounded JSON-body timeout,
 *  single-flight 401 token refresh, and strict session-identity preservation. */
export async function fetchCindyModelAccessJson(
  providerName: string,
  endpointPath: string,
  opts: {
    source?: CindyAuthStoreSource;
    httpClient?: HttpClient;
    headers?: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}
): Promise<{ status: number; ok: boolean; body: unknown; profile: CindyAuthProfile }> {
  const source = opts.source ?? resolveDataDir();
  const httpClient = opts.httpClient ?? globalHttpClient;
  const timeoutMs = opts.timeoutMs ?? SHARED_FETCH_TIMEOUT_MS;
  opts.signal?.throwIfAborted();

  let profile = await resolveCindyAccess(providerName, source, { httpClient, timeoutMs });
  const initialProfile = profile;
  const call = (p: CindyAuthProfile) => {
    const { modelAccessApiBaseUrl } = cindyEndpointsForRealm(p.realm);
    return fetchJsonWithTimeout(
      httpClient,
      `${modelAccessApiBaseUrl}${endpointPath}`,
      {
        method: "GET",
        headers: withMandateUserAgent({
          authorization: `Bearer ${p.accessToken}`,
          accept: "application/json",
          ...opts.headers
        })
      },
      timeoutMs,
      opts.signal
    );
  };

  let res = await call(profile);
  if (res.status === 401) {
    opts.signal?.throwIfAborted();
    profile = await resolveCindyAccess(providerName, source, {
      httpClient,
      rejectedAccessToken: profile.accessToken,
      timeoutMs
    });
    if (!sameCindySignIn(profile, initialProfile)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
    res = await call(profile);
  }
  return { ...res, profile };
}

export function deleteCindyAuthProfile(
  providerName: string,
  source: CindyAuthStoreSource = resolveDataDir()
): boolean {
  replaceCindyModelApis(providerName, null);
  const store = readAuthStore(source);
  const key = cindyProfileId(providerName);
  if (!store.profiles || !(key in store.profiles)) return false;
  const profiles = { ...store.profiles };
  delete profiles[key];
  store.profiles = profiles;
  writeAuthStore(store, source);
  return true;
}

/** Returns the cached wire API for a Cindy model if discovered via `/api/model-access/models`. */
export function getCindyModelApi(
  providerName: string,
  modelId: string,
  source: CindyAuthStoreSource = resolveDataDir()
): LlmApi | undefined {
  const profile = getCindyAuthProfile(providerName, source);
  const api = profile?.modelApis?.[modelId];
  return isLlmApi(api) ? api : undefined;
}

function getPendingMap<T>(
  root: Map<CindyAuthStoreSource, Map<string, Promise<T>>>,
  source: CindyAuthStoreSource
): Map<string, Promise<T>> {
  const key = typeof source === "string" ? path.resolve(source) : source;
  let map = root.get(key);
  if (!map) {
    map = new Map();
    root.set(key, map);
  }
  return map;
}

function parseMembershipPayload(raw: unknown, fallback: CindyMembership): CindyMembership {
  if (!isRecord(raw)) return fallback;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallback.id;
  const kind: CindyAccountKind = raw.kind === "org" ? "org" : raw.kind === "personal" ? "personal" : fallback.kind;
  const displayName = typeof raw.displayName === "string" ? raw.displayName.trim() : fallback.displayName;
  const email = typeof raw.email === "string" && raw.email.trim() ? raw.email.trim() : fallback.email;
  const orgId = typeof raw.orgId === "string" && raw.orgId.trim() ? raw.orgId.trim() : fallback.orgId;
  const orgName = typeof raw.orgName === "string" && raw.orgName.trim() ? raw.orgName.trim() : fallback.orgName;
  return {
    id,
    kind,
    displayName,
    ...(email ? { email } : {}),
    ...(orgId ? { orgId } : {}),
    ...(orgName ? { orgName } : {})
  };
}

/** Ensures a signed-in Cindy profile has a valid access token, refreshing single-flight
 *  when `rejectedAccessToken` matches the stored token. */
export async function resolveCindyAccess(
  providerName: string,
  source: CindyAuthStoreSource = resolveDataDir(),
  deps: CindyAccessDeps = {}
): Promise<CindyAuthProfile> {
  const current = getCindyAuthProfile(providerName, source);
  if (!current) throw new Error(CINDY_AUTH_MESSAGES.notSignedIn(providerName));
  if (current.refreshRejected) throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
  if (!deps.rejectedAccessToken || current.accessToken !== deps.rejectedAccessToken) {
    return current;
  }

  const pendingMap = getPendingMap(pendingTokenRefreshes, source);
  const existingRefresh = pendingMap.get(providerName);
  if (existingRefresh) return existingRefresh;

  const refreshPromise = (async () => {
    const latest = getCindyAuthProfile(providerName, source);
    if (!latest) throw new Error(CINDY_AUTH_MESSAGES.notSignedIn(providerName));
    if (latest.refreshRejected) throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
    if (latest.accessToken !== deps.rejectedAccessToken) return latest;

    const httpClient = deps.httpClient ?? globalHttpClient;
    const { authApiBaseUrl } = cindyEndpointsForRealm(latest.realm);
    const res = await fetchJsonWithTimeout(
      httpClient,
      `${authApiBaseUrl}/api/auth/refresh`,
      {
        method: "POST",
        headers: withMandateUserAgent({ "content-type": "application/json" }),
        body: JSON.stringify({
          refreshToken: latest.refreshToken,
          deviceId: latest.deviceId
        })
      },
      deps.timeoutMs ?? SHARED_FETCH_TIMEOUT_MS
    );

    if (res.status === 401 || res.status === 403) {
      const stillCurrent = getCindyAuthProfile(providerName, source);
      if (stillCurrent && stillCurrent.refreshToken === latest.refreshToken && sameCindySignIn(stillCurrent, latest)) {
        updateCindyAuthProfile(providerName, { refreshRejected: true }, source, latest);
      }
      throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
    }
    if (!res.ok) {
      throw new Error(`Cindy token refresh failed (HTTP ${res.status}).`);
    }

    const body = res.body;
    if (!isRecord(body) || typeof body.accessToken !== "string" || typeof body.refreshToken !== "string") {
      throw new Error("Cindy token refresh returned an invalid response.");
    }

    const after = getCindyAuthProfile(providerName, source);
    if (!after || after.refreshToken !== latest.refreshToken || !sameCindySignIn(after, latest)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }

    return saveCindyAuthProfile(
      providerName,
      {
        ...after,
        accessToken: body.accessToken,
        refreshToken: body.refreshToken,
        membership: parseMembershipPayload(body.membership, after.membership)
      },
      source
    );
  })().finally(() => {
    pendingMap.delete(providerName);
  });

  pendingMap.set(providerName, refreshPromise);
  return refreshPromise;
}

/** Fetches and caches `{ gatewayEndpoint, gatewayApiKey }` from Cindy's
 *  `/api/model-access/credentials`, refreshing the access token once on 401. */
export async function ensureCindyGatewayCredentials(
  providerName: string,
  source: CindyAuthStoreSource = resolveDataDir(),
  deps: CindyGatewayDeps = {}
): Promise<{ endpoint: string; apiKey: string; profile: CindyAuthProfile }> {
  const current = getCindyAuthProfile(providerName, source);
  if (!current) throw new Error(CINDY_AUTH_MESSAGES.notSignedIn(providerName));
  if (current.refreshRejected) throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
  if (
    current.gatewayEndpoint &&
    current.gatewayApiKey &&
    (!deps.rejectedApiKey || current.gatewayApiKey !== deps.rejectedApiKey)
  ) {
    return {
      endpoint: current.gatewayEndpoint,
      apiKey: current.gatewayApiKey,
      profile: current
    };
  }

  const pendingMap = getPendingMap(pendingGatewaySyncs, source);
  const existingSync = pendingMap.get(providerName);
  if (existingSync) {
    const synced = await existingSync;
    const latest = getCindyAuthProfile(providerName, source);
    if (!latest || !sameCindySignIn(latest, synced)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
    if (!synced.gatewayEndpoint || !synced.gatewayApiKey) {
      throw new Error("Cindy model access credentials are unavailable.");
    }
    return { endpoint: synced.gatewayEndpoint, apiKey: synced.gatewayApiKey, profile: synced };
  }

  const syncPromise = (async () => {
    const httpClient = deps.httpClient ?? globalHttpClient;
    const timeoutMs = deps.timeoutMs ?? SHARED_FETCH_TIMEOUT_MS;
    const { status, ok, body, profile } = await fetchCindyModelAccessJson(
      providerName,
      "/api/model-access/credentials",
      { source, httpClient, timeoutMs }
    );

    if (status === 401) {
      throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
    }
    if (status === 403) {
      throw new Error("Cindy model access is not enabled for this organization or account.");
    }
    if (!ok) {
      throw new Error(`Cindy model access credentials failed (HTTP ${status}).`);
    }

    if (
      !isRecord(body) ||
      typeof body.endpoint !== "string" || !body.endpoint.trim() ||
      typeof body.apiKey !== "string" || !body.apiKey.trim()
    ) {
      throw new Error("Cindy model access returned invalid gateway credentials.");
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(body.endpoint.trim());
    } catch {
      throw new Error("Cindy model access returned an invalid gateway URL.");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Cindy model access returned an unsupported gateway URL.");
    }

    return updateCindyAuthProfileChecked(
      providerName,
      {
        gatewayEndpoint: normalizeGatewayBaseUrl(body.endpoint),
        gatewayApiKey: body.apiKey.trim()
      },
      profile,
      source
    );
  })().finally(() => {
    pendingMap.delete(providerName);
  });

  pendingMap.set(providerName, syncPromise);
  const synced = await syncPromise;
  if (!synced.gatewayEndpoint || !synced.gatewayApiKey) {
    throw new Error("Cindy model access credentials are unavailable.");
  }
  return { endpoint: synced.gatewayEndpoint, apiKey: synced.gatewayApiKey, profile: synced };
}

/** Calls `/api/model-access/byok/providers`, falling back from schemaVersion=3
 *  to 2 and 1 only when an older Cindy server rejects the newer schema with 400. */
export async function fetchCindyByokProvidersRaw(
  providerName: string,
  opts: {
    source?: CindyAuthStoreSource;
    httpClient?: HttpClient;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {}
): Promise<{ status: number; ok: boolean; body: unknown; profile: CindyAuthProfile }> {
  let firstProfile: CindyAuthProfile | null = null;
  let last!: { status: number; ok: boolean; body: unknown; profile: CindyAuthProfile };
  for (const endpointPath of CINDY_BYOK_PROVIDERS_PATHS) {
    const requestOpts =
      endpointPath === CINDY_BYOK_PROVIDERS_PATHS[0]
        ? { ...opts, headers: { "x-cindy-model-capabilities": CINDY_BYOK_PLUGIN_ENGINES_CAPABILITY } }
        : opts;
    last = await fetchCindyModelAccessJson(providerName, endpointPath, requestOpts);
    if (!firstProfile) {
      firstProfile = last.profile;
    } else if (!sameCindySignIn(last.profile, firstProfile)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
    if (last.status !== 400) return last;
  }
  return last;
}

export function isCindyByokProviderUpstreamLocked(provider: Record<string, unknown>): boolean {
  return isRecord(provider.upstreamAccess) && provider.upstreamAccess.state === "requires_application";
}

export function cindySignInKey(
  profile: Pick<CindyAuthProfile, "realm" | "deviceId" | "membership" | "sessionId">
): string {
  return `${profile.realm}\0${profile.deviceId}\0${profile.membership.id}\0${profile.sessionId ?? ""}`;
}

export function pruneCindyByokCredentials(
  existing: Record<string, CindyByokGatewayCredential> | undefined,
  activeProviders: ReadonlyMap<string, number | undefined>
): Record<string, CindyByokGatewayCredential> | undefined {
  if (!existing) return undefined;
  let changed = false;
  const next: Record<string, CindyByokGatewayCredential> = {};
  for (const [providerId, cred] of Object.entries(existing)) {
    if (!activeProviders.has(providerId)) {
      changed = true;
      continue;
    }
    const expectedRevision = activeProviders.get(providerId);
    if (
      expectedRevision !== undefined
      && (cred.connectionRevision === undefined || cred.connectionRevision < expectedRevision)
    ) {
      changed = true;
      continue;
    }
    next[providerId] = cred;
  }
  return changed ? next : undefined;
}

function resolveSyncedByokCredential(
  byokProviderId: string,
  synced: CindyByokSyncResult,
  providerName: string,
  source: CindyAuthStoreSource
): { endpoint: string; apiKey: string; profile: CindyAuthProfile } {
  const latest = getCindyAuthProfile(providerName, source);
  if (!latest || !sameCindySignIn(latest, synced.profile)) {
    throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
  }
  const minRev = latest.byokProviderRevisions?.[byokProviderId];
  const cred = latest.byokCredentials?.[byokProviderId];
  if (
    cred?.endpoint &&
    cred.apiKey &&
    (minRev === undefined || (cred.connectionRevision !== undefined && cred.connectionRevision >= minRev))
  ) {
    return { endpoint: cred.endpoint, apiKey: cred.apiKey, profile: latest };
  }
  const state = synced.statuses.get(byokProviderId);
  if (state?.status === "stale") {
    throw new Error(`Cindy BYOK credentials for provider "${byokProviderId}" are out of date. Retry in a moment.`);
  }
  if (state?.status === "pending") {
    throw new Error("Cindy BYOK credentials are still provisioning. Retry in a moment.");
  }
  if (state?.status === "error" && state.code === "REVOKED") {
    throw new Error("Cindy BYOK credentials have been revoked for this provider.");
  }
  throw new Error(`Cindy BYOK credentials are unavailable for provider "${byokProviderId}".`);
}

/** Fetches and caches per-provider BYOK `{ endpoint, apiKey }` from Cindy's
 *  `/api/model-access/byok/credentials?schemaVersion=1`, refreshing the access
 *  token once on 401. */
export async function ensureCindyByokCredentials(
  providerName: string,
  byokProviderId: string,
  source: CindyAuthStoreSource = resolveDataDir(),
  deps: CindyGatewayDeps = {}
): Promise<{ endpoint: string; apiKey: string; profile: CindyAuthProfile }> {
  const current = getCindyAuthProfile(providerName, source);
  if (!current) throw new Error(CINDY_AUTH_MESSAGES.notSignedIn(providerName));
  if (current.refreshRejected) throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
  if (current.membership.kind !== "org") {
    throw new Error("Cindy BYOK models require an enterprise organization account.");
  }
  const minRev = current.byokProviderRevisions?.[byokProviderId];
  const cached = current.byokCredentials?.[byokProviderId];
  if (
    cached?.endpoint &&
    cached.apiKey &&
    (!deps.rejectedApiKey || cached.apiKey !== deps.rejectedApiKey) &&
    (minRev === undefined || (cached.connectionRevision !== undefined && cached.connectionRevision >= minRev))
  ) {
    return {
      endpoint: cached.endpoint,
      apiKey: cached.apiKey,
      profile: current
    };
  }

  const pendingMap = getPendingMap(pendingByokGatewaySyncs, source);
  const existingSync = pendingMap.get(providerName);
  if (existingSync) {
    const synced = await existingSync;
    return resolveSyncedByokCredential(byokProviderId, synced, providerName, source);
  }

  const syncPromise = (async (): Promise<CindyByokSyncResult> => {
    const httpClient = deps.httpClient ?? globalHttpClient;
    const timeoutMs = deps.timeoutMs ?? SHARED_FETCH_TIMEOUT_MS;
    const { status, ok, body, profile } = await fetchCindyModelAccessJson(
      providerName,
      CINDY_BYOK_CREDENTIALS_PATH,
      { source, httpClient, timeoutMs }
    );

    if (status === 401) {
      throw new Error(CINDY_AUTH_MESSAGES.signInAgain(providerName));
    }
    if (status === 403) {
      throw new Error("Cindy BYOK model access is not enabled for this organization or account.");
    }
    if (!ok) {
      throw new Error(`Cindy BYOK credentials failed (HTTP ${status}).`);
    }
    if (!isRecord(body) || !Array.isArray(body.credentials)) {
      throw new Error("Cindy BYOK credentials returned an invalid response.");
    }

    const readyCredentials: Record<string, CindyByokGatewayCredential> = {};
    const statuses = new Map<
      string,
      { status: "ready" | "pending" | "error" | "stale"; code?: string; connectionRevision?: number }
    >();
    for (const item of body.credentials) {
      if (!isRecord(item) || typeof item.providerId !== "string" || !item.providerId.trim()) continue;
      const entryProviderId = item.providerId.trim();
      const itemRevision =
        typeof item.connectionRevision === "number" && Number.isFinite(item.connectionRevision)
          ? item.connectionRevision
          : undefined;
      if (item.status === "ready") {
        if (typeof item.endpoint !== "string" || !item.endpoint.trim() || typeof item.apiKey !== "string" || !item.apiKey.trim()) {
          continue;
        }
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(item.endpoint.trim());
        } catch {
          continue;
        }
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") continue;
        readyCredentials[entryProviderId] = {
          endpoint: normalizeGatewayBaseUrl(item.endpoint),
          apiKey: item.apiKey.trim(),
          ...(itemRevision !== undefined ? { connectionRevision: itemRevision } : {})
        };
        statuses.set(entryProviderId, {
          status: "ready",
          ...(itemRevision !== undefined ? { connectionRevision: itemRevision } : {})
        });
      } else if (item.status === "pending") {
        statuses.set(entryProviderId, {
          status: "pending",
          ...(itemRevision !== undefined ? { connectionRevision: itemRevision } : {})
        });
      } else if (item.status === "error") {
        statuses.set(entryProviderId, {
          status: "error",
          ...(typeof item.code === "string" ? { code: item.code } : {}),
          ...(itemRevision !== undefined ? { connectionRevision: itemRevision } : {})
        });
      }
    }

    const latestBeforeWrite = getCindyAuthProfile(providerName, source);
    if (!latestBeforeWrite || !sameCindySignIn(latestBeforeWrite, profile)) {
      throw new Error(CINDY_AUTH_MESSAGES.changedDuringRefresh);
    }
    const isExistingCredValid = (
      entryProviderId: string,
      existingCred: CindyByokGatewayCredential | undefined
    ): existingCred is CindyByokGatewayCredential => {
      if (!existingCred) return false;
      if (deps.rejectedApiKey && existingCred.apiKey === deps.rejectedApiKey) return false;
      const expectedMinRev = latestBeforeWrite.byokProviderRevisions?.[entryProviderId];
      return (
        expectedMinRev === undefined
        || (existingCred.connectionRevision !== undefined && existingCred.connectionRevision >= expectedMinRev)
      );
    };

    const mergedCredentials: Record<string, CindyByokGatewayCredential> = {};
    for (const [entryProviderId, cred] of Object.entries(readyCredentials)) {
      const expectedMinRev = latestBeforeWrite.byokProviderRevisions?.[entryProviderId];
      const existingCred = latestBeforeWrite.byokCredentials?.[entryProviderId];
      const existingValid = isExistingCredValid(entryProviderId, existingCred);
      const incomingMeetsMin =
        expectedMinRev === undefined
        || (cred.connectionRevision !== undefined && cred.connectionRevision >= expectedMinRev);
      if (!incomingMeetsMin) {
        if (existingValid) {
          mergedCredentials[entryProviderId] = existingCred;
        } else {
          statuses.set(entryProviderId, { status: "stale" });
        }
        continue;
      }
      if (
        existingValid
        && existingCred.connectionRevision !== undefined
        && (cred.connectionRevision === undefined || cred.connectionRevision < existingCred.connectionRevision)
      ) {
        mergedCredentials[entryProviderId] = existingCred;
        continue;
      }
      mergedCredentials[entryProviderId] = cred;
    }

    for (const [entryProviderId, existingCred] of Object.entries(latestBeforeWrite.byokCredentials ?? {})) {
      if (entryProviderId in mergedCredentials) continue;
      if (!isExistingCredValid(entryProviderId, existingCred)) continue;
      const incomingStatus = statuses.get(entryProviderId);
      const incomingSupersedes =
        incomingStatus !== undefined
        && (existingCred.connectionRevision === undefined
          || (incomingStatus.connectionRevision !== undefined
            && incomingStatus.connectionRevision >= existingCred.connectionRevision));
      if (!incomingSupersedes) {
        mergedCredentials[entryProviderId] = existingCred;
      }
    }

    const updated = updateCindyAuthProfileChecked(
      providerName,
      { byokCredentials: mergedCredentials },
      profile,
      source
    );
    return { profile: updated, statuses };
  })().finally(() => {
    pendingMap.delete(providerName);
  });

  pendingMap.set(providerName, syncPromise);
  const synced = await syncPromise;
  return resolveSyncedByokCredential(byokProviderId, synced, providerName, source);
}
