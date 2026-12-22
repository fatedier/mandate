import {
  DEFAULT_MODEL_INPUTS,
  PROVIDER_BASE_URL_DEFAULTS,
  SETTINGS_NUMBER_LIMITS,
  isLikelyEmbeddingModelId,
  type ModelInputType
} from "../../../shared/settings.js";
import type { AcpQuotaBucketDto, ProviderModelCatalogItem } from "../../../shared/api-contracts.js";
import { isRecord } from "../../../shared/guards.js";
import { errorText } from "../../../shared/error-text.js";
import { opencodeWireApiOfEntry, type OpenCodeWireApi } from "../../config/opencode-model-apis.js";
import { globalHttpClient, type HttpClient } from "../../platform/http/http-client.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import { redactSecrets } from "../../platform/text/text.js";
import type { AcpQuotaSnapshot } from "../acp/acp-quota.js";

const QUOTA_TIMEOUT_MS = 10_000;

export type OpenCodeProviderKind = "opencode-go" | "opencode";

/** Strips trailing slashes and accidental protocol/version suffixes so users
 *  can configure `https://opencode.ai/inference/go` (or `/v1`, `/openai/v1`,
 *  etc.) and all OpenCode endpoints resolve consistently. */
export function opencodeRootBaseUrl(
  baseURL: string | undefined,
  providerType: OpenCodeProviderKind = "opencode"
): string {
  const raw = (baseURL?.trim() || PROVIDER_BASE_URL_DEFAULTS[providerType].baseURL).replace(/\/+$/, "");
  return raw
    .replace(/\/(?:openai\/v1|anthropic\/v1|google\/v1beta|v1)(?:\/models)?$/i, "")
    .replace(/\/+$/, "");
}

export function opencodeModelsUrl(baseURL: string | undefined, providerType: OpenCodeProviderKind): string {
  return `${opencodeRootBaseUrl(baseURL, providerType)}/v1/models`;
}

export function opencodeUsageUrl(baseURL: string | undefined): string {
  return `${opencodeRootBaseUrl(baseURL, "opencode-go")}/v1/usage`;
}

export function opencodeOpenAiBaseUrl(baseURL: string | undefined, providerType: OpenCodeProviderKind): string {
  return `${opencodeRootBaseUrl(baseURL, providerType)}/openai/v1`;
}

export function opencodeAnthropicBaseUrl(baseURL: string | undefined, providerType: OpenCodeProviderKind): string {
  return `${opencodeRootBaseUrl(baseURL, providerType)}/anthropic/v1`;
}

export function opencodeGoogleBaseUrl(baseURL: string | undefined, providerType: OpenCodeProviderKind): string {
  return `${opencodeRootBaseUrl(baseURL, providerType)}/google/v1beta`;
}

export function opencodeHeaders(organizationId: string | undefined): Record<string, string> | undefined {
  const trimmed = organizationId?.trim();
  return trimmed ? { "X-Opencode-Org-Id": trimmed } : undefined;
}

/**
 * Wraps fetch for OpenCode inference calls:
 * - Always sends Mandate's User-Agent.
 * - Sends `X-Opencode-Org-Id` when configured.
 * - Guarantees `x-opencode-session` is present: preserves any per-thread
 *   session header set by callers (`wake-llm-attempts.ts`), and falls back to
 *   a stable non-empty session ID so background calls (compaction, dream,
 *   embeddings, fast tasks) never fail with OpenCode's `MissingSessionID`.
 */
export function createOpenCodeFetch(cfg: {
  baseFetch?: typeof fetch;
  organizationId?: string;
  fallbackSessionId?: string;
}): typeof fetch {
  const orgId = cfg.organizationId?.trim() || "";
  const fallbackSession = cfg.fallbackSessionId?.trim() || "mandate-opencode";
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const send = cfg.baseFetch ?? globalThis.fetch;
    const isRequest = input instanceof Request;
    const baseHeaders = init?.headers ?? (isRequest ? input.headers : undefined);
    const headers = withMandateUserAgent(baseHeaders);
    if (orgId && !headers.has("x-opencode-org-id")) {
      headers.set("X-Opencode-Org-Id", orgId);
    }
    if (!headers.get("x-opencode-session")?.trim()) {
      headers.set("x-opencode-session", fallbackSession);
    }
    if (isRequest && !init) {
      return send(new Request(input, { headers }));
    }
    return send(input, { ...init, headers });
  }) as typeof fetch;
}

/** Maps OpenCode's MIME-typed `modalities.input` entries (e.g. `image/jpeg`,
 *  `audio/mpeg`, `video/mp4`, `application/pdf`) onto Mandate's input types. */
export function normalizeOpenCodeInputModalities(raw: unknown): ModelInputType[] | null {
  if (!Array.isArray(raw)) return null;
  const inputs = new Set<ModelInputType>(["text"]);
  let sawAny = false;
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim().toLowerCase();
    if (!value) continue;
    sawAny = true;
    if (value === "text" || value.startsWith("text/")) {
      inputs.add("text");
    } else if (value === "image" || value.startsWith("image/")) {
      inputs.add("image");
    } else if (value === "audio" || value.startsWith("audio/")) {
      inputs.add("audio");
    } else if (value === "video" || value.startsWith("video/")) {
      inputs.add("video");
    } else if (value === "document" || value === "pdf" || value === "application/pdf") {
      inputs.add("document");
    }
  }
  return sawAny ? [...inputs] : null;
}

function parseOpenCodeContextWindow(entry: Record<string, unknown>): number | undefined {
  const limits = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens;
  const limit = isRecord(entry.limit) ? entry.limit : null;
  const candidates = [limit?.context, limit?.input, entry.context_length, entry.context_window];
  for (const value of candidates) {
    if (typeof value === "number" && Number.isInteger(value) && value >= limits.min && value <= limits.max) {
      return value;
    }
  }
  return undefined;
}

export interface ParsedOpenCodeCatalog {
  items: ProviderModelCatalogItem[];
  /** Per-model wire APIs when the catalog included OpenCode API metadata;
   *  null on wholly metadata-degraded listings so callers keep previously discovered tags. */
  apis: Map<string, OpenCodeWireApi> | null;
  /** Listed chat model IDs that arrived without OpenCode type/API metadata. */
  degradedIds: Set<string>;
}

/** Parses OpenCode's `/v1/models` response into Mandate catalog items plus
 *  each chat model's wire API (`chat`, `responses`, `messages`, `gemini`).
 *  Filters out explicitly unsupported model families (`decision`/SystemOne,
 *  `image`, `video`, `realtime`, `transcription`, `speech`), while still
 *  admitting ordinary OpenAI-shaped entries when models.dev metadata is
 *  temporarily omitted by OpenCode. */
export function parseOpenCodeModelsCatalog(
  payload: unknown,
  allowEmbedding: boolean
): ParsedOpenCodeCatalog | null {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return null;

  const items: ProviderModelCatalogItem[] = [];
  const apis = new Map<string, OpenCodeWireApi>();
  const degradedIds = new Set<string>();
  const seen = new Set<string>();

  for (const raw of data) {
    if (!isRecord(raw)) continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (!id || seen.has(id)) continue;

    const modelType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
    const recommendedApi = typeof raw.recommended_api === "string" ? raw.recommended_api.trim().toLowerCase() : "";
    const hasApiObject = isRecord(raw.api) && Object.keys(raw.api).length > 0;
    const metadataDegraded = !modelType && !recommendedApi && !hasApiObject;

    if (
      modelType === "embedding"
      || recommendedApi === "embeddings"
      || (metadataDegraded && isLikelyEmbeddingModelId(id))
    ) {
      if (!allowEmbedding) continue;
      seen.add(id);
      items.push({
        id,
        input: ["text"],
        supportsReasoning: false,
        kind: "embedding",
        declared: { image: false, reasoning: false }
      });
      continue;
    }

    const wireApi = opencodeWireApiOfEntry(raw);
    if (!wireApi && !metadataDegraded) continue;

    seen.add(id);
    if (wireApi) apis.set(id, wireApi);
    else if (metadataDegraded) degradedIds.add(id);

    const modalities = isRecord(raw.modalities) ? raw.modalities : null;
    const parsedInputs = normalizeOpenCodeInputModalities(modalities?.input);
    const input = parsedInputs ?? [...DEFAULT_MODEL_INPUTS];

    const capabilities = isRecord(raw.capabilities) ? raw.capabilities : null;
    const reasoningCap = isRecord(capabilities?.reasoning) ? capabilities.reasoning : null;
    const reasoningSupported = typeof reasoningCap?.supported === "boolean"
      ? reasoningCap.supported
      : undefined;

    const declared: { image?: boolean; reasoning?: boolean } = {};
    if (parsedInputs) declared.image = parsedInputs.includes("image");
    if (reasoningSupported !== undefined) declared.reasoning = reasoningSupported;

    const contextWindowTokens = parseOpenCodeContextWindow(raw);
    items.push({
      id,
      input,
      ...(reasoningSupported === false ? { supportsReasoning: false } : {}),
      ...(Object.keys(declared).length > 0 ? { declared } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
    });
  }

  return { items, apis: apis.size > 0 ? apis : null, degradedIds };
}

function clampUsedPercent(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function normalizeResetIso(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function usageBucket(
  raw: unknown,
  spec: { id: string; name: string; window: string }
): AcpQuotaBucketDto | null {
  if (!isRecord(raw)) return null;
  const usedPercent = clampUsedPercent(raw.percent);
  if (usedPercent === null) return null;
  const remaining = Math.max(0, Math.min(100, 100 - usedPercent));
  return {
    id: spec.id,
    name: spec.name,
    window: spec.window,
    remainingFraction: Math.round((remaining / 100) * 10_000) / 10_000,
    remainingPercent: Math.round(remaining),
    resetAt: normalizeResetIso(raw.resetsAt)
  };
}

/** Parses `GET <baseURL>/v1/usage` into Mandate's unified quota snapshot shape. */
export function parseOpenCodeGoUsagePayload(payload: unknown): AcpQuotaSnapshot {
  if (!isRecord(payload) || !isRecord(payload.usage)) {
    throw new Error("OpenCode Go usage response was malformed.");
  }
  const usage = payload.usage;
  const buckets = [
    usageBucket(usage.rolling, { id: "opencode-go-rolling", name: "5-hour rolling", window: "5h" }),
    usageBucket(usage.weekly, { id: "opencode-go-weekly", name: "Weekly", window: "weekly" }),
    usageBucket(usage.monthly, { id: "opencode-go-monthly", name: "Monthly limit", window: "monthly" })
  ].filter((bucket): bucket is AcpQuotaBucketDto => bucket !== null);

  if (buckets.length === 0) {
    throw new Error("OpenCode Go usage response contained no quota windows.");
  }
  return {
    groupName: "OpenCode Go",
    buckets
  };
}

function scrubKey(text: string, apiKey: string): string {
  let out = redactSecrets(text);
  const trimmed = apiKey.trim();
  if (trimmed.length >= 4 && out.includes(trimmed)) {
    out = out.split(trimmed).join("[REDACTED]");
  }
  return out;
}

/** Fetches live rolling / weekly / monthly subscription quota for an `opencode-go` provider. */
export async function fetchOpenCodeGoQuota(cfg: {
  baseURL?: string;
  apiKey: string;
  organizationId?: string;
  httpClient?: HttpClient;
}): Promise<AcpQuotaSnapshot> {
  const apiKey = cfg.apiKey.trim();
  if (!apiKey) throw new Error("OpenCode Go API key is not configured.");
  const client = cfg.httpClient ?? globalHttpClient;
  const url = opencodeUsageUrl(cfg.baseURL);
  const headers = withMandateUserAgent({
    authorization: `Bearer ${apiKey}`,
    accept: "application/json",
    ...(opencodeHeaders(cfg.organizationId) ?? {})
  });

  let res: Response;
  try {
    res = await client.fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS)
    });
  } catch (err) {
    throw new Error(scrubKey(errorText(err, "Failed to reach OpenCode Go usage endpoint."), apiKey));
  }

  if (!res.ok) {
    const rawBody = await res.text().catch(() => "");
    let detail = rawBody.trimStart().startsWith("<") ? "" : rawBody;
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      const nested = isRecord(parsed.error) ? parsed.error : null;
      const msg = [nested?.message, parsed.error, parsed.message].find(
        (value): value is string => typeof value === "string" && value.trim().length > 0
      );
      if (msg) detail = msg;
    } catch {
      // keep plain text
    }
    const status = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}`;
    throw new Error(scrubKey(detail.trim() ? `${status}: ${detail.trim()}` : status, apiKey));
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch {
    throw new Error("OpenCode Go usage response could not be parsed.");
  }
  return parseOpenCodeGoUsagePayload(payload);
}
