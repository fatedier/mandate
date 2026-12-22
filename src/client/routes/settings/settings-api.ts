import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import type {
  CindyAuthRealm,
  DecisionScreenTask,
  NotificationChannelPatch,
  SettingsConfigResponse,
  SettingsConfigUpdate
} from "@shared/settings";
import type {
  CindyAuthProvidersDto,
  CindyBalanceDto,
  CindyLoginStatusDto,
  CindySsoDiscoveryDto,
  CreateProviderRequest,
  DecisionScreenCalibrationMap,
  DecisionScreenSecondLookAvailability,
  DeleteProviderResponseEnvelope,
  ProbeProviderModelsRequest,
  ProbeProviderModelsResponseEnvelope,
  ProviderMutationResponseEnvelope,
  ReorderProvidersRequest,
  ReorderProvidersResponseEnvelope,
  UpdateProviderRequest
} from "@shared/api-contracts";
import type { NotificationTestResponse, TelegramConnectResponse } from "@shared/api/notifications";

// Re-exported so the settings modules keep their single API import.
export { readJson };

export type CodexLoginStartResponse = {
  ok: true;
  status: "pending";
  opened: boolean;
  requestId: string;
  url: string;
};

export type CodexLoginStatusResponse =
  | { ok: true; status: "pending"; providerName: string; startedAt: string }
  | { ok: true; status: "authenticated"; providerName: string; email: string; accountId: string; models?: string[] }
  | { ok: true; status: "failed"; providerName: string; error: string; cancelled?: boolean };

export type CodexLoginCancelResponse = {
  ok: true;
  cancelled: boolean;
  notFound?: boolean;
  status?:
    | { status: "pending"; providerName: string; startedAt: string }
    | { status: "authenticated"; providerName: string; email: string; accountId: string; models?: string[] }
    | { status: "failed"; providerName: string; error: string; cancelled?: boolean };
};

/** Thrown when deleting a provider fails with HTTP 409 because routes or
 *  features still reference it. */
export class ProviderInUseApiError extends Error {
  constructor(message: string, readonly references: string[]) {
    super(message);
    this.name = "ProviderInUseApiError";
  }
}

/** Saves a settings patch; the config as saved, or the server's error thrown. */
export async function saveSettingsConfig(patch: SettingsConfigUpdate): Promise<SettingsConfigResponse> {
  const res = await fetch(api.settingsConfig, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch)
  });
  return readJson<SettingsConfigResponse>(res);
}

/** Saves the providers' display order: every provider id, in order. */
export async function reorderProviders(
  body: ReorderProvidersRequest
): Promise<Extract<ReorderProvidersResponseEnvelope, { ok: true }>> {
  const res = await fetch(api.settingsProviderOrder, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return readJson<Extract<ReorderProvidersResponseEnvelope, { ok: true }>>(res);
}

/** Creates a new provider; the server assigns an immutable `prv_` id. */
export function createProvider(
  body: CreateProviderRequest
): Promise<Extract<ProviderMutationResponseEnvelope, { ok: true }>> {
  return postJson(api.settingsProviders, body);
}

/** Updates an existing provider by immutable id. Sending only `{ name }` takes
 *  the server's rename-only fast path without restarting ACP or cache state. */
export async function updateProvider(
  providerId: string,
  body: UpdateProviderRequest
): Promise<Extract<ProviderMutationResponseEnvelope, { ok: true }>> {
  const res = await fetch(api.settingsProvider(providerId), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return readJson<Extract<ProviderMutationResponseEnvelope, { ok: true }>>(res);
}

/** Deletes a provider by immutable id. Throws ProviderInUseApiError with
 *  structured `references` when the server rejects deletion with 409. */
export async function deleteProvider(
  providerId: string
): Promise<Extract<DeleteProviderResponseEnvelope, { ok: true }>> {
  const res = await fetch(api.settingsProvider(providerId), { method: "DELETE" });
  let payload: unknown;
  try {
    payload = await res.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(res.ok ? "Invalid JSON response" : `HTTP ${res.status}`);
  }
  const envelope = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  if (!res.ok || envelope?.ok === false) {
    const message = typeof envelope?.error === "string" && envelope.error.trim()
      ? envelope.error
      : res.ok ? "Request failed" : `HTTP ${res.status}`;
    const references = Array.isArray(envelope?.references)
      ? envelope.references.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    if (references.length > 0) {
      throw new ProviderInUseApiError(message, references);
    }
    throw new Error(message);
  }
  if (!envelope) throw new Error("Invalid API response");
  return envelope as Extract<DeleteProviderResponseEnvelope, { ok: true }>;
}

/** Starts a ChatGPT OAuth sign-in attempt and returns its requestId + auth URL. */
export async function startCodexLoginSession(
  providerName: string,
  options?: { openBrowser?: boolean; proxy?: string }
): Promise<CodexLoginStartResponse> {
  const res = await fetch(api.codexAuthStart, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      providerName,
      ...(options?.openBrowser === false ? { openBrowser: false } : {}),
      ...(options?.proxy !== undefined ? { proxy: options.proxy } : {})
    })
  });
  return readJson<CodexLoginStartResponse>(res);
}

/** Completes a pending ChatGPT OAuth attempt from a user-pasted callback URL. */
export async function completeCodexLogin(requestId: string, callbackUrl: string): Promise<CodexLoginStatusResponse> {
  const res = await fetch(api.codexAuthComplete, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId, callbackUrl })
  });
  return readJson<CodexLoginStatusResponse>(res);
}

/** Cancels a pending ChatGPT OAuth attempt and releases its loopback listener. */
export async function cancelCodexLogin(requestId: string): Promise<CodexLoginCancelResponse> {
  const res = await fetch(api.codexAuthCancel, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ requestId })
  });
  return readJson<CodexLoginCancelResponse>(res);
}

/** Signs a ChatGPT plan provider in; the models the account lists. */
export async function loginCodex(providerName: string, onBrowserOpened: () => void): Promise<string[]> {
  const login = await startCodexLoginSession(providerName);
  if (!login.opened && typeof window !== "undefined") {
    window.open(login.url, "_blank", "noopener,noreferrer");
  }
  onBrowserOpened();

  const status = await pollCodexLogin(login.requestId);
  if (!status) throw new Error("ChatGPT sign-in was cancelled.");
  if (status.status === "failed") {
    throw new Error(status.error || "ChatGPT sign-in failed.");
  }
  return status.status === "authenticated" ? (status.models ?? []) : [];
}

/** Signs a ChatGPT plan provider out: OpenAI ends the sign-in, then Mandate
 *  forgets its tokens. */
export async function logoutCodex(providerName: string): Promise<void> {
  const res = await fetch(api.codexAuthLogout, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerName })
  });
  await readJson<{ ok: true }>(res);
}

/** Polls a pending ChatGPT sign-in until it settles or the signal aborts (null). */
export async function pollCodexLogin(requestId: string, signal?: AbortSignal): Promise<CodexLoginStatusResponse | null> {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    if (signal?.aborted) return null;
    await delay(1500, signal);
    if (signal?.aborted) return null;
    try {
      const res = await fetch(api.codexAuthStatus(requestId), signal ? { signal } : undefined);
      if (signal?.aborted) return null;
      const status = await readJson<CodexLoginStatusResponse>(res);
      if (status.status !== "pending") return status;
    } catch (err) {
      if (signal?.aborted) return null;
      throw err;
    }
  }
  return { ok: true, status: "failed", providerName: "", error: "ChatGPT sign-in timed out." };
}

function delay(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return readJson<T>(res);
}

/** Fetches a provider's live model catalog before saving settings. */
export function probeProviderModels(
  body: ProbeProviderModelsRequest
): Promise<Extract<ProbeProviderModelsResponseEnvelope, { ok: true }>> {
  return postJson(api.settingsProviderProbeModels, body);
}

export type CindyBrowserStartResponse = {
  ok: true;
  status: "pending";
  opened: boolean;
  requestId: string;
  url: string;
  realm: CindyAuthRealm;
};

export type CindyBrowserStatusResponse = { ok: true } & CindyLoginStatusDto;

export type CindyLoginStepResponse = { ok: true } & CindyLoginStatusDto;

/** Queries available Cindy sign-in methods for a region. */
export async function fetchCindyAuthProviders(
  realm: CindyAuthRealm,
  providerName?: string
): Promise<CindyAuthProvidersDto> {
  const res = await fetch(api.cindyAuthProviders(realm, providerName));
  const payload = await readJson<{ ok: true; providers: CindyAuthProvidersDto }>(res);
  return payload.providers;
}

/** Requests a phone SMS verification code for Cindy CN login. */
export async function sendCindyPhoneCode(body: {
  providerName: string;
  realm?: CindyAuthRealm;
  phone: string;
  proxy?: string;
}): Promise<void> {
  await postJson<{ ok: true; sent: true }>(api.cindyAuthPhoneSend, body);
}

/** Verifies a phone SMS code and returns the resulting Cindy login step. */
export function verifyCindyPhoneCode(body: {
  providerName: string;
  realm?: CindyAuthRealm;
  phone: string;
  code: string;
  proxy?: string;
}): Promise<CindyLoginStepResponse> {
  return postJson<CindyLoginStepResponse>(api.cindyAuthPhoneVerify, body);
}

/** Discovers Enterprise SSO connections for an organization slug, domain, or email. */
export async function discoverCindySso(body: {
  providerName?: string;
  org: string;
  proxy?: string;
}): Promise<CindySsoDiscoveryDto> {
  const payload = await postJson<{ ok: true; discovery: CindySsoDiscoveryDto }>(api.cindyAuthSsoDiscover, body);
  return payload.discovery;
}

/** Starts a browser-based Cindy OAuth (social or Enterprise SSO) login flow. */
export function startCindyBrowserLogin(body: {
  providerName: string;
  realm: CindyAuthRealm;
  kind: "social" | "sso";
  providerOrConnectionId: string;
  openBrowser?: boolean;
  proxy?: string;
}): Promise<CindyBrowserStartResponse> {
  return postJson<CindyBrowserStartResponse>(api.cindyAuthBrowserStart, body);
}

/** Reads the current status of a pending Cindy browser sign-in request. */
export async function getCindyBrowserLoginStatus(
  requestId: string,
  signal?: AbortSignal
): Promise<CindyBrowserStatusResponse> {
  const res = await fetch(api.cindyAuthBrowserStatus(requestId), signal ? { signal } : undefined);
  return readJson<CindyBrowserStatusResponse>(res);
}

/** Cancels a pending Cindy browser sign-in request. */
export function cancelCindyBrowserLogin(
  requestId: string
): Promise<{ ok: true; cancelled: boolean; notFound?: boolean; status?: CindyLoginStatusDto }> {
  return postJson<{ ok: true; cancelled: boolean; notFound?: boolean; status?: CindyLoginStatusDto }>(
    api.cindyAuthBrowserCancel,
    { requestId }
  );
}

/** Completes account selection when a Cindy login spans multiple personal/org memberships. */
export function selectCindyAccount(body: {
  sessionId: string;
  accountId: string;
}): Promise<CindyLoginStepResponse> {
  return postJson<CindyLoginStepResponse>(api.cindyAuthSelectAccount, body);
}

/** Sends or verifies the secondary SSO verification code. */
export function verifyCindySso(body: {
  sessionId: string;
  action: "send";
}): Promise<{ ok: true; sent: true }>;
export function verifyCindySso(body: {
  sessionId: string;
  action: "verify";
  code: string;
}): Promise<CindyLoginStepResponse>;
export function verifyCindySso(body: {
  sessionId: string;
  action: "send" | "verify";
  code?: string;
}): Promise<{ ok: true; sent: true } | CindyLoginStepResponse> {
  return postJson<{ ok: true; sent: true } | CindyLoginStepResponse>(api.cindyAuthSsoVerify, body);
}

/** Signs a Cindy provider out and clears its stored credentials. */
export async function logoutCindy(providerName: string): Promise<void> {
  await postJson<{ ok: true }>(api.cindyAuthLogout, { providerName });
}

/** Fetches the live personal credit balance or organization quota for a signed-in Cindy provider. */
export async function fetchCindyBalance(providerName: string): Promise<CindyBalanceDto> {
  const res = await fetch(api.cindyBalance(providerName));
  const payload = await readJson<{ ok: true; balance: CindyBalanceDto }>(res);
  return payload.balance;
}

/** Sends the test notice to a saved channel, or to one as the dialog has it;
 *  a channel's refusal is thrown as its message. */
export function testNotificationChannel(body: { channelId: string } | { channel: NotificationChannelPatch }): Promise<Extract<NotificationTestResponse, { ok: true }>> {
  return postJson(api.notificationsTest, body);
}

/** Finds the chat the user opened with their bot; a blank token is the saved
 *  channel's. Telegram's refusal is thrown as its message. */
export function connectTelegramBot(body: { channelId?: string; botToken: string }): Promise<Extract<TelegramConnectResponse, { ok: true }>> {
  return postJson(api.notificationsTelegramConnect, body);
}

export interface DecisionCalibrationStateResponse {
  models: DecisionScreenCalibrationMap;
  secondLook: DecisionScreenSecondLookAvailability;
}

/** Reads per-model adaptive screen threshold calibration state for Decision models. */
export async function fetchDecisionCalibration(): Promise<DecisionCalibrationStateResponse> {
  const res = await fetch(api.settingsDecisionCalibration);
  const payload = await readJson<{ ok: true; models: DecisionScreenCalibrationMap; secondLook: DecisionScreenSecondLookAvailability }>(res);
  return { models: payload.models, secondLook: payload.secondLook };
}

/** Clears learned observations and returns a decision model to cold-start warmup. */
export async function resetDecisionCalibration(
  modelId: string,
  task?: DecisionScreenTask
): Promise<DecisionCalibrationStateResponse> {
  const payload = await postJson<{ ok: true; models: DecisionScreenCalibrationMap; secondLook: DecisionScreenSecondLookAvailability }>(
    api.settingsDecisionCalibrationReset,
    { modelId, ...(task ? { task } : {}) }
  );
  return { models: payload.models, secondLook: payload.secondLook };
}
