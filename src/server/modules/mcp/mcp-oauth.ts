import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  auth,
  discoverOAuthServerInfo,
  extractWWWAuthenticateParams,
  refreshAuthorization,
  selectResourceURL,
  type OAuthClientProvider,
  type OAuthDiscoveryState
} from "@modelcontextprotocol/sdk/client/auth.js";
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { createProxyFetch } from "../../platform/http/proxy-fetch.js";
import { resolveBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { systemExternalOpener, type ExternalOpener } from "../../platform/os/external-opener.js";
import { redactSecrets } from "../../platform/text/text.js";
import { errorText } from "../../../shared/error-text.js";
import {
  MCP_SECRET_REF_RE,
  isPureSecretRefValue,
  type McpOAuthCancelResponseDto,
  type McpOAuthSessionStatusDto,
  type McpOAuthStartResponseDto,
  type McpOAuthStatus,
  type McpOAuthStatusDto,
  type McpServerDto
} from "../../../shared/mcp.js";
import type { SecretStore } from "../secrets/secret-store.js";
import { McpRefusal, type McpStore, type StoredMcpServer } from "./mcp-store.js";

const CALLBACK_PATH = "/oauth/callback";
const LOGIN_TIMEOUT_MS = 5 * 60_000;
const FINISHED_SESSION_TTL_MS = 10 * 60_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const INITIAL_PROBE_TIMEOUT_MS = 10_000;
const OAUTH_HTTP_TIMEOUT_MS = 30_000;

export class McpOAuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpOAuthRequiredError";
  }
}

export interface StoredMcpOAuthState {
  serverId: string;
  serverUrl: string;
  issuer: string | null;
  discovery: OAuthDiscoveryState | null;
  clientInfo: OAuthClientInformationMixed | null;
  tokens: OAuthTokens | null;
  expiresAt: number | null;
  refreshRejected: boolean;
  lastError: string | null;
  updatedAt: string;
}

interface RawOAuthRow {
  server_id: string;
  server_url: string;
  issuer: string | null;
  discovery_json: string | null;
  client_info_json: string | null;
  tokens_json: string | null;
  expires_at: number | null;
  refresh_rejected: number;
  last_error: string | null;
  updated_at: string;
}

function safeJsonParse<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function parseOAuthRow(row: RawOAuthRow): StoredMcpOAuthState {
  return {
    serverId: row.server_id,
    serverUrl: row.server_url,
    issuer: row.issuer,
    discovery: safeJsonParse<OAuthDiscoveryState>(row.discovery_json),
    clientInfo: safeJsonParse<OAuthClientInformationMixed>(row.client_info_json),
    tokens: safeJsonParse<OAuthTokens>(row.tokens_json),
    expiresAt: row.expires_at,
    refreshRejected: row.refresh_rejected === 1,
    lastError: row.last_error,
    updatedAt: row.updated_at
  };
}

export class McpOAuthStore {
  constructor(private readonly db: Database) {}

  get(serverId: string): StoredMcpOAuthState | null {
    const row = this.db
      .prepare(`select * from mcp_oauth_state where server_id = ?`)
      .get(serverId) as RawOAuthRow | null;
    return row ? parseOAuthRow(row) : null;
  }

  save(input: {
    serverId: string;
    serverUrl: string;
    issuer: string | null;
    discovery: OAuthDiscoveryState | null;
    clientInfo: OAuthClientInformationMixed | null;
    tokens: OAuthTokens | null;
    expiresAt: number | null;
    refreshRejected: boolean;
    lastError: string | null;
  }): StoredMcpOAuthState {
    const now = new Date().toISOString();
    this.db.prepare(`
      insert into mcp_oauth_state (
        server_id, server_url, issuer, discovery_json, client_info_json,
        tokens_json, expires_at, refresh_rejected, last_error, updated_at
      ) values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      on conflict(server_id) do update set
        server_url = excluded.server_url,
        issuer = excluded.issuer,
        discovery_json = excluded.discovery_json,
        client_info_json = excluded.client_info_json,
        tokens_json = excluded.tokens_json,
        expires_at = excluded.expires_at,
        refresh_rejected = excluded.refresh_rejected,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(
      input.serverId,
      input.serverUrl,
      input.issuer,
      input.discovery ? JSON.stringify(input.discovery) : null,
      input.clientInfo ? JSON.stringify(input.clientInfo) : null,
      input.tokens ? JSON.stringify(input.tokens) : null,
      input.expiresAt,
      input.refreshRejected ? 1 : 0,
      input.lastError,
      now
    );
    return this.get(input.serverId)!;
  }

  delete(serverId: string): void {
    this.db.prepare(`delete from mcp_oauth_state where server_id = ?`).run(serverId);
  }

  /** Collects sensitive OAuth token and client-secret values for redaction. */
  collectSecretValues(serverId: string): string[] {
    const state = this.get(serverId);
    if (!state) return [];
    const out: string[] = [];
    if (state.tokens?.access_token) out.push(state.tokens.access_token);
    if (state.tokens?.refresh_token) out.push(state.tokens.refresh_token);
    const info = state.clientInfo as { client_secret?: unknown } | null;
    if (typeof info?.client_secret === "string" && info.client_secret) {
      out.push(info.client_secret);
    }
    return out;
  }
}

export function oauthStatusOf(
  server: StoredMcpServer,
  state: StoredMcpOAuthState | null
): McpOAuthStatusDto | undefined {
  if (server.transport !== "http" || server.config.auth?.type !== "oauth") {
    return undefined;
  }
  const rawSecret = server.config.auth.clientSecret ?? "";
  const pureRef = rawSecret.length > 0 && isPureSecretRefValue(rawSecret);
  const matching = state && state.serverUrl === (server.config.url ?? "") ? state : null;
  const hasAccessToken = Boolean(matching?.tokens?.access_token);
  const hasRefreshToken = Boolean(matching?.tokens?.refresh_token);
  const expired = matching?.expiresAt != null && matching.expiresAt <= Date.now();

  let status: McpOAuthStatus;
  if (matching?.refreshRejected) {
    status = "reauth_required";
  } else if (hasAccessToken && (!expired || hasRefreshToken)) {
    status = "authenticated";
  } else if (hasAccessToken && expired && !hasRefreshToken) {
    status = "expired";
  } else {
    status = "unauthenticated";
  }

  const scopes = (matching?.tokens?.scope ?? "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const issuer =
    matching?.issuer ??
    matching?.tokens?.issuer ??
    matching?.discovery?.authorizationServerUrl ??
    null;

  return {
    status,
    hasRefreshToken,
    expiresAt: matching?.expiresAt != null ? new Date(matching.expiresAt).toISOString() : null,
    scopes,
    issuer,
    clientSecretConfigured: rawSecret.length > 0,
    clientSecretRef: pureRef ? rawSecret : "",
    lastError: matching?.lastError ?? null
  };
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactOAuthText(text: string, secretValues: readonly string[]): string {
  let out = redactSecrets(text);
  for (const val of secretValues) {
    if (val.length >= 4) {
      out = out.replace(new RegExp(escapeRe(val), "g"), "[REDACTED]");
    }
  }
  return out;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function htmlPage(title: string, message: string, status: number): Response {
  const body = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Mandate</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 48px 20px; background: #0f1115; color: #e5e7eb; display: flex; justify-content: center; }
    main { max-width: 440px; width: 100%; border: 1px solid #262b36; border-radius: 12px; padding: 24px; background: #161a22; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 14px; line-height: 1.5; margin: 0; color: #9ca3af; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store"
    }
  });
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

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function computeExpiresAt(expiresIn: number | undefined): number | null {
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    return null;
  }
  return Date.now() + Math.round(expiresIn * 1000);
}

/** Bounds the proactive refresh window to 25% of the token lifetime (max 60s)
 *  so short-lived access tokens (<= 60s) are not refreshed on every request. */
function proactiveRefreshMarginMs(expiresIn: number | undefined): number {
  if (typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0) {
    return Math.min(TOKEN_REFRESH_MARGIN_MS, Math.floor((expiresIn * 1000) / 4));
  }
  return TOKEN_REFRESH_MARGIN_MS;
}

function issuersMatch(a: string, b: string): boolean {
  let x = a;
  let y = b;
  try {
    [x, y] = [new URL(a).href, new URL(b).href];
  } catch {
    // Compare raw strings when either is not a valid URL.
  }
  return x === y || (x.endsWith("/") && x.slice(0, -1) === y) || (y.endsWith("/") && y.slice(0, -1) === x);
}

function portFromRedirectUri(uri: unknown): number | undefined {
  if (typeof uri !== "string") return undefined;
  try {
    const parsed = new URL(uri);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return undefined;
    const port = Number(parsed.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
  } catch {
    return undefined;
  }
}

function oauthConfigFingerprint(server: StoredMcpServer): string {
  const auth = server.config.auth ?? { type: "none" };
  return JSON.stringify({
    transport: server.transport,
    url: server.config.url ?? "",
    authType: auth.type,
    oauthClientId: auth.type === "oauth" ? (auth.oauthClientId ?? "") : "",
    clientSecret: auth.type === "oauth" ? (auth.clientSecret ?? "") : "",
    scopes: auth.type === "oauth" ? (auth.scopes ?? []) : []
  });
}

function isPermanentRefreshError(err: unknown): boolean {
  return (
    err instanceof InvalidGrantError ||
    err instanceof InvalidClientError ||
    err instanceof UnauthorizedClientError
  );
}

interface PendingOAuthSession {
  requestId: string;
  serverId: string;
  serverName: string;
  serverUrl: string;
  configRevision: number;
  serverGeneration: number;
  cancelled: boolean;
  state: string;
  redirectUri: string;
  codeVerifier: string;
  resourceMetadataUrl?: URL;
  requestedScope?: string;
  discovery: OAuthDiscoveryState | null;
  clientInfo: OAuthClientInformationMixed | null;
  clientInfoIsPreRegistered: boolean;
  clientSecretFromRef: boolean;
  secretValues: string[];
  fetchFn: typeof fetch;
  startedAt: number;
  finishedAt: number | null;
  status: McpOAuthSessionStatusDto;
  inFlight: Promise<McpOAuthSessionStatusDto> | null;
  exchangeController: AbortController;
  server: ReturnType<typeof Bun.serve> | null;
  timer: ReturnType<typeof setTimeout> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
}

export interface McpOAuthManagerDeps {
  secretStore?: Pick<SecretStore, "readValue">;
  fetch?: typeof fetch;
  opener?: ExternalOpener;
  /** Runs after tokens are persisted; returns the refreshed server DTO. */
  onAuthenticated?: (serverId: string) => Promise<McpServerDto>;
  /** Builds a server DTO when returning session status. */
  toDto?: (server: StoredMcpServer) => McpServerDto;
  /** Runs before clearing tokens during logout to drop active pooled connections. */
  onInvalidateConnection?: (serverId: string) => Promise<void>;
}

/**
 * Coordinates OAuth 2.1 browser authorization (RFC 9728 + RFC 8414 + RFC 7591 DCR + PKCE)
 * and serialized runtime token refresh for remote Streamable HTTP MCP servers.
 */
export class McpOAuthManager {
  private readonly pendingByRequestId = new Map<string, PendingOAuthSession>();
  private readonly refreshInFlight = new Map<string, Promise<string>>();
  private readonly serverGenerations = new Map<string, number>();
  private readonly teardownTokens = new Map<string, string>();
  private disposed = false;

  constructor(
    private readonly store: McpStore,
    private readonly oauthStore: McpOAuthStore,
    private deps: McpOAuthManagerDeps = {}
  ) {}

  setLifecycleHooks(
    hooks: Pick<McpOAuthManagerDeps, "onAuthenticated" | "onInvalidateConnection" | "toDto">
  ): void {
    this.deps = { ...this.deps, ...hooks };
  }

  getState(serverId: string): StoredMcpOAuthState | null {
    return this.oauthStore.get(serverId);
  }

  statusDtoOf(server: StoredMcpServer): McpOAuthStatusDto | undefined {
    return oauthStatusOf(server, this.oauthStore.get(server.id));
  }

  collectSecretValues(server: StoredMcpServer): string[] {
    const values = this.oauthStore.collectSecretValues(server.id);
    if (server.config.auth?.type === "oauth" && server.config.auth.clientSecret) {
      try {
        const { secretValues } = this.resolveSecretString(server.config.auth.clientSecret);
        values.push(...secretValues);
      } catch {
        // Ignore missing secret references while collecting redaction candidates.
      }
    }
    return values;
  }

  async startLogin(
    serverId: string,
    opts: { openBrowser?: boolean } = {}
  ): Promise<McpOAuthStartResponseDto> {
    if (this.disposed) throw new McpRefusal("MCP OAuth manager is shut down.", 409);
    this.pruneFinished();

    const server = this.store.getById(serverId);
    if (!server) throw new McpRefusal(`MCP server "${serverId}" not found.`, 404);
    if (server.transport !== "http") {
      throw new McpRefusal("OAuth 2.1 sign-in is only supported for Streamable HTTP MCP servers.", 400);
    }
    if (server.config.auth?.type !== "oauth") {
      throw new McpRefusal("Switch this server's authentication mode to OAuth 2.1 before signing in.", 400);
    }
    const serverUrl = server.config.url?.trim();
    if (!serverUrl) {
      throw new McpRefusal("HTTP MCP server requires a valid URL before signing in.", 400);
    }

    // Synchronously reserve this attempt before any await so overlapping startLogin()
    // calls or concurrent logout/update/remove replace or reject one another cleanly.
    for (const existing of this.pendingByRequestId.values()) {
      if (existing.serverId === serverId && existing.status.status === "pending") {
        if (existing.inFlight) {
          throw new McpRefusal("OAuth sign-in is already finishing for this server. Wait a moment and try again.", 409);
        }
        existing.cancelled = true;
        existing.exchangeController.abort();
        this.finishSession(
          existing,
          { status: "failed", serverId, error: "Replaced by a newer OAuth sign-in attempt.", cancelled: true },
          true
        );
      }
    }

    const attemptGeneration = (this.serverGenerations.get(serverId) ?? 0) + 1;
    this.serverGenerations.set(serverId, attemptGeneration);

    const existingOAuth = this.oauthStore.get(serverId);
    const configuredAuth = server.config.auth;
    const preRegistered = this.resolveConfiguredClient(server, existingOAuth);

    const requestId = crypto.randomBytes(18).toString("base64url");
    const state = `${requestId}.${crypto.randomBytes(18).toString("base64url")}`;
    const pending: PendingOAuthSession = {
      requestId,
      serverId,
      serverName: server.name,
      serverUrl,
      configRevision: server.configRevision,
      serverGeneration: attemptGeneration,
      cancelled: false,
      state,
      redirectUri: "",
      codeVerifier: "",
      // Interactive sign-in / reconnect always performs fresh discovery so tenant or
      // authorization-server changes are picked up instead of reusing stale metadata.
      discovery: null,
      clientInfo: preRegistered.clientInfo ?? null,
      clientInfoIsPreRegistered: Boolean(preRegistered.clientInfo),
      clientSecretFromRef: preRegistered.clientSecretFromRef,
      secretValues: [...preRegistered.secretValues],
      fetchFn: this.deps.fetch ?? fetch,
      startedAt: Date.now(),
      finishedAt: null,
      status: { status: "pending", serverId, startedAt: new Date().toISOString() },
      inFlight: null,
      exchangeController: new AbortController(),
      server: null,
      timer: null,
      closeTimer: null
    };
    this.pendingByRequestId.set(requestId, pending);

    const isSuperseded = () =>
      pending.cancelled ||
      this.disposed ||
      this.store.getById(serverId)?.configRevision !== pending.configRevision ||
      (this.serverGenerations.get(serverId) ?? 0) !== pending.serverGeneration;

    const abortAttempt = (message: string, status: 400 | 409): never => {
      pending.cancelled = true;
      pending.exchangeController.abort();
      if (pending.status.status === "pending") {
        this.finishSession(
          pending,
          { status: "failed", serverId, error: message, cancelled: status === 409 },
          true
        );
      } else {
        this.stopListener(pending, true);
      }
      throw new McpRefusal(message, status);
    };

    const rawFetchFn = await this.createFetchForServer(server);
    if (isSuperseded()) {
      abortAttempt("MCP server changed or a newer OAuth sign-in started. Try again.", 409);
    }
    const boundedFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const timeoutSignal = AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS);
      const signal = init?.signal
        ? AbortSignal.any([init.signal, timeoutSignal, pending.exchangeController.signal])
        : AbortSignal.any([timeoutSignal, pending.exchangeController.signal]);
      return rawFetchFn(input, { ...init, signal });
    }) as typeof fetch;
    pending.fetchFn = boundedFetch;

    // Choose loopback callback port: explicit configured port > previous DCR port > ephemeral 0.
    const preferredPort = configuredAuth.callbackPort
      ?? (!preRegistered.clientInfo && existingOAuth?.serverUrl === serverUrl
        ? portFromRedirectUri((existingOAuth.clientInfo as { redirect_uris?: unknown[] } | null)?.redirect_uris?.[0])
        : undefined);

    let callbackServer: ReturnType<typeof Bun.serve>;
    try {
      callbackServer = this.listenLoopback(pending, preferredPort, Boolean(configuredAuth.callbackPort));
    } catch (err) {
      pending.cancelled = true;
      this.finishSession(
        pending,
        { status: "failed", serverId, error: errorText(err) },
        true
      );
      throw err;
    }
    pending.server = callbackServer;
    pending.redirectUri = `http://127.0.0.1:${callbackServer.port}${CALLBACK_PATH}`;

    // Reuse saved DCR client registration only if it matches the active redirect URI
    // and was not previously rejected.
    if (
      !pending.clientInfoIsPreRegistered &&
      existingOAuth?.serverUrl === serverUrl &&
      !existingOAuth.refreshRejected &&
      existingOAuth.clientInfo
    ) {
      const savedRedirects = (existingOAuth.clientInfo as { redirect_uris?: unknown }).redirect_uris;
      if (Array.isArray(savedRedirects) && savedRedirects.includes(pending.redirectUri)) {
        pending.clientInfo = existingOAuth.clientInfo;
        const savedSecret = (existingOAuth.clientInfo as { client_secret?: unknown }).client_secret;
        if (typeof savedSecret === "string" && savedSecret) {
          pending.secretValues.push(savedSecret);
        }
      }
    }

    // Best-effort initial 401 probe to discover RFC 9728 WWW-Authenticate resource_metadata & scope.
    const probe = await this.probeUnauthorizedHint(server, boundedFetch, pending.secretValues);
    if (isSuperseded()) {
      abortAttempt("MCP server changed or a newer OAuth sign-in started. Try again.", 409);
    }
    if (probe.resourceMetadataUrl) {
      pending.resourceMetadataUrl = probe.resourceMetadataUrl;
    }
    const configuredScopes = configuredAuth.scopes?.filter(Boolean) ?? [];
    pending.requestedScope = configuredScopes.length > 0
      ? configuredScopes.join(" ")
      : probe.scope;

    let authorizationUrl: URL | null = null;
    const interactiveProvider = this.buildInteractiveProvider(pending, {
      onRedirect: (url) => {
        authorizationUrl = url;
      }
    });

    try {
      const result = await auth(interactiveProvider, {
        serverUrl,
        ...(pending.resourceMetadataUrl ? { resourceMetadataUrl: pending.resourceMetadataUrl } : {}),
        ...(pending.requestedScope ? { scope: pending.requestedScope } : {}),
        fetchFn: boundedFetch
      });
      if (result !== "REDIRECT" || !authorizationUrl) {
        throw new Error("Authorization server did not return a browser authorization URL.");
      }
    } catch (err) {
      if (isSuperseded()) {
        abortAttempt("MCP server changed or a newer OAuth sign-in started. Try again.", 409);
      }
      abortAttempt(
        `OAuth discovery failed: ${redactOAuthText(errorText(err), pending.secretValues)}`,
        400
      );
    }

    if (isSuperseded()) {
      abortAttempt("MCP server changed or a newer OAuth sign-in started. Try again.", 409);
    }

    const parsedAuthUrl = authorizationUrl as unknown as URL;
    if (parsedAuthUrl.protocol !== "https:" && parsedAuthUrl.protocol !== "http:") {
      abortAttempt(
        `Authorization server returned unsupported authorization URL scheme "${parsedAuthUrl.protocol}". Only http:// and https:// URLs are allowed.`,
        400
      );
    }

    pending.timer = setTimeout(() => {
      if (pending.status.status === "pending") {
        pending.cancelled = true;
        pending.exchangeController.abort(new Error("MCP OAuth sign-in timed out."));
        this.finishSession(
          pending,
          { status: "failed", serverId, error: "MCP OAuth sign-in timed out." },
          true
        );
      }
    }, LOGIN_TIMEOUT_MS);
    pending.timer.unref?.();

    const authUrlString = parsedAuthUrl.toString();
    const shouldOpen = opts.openBrowser !== false;
    const opened = shouldOpen
      ? await (this.deps.opener ?? systemExternalOpener).openUrl(authUrlString)
      : false;

    return {
      status: "pending",
      requestId,
      serverId,
      url: authUrlString,
      redirectUri: pending.redirectUri,
      opened
    };
  }

  getLoginStatus(requestId: string): McpOAuthSessionStatusDto | null {
    this.pruneFinished();
    return this.pendingByRequestId.get(requestId)?.status ?? null;
  }

  async completeLogin(requestId: string, callbackUrl: string): Promise<McpOAuthSessionStatusDto> {
    const pending = this.pendingByRequestId.get(requestId);
    if (!pending) {
      return { status: "failed", serverId: "", error: "OAuth sign-in session expired. Start signing in again." };
    }
    if (pending.inFlight) return await pending.inFlight;
    if (pending.status.status !== "pending") return pending.status;

    const params = parseCallbackParams(callbackUrl);
    if (!params) {
      throw new McpRefusal("Paste the full redirect URL from your browser's address bar.", 400);
    }
    const returnedState = params.get("state") ?? "";
    if (!returnedState || !constantTimeEqual(returnedState, pending.state)) {
      throw new McpRefusal("That callback URL does not match this sign-in attempt. Copy the latest redirect URL.", 400);
    }
    if (!params.get("code") && !params.get("error")) {
      throw new McpRefusal("That URL does not include an authorization code. Copy the full address after signing in.", 400);
    }
    return await this.runCompletion(pending, params, true);
  }

  cancelLogin(requestId: string): McpOAuthCancelResponseDto {
    const pending = this.pendingByRequestId.get(requestId);
    if (!pending) return { cancelled: false, notFound: true };
    if (pending.status.status !== "pending" || pending.inFlight) {
      return { cancelled: false, status: pending.status };
    }
    this.finishSession(
      pending,
      { status: "failed", serverId: pending.serverId, error: "MCP OAuth sign-in was cancelled.", cancelled: true },
      true
    );
    return { cancelled: true };
  }

  cancelForServer(serverId: string): void {
    this.serverGenerations.set(serverId, (this.serverGenerations.get(serverId) ?? 0) + 1);
    for (const pending of this.pendingByRequestId.values()) {
      if (pending.serverId === serverId && pending.status.status === "pending") {
        pending.cancelled = true;
        pending.exchangeController.abort();
        this.finishSession(
          pending,
          { status: "failed", serverId, error: "MCP server was modified or removed during sign-in.", cancelled: true },
          true
        );
      }
    }
  }

  async logout(serverId: string): Promise<void> {
    const server = this.store.getById(serverId);
    if (!server) throw new McpRefusal(`MCP server "${serverId}" not found.`, 404);
    const teardownToken = this.oauthStore.get(serverId)?.tokens?.access_token ?? null;
    this.cancelForServer(serverId);
    this.oauthStore.delete(serverId);
    if (teardownToken) {
      this.teardownTokens.set(serverId, teardownToken);
    }
    try {
      await this.deps.onInvalidateConnection?.(serverId);
    } finally {
      if (teardownToken && this.teardownTokens.get(serverId) === teardownToken) {
        this.teardownTokens.delete(serverId);
      }
    }
  }

  /**
   * Wraps a fetch implementation to attach valid OAuth 2.1 Bearer tokens,
   * proactively refresh expiring tokens, and handle 401 responses with a
   * single-flight serialized refresh per server.
   */
  createAuthorizedFetch(
    server: StoredMcpServer,
    baseFetch: typeof fetch,
    onSecretUsed?: (secret: string) => void
  ): typeof fetch {
    const expectedAuthFp = oauthConfigFingerprint(server);
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const sendWithToken = (token: string): Promise<Response> => {
        onSecretUsed?.(token);
        const headers = new Headers(
          input instanceof Request ? input.headers : undefined
        );
        if (init?.headers) {
          new Headers(init.headers).forEach((value, key) => {
            headers.set(key, value);
          });
        }
        headers.set("Authorization", `Bearer ${token}`);
        return baseFetch(input, { ...init, headers });
      };

      let accessToken: string;
      try {
        accessToken = await this.getValidAccessToken(server, expectedAuthFp, baseFetch);
      } catch (err) {
        // Allow bounded session teardown DELETE after logout to authenticate once
        // with the revoked/teardown token while blocking all new work.
        const teardownToken = method === "DELETE" ? this.teardownTokens.get(server.id) : undefined;
        if (teardownToken) {
          return sendWithToken(teardownToken);
        }
        throw err;
      }

      const firstRes = await sendWithToken(accessToken);
      // Teardown DELETE requests are best-effort cleanup for a closing transport
      // and must never trigger token refreshes or invalidate replacement credentials.
      if (method === "DELETE") {
        return firstRes;
      }
      if (firstRes.status === 401) {
        const { resourceMetadataUrl } = extractWWWAuthenticateParams(firstRes);
        await firstRes.body?.cancel().catch(() => {});
        const refreshed = await this.refreshAfterUnauthorized(server, expectedAuthFp, {
          rejectedAccessToken: accessToken,
          resourceMetadataUrl,
          baseFetch
        });
        if (init?.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        const retryRes = await sendWithToken(refreshed);
        if (retryRes.status === 401) {
          await retryRes.body?.cancel().catch(() => {});
          const latest = this.oauthStore.get(server.id);
          if (latest && latest.tokens?.access_token === refreshed) {
            this.markRefreshRejected(
              server,
              expectedAuthFp,
              latest,
              `MCP server "${server.name}" rejected refreshed OAuth credentials (401).`
            );
          }
          throw new McpOAuthRequiredError(
            `MCP server "${server.name}" rejected OAuth credentials (401). Sign in again in Settings > MCP.`
          );
        }
        return retryRes;
      }

      if (firstRes.status === 403) {
        const { error, scope } = extractWWWAuthenticateParams(firstRes);
        if (error === "insufficient_scope") {
          await firstRes.body?.cancel().catch(() => {});
          const scopeNote = scope ? ` (${scope})` : "";
          throw new McpOAuthRequiredError(
            `MCP server "${server.name}" requires additional OAuth scopes${scopeNote}. Reconnect in Settings > MCP.`
          );
        }
      }

      return firstRes;
    }) as typeof fetch;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const pending of this.pendingByRequestId.values()) {
      pending.cancelled = true;
      pending.exchangeController.abort();
      this.stopListener(pending, true);
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
    }
    this.pendingByRequestId.clear();
  }

  // ==================== Runtime token resolution & single-flight refresh ====================

  private async getValidAccessToken(
    server: StoredMcpServer,
    expectedAuthFp: string,
    baseFetch: typeof fetch
  ): Promise<string> {
    const state = this.oauthStore.get(server.id);
    const serverUrl = server.config.url?.trim() ?? "";
    if (!state || state.serverUrl !== serverUrl || !state.tokens?.access_token) {
      throw new McpOAuthRequiredError(
        `MCP server "${server.name}" is not signed in. Open Settings > MCP and click Sign in.`
      );
    }
    if (state.refreshRejected) {
      throw new McpOAuthRequiredError(
        `MCP server "${server.name}" needs you to sign in again in Settings > MCP.`
      );
    }
    if (state.expiresAt != null) {
      if (state.tokens.refresh_token) {
        if (state.expiresAt <= Date.now() + proactiveRefreshMarginMs(state.tokens.expires_in)) {
          return this.refreshSingleFlight(server, expectedAuthFp, {
            rejectedAccessToken: state.tokens.access_token,
            baseFetch
          });
        }
      } else if (state.expiresAt <= Date.now()) {
        throw new McpOAuthRequiredError(
          `OAuth token for MCP server "${server.name}" has expired. Sign in again in Settings > MCP.`
        );
      }
    }
    return state.tokens.access_token;
  }

  private async refreshAfterUnauthorized(
    server: StoredMcpServer,
    expectedAuthFp: string,
    opts: { rejectedAccessToken: string; resourceMetadataUrl?: URL; baseFetch: typeof fetch }
  ): Promise<string> {
    const state = this.oauthStore.get(server.id);
    const serverUrl = server.config.url?.trim() ?? "";
    if (!state || state.serverUrl !== serverUrl || !state.tokens?.access_token) {
      throw new McpOAuthRequiredError(
        `MCP server "${server.name}" is not signed in. Open Settings > MCP and click Sign in.`
      );
    }
    if (state.refreshRejected) {
      throw new McpOAuthRequiredError(
        `MCP server "${server.name}" needs you to sign in again in Settings > MCP.`
      );
    }
    // Another concurrent caller may already have rotated the token while our request was in flight.
    if (state.tokens.access_token !== opts.rejectedAccessToken) {
      return state.tokens.access_token;
    }
    if (!state.tokens.refresh_token) {
      this.markRefreshRejected(server, expectedAuthFp, state, "Access token rejected and no refresh token is available.");
      throw new McpOAuthRequiredError(
        `MCP server "${server.name}" rejected the OAuth token. Sign in again in Settings > MCP.`
      );
    }
    return this.refreshSingleFlight(server, expectedAuthFp, opts);
  }

  private refreshSingleFlight(
    server: StoredMcpServer,
    expectedAuthFp: string,
    opts: { rejectedAccessToken: string; resourceMetadataUrl?: URL; baseFetch: typeof fetch }
  ): Promise<string> {
    const existing = this.refreshInFlight.get(server.id);
    if (existing) return existing;

    const work = (async (): Promise<string> => {
      const snapshot = this.oauthStore.get(server.id);
      const serverUrl = server.config.url?.trim() ?? "";
      if (!snapshot || snapshot.serverUrl !== serverUrl || snapshot.refreshRejected || !snapshot.tokens?.refresh_token) {
        throw new McpOAuthRequiredError(
          `MCP server "${server.name}" needs you to sign in again in Settings > MCP.`
        );
      }
      if (snapshot.tokens.access_token !== opts.rejectedAccessToken) {
        const margin = proactiveRefreshMarginMs(snapshot.tokens.expires_in);
        const stillFresh = snapshot.expiresAt == null || snapshot.expiresAt > Date.now() + margin;
        if (stillFresh) return snapshot.tokens.access_token;
      }

      const preRegistered = this.resolveConfiguredClient(server, snapshot);
      const clientInformation = preRegistered.clientInfo ?? snapshot.clientInfo;
      if (!clientInformation) {
        this.markRefreshRejected(server, expectedAuthFp, snapshot, "OAuth client registration is missing.");
        throw new McpOAuthRequiredError(
          `MCP server "${server.name}" needs you to sign in again in Settings > MCP.`
        );
      }
      const secretValues = [...this.collectSecretValues(server), ...preRegistered.secretValues];

      const refreshFetch: typeof fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
        opts.baseFetch(input, {
          ...init,
          signal: init?.signal ?? AbortSignal.timeout(30_000)
        })) as typeof fetch;

      try {
        let discovery = snapshot.discovery;
        if (!discovery?.authorizationServerUrl || !discovery.authorizationServerMetadata) {
          const info = await discoverOAuthServerInfo(serverUrl, {
            ...(opts.resourceMetadataUrl ? { resourceMetadataUrl: opts.resourceMetadataUrl } : {}),
            fetchFn: refreshFetch
          });
          discovery = {
            authorizationServerUrl: info.authorizationServerUrl,
            ...(opts.resourceMetadataUrl ? { resourceMetadataUrl: opts.resourceMetadataUrl.toString() } : {}),
            ...(info.resourceMetadata ? { resourceMetadata: info.resourceMetadata } : {}),
            ...(info.authorizationServerMetadata ? { authorizationServerMetadata: info.authorizationServerMetadata } : {})
          };
        }

        const targetIssuer = discovery.authorizationServerUrl;
        const boundTokenIssuer = snapshot.tokens.issuer ?? snapshot.issuer;
        const boundClientIssuer = (clientInformation as { issuer?: string }).issuer;
        if (
          (boundTokenIssuer && !issuersMatch(boundTokenIssuer, targetIssuer)) ||
          (boundClientIssuer && !issuersMatch(boundClientIssuer, targetIssuer))
        ) {
          this.markRefreshRejected(
            server,
            expectedAuthFp,
            snapshot,
            "Authorization server issuer changed; sign in again to re-authorize."
          );
          throw new McpOAuthRequiredError(
            `Authorization server for MCP server "${server.name}" changed. Sign in again in Settings > MCP.`
          );
        }

        const issuer = boundTokenIssuer ?? targetIssuer;
        const selectedResource = await selectResourceURL(
          serverUrl,
          this.buildMinimalResourceProvider(server),
          discovery.resourceMetadata
        );
        const resource = selectedResource && discovery.resourceMetadata
          ? discovery.resourceMetadata.resource
          : selectedResource;

        const refreshed = await refreshAuthorization(targetIssuer, {
          metadata: discovery.authorizationServerMetadata,
          clientInformation,
          refreshToken: snapshot.tokens.refresh_token,
          ...(resource ? { resource } : {}),
          fetchFn: refreshFetch
        });

        // Re-check auth config & stored token state before writing so metadata-only
        // edits (description, disabledTools) preserve rotated tokens while logout,
        // re-login, or auth/URL edits are never overwritten.
        const latestServer = this.store.getById(server.id);
        const latestState = this.oauthStore.get(server.id);
        const authConfigUnchanged = latestServer !== null && oauthConfigFingerprint(latestServer) === expectedAuthFp;
        if (
          !authConfigUnchanged ||
          !latestState ||
          latestState.updatedAt !== snapshot.updatedAt ||
          latestState.tokens?.refresh_token !== snapshot.tokens.refresh_token
        ) {
          if (
            authConfigUnchanged &&
            latestState?.tokens?.access_token &&
            !latestState.refreshRejected
          ) {
            return latestState.tokens.access_token;
          }
          throw new McpOAuthRequiredError(
            `OAuth state for MCP server "${server.name}" changed during token refresh. Retry the request.`
          );
        }

        const mergedTokens: OAuthTokens = {
          ...refreshed,
          refresh_token: refreshed.refresh_token ?? snapshot.tokens.refresh_token,
          scope: refreshed.scope ?? snapshot.tokens.scope,
          issuer
        };
        this.oauthStore.save({
          serverId: server.id,
          serverUrl,
          issuer,
          discovery,
          clientInfo: snapshot.clientInfo,
          tokens: mergedTokens,
          expiresAt: computeExpiresAt(mergedTokens.expires_in),
          refreshRejected: false,
          lastError: null
        });
        return mergedTokens.access_token;
      } catch (err) {
        if (err instanceof McpOAuthRequiredError) throw err;
        const safeErr = redactOAuthText(errorText(err), secretValues);
        if (isPermanentRefreshError(err)) {
          const clearDcrClient =
            !preRegistered.clientInfo &&
            (err instanceof InvalidClientError || err instanceof UnauthorizedClientError);
          this.markRefreshRejected(server, expectedAuthFp, snapshot, safeErr, { clearDcrClient });
          throw new McpOAuthRequiredError(
            `OAuth session for MCP server "${server.name}" expired (${safeErr}). Sign in again in Settings > MCP.`
          );
        }
        throw new Error(`OAuth token refresh failed for MCP server "${server.name}": ${safeErr}`);
      }
    })();

    this.refreshInFlight.set(server.id, work);
    return work.finally(() => {
      if (this.refreshInFlight.get(server.id) === work) {
        this.refreshInFlight.delete(server.id);
      }
    });
  }

  private markRefreshRejected(
    server: StoredMcpServer,
    expectedAuthFp: string,
    snapshot: StoredMcpOAuthState,
    reason: string,
    opts: { clearDcrClient?: boolean } = {}
  ): void {
    const latestServer = this.store.getById(server.id);
    const latestState = this.oauthStore.get(server.id);
    if (
      !latestServer ||
      oauthConfigFingerprint(latestServer) !== expectedAuthFp ||
      !latestState ||
      latestState.updatedAt !== snapshot.updatedAt
    ) {
      return;
    }
    this.oauthStore.save({
      serverId: server.id,
      serverUrl: snapshot.serverUrl,
      issuer: snapshot.issuer,
      discovery: snapshot.discovery,
      clientInfo: opts.clearDcrClient ? null : snapshot.clientInfo,
      tokens: snapshot.tokens,
      expiresAt: snapshot.expiresAt,
      refreshRejected: true,
      lastError: reason
    });
  }

  // ==================== Interactive OAuth helpers ====================

  private buildInteractiveProvider(
    pending: PendingOAuthSession,
    opts: { onRedirect?: (url: URL) => void; onTokens?: (tokens: OAuthTokens) => void }
  ): OAuthClientProvider {
    const metadata: OAuthClientMetadata = {
      redirect_uris: [pending.redirectUri],
      token_endpoint_auth_method: (pending.clientInfo as { client_secret?: string } | null)?.client_secret
        ? "client_secret_post"
        : "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "Mandate",
      ...(pending.requestedScope ? { scope: pending.requestedScope } : {})
    };

    const provider: OAuthClientProvider = {
      get redirectUrl() {
        return pending.redirectUri;
      },
      get clientMetadata() {
        return metadata;
      },
      state: () => pending.state,
      clientInformation: () => pending.clientInfo ?? undefined,
      saveClientInformation: (info) => {
        pending.clientInfo = info;
        const secret = (info as { client_secret?: unknown }).client_secret;
        if (typeof secret === "string" && secret) pending.secretValues.push(secret);
      },
      tokens: () => undefined,
      saveTokens: (tokens) => {
        if (tokens.access_token) pending.secretValues.push(tokens.access_token);
        if (tokens.refresh_token) pending.secretValues.push(tokens.refresh_token);
        opts.onTokens?.(tokens);
      },
      redirectToAuthorization: (url) => {
        opts.onRedirect?.(url);
      },
      saveCodeVerifier: (verifier) => {
        pending.codeVerifier = verifier;
      },
      codeVerifier: () => pending.codeVerifier,
      discoveryState: () => pending.discovery ?? undefined,
      saveDiscoveryState: (state) => {
        pending.discovery = state;
      },
      invalidateCredentials: (scope) => {
        if (scope === "all" || scope === "discovery") pending.discovery = null;
        if ((scope === "all" || scope === "client") && !pending.clientInfoIsPreRegistered) {
          pending.clientInfo = null;
        }
      }
    };
    return provider;
  }

  private buildMinimalResourceProvider(server: StoredMcpServer): OAuthClientProvider {
    return {
      get redirectUrl() {
        return "http://127.0.0.1/oauth/callback";
      },
      get clientMetadata(): OAuthClientMetadata {
        return {
          redirect_uris: ["http://127.0.0.1/oauth/callback"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          client_name: "Mandate"
        };
      },
      clientInformation: () => undefined,
      tokens: () => undefined,
      saveTokens: () => {},
      redirectToAuthorization: () => {
        throw new McpOAuthRequiredError(`MCP server "${server.name}" requires OAuth sign-in.`);
      },
      saveCodeVerifier: () => {},
      codeVerifier: () => ""
    };
  }

  private listenLoopback(
    pending: PendingOAuthSession,
    preferredPort: number | undefined,
    strictPort: boolean
  ): ReturnType<typeof Bun.serve> {
    const startAt = (port: number) =>
      Bun.serve({
        hostname: "127.0.0.1",
        port,
        fetch: (req) => this.handleLoopbackCallback(pending, req)
      });

    if (preferredPort === undefined) return startAt(0);
    try {
      return startAt(preferredPort);
    } catch (err) {
      if (strictPort) {
        throw new McpRefusal(
          `Configured OAuth callback port ${preferredPort} is unavailable (${errorText(err)}).`,
          409
        );
      }
      return startAt(0);
    }
  }

  private async handleLoopbackCallback(pending: PendingOAuthSession, req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname !== CALLBACK_PATH) {
      return new Response("Not found", { status: 404 });
    }
    const returnedState = url.searchParams.get("state") ?? "";
    if (!returnedState || !constantTimeEqual(returnedState, pending.state)) {
      return htmlPage("Authorization Failed", "Invalid or expired OAuth sign-in request.", 400);
    }
    if (pending.inFlight) {
      const result = await pending.inFlight;
      return result.status === "authenticated"
        ? htmlPage("Authorization Complete", "You can close this window and return to Mandate.", 200)
        : htmlPage("Authorization Failed", result.status === "failed" ? result.error : "Authorization failed.", 400);
    }
    if (pending.status.status !== "pending") {
      return htmlPage("Authorization Failed", "This OAuth sign-in session is no longer active.", 400);
    }

    const result = await this.runCompletion(pending, url.searchParams, false);
    if (result.status === "authenticated") {
      return htmlPage("Authorization Complete", "You can close this window and return to Mandate.", 200);
    }
    const msg = result.status === "failed" ? result.error : "Authorization failed.";
    return htmlPage("Authorization Failed", msg, url.searchParams.get("error") ? 400 : 500);
  }

  private runCompletion(
    pending: PendingOAuthSession,
    params: URLSearchParams,
    immediateStop: boolean
  ): Promise<McpOAuthSessionStatusDto> {
    const work = this.completeFromParams(pending, params, immediateStop).finally(() => {
      if (pending.inFlight === work) pending.inFlight = null;
    });
    pending.inFlight = work;
    return work;
  }

  private async completeFromParams(
    pending: PendingOAuthSession,
    params: URLSearchParams,
    immediateStop: boolean
  ): Promise<McpOAuthSessionStatusDto> {
    const fail = (message: string): McpOAuthSessionStatusDto => {
      const safe = redactOAuthText(message, pending.secretValues);
      const next: McpOAuthSessionStatusDto = { status: "failed", serverId: pending.serverId, error: safe };
      this.finishSession(pending, next, immediateStop);
      return next;
    };

    const oauthErr = params.get("error");
    if (oauthErr) {
      return fail(params.get("error_description") || oauthErr);
    }
    const code = params.get("code");
    if (!code) {
      return fail("Missing authorization code.");
    }

    const isStillValidAttempt = (): boolean => {
      if (pending.cancelled || this.disposed) return false;
      if ((this.serverGenerations.get(pending.serverId) ?? 0) !== pending.serverGeneration) return false;
      const current = this.store.getById(pending.serverId);
      return current !== null && current.configRevision === pending.configRevision;
    };

    if (!isStillValidAttempt()) {
      return pending.cancelled
        ? pending.status
        : fail("MCP server configuration changed while signing in. Start signing in again.");
    }

    let capturedTokens: OAuthTokens | null = null;
    const exchangeProvider = this.buildInteractiveProvider(pending, {
      onTokens: (tokens) => {
        capturedTokens = tokens;
      }
    });

    try {
      const result = await auth(exchangeProvider, {
        serverUrl: pending.serverUrl,
        authorizationCode: code,
        ...(pending.resourceMetadataUrl ? { resourceMetadataUrl: pending.resourceMetadataUrl } : {}),
        ...(pending.requestedScope ? { scope: pending.requestedScope } : {}),
        fetchFn: pending.fetchFn
      });
      if (result !== "AUTHORIZED" || !capturedTokens) {
        return pending.cancelled ? pending.status : fail("Authorization server did not issue OAuth tokens.");
      }
    } catch (err) {
      return pending.cancelled ? pending.status : fail(errorText(err));
    }

    const tokens = capturedTokens as OAuthTokens;
    // Re-check cancellation, logout generation, and configRevision after the network exchange.
    if (!isStillValidAttempt()) {
      return pending.cancelled
        ? pending.status
        : fail("MCP server configuration changed while completing sign-in. Start signing in again.");
    }
    const currentAfter = this.store.getById(pending.serverId)!;

    // Never duplicate pre-registered client secrets in mcp_oauth_state (they live
    // in mcp_servers.config_json or Mandate Secrets and are resolved dynamically).
    let persistedClientInfo = pending.clientInfo;
    if (persistedClientInfo && (pending.clientInfoIsPreRegistered || pending.clientSecretFromRef) && "client_secret" in persistedClientInfo) {
      const clone = { ...persistedClientInfo };
      delete (clone as { client_secret?: unknown }).client_secret;
      persistedClientInfo = clone;
    }

    const issuer =
      tokens.issuer ??
      (persistedClientInfo as { issuer?: string } | null)?.issuer ??
      pending.discovery?.authorizationServerUrl ??
      null;

    // Tear down any existing pooled connection with its original credentials BEFORE
    // persisting replacement tokens so stateful DELETE never uses the new account's token.
    await this.deps.onInvalidateConnection?.(pending.serverId);
    if (!isStillValidAttempt()) {
      return pending.cancelled
        ? pending.status
        : fail("MCP server configuration changed while completing sign-in. Start signing in again.");
    }

    this.oauthStore.save({
      serverId: pending.serverId,
      serverUrl: pending.serverUrl,
      issuer,
      discovery: pending.discovery,
      clientInfo: persistedClientInfo,
      tokens,
      expiresAt: computeExpiresAt(tokens.expires_in),
      refreshRejected: false,
      lastError: null
    });

    let dto: McpServerDto;
    if (this.deps.onAuthenticated) {
      dto = await this.deps.onAuthenticated(pending.serverId);
    } else {
      const refreshedServer = this.store.getById(pending.serverId) ?? currentAfter;
      dto = this.deps.toDto ? this.deps.toDto(refreshedServer) : (refreshedServer as unknown as McpServerDto);
    }

    if (pending.cancelled) {
      return pending.status;
    }

    const done: McpOAuthSessionStatusDto = {
      status: "authenticated",
      serverId: pending.serverId,
      server: dto
    };
    this.finishSession(pending, done, immediateStop);
    return done;
  }

  private finishSession(
    pending: PendingOAuthSession,
    status: McpOAuthSessionStatusDto,
    immediateStop: boolean
  ): void {
    pending.status = status;
    pending.finishedAt = Date.now();
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    this.stopListener(pending, immediateStop);
  }

  private stopListener(pending: PendingOAuthSession, immediate: boolean): void {
    if (pending.closeTimer) {
      clearTimeout(pending.closeTimer);
      pending.closeTimer = null;
    }
    const listener = pending.server;
    if (!listener) return;
    if (immediate) {
      pending.server = null;
      try {
        void listener.stop?.(true);
      } catch {
        // Already stopped.
      }
      return;
    }
    pending.closeTimer = setTimeout(() => {
      pending.closeTimer = null;
      if (pending.server === listener) pending.server = null;
      try {
        void listener.stop?.(true);
      } catch {
        // Already stopped.
      }
    }, 1000);
    pending.closeTimer.unref?.();
  }

  private pruneFinished(): void {
    const cutoff = Date.now() - FINISHED_SESSION_TTL_MS;
    for (const [id, session] of this.pendingByRequestId.entries()) {
      if (session.finishedAt !== null && session.finishedAt < cutoff) {
        this.pendingByRequestId.delete(id);
      }
    }
  }

  private resolveSecretString(raw: string): { resolved: string; secretValues: string[]; fromRef: boolean } {
    const secretValues: string[] = [];
    const fromRef = MCP_SECRET_REF_RE.test(raw);
    MCP_SECRET_REF_RE.lastIndex = 0;
    const resolved = raw.replace(MCP_SECRET_REF_RE, (_full, name: string) => {
      const value = this.deps.secretStore?.readValue(name);
      if (value === null || value === undefined) {
        throw new McpRefusal(`Referenced secret "${name}" was not found in Mandate Secrets.`, 400);
      }
      if (value.trim()) secretValues.push(value.trim());
      return value;
    });
    if (!fromRef && resolved.trim()) {
      secretValues.push(resolved.trim());
    }
    return { resolved, secretValues, fromRef };
  }

  private resolveConfiguredClient(
    server: StoredMcpServer,
    existingState: StoredMcpOAuthState | null
  ): {
    clientInfo?: OAuthClientInformationMixed;
    secretValues: string[];
    clientSecretFromRef: boolean;
  } {
    if (server.config.auth?.type !== "oauth") {
      return { secretValues: [], clientSecretFromRef: false };
    }
    const oauthClientId = server.config.auth.oauthClientId?.trim();
    if (!oauthClientId) {
      return { secretValues: [], clientSecretFromRef: false };
    }
    const secretValues: string[] = [];
    let clientSecret: string | undefined;
    let clientSecretFromRef = false;
    if (server.config.auth.clientSecret) {
      const res = this.resolveSecretString(server.config.auth.clientSecret);
      clientSecret = res.resolved;
      secretValues.push(...res.secretValues);
      clientSecretFromRef = res.fromRef;
    }
    const savedIssuer =
      existingState?.serverUrl === (server.config.url ?? "") &&
      existingState.clientInfo?.client_id === oauthClientId
        ? (existingState.clientInfo as { issuer?: string }).issuer
        : undefined;
    return {
      clientInfo: {
        client_id: oauthClientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        ...(savedIssuer ? { issuer: savedIssuer } : {})
      },
      secretValues,
      clientSecretFromRef
    };
  }

  private async createFetchForServer(server: StoredMcpServer): Promise<typeof fetch> {
    const proxyOpt = server.config.proxy ? await resolveBunProxyOption(server.config.proxy) : undefined;
    return createProxyFetch(proxyOpt, this.deps.fetch);
  }

  private async probeUnauthorizedHint(
    server: StoredMcpServer,
    fetchFn: typeof fetch,
    secretValues: string[]
  ): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
    const url = server.config.url?.trim();
    if (!url) return {};
    const headers: Record<string, string> = {};
    if (server.config.headers) {
      for (const [key, rawValue] of Object.entries(server.config.headers)) {
        if (key.toLowerCase() === "authorization") continue;
        try {
          const resolved = this.resolveSecretString(rawValue);
          secretValues.push(...resolved.secretValues);
          headers[key] = resolved.resolved;
        } catch {
          // Best-effort hint only: skip unresolvable secret refs in optional probe headers.
        }
      }
    }
    headers["Content-Type"] = "application/json";
    headers["Accept"] = "application/json, text/event-stream";
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "mandate", version: "0.1.0" }
      }
    });
    const baseOrigin = new URL(url).origin;
    let currentUrl = url;
    try {
      // Never follow cross-origin redirects while sending configured headers.
      for (let hop = 0; hop < 3; hop++) {
        const res = await fetchFn(currentUrl, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(INITIAL_PROBE_TIMEOUT_MS)
        });
        try {
          if (res.status === 401) {
            const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(res);
            return { resourceMetadataUrl, scope };
          }
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location");
            if (!location) break;
            const nextUrl = new URL(location, currentUrl);
            if (nextUrl.origin !== baseOrigin) break;
            currentUrl = nextUrl.toString();
            continue;
          }
          break;
        } finally {
          await res.body?.cancel().catch(() => {});
        }
      }
    } catch {
      // Best-effort hint only; `auth()` still runs standard RFC 9728 / RFC 8414 discovery.
    }
    return {};
  }
}
