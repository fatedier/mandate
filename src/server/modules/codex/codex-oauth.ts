import crypto from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import {
  CHATGPT_AUTH_ISSUER,
  CHATGPT_PLAN_RESOURCE,
  CHATGPT_PLAN_SCOPE,
  CHATGPT_TOKEN_URL,
  codexAgentHost,
  deleteCodexAuthProfile,
  getCodexAuthProfile,
  getCodexRegistration,
  isTokenResponse,
  saveCodexProfile,
  saveCodexRegistration,
  type CodexAuthStoreSource,
  type CodexTokenResponse
} from "./codex-auth-store.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import { listChatGptPlanModels } from "./chatgpt-plan-models.js";
import { logError } from "../../platform/logger.js";
import {
  globalHttpClient,
  type HttpClient
} from "../../platform/http/http-client.js";
import { errorText } from "../../../shared/error-text.js";
import { redactSecrets } from "../../platform/text/text.js";
import { isRecord } from "../../../shared/guards.js";

const AUTHORIZE_URL = `${CHATGPT_AUTH_ISSUER}/api/accounts/authorize`;
const DISCOVERY_URL = `${CHATGPT_AUTH_ISSUER}/.well-known/openid-configuration`;
/** The first registration's client: OpenAI issues the client ID to keep. */
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME = "Mandate";
const SCOPES = ["openid", "profile", "email", "offline_access", "resource.invoke", CHATGPT_PLAN_SCOPE].join(" ");
/** The port OpenAI's examples use; another free one when it is taken (a
 *  loopback callback may vary only in its port). */
const PREFERRED_CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const DISCOVERY_TTL_MS = 60 * 60_000;

export const CODEX_LOGIN_MESSAGES = {
  noPlan: "This sign-in did not allow ChatGPT plan usage. Sign in again and allow it.",
  otherAccount: "This provider is signed in to another ChatGPT account. Sign out, then sign in with the account you want.",
  timedOut: "ChatGPT sign-in timed out.",
  cancelled: "ChatGPT sign-in was cancelled.",
  incomplete: "ChatGPT did not finish registering Mandate. Try signing in again."
} as const;

type OAuthStatus =
  | { status: "pending"; providerName: string; startedAt: string }
  | { status: "authenticated"; providerName: string; email: string; accountId: string; models: string[] }
  | { status: "failed"; providerName: string; error: string; cancelled?: boolean };

type PendingLogin = {
  requestId: string;
  providerName: string;
  verifier: string;
  state: string;
  nonce: string;
  redirectUri: string;
  /** The client this account registered before; absent for a first registration. */
  oauthClient?: string;
  startedAt: number;
  status: OAuthStatus;
  /** Guards against racing automatic loopback callback and manual paste completion. */
  inFlight: Promise<OAuthStatus> | null;
  server: ReturnType<typeof Bun.serve> | null;
  timer: ReturnType<typeof setTimeout> | null;
  deps: Required<Pick<CodexBrowserLoginDeps, "httpClient" | "verifyIdToken">> & Pick<CodexBrowserLoginDeps, "authStore" | "onSignedIn">;
};

/** What a verified ID token says about who signed in. */
export interface VerifiedIdentity { subject: string; email?: string }

export type IdTokenVerifier = (idToken: string, expected: { oauthClient: string; nonce: string }, httpClient: HttpClient) => Promise<VerifiedIdentity>;

interface CodexBrowserLoginDeps {
  httpClient?: HttpClient;
  authStore?: CodexAuthStoreSource;
  verifyIdToken?: IdTokenVerifier;
  /** The callback's port; 0 for any free one (tests). */
  callbackPort?: number;
  /** Runs before the sign-in reads as done, with the models the account
   *  lists (none when the list could not be read). */
  onSignedIn?: (providerName: string, models: string[]) => Promise<void> | void;
}

const pendingByRequestId = new Map<string, PendingLogin>();

export async function startCodexBrowserLogin(providerName: string, deps: CodexBrowserLoginDeps = {}) {
  pruneFinishedLogins();
  const agentHost = codexAgentHost(deps.authStore);
  const registration = getCodexRegistration(providerName, deps.authStore);
  const requestId = randomBase64Url(18);
  const pending: PendingLogin = {
    requestId,
    providerName,
    verifier: randomBase64Url(32),
    state: `${requestId}.${randomBase64Url(18)}`,
    nonce: randomBase64Url(18),
    redirectUri: "",
    ...(registration ? { oauthClient: registration.oauthClient } : {}),
    startedAt: Date.now(),
    status: { status: "pending", providerName, startedAt: new Date().toISOString() },
    inFlight: null,
    server: null,
    timer: null,
    deps: {
      httpClient: deps.httpClient ?? globalHttpClient,
      verifyIdToken: deps.verifyIdToken ?? verifyChatGptIdToken,
      ...(deps.authStore ? { authStore: deps.authStore } : {}),
      ...(deps.onSignedIn ? { onSignedIn: deps.onSignedIn } : {})
    }
  };
  // The listener is up before the browser opens, for this attempt only.
  pending.server = listenForCallback(pending, deps.callbackPort);
  pending.redirectUri = `http://127.0.0.1:${pending.server.port}${CALLBACK_PATH}`;
  pending.timer = setTimeout(() => finish(pending, { status: "failed", providerName, error: CODEX_LOGIN_MESSAGES.timedOut }), LOGIN_TIMEOUT_MS);
  pendingByRequestId.set(requestId, pending);

  const query = new URLSearchParams({
    response_type: "code",
    client_id: registration?.oauthClient ?? DYNAMIC_CLIENT_ID,
    ext_agent_host_id: agentHost,
    redirect_uri: pending.redirectUri,
    scope: SCOPES,
    resource: CHATGPT_PLAN_RESOURCE,
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: pkceChallenge(pending.verifier),
    code_challenge_method: "S256"
  });
  if (!registration) query.set("agent_name_hint", AGENT_NAME);
  if (registration?.email) query.set("login_hint", registration.email);
  // Asked again only after the user declined: an ordinary sign-in is not re-consented.
  if (registration?.planDeclined) query.set("prompt", "consent");
  return { requestId, url: `${AUTHORIZE_URL}?${query.toString()}` };
}

export function getCodexBrowserLoginStatus(requestId: string): OAuthStatus | null {
  return pendingByRequestId.get(requestId)?.status ?? null;
}

/** Completes a pending sign-in from a callback URL pasted by the user (for
 *  remote, containerized, or different-browser setups where the browser cannot
 *  reach the server's loopback listener). Input validation errors leave the
 *  attempt pending so the user can fix the paste or let auto-callback finish. */
export async function completeCodexBrowserLogin(requestId: string, callbackUrl: string): Promise<OAuthStatus> {
  const pending = pendingByRequestId.get(requestId);
  if (!pending) {
    return { status: "failed", providerName: "", error: "Sign-in session expired. Start signing in again." };
  }
  if (pending.inFlight) return await pending.inFlight;
  if (pending.status.status !== "pending") return pending.status;

  const params = parseCallbackParams(callbackUrl);
  if (!params) {
    throw new Error("Paste the full redirect URL from your browser's address bar.");
  }
  if (params.get("state") !== pending.state) {
    throw new Error("That callback link does not match this sign-in attempt. Copy the URL from the latest sign-in window.");
  }
  if (!params.get("code") && !params.get("error")) {
    throw new Error("That link does not include an authorization code. Copy the full address after signing in.");
  }

  return await runCallbackCompletion(pending, params, /* immediateStop */ true);
}

/** Cancels a pending sign-in and releases its temporary loopback listener immediately. */
export function cancelCodexBrowserLogin(requestId: string): boolean {
  const pending = pendingByRequestId.get(requestId);
  if (!pending || pending.status.status !== "pending" || pending.inFlight) return false;
  finish(pending, { status: "failed", providerName: pending.providerName, error: CODEX_LOGIN_MESSAGES.cancelled, cancelled: true }, true);
  return true;
}

/** Signs the provider out: the tokens go, then OpenAI ends their renewable
 *  session. They go first so a sign-in that finishes while OpenAI is asked
 *  keeps its own. `revoked` is false when OpenAI could not be told. */
export async function signOutCodex(providerName: string, deps: Pick<CodexBrowserLoginDeps, "httpClient" | "authStore"> = {}): Promise<{ revoked: boolean }> {
  const profile = getCodexAuthProfile(providerName, deps.authStore);
  deleteCodexAuthProfile(providerName, deps.authStore);
  if (!profile) return { revoked: true };
  try {
    return { revoked: await revokeRefreshToken(profile.refresh, profile.oauthClient, deps.httpClient ?? globalHttpClient) };
  } catch {
    return { revoked: false };
  }
}

function listenForCallback(pending: PendingLogin, port?: number): ReturnType<typeof Bun.serve> {
  const serve = (at: number) => Bun.serve({ hostname: "127.0.0.1", port: at, fetch: (req) => handleCallback(pending, req) });
  if (port !== undefined) return serve(port);
  try {
    return serve(PREFERRED_CALLBACK_PORT);
  } catch {
    return serve(0);
  }
}

function parseCallbackParams(raw: string): URLSearchParams | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.searchParams;
  } catch {
    const query = trimmed.startsWith("?") ? trimmed.slice(1) : trimmed;
    if (!query.includes("=")) return null;
    const params = new URLSearchParams(query);
    return params.has("code") || params.has("error") || params.has("state") ? params : null;
  }
}

async function handleCallback(pending: PendingLogin, req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname !== CALLBACK_PATH) return new Response("Not found", { status: 404 });
  if (url.searchParams.get("state") !== pending.state) {
    return htmlResponse("Authorization Failed", "Invalid or expired login request.", 400);
  }
  if (pending.inFlight) {
    const result = await pending.inFlight;
    return result.status === "authenticated"
      ? htmlResponse("Authorization Complete", "You can close this window and return to Mandate.", 200)
      : htmlResponse("Authorization Failed", result.status === "failed" ? result.error : "Authorization failed.", 400);
  }
  if (pending.status.status !== "pending") {
    return htmlResponse("Authorization Failed", "Invalid or expired login request.", 400);
  }

  const result = await runCallbackCompletion(pending, url.searchParams, /* immediateStop */ false);
  if (result.status === "authenticated") {
    return htmlResponse("Authorization Complete", "You can close this window and return to Mandate.", 200);
  }
  const message = result.status === "failed" ? result.error : "Authorization failed.";
  const isClientError = message === "Missing authorization code."
    || message === CODEX_LOGIN_MESSAGES.otherAccount
    || message === CODEX_LOGIN_MESSAGES.incomplete
    || message === CODEX_LOGIN_MESSAGES.noPlan
    || Boolean(url.searchParams.get("error"));
  return htmlResponse("Authorization Failed", message, isClientError ? 400 : 500);
}

function runCallbackCompletion(pending: PendingLogin, params: URLSearchParams, immediateStop: boolean): Promise<OAuthStatus> {
  const work = completeFromParams(pending, params, immediateStop).finally(() => {
    if (pending.inFlight === work) pending.inFlight = null;
  });
  pending.inFlight = work;
  return work;
}

async function completeFromParams(pending: PendingLogin, params: URLSearchParams, immediateStop: boolean): Promise<OAuthStatus> {
  const fail = (message: string): OAuthStatus => {
    const next: OAuthStatus = { status: "failed", providerName: pending.providerName, error: message };
    finish(pending, next, immediateStop);
    return next;
  };
  const error = params.get("error");
  if (error) return fail(params.get("error_description") || error);
  const code = params.get("code");
  if (!code) return fail("Missing authorization code.");

  // A first registration's callback carries the issued client ID; a returning
  // one may not, and must not name another.
  const returned = params.get("client_id");
  if (pending.oauthClient && returned && returned !== pending.oauthClient) return fail(CODEX_LOGIN_MESSAGES.otherAccount);
  const oauthClient = pending.oauthClient ?? returned;
  if (!oauthClient || oauthClient === DYNAMIC_CLIENT_ID) return fail(CODEX_LOGIN_MESSAGES.incomplete);
  const { authStore, httpClient, verifyIdToken } = pending.deps;
  const registration = getCodexRegistration(pending.providerName, authStore);
  // Saved before the exchange: a code that expires must not register Mandate again.
  if (!registration) saveCodexRegistration(pending.providerName, { oauthClient }, authStore);

  try {
    const tokens = await exchangeCode(code, oauthClient, pending, httpClient);
    if (typeof tokens.id_token !== "string") throw new Error("ChatGPT did not return a verifiable identity. Try signing in again.");
    const identity = await verifyIdToken(tokens.id_token, { oauthClient, nonce: pending.nonce }, httpClient);
    if (registration?.subject && registration.subject !== identity.subject) return fail(CODEX_LOGIN_MESSAGES.otherAccount);
    const granted = (tokens.scope ?? "").split(/\s+/);
    if (!granted.includes(CHATGPT_PLAN_SCOPE)) {
      saveCodexRegistration(pending.providerName, { oauthClient, subject: identity.subject, ...(identity.email ? { email: identity.email } : {}), planDeclined: true }, authStore);
      deleteCodexAuthProfile(pending.providerName, authStore);
      return fail(CODEX_LOGIN_MESSAGES.noPlan);
    }
    saveCodexRegistration(pending.providerName, { oauthClient, subject: identity.subject, ...(identity.email ? { email: identity.email } : {}) }, authStore);
    saveCodexProfile(pending.providerName, { oauthClient, subject: identity.subject, email: identity.email, tokens }, authStore);
    const models = await signedInModels(tokens.access_token, httpClient);
    try {
      await pending.deps.onSignedIn?.(pending.providerName, models);
    } catch (cause) {
      logError("codex-oauth", cause, "after-sign-in step failed");
    }
    const done: OAuthStatus = { status: "authenticated", providerName: pending.providerName, email: identity.email ?? "", accountId: identity.subject, models };
    finish(pending, done, immediateStop);
    return done;
  } catch (cause) {
    return fail(redactSecrets(errorText(cause)));
  }
}

/** The models the new sign-in may use; an unreadable list is not a failed sign-in. */
async function signedInModels(accessToken: string, httpClient: HttpClient): Promise<string[]> {
  try {
    const listing = await listChatGptPlanModels(accessToken, httpClient);
    return listing.ok ? listing.slugs : [];
  } catch {
    return [];
  }
}

async function exchangeCode(code: string, oauthClient: string, pending: PendingLogin, httpClient: HttpClient): Promise<CodexTokenResponse> {
  const response = await httpClient.fetch(CHATGPT_TOKEN_URL, {
    method: "POST",
    headers: withMandateUserAgent({ "Content-Type": "application/x-www-form-urlencoded" }),
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: oauthClient,
      code,
      code_verifier: pending.verifier,
      redirect_uri: pending.redirectUri,
      resource: CHATGPT_PLAN_RESOURCE
    })
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`ChatGPT token exchange failed: HTTP ${response.status}`);
  }
  const tokens: unknown = await response.json();
  if (!isTokenResponse(tokens)) throw new Error("ChatGPT token exchange returned invalid credentials.");
  return tokens;
}

/** The ID token's signature against OpenAI's published keys, its issuer, its
 *  audience (the issued client) and this attempt's nonce. */
export async function verifyChatGptIdToken(idToken: string, expected: { oauthClient: string; nonce: string }, httpClient: HttpClient): Promise<VerifiedIdentity> {
  const discovery = await openIdConfiguration(httpClient);
  const keys = createLocalJWKSet(await fetchJson(discovery.jwksUri, httpClient) as unknown as JSONWebKeySet);
  const { payload } = await jwtVerify(idToken, keys, { issuer: CHATGPT_AUTH_ISSUER, audience: expected.oauthClient });
  if (payload.nonce !== expected.nonce) throw new Error("ChatGPT's identity did not match this sign-in. Try signing in again.");
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("ChatGPT's identity has no subject.");
  return { subject: payload.sub, ...(typeof payload.email === "string" && payload.email ? { email: payload.email } : {}) };
}

async function revokeRefreshToken(refreshToken: string, oauthClient: string, httpClient: HttpClient): Promise<boolean> {
  const discovery = await openIdConfiguration(httpClient);
  if (!discovery.revocationEndpoint) return false;
  const response = await httpClient.fetch(discovery.revocationEndpoint, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: withMandateUserAgent({ "Content-Type": "application/x-www-form-urlencoded" }),
    body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: oauthClient })
  });
  await response.body?.cancel();
  return response.ok;
}

let discoveryCache: { at: number; jwksUri: string; revocationEndpoint?: string } | null = null;

async function openIdConfiguration(httpClient: HttpClient) {
  if (discoveryCache && Date.now() - discoveryCache.at < DISCOVERY_TTL_MS) return discoveryCache;
  const config = await fetchJson(DISCOVERY_URL, httpClient);
  if (typeof config.jwks_uri !== "string") throw new Error("ChatGPT's sign-in configuration has no keys.");
  discoveryCache = {
    at: Date.now(),
    jwksUri: config.jwks_uri,
    ...(typeof config.revocation_endpoint === "string" ? { revocationEndpoint: config.revocation_endpoint } : {})
  };
  return discoveryCache;
}

async function fetchJson(url: string, httpClient: HttpClient): Promise<Record<string, unknown>> {
  const response = await httpClient.fetch(url, { headers: withMandateUserAgent({ Accept: "application/json" }), signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`ChatGPT sign-in configuration could not be read: HTTP ${response.status}`);
  }
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error("ChatGPT sign-in configuration is not an object.");
  return value;
}

function finish(pending: PendingLogin, status: OAuthStatus, immediateStop = false) {
  if (pending.status.status !== "pending") return;
  pending.status = status;
  if (pending.timer) clearTimeout(pending.timer);
  pending.timer = null;
  // Let the callback's page reach the browser before the listener goes when
  // completed via loopback HTTP; manual completion/cancel can close immediately.
  const server = pending.server;
  pending.server = null;
  if (server) {
    if (immediateStop) void server.stop?.(true);
    else setTimeout(() => void server.stop?.(true), 1_000);
  }
}

/** Finished attempts are kept a while for their status, then dropped. */
function pruneFinishedLogins() {
  const cutoff = Date.now() - 2 * LOGIN_TIMEOUT_MS;
  for (const [id, pending] of pendingByRequestId) {
    if (pending.status.status !== "pending" && pending.startedAt < cutoff) pendingByRequestId.delete(id);
  }
}

function pkceChallenge(verifier: string) {
  return crypto.createHash("sha256").update(verifier).digest("base64url");
}

function randomBase64Url(bytes: number) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function htmlResponse(title: string, message: string, status: number) {
  const safeTitle = escapeHtml(title);
  const safeMessage = escapeHtml(message);
  return new Response(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8">
    <title>${safeTitle}</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #15171a; color: #f4f5f6; }
      main { width: min(520px, calc(100vw - 32px)); }
      h1 { font-size: 22px; margin: 0 0 10px; }
      p { color: #b8bec6; line-height: 1.5; margin: 0; }
    </style>
  </head>
  <body>
    <main>
      <h1>${safeTitle}</h1>
      <p>${safeMessage}</p>
    </main>
  </body>
</html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
