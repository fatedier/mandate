import crypto from "node:crypto";
import { globalHttpClient, type HttpClient } from "../../platform/http/http-client.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import { resolveDataDir } from "../../platform/fs/data-dir.js";
import { isRecord } from "../../../shared/guards.js";
import { errorText } from "../../../shared/error-text.js";
import type { CindyAccountKind, CindyAuthRealm, ModelCapabilitySettings } from "../../../shared/settings.js";
import type { CindyAccountOptionDto, CindyLoginStatusDto } from "../../../shared/api/settings.js";
import { cindyEndpointsForRealm } from "./cindy-endpoints.js";
import {
  deleteCindyAuthProfile,
  ensureCindyGatewayCredentials,
  getCindyAuthProfile,
  newCindyDeviceId,
  sameCindySignIn,
  saveCindyAuthProfile,
  type CindyAuthStoreSource,
  type CindyMembership
} from "./cindy-auth-store.js";
import { CindyApiError, cindyJsonPost, fetchCindyModels } from "./cindy-api.js";

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const INTERMEDIATE_TTL_MS = 10 * 60_000;
const FAST_POLL_MS = 1_000;
const SLOW_POLL_MS = 2_000;
const SLOW_POLL_AFTER_MS = 30_000;
const MAX_CONSECUTIVE_POLL_FAILURES = 8;
const POST_LOGIN_SYNC_TIMEOUT_MS = 15_000;
const REMOTE_LOGOUT_TIMEOUT_MS = 5_000;

interface CindyLoginDeps {
  httpClient?: HttpClient;
  authStore?: CindyAuthStoreSource;
  onSignedIn?: (
    providerName: string,
    models: string[],
    modelCapabilities?: Array<Pick<ModelCapabilitySettings, "id" | "input" | "supportsReasoning">>
  ) => Promise<void> | void;
  /** Override poll interval in tests. */
  pollIntervalMs?: number;
  /** Override post-login credential/model sync timeout in tests. */
  postLoginSyncTimeoutMs?: number;
}

interface PendingBrowserLogin {
  requestId: string;
  providerName: string;
  realm: CindyAuthRealm;
  deviceId: string;
  codeVerifier: string;
  pollSecret: string;
  startedAt: number;
  generation: number;
  committing: boolean;
  status: CindyLoginStatusDto;
  abort: AbortController;
  deps: CindyLoginDeps;
}

type IntermediateSession =
  | {
      kind: "select_account";
      sessionId: string;
      providerName: string;
      realm: CindyAuthRealm;
      deviceId: string;
      loginTicket: string;
      accounts: CindyAccountOptionDto[];
      createdAt: number;
      generation: number;
      deps: CindyLoginDeps;
    }
  | {
      kind: "sso_verification";
      sessionId: string;
      providerName: string;
      realm: CindyAuthRealm;
      deviceId: string;
      verificationTicket: string;
      channel: "email" | "sms";
      targetMasked: string;
      createdAt: number;
      generation: number;
      deps: CindyLoginDeps;
    };

const browserLogins = new Map<string, PendingBrowserLogin>();
const intermediateSessions = new Map<string, IntermediateSession>();
const providerGenerations = new Map<string, number>();

function currentProviderGeneration(providerName: string): number {
  return providerGenerations.get(providerName) ?? 0;
}

/** Advances `providerName`'s login generation and aborts any older uncommitted
 *  browser login so overlapping sign-ins cannot overwrite a newer completion. */
function nextProviderGeneration(providerName: string): number {
  const next = currentProviderGeneration(providerName) + 1;
  providerGenerations.set(providerName, next);
  for (const pending of browserLogins.values()) {
    if (pending.providerName !== providerName || pending.committing) continue;
    pending.abort.abort();
    if (pending.status.status === "pending") {
      pending.status = {
        status: "failed",
        providerName: pending.providerName,
        error: "Cindy sign-in was cancelled.",
        cancelled: true
      };
    }
  }
  return next;
}

/** Invalidates all in-flight phone, browser, and intermediate Cindy login
 *  attempts for `providerName` (called on provider deletion or sign-out) so a
 *  delayed upstream response can never resurrect credentials. */
export function invalidateCindyProviderLogins(providerName: string): void {
  providerGenerations.set(providerName, currentProviderGeneration(providerName) + 1);
  for (const pending of browserLogins.values()) {
    if (pending.providerName !== providerName) continue;
    pending.abort.abort();
    if (pending.status.status === "pending") {
      pending.status = {
        status: "failed",
        providerName: pending.providerName,
        error: "Cindy sign-in was cancelled.",
        cancelled: true
      };
    }
  }
  for (const [id, session] of intermediateSessions) {
    if (session.providerName === providerName) {
      intermediateSessions.delete(id);
    }
  }
}

function randomBase64Url(bytes: number): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

function sha256Base64Url(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("base64url");
}

function pruneStaleSessions(): void {
  const now = Date.now();
  for (const [id, session] of browserLogins) {
    if (session.status.status !== "pending" && now - session.startedAt > INTERMEDIATE_TTL_MS) {
      browserLogins.delete(id);
    }
  }
  for (const [id, session] of intermediateSessions) {
    if (now - session.createdAt > INTERMEDIATE_TTL_MS) {
      intermediateSessions.delete(id);
    }
  }
}

function parseMembership(raw: unknown): CindyMembership | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const kind: CindyAccountKind = raw.kind === "org" ? "org" : "personal";
  return {
    id: raw.id.trim(),
    kind,
    displayName: typeof raw.displayName === "string" ? raw.displayName.trim() : "",
    ...(typeof raw.email === "string" && raw.email.trim() ? { email: raw.email.trim() } : {}),
    ...(typeof raw.orgId === "string" && raw.orgId.trim() ? { orgId: raw.orgId.trim() } : {}),
    ...(typeof raw.orgName === "string" && raw.orgName.trim() ? { orgName: raw.orgName.trim() } : {})
  };
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

async function acceptLoginOutcome(
  raw: unknown,
  ctx: {
    providerName: string;
    realm: CindyAuthRealm;
    deviceId: string;
    generation: number;
    deps: CindyLoginDeps;
    signal?: AbortSignal;
    onCommitting?: () => void;
  }
): Promise<CindyLoginStatusDto> {
  if (!isRecord(raw) || typeof raw.status !== "string") {
    return { status: "failed", providerName: ctx.providerName, error: "Cindy returned an invalid login response." };
  }

  if (ctx.signal?.aborted || currentProviderGeneration(ctx.providerName) !== ctx.generation) {
    return {
      status: "failed",
      providerName: ctx.providerName,
      error: "Cindy sign-in was cancelled.",
      cancelled: true
    };
  }

  if (raw.status === "ok") {
    const membership = parseMembership(raw.membership);
    if (
      typeof raw.accessToken !== "string" || !raw.accessToken ||
      typeof raw.refreshToken !== "string" || !raw.refreshToken ||
      !membership
    ) {
      return { status: "failed", providerName: ctx.providerName, error: "Cindy login response is missing credentials." };
    }
    if (ctx.signal?.aborted || currentProviderGeneration(ctx.providerName) !== ctx.generation) {
      return {
        status: "failed",
        providerName: ctx.providerName,
        error: "Cindy sign-in was cancelled.",
        cancelled: true
      };
    }

    // Mark committed right before persisting credentials so cancel cannot drop
    // an already-saved sign-in while gateway/model sync finishes.
    ctx.onCommitting?.();
    const source = ctx.deps.authStore ?? resolveDataDir();
    const httpClient = ctx.deps.httpClient ?? globalHttpClient;
    const savedProfile = saveCindyAuthProfile(
      ctx.providerName,
      {
        realm: ctx.realm,
        deviceId: ctx.deviceId,
        accessToken: raw.accessToken,
        refreshToken: raw.refreshToken,
        membership
      },
      source
    );

    // Sync gateway credentials + available models right after sign-in with a
    // bounded timeout so a stalled model-access endpoint never traps sign-in
    // and never mutates modelApis after the timeout expires.
    let models: string[] = [];
    let modelCapabilities: Array<Pick<ModelCapabilitySettings, "id" | "input" | "supportsReasoning">> = [];
    let accountTier = "";
    const syncTimeoutMs = ctx.deps.postLoginSyncTimeoutMs ?? POST_LOGIN_SYNC_TIMEOUT_MS;
    const syncAbort = new AbortController();
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const synced = await Promise.race([
        (async () => {
          await ensureCindyGatewayCredentials(ctx.providerName, source, {
            httpClient,
            timeoutMs: syncTimeoutMs
          });
          syncAbort.signal.throwIfAborted();
          return await fetchCindyModels(ctx.providerName, {
            httpClient,
            authStore: source,
            signal: syncAbort.signal
          });
        })(),
        new Promise<null>((resolve) => {
          syncTimer = setTimeout(() => {
            syncAbort.abort(new Error("Cindy post-login sync timed out."));
            resolve(null);
          }, syncTimeoutMs);
        })
      ]);
      if (synced && !syncAbort.signal.aborted) {
        models = synced.models.map((m) => m.id);
        modelCapabilities = synced.models.map((m) => ({
          id: m.id,
          input: m.input,
          supportsReasoning: m.supportsReasoning !== false
        }));
        accountTier = synced.accountTier ?? "";
      }
    } catch {
      // Keep the signed-in profile; user can still refresh models or inspect errors in Settings.
    } finally {
      if (syncTimer) clearTimeout(syncTimer);
    }

    // If sign-out, deletion, or a newer sign-in invalidated this profile while
    // post-login sync was running, report cancelled rather than authenticated.
    const latest = getCindyAuthProfile(ctx.providerName, source);
    if (!latest || !sameCindySignIn(latest, savedProfile) || currentProviderGeneration(ctx.providerName) !== ctx.generation) {
      return {
        status: "failed",
        providerName: ctx.providerName,
        error: "Cindy sign-in was cancelled.",
        cancelled: true
      };
    }

    try {
      await ctx.deps.onSignedIn?.(
        ctx.providerName,
        models,
        modelCapabilities.length > 0 ? modelCapabilities : undefined
      );
    } catch {
      // Don't fail sign-in if optional model auto-save fails.
    }

    return {
      status: "authenticated",
      providerName: ctx.providerName,
      realm: ctx.realm,
      kind: membership.kind,
      displayName: membership.displayName,
      email: membership.email ?? "",
      orgName: membership.orgName ?? "",
      accountTier,
      models,
      ...(modelCapabilities.length > 0 ? { modelCapabilities } : {})
    };
  }

  if (raw.status === "select_account") {
    if (typeof raw.loginTicket !== "string" || !raw.loginTicket || !Array.isArray(raw.accounts)) {
      return { status: "failed", providerName: ctx.providerName, error: "Cindy returned an invalid account list." };
    }
    const accounts: CindyAccountOptionDto[] = [];
    for (const item of raw.accounts) {
      const m = parseMembership(item);
      if (!m) continue;
      accounts.push({
        id: m.id,
        kind: m.kind,
        displayName: m.displayName || m.email || m.orgName || m.id,
        email: m.email ?? null,
        orgName: m.orgName ?? null
      });
    }
    if (accounts.length === 0) {
      return { status: "failed", providerName: ctx.providerName, error: "Cindy returned no selectable accounts." };
    }
    const sessionId = randomBase64Url(18);
    intermediateSessions.set(sessionId, {
      kind: "select_account",
      sessionId,
      providerName: ctx.providerName,
      realm: ctx.realm,
      deviceId: ctx.deviceId,
      loginTicket: raw.loginTicket,
      accounts,
      createdAt: Date.now(),
      generation: ctx.generation,
      deps: ctx.deps
    });
    return {
      status: "select_account",
      providerName: ctx.providerName,
      realm: ctx.realm,
      sessionId,
      accounts
    };
  }

  if (raw.status === "sso_verification_required") {
    if (
      typeof raw.verificationTicket !== "string" || !raw.verificationTicket ||
      (raw.channel !== "email" && raw.channel !== "sms") ||
      typeof raw.targetMasked !== "string"
    ) {
      return { status: "failed", providerName: ctx.providerName, error: "Cindy returned an invalid SSO verification challenge." };
    }
    const sessionId = randomBase64Url(18);
    intermediateSessions.set(sessionId, {
      kind: "sso_verification",
      sessionId,
      providerName: ctx.providerName,
      realm: ctx.realm,
      deviceId: ctx.deviceId,
      verificationTicket: raw.verificationTicket,
      channel: raw.channel,
      targetMasked: raw.targetMasked,
      createdAt: Date.now(),
      generation: ctx.generation,
      deps: ctx.deps
    });
    return {
      status: "sso_verification",
      providerName: ctx.providerName,
      realm: ctx.realm,
      sessionId,
      channel: raw.channel,
      targetMasked: raw.targetMasked
    };
  }

  if (raw.status === "signup_required" || raw.status === "binding_required") {
    return {
      status: "failed",
      providerName: ctx.providerName,
      error: "Complete account registration or contact binding in the Cindy app first, then sign in here."
    };
  }

  return {
    status: "failed",
    providerName: ctx.providerName,
    error: `Unsupported Cindy login state "${raw.status}".`
  };
}

/** Verifies a CN phone SMS code and completes (or advances) Cindy sign-in. */
export async function verifyCindyPhoneLogin(
  input: { providerName: string; realm: CindyAuthRealm; phone: string; code: string },
  deps: CindyLoginDeps = {}
): Promise<CindyLoginStatusDto> {
  pruneStaleSessions();
  const generation = nextProviderGeneration(input.providerName);
  const deviceId = getCindyAuthProfile(input.providerName, deps.authStore)?.deviceId ?? newCindyDeviceId();
  const { authApiBaseUrl } = cindyEndpointsForRealm(input.realm);
  const httpClient = deps.httpClient ?? globalHttpClient;
  const raw = await cindyJsonPost(
    `${authApiBaseUrl}/api/auth/phone/verify-code`,
    {
      phone: input.phone.trim(),
      code: input.code.trim(),
      deviceId,
      clientType: "desktop"
    },
    httpClient
  );
  return acceptLoginOutcome(raw, {
    providerName: input.providerName,
    realm: input.realm,
    deviceId,
    generation,
    deps
  });
}

/** Starts a hosted-callback PKCE browser OAuth / Enterprise SSO sign-in and
 *  polls Cindy's desktop callback endpoint in the background. */
export function startCindyBrowserLogin(
  input: {
    providerName: string;
    realm: CindyAuthRealm;
    kind: "social" | "sso";
    providerOrConnectionId: string;
  },
  deps: CindyLoginDeps = {}
): { requestId: string; url: string } {
  pruneStaleSessions();
  const endpoints = cindyEndpointsForRealm(input.realm);
  const deviceId = getCindyAuthProfile(input.providerName, deps.authStore)?.deviceId ?? newCindyDeviceId();
  const requestId = randomBase64Url(18);
  const codeVerifier = randomBase64Url(32);
  const codeChallenge = sha256Base64Url(codeVerifier);
  const pollSecret = randomBase64Url(32);
  const clientState = sha256Base64Url(pollSecret);

  const segment = input.kind === "social"
    ? `/api/auth/social/${encodeURIComponent(input.providerOrConnectionId)}/authorize`
    : `/api/auth/sso/${encodeURIComponent(input.providerOrConnectionId)}/authorize`;
  const url = new URL(`${endpoints.authApiBaseUrl}${segment}`);
  url.search = new URLSearchParams({
    client_type: "desktop",
    device_id: deviceId,
    redirect_uri: endpoints.authDesktopCallbackUrl,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    client_state: clientState
  }).toString();

  const pending: PendingBrowserLogin = {
    requestId,
    providerName: input.providerName,
    realm: input.realm,
    deviceId,
    codeVerifier,
    pollSecret,
    startedAt: Date.now(),
    generation: nextProviderGeneration(input.providerName),
    committing: false,
    status: {
      status: "pending",
      providerName: input.providerName,
      realm: input.realm,
      startedAt: new Date().toISOString()
    },
    abort: new AbortController(),
    deps
  };
  browserLogins.set(requestId, pending);
  void runBrowserPollLoop(pending);
  return { requestId, url: url.toString() };
}

async function runBrowserPollLoop(pending: PendingBrowserLogin): Promise<void> {
  const { authApiBaseUrl } = cindyEndpointsForRealm(pending.realm);
  const httpClient = pending.deps.httpClient ?? globalHttpClient;
  const deadline = pending.startedAt + LOGIN_TIMEOUT_MS;
  let consecutiveFailures = 0;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    expirePendingBrowserLogin(pending);
  }, LOGIN_TIMEOUT_MS);
  const clearDeadlineTimer = () => {
    if (deadlineTimer) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
  };

  try {
    while (!pending.abort.signal.aborted) {
      if (Date.now() >= deadline) {
        expirePendingBrowserLogin(pending);
        return;
      }

      try {
        const poll = await cindyJsonPost(
          `${authApiBaseUrl}/api/auth/desktop/callback/poll`,
          { pollSecret: pending.pollSecret, deviceId: pending.deviceId },
          httpClient,
          { signal: pending.abort.signal }
        );
        consecutiveFailures = 0;

        if (isRecord(poll)) {
          if (poll.status === "ok" && typeof poll.code === "string" && poll.code) {
            const outcome = await cindyJsonPost(
              `${authApiBaseUrl}/api/auth/token`,
              {
                grantType: "authorization_code",
                code: poll.code,
                codeVerifier: pending.codeVerifier,
                deviceId: pending.deviceId
              },
              httpClient,
              { signal: pending.abort.signal }
            );
            if (pending.abort.signal.aborted) return;
            pending.status = await acceptLoginOutcome(outcome, {
              providerName: pending.providerName,
              realm: pending.realm,
              deviceId: pending.deviceId,
              generation: pending.generation,
              deps: pending.deps,
              signal: pending.abort.signal,
              onCommitting: () => {
                pending.committing = true;
                clearDeadlineTimer();
              }
            });
            return;
          }
          if (poll.status === "error") {
            const msg = typeof poll.error === "string" && poll.error.trim() ? poll.error.trim() : "Cindy authorization failed.";
            pending.status = { status: "failed", providerName: pending.providerName, error: msg };
            return;
          }
          if (poll.status === "expired") {
            pending.status = { status: "failed", providerName: pending.providerName, error: "Cindy authorization expired. Try again." };
            return;
          }
        }
      } catch (error) {
        if (pending.abort.signal.aborted) return;
        consecutiveFailures += 1;
        if (
          (error instanceof CindyApiError && error.status >= 400 && error.status < 500 && error.status !== 429) ||
          consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES
        ) {
          pending.status = {
            status: "failed",
            providerName: pending.providerName,
            error: errorText(error, "Cindy sign-in failed.")
          };
          return;
        }
      }

      const elapsed = Date.now() - pending.startedAt;
      const delay = pending.deps.pollIntervalMs ?? (elapsed >= SLOW_POLL_AFTER_MS ? SLOW_POLL_MS : FAST_POLL_MS);
      await sleepUnlessAborted(delay, pending.abort.signal);
    }
  } finally {
    clearDeadlineTimer();
  }
}

function expirePendingBrowserLogin(pending: PendingBrowserLogin): void {
  if (pending.committing || pending.status.status !== "pending") return;
  pending.status = { status: "failed", providerName: pending.providerName, error: "Cindy sign-in timed out." };
  pending.abort.abort();
}

export function getCindyBrowserLoginStatus(requestId: string): CindyLoginStatusDto | null {
  const pending = browserLogins.get(requestId);
  if (!pending) return null;
  if (pending.status.status === "pending" && !pending.committing && Date.now() >= pending.startedAt + LOGIN_TIMEOUT_MS) {
    expirePendingBrowserLogin(pending);
  }
  return pending.status;
}

export function cancelCindyBrowserLogin(
  requestId: string
): { cancelled: true; status: CindyLoginStatusDto } | { cancelled: false; status: CindyLoginStatusDto } | { cancelled: false; notFound: true } {
  const pending = browserLogins.get(requestId);
  if (!pending) return { cancelled: false, notFound: true };
  if (pending.status.status !== "pending") {
    return { cancelled: false, status: pending.status };
  }
  if (pending.committing) {
    // Sign-in credentials have already been committed and post-login sync is
    // finishing; refuse cancel so the caller observes the final outcome.
    return { cancelled: false, status: pending.status };
  }
  pending.abort.abort();
  pending.status = {
    status: "failed",
    providerName: pending.providerName,
    error: "Cindy sign-in was cancelled.",
    cancelled: true
  };
  return { cancelled: true, status: pending.status };
}

export async function completeCindySelectAccount(
  sessionId: string,
  accountId: string
): Promise<CindyLoginStatusDto> {
  pruneStaleSessions();
  const session = intermediateSessions.get(sessionId);
  if (!session || session.kind !== "select_account") {
    return { status: "failed", providerName: "", error: "Account selection session expired. Sign in again." };
  }
  const { authApiBaseUrl } = cindyEndpointsForRealm(session.realm);
  const httpClient = session.deps.httpClient ?? globalHttpClient;
  const raw = await cindyJsonPost(
    `${authApiBaseUrl}/api/auth/select-account`,
    {
      loginTicket: session.loginTicket,
      accountId: accountId.trim(),
      deviceId: session.deviceId
    },
    httpClient
  );
  intermediateSessions.delete(sessionId);
  return acceptLoginOutcome(raw, {
    providerName: session.providerName,
    realm: session.realm,
    deviceId: session.deviceId,
    generation: session.generation,
    deps: session.deps
  });
}

export async function handleCindySsoVerification(
  sessionId: string,
  action: "send" | "verify",
  code?: string
): Promise<{ sent: true } | CindyLoginStatusDto> {
  pruneStaleSessions();
  const session = intermediateSessions.get(sessionId);
  if (!session || session.kind !== "sso_verification") {
    throw new CindyApiError("SESSION_EXPIRED", 400, "Verification session expired. Sign in again.");
  }
  const { authApiBaseUrl } = cindyEndpointsForRealm(session.realm);
  const httpClient = session.deps.httpClient ?? globalHttpClient;
  if (action === "send") {
    await cindyJsonPost(
      `${authApiBaseUrl}/api/auth/sso/verification/request-code`,
      {
        verificationTicket: session.verificationTicket,
        deviceId: session.deviceId
      },
      httpClient
    );
    return { sent: true };
  }
  const raw = await cindyJsonPost(
    `${authApiBaseUrl}/api/auth/sso/verification/verify`,
    {
      verificationTicket: session.verificationTicket,
      code: (code ?? "").trim(),
      deviceId: session.deviceId
    },
    httpClient
  );
  intermediateSessions.delete(sessionId);
  return acceptLoginOutcome(raw, {
    providerName: session.providerName,
    realm: session.realm,
    deviceId: session.deviceId,
    generation: session.generation,
    deps: session.deps
  });
}

export async function signOutCindy(
  providerName: string,
  opts: { httpClient?: HttpClient; authStore?: CindyAuthStoreSource; timeoutMs?: number } = {}
): Promise<{ signedOut: boolean }> {
  invalidateCindyProviderLogins(providerName);
  const source = opts.authStore ?? resolveDataDir();
  const httpClient = opts.httpClient ?? globalHttpClient;
  const existing = getCindyAuthProfile(providerName, source);
  // Delete locally before best-effort remote logout so sign-out always succeeds locally.
  deleteCindyAuthProfile(providerName, source);
  if (existing) {
    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? REMOTE_LOGOUT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const { authApiBaseUrl } = cindyEndpointsForRealm(existing.realm);
      await Promise.race([
        httpClient.fetch(`${authApiBaseUrl}/api/auth/logout`, {
          method: "POST",
          headers: withMandateUserAgent({
            "content-type": "application/json",
            authorization: `Bearer ${existing.accessToken}`
          }),
          body: "{}",
          signal: controller.signal
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            controller.abort(new Error("Cindy remote logout timed out."));
            resolve();
          }, timeoutMs);
        })
      ]);
    } catch {
      // Best-effort remote logout.
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return { signedOut: true };
}
