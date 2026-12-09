import crypto from "node:crypto";
import path from "node:path";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import { resolveDataDir } from "../../platform/fs/data-dir.js";
import {
  isJsonRecord,
  JsonFileStore,
  type JsonStore
} from "../../platform/storage/json-store.js";
import {
  globalHttpClient,
  type HttpClient
} from "../../platform/http/http-client.js";
import { isRecord } from "../../../shared/guards.js";

/** OpenAI's Sign in with ChatGPT, for an open-source app on the user's own
 *  machine: https://developers.openai.com/siwc/token-sharing-open-source */
export const CHATGPT_AUTH_ISSUER = "https://auth.openai.com";
/** The API a ChatGPT plan's tokens are for, and where its requests go. */
export const CHATGPT_PLAN_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_TOKEN_URL = `${CHATGPT_AUTH_ISSUER}/api/accounts/oauth/token`;
/** The permission to spend the user's ChatGPT plan; a sign-in without it only identifies them. */
export const CHATGPT_PLAN_SCOPE = "chatgpt.tokens.use.direct";

const TOKEN_REFRESH_MARGIN_MS = 60_000;

export const CODEX_AUTH_MESSAGES = {
  notSignedIn: (providerName: string) => `ChatGPT plan "${providerName}" is not signed in. Sign in with ChatGPT in Settings.`,
  signInAgain: (providerName: string) => `ChatGPT plan "${providerName}" needs you to sign in again in Settings.`,
  changedDuringRefresh: "ChatGPT sign-in changed while it was being renewed. Retry the request."
} as const;

/** One provider's signed-in ChatGPT account and its tokens. */
export interface CodexAuthProfile {
  /** The client ID OpenAI issued when this account registered Mandate. */
  oauthClient: string;
  /** The verified ID token's subject: who signed in. */
  subject: string;
  email?: string;
  access: string;
  refresh: string;
  expiresAt: number;
  scopes: string[];
  updatedAt: string;
  /** OpenAI refused the refresh token: only signing in again brings it back. */
  refreshRejected?: boolean;
}

/** What a provider keeps across sign-outs: the client OpenAI issued for its
 *  account, so signing in again does not register Mandate a second time. */
export interface CodexRegistration {
  oauthClient: string;
  subject?: string;
  email?: string;
  /** The last sign-in did not allow ChatGPT plan usage. */
  planDeclined?: boolean;
}

export interface AuthStoreFile {
  /** This installation's `ext_agent_host_id`, made once before its first sign-in. */
  agentHost?: string;
  registrations?: Record<string, CodexRegistration>;
  /** Signed-in providers. An entry without a client ID is the older Codex
   *  CLI sign-in, which no longer works: it reads as "sign in again". */
  profiles?: Record<string, unknown>;
}

export type CodexAuthStorage = JsonStore<AuthStoreFile>;
export type CodexAuthStoreSource = string | CodexAuthStorage;

export type CodexAuthState = "missing" | "reauth" | "noPlan" | "authenticated";

export interface CodexTokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
}

interface CodexAuthDeps {
  httpClient?: HttpClient;
  /** Refresh a rejected credential even if its local expiry is still valid. */
  rejectedAccessToken?: string;
}

// All model instances in the server share the same refresh owner. Storage
// objects are keyed by identity; file stores by their absolute directory.
const pendingRefreshes = new Map<CodexAuthStoreSource, Map<string, Promise<CodexAuthProfile>>>();

export function codexProfileId(providerName: string) {
  return `${providerName}:default`;
}

/** The provider's usable profile; null when it is missing or the older kind. */
export function getCodexAuthProfile(
  providerName: string,
  source: CodexAuthStoreSource = resolveDataDir()
): CodexAuthProfile | null {
  const entry = readAuthStore(source).profiles?.[codexProfileId(providerName)];
  return isProfile(entry) ? entry : null;
}

export function getCodexRegistration(providerName: string, source: CodexAuthStoreSource = resolveDataDir()): CodexRegistration | null {
  const entry = readAuthStore(source).registrations?.[providerName];
  return isRecord(entry) && typeof entry.oauthClient === "string" && entry.oauthClient ? entry as unknown as CodexRegistration : null;
}

export function getCodexAuthStatus(providerName: string, source: CodexAuthStoreSource = resolveDataDir()) {
  const store = readAuthStore(source);
  const entry = store.profiles?.[codexProfileId(providerName)];
  const registration = store.registrations?.[providerName];
  const status = codexAuthState(entry, registration);
  const profile = isProfile(entry) ? entry : null;
  return {
    status,
    configured: status === "authenticated",
    accountId: profile?.subject ?? "",
    email: profile?.email ?? registration?.email ?? ""
  };
}

function codexAuthState(entry: unknown, registration: CodexRegistration | undefined): CodexAuthState {
  if (entry === undefined) return registration?.planDeclined ? "noPlan" : "missing";
  if (!isProfile(entry) || entry.refreshRejected) return "reauth";
  return entry.scopes.includes(CHATGPT_PLAN_SCOPE) ? "authenticated" : "noPlan";
}

/** This installation's host ID, made and saved the first time it is asked for. */
export function codexAgentHost(source: CodexAuthStoreSource = resolveDataDir()): string {
  const store = readAuthStore(source);
  if (typeof store.agentHost === "string" && store.agentHost) return store.agentHost;
  store.agentHost = `urn:uuid:${crypto.randomUUID()}`;
  writeAuthStore(store, source);
  return store.agentHost;
}

export function saveCodexRegistration(providerName: string, registration: CodexRegistration, source: CodexAuthStoreSource = resolveDataDir()) {
  const store = readAuthStore(source);
  store.registrations = { ...(store.registrations ?? {}), [providerName]: registration };
  writeAuthStore(store, source);
}

/** Saves a signed-in account's tokens, replacing whatever the provider held. */
export function saveCodexProfile(
  providerName: string,
  input: { oauthClient: string; subject: string; email?: string; tokens: CodexTokenResponse; previousRefresh?: string },
  source: CodexAuthStoreSource = resolveDataDir()
): CodexAuthProfile {
  const now = Date.now();
  const profileId = codexProfileId(providerName);
  const store = readAuthStore(source);
  const before = store.profiles?.[profileId];
  const refresh = input.tokens.refresh_token || input.previousRefresh;
  if (!refresh) throw new Error("ChatGPT did not return a refresh token.");
  const profile: CodexAuthProfile = {
    oauthClient: input.oauthClient,
    subject: input.subject,
    ...(input.email ? { email: input.email } : {}),
    access: input.tokens.access_token,
    refresh,
    expiresAt: now + normalizeTokenLifetimeMs(input.tokens.expires_in),
    scopes: scopesOf(input.tokens.scope, isProfile(before) ? before.scopes : []),
    updatedAt: new Date(now).toISOString()
  };
  store.profiles = { ...(store.profiles ?? {}), [profileId]: profile };
  writeAuthStore(store, source);
  return profile;
}

/** Drops the provider's tokens; its registration stays for the next sign-in. */
export function deleteCodexAuthProfile(providerName: string, source: CodexAuthStoreSource = resolveDataDir()) {
  const profileId = codexProfileId(providerName);
  const store = readAuthStore(source);
  if (store.profiles) delete store.profiles[profileId];
  writeAuthStore(store, source);
}

/** A usable access token for the provider, renewed when it is about to expire. */
export async function resolveCodexAccess(
  providerName: string,
  source: CodexAuthStoreSource = resolveDataDir(),
  deps: CodexAuthDeps = {}
): Promise<CodexAuthProfile> {
  const state = getCodexAuthStatus(providerName, source).status;
  if (state === "missing" || state === "noPlan") throw new Error(CODEX_AUTH_MESSAGES.notSignedIn(providerName));
  if (state === "reauth") throw new Error(CODEX_AUTH_MESSAGES.signInAgain(providerName));
  const profile = getCodexAuthProfile(providerName, source)!;
  if (profile.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS && profile.access !== deps.rejectedAccessToken) {
    return profile;
  }
  const key = typeof source === "string" ? path.resolve(source) : source;
  const pending = pendingRefreshes.get(key)?.get(providerName);
  if (pending) return pending;

  // The refresh token rotates: two refreshes of one session would leave one
  // holding a token OpenAI has already replaced, so callers share this one.
  const refresh = (async () => {
    const tokens = await refreshCodexTokens(providerName, profile, source, deps.httpClient ?? globalHttpClient);
    const current = getCodexAuthProfile(providerName, source);
    // A late refresh must not resurrect a sign-out or overwrite a new sign-in.
    if (!current || current.refresh !== profile.refresh || current.oauthClient !== profile.oauthClient) {
      if (current && current.oauthClient === profile.oauthClient && !current.refreshRejected
        && current.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) return current;
      throw new Error(CODEX_AUTH_MESSAGES.changedDuringRefresh);
    }
    return saveCodexProfile(providerName, {
      oauthClient: profile.oauthClient, subject: profile.subject, email: profile.email, tokens, previousRefresh: profile.refresh
    }, source);
  })();
  const byProvider = pendingRefreshes.get(key) ?? new Map<string, Promise<CodexAuthProfile>>();
  byProvider.set(providerName, refresh);
  pendingRefreshes.set(key, byProvider);
  try {
    return await refresh;
  } finally {
    byProvider.delete(providerName);
    if (byProvider.size === 0) pendingRefreshes.delete(key);
  }
}

async function refreshCodexTokens(
  providerName: string,
  profile: CodexAuthProfile,
  source: CodexAuthStoreSource,
  httpClient: HttpClient
): Promise<CodexTokenResponse> {
  const response = await httpClient.fetch(CHATGPT_TOKEN_URL, {
    method: "POST",
    // A canceled inference must not cancel a refresh shared by other callers.
    signal: AbortSignal.timeout(30_000),
    headers: withMandateUserAgent({ "Content-Type": "application/x-www-form-urlencoded" }),
    // No scope: the refresh keeps what was granted.
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: profile.oauthClient,
      refresh_token: profile.refresh,
      resource: CHATGPT_PLAN_RESOURCE
    })
  });
  if (response.status === 400 || response.status === 401) {
    // invalid_grant and its kind: the session is over. Retrying the same
    // token only repeats the refusal, so the profile waits for a sign-in.
    await response.body?.cancel();
    markRefreshRejected(providerName, profile, source);
    throw new Error(CODEX_AUTH_MESSAGES.signInAgain(providerName));
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`ChatGPT token refresh failed: HTTP ${response.status}`);
  }
  const tokens: unknown = await response.json();
  if (!isTokenResponse(tokens)) throw new Error("ChatGPT token refresh returned invalid credentials.");
  return tokens;
}

/** Removes both the saved OAuth profile and client registration for a deleted
 *  provider. No-ops (without writing auth.json) when neither entry exists. */
export function deleteCodexProviderAuth(
  providerId: string,
  source: CodexAuthStoreSource = resolveDataDir()
): boolean {
  const store = readAuthStore(source);
  const profileId = codexProfileId(providerId);
  const hasProfile = Boolean(store.profiles && Object.hasOwn(store.profiles, profileId));
  const hasRegistration = Boolean(store.registrations && Object.hasOwn(store.registrations, providerId));
  if (!hasProfile && !hasRegistration) return false;
  if (hasProfile && store.profiles) {
    const { [profileId]: _removed, ...restProfiles } = store.profiles;
    store.profiles = restProfiles;
  }
  if (hasRegistration && store.registrations) {
    const { [providerId]: _removed, ...restRegs } = store.registrations;
    store.registrations = restRegs;
  }
  writeAuthStore(store, source);
  return true;
}

function markRefreshRejected(providerName: string, profile: CodexAuthProfile, source: CodexAuthStoreSource) {
  const store = readAuthStore(source);
  const profileId = codexProfileId(providerName);
  const current = store.profiles?.[profileId];
  // Only the session that was refused: a sign-in since keeps its tokens.
  if (!isProfile(current) || current.refresh !== profile.refresh) return;
  store.profiles = { ...(store.profiles ?? {}), [profileId]: { ...current, refreshRejected: true } };
  writeAuthStore(store, source);
}

export function isTokenResponse(value: unknown): value is CodexTokenResponse {
  return isRecord(value) && typeof value.access_token === "string" && value.access_token.trim() !== ""
    && (value.refresh_token == null || typeof value.refresh_token === "string")
    && (value.id_token == null || typeof value.id_token === "string")
    && (value.scope == null || typeof value.scope === "string")
    && (value.expires_in == null || typeof value.expires_in === "number");
}

function scopesOf(scope: string | undefined, fallback: string[]): string[] {
  if (typeof scope !== "string") return fallback;
  return scope.split(/\s+/).filter(Boolean);
}

function isProfile(value: unknown): value is CodexAuthProfile {
  return isRecord(value) && typeof value.oauthClient === "string" && value.oauthClient !== ""
    && typeof value.subject === "string" && typeof value.access === "string" && typeof value.refresh === "string"
    && typeof value.expiresAt === "number" && Array.isArray(value.scopes);
}

function authStorePath(dir = resolveDataDir()) {
  return path.join(dir, "auth.json");
}

function createCodexAuthStorage(dir = resolveDataDir()): CodexAuthStorage {
  return new JsonFileStore<AuthStoreFile>({
    filePath: authStorePath(dir),
    defaultValue: () => ({}),
    validate: isAuthStoreFile,
    invalidMessage: "auth.json must contain an object",
    mode: 0o600
  });
}

function readAuthStore(source: CodexAuthStoreSource): AuthStoreFile {
  return resolveCodexAuthStorage(source).read();
}

function writeAuthStore(store: AuthStoreFile, source: CodexAuthStoreSource) {
  resolveCodexAuthStorage(source).write(store);
}

function resolveCodexAuthStorage(source: CodexAuthStoreSource): CodexAuthStorage {
  return typeof source === "string" ? createCodexAuthStorage(source) : source;
}

function isAuthStoreFile(value: unknown): value is AuthStoreFile {
  return isJsonRecord(value);
}

function normalizeTokenLifetimeMs(expiresIn: unknown) {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Math.trunc(expiresIn * 1000);
  }
  return 60 * 60 * 1000;
}
