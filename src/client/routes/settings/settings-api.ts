import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import type { NotificationChannelPatch, SettingsConfigResponse, SettingsConfigUpdate } from "@shared/settings";
import type { ProbeProviderModelsRequest, ProbeProviderModelsResponseEnvelope } from "@shared/api-contracts";
import type { NotificationTestResponse, TelegramConnectResponse } from "@shared/api/notifications";

// Re-exported so the settings modules keep their single API import.
export { readJson };

type CodexLoginStartResponse = {
  ok: true;
  status: "pending";
  opened: boolean;
  requestId: string;
  url: string;
};

type CodexLoginStatusResponse =
  | { ok: true; status: "pending"; providerName: string; startedAt: string }
  | { ok: true; status: "authenticated"; providerName: string; email: string; accountId: string; models?: string[] }
  | { ok: true; status: "failed"; providerName: string; error: string };

/** Saves a settings patch; the config as saved, or the server's error thrown. */
export async function saveSettingsConfig(patch: SettingsConfigUpdate): Promise<SettingsConfigResponse> {
  const res = await fetch(api.settingsConfig, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch)
  });
  return readJson<SettingsConfigResponse>(res);
}

/** Signs a ChatGPT plan provider in; the models the account lists. */
export async function loginCodex(providerName: string, onBrowserOpened: () => void): Promise<string[]> {
  const res = await fetch(api.codexAuthStart, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ providerName })
  });
  const login = await readJson<CodexLoginStartResponse>(res);
  if (!login.opened && typeof window !== "undefined") {
    window.open(login.url, "_blank", "noopener,noreferrer");
  }
  onBrowserOpened();

  const status = await pollCodexLogin(login.requestId);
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

async function pollCodexLogin(requestId: string): Promise<CodexLoginStatusResponse> {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    await delay(1500);
    const res = await fetch(api.codexAuthStatus(requestId));
    const status = await readJson<CodexLoginStatusResponse>(res);
    if (status.status !== "pending") return status;
  }
  return { ok: true, status: "failed", providerName: "", error: "ChatGPT sign-in timed out." };
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
