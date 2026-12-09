import type { HttpClient } from "../../platform/http/http-client.js";
import { CHATGPT_PLAN_RESOURCE } from "./codex-auth-store.js";

/** The listing's answer: the models in the order the account lists them,
 *  or why it could not be read. */
export type ChatGptPlanModelListing =
  | { ok: true; slugs: string[] }
  | { ok: false; httpStatus?: number; message: string; body?: string };

/** The signed-in account's own models. The plan route lists them as
 *  `models[]`; only those meant for display (`visibility: "list"`) are
 *  offered, in the order given. */
export async function listChatGptPlanModels(
  accessToken: string,
  httpClient: HttpClient,
  baseURL: string = CHATGPT_PLAN_RESOURCE
): Promise<ChatGptPlanModelListing> {
  const res = await httpClient.fetch(`${baseURL.replace(/\/+$/, "")}/models`, {
    method: "GET",
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return { ok: false, httpStatus: res.status, message: `${res.status}${res.statusText ? ` ${res.statusText}` : ""}`, body };
  }
  const payload: unknown = await res.json().catch(() => null);
  const listed = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(listed)) return { ok: false, message: "The provider's model list could not be read." };
  const slugs = listed.flatMap((raw) => {
    const entry = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const slug = typeof entry.slug === "string" ? entry.slug.trim() : "";
    return slug && entry.visibility === "list" ? [slug] : [];
  });
  return { ok: true, slugs: Array.from(new Set(slugs)) };
}
