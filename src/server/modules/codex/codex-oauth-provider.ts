import { createOpenAI } from "@ai-sdk/openai";
import { wrapLanguageModel } from "ai";
import { CHATGPT_PLAN_RESOURCE, resolveCodexAccess, type CodexAuthProfile, type CodexAuthStoreSource } from "./codex-auth-store.js";
import { codexResponsesStream } from "./codex-responses-stream.js";
import { withMandateUserAgent } from "../../platform/http/user-agent.js";
import {
  globalHttpClient,
  type HttpClient
} from "../../platform/http/http-client.js";
import { renderPromptFile } from "../../platform/prompts/prompt-template.js";
import { formatErrorMessage } from "../../platform/errors.js";
import { isRecord } from "../../../shared/guards.js";
import codexDefaultInstructionsPath from "./prompts/codex-default-instructions.md" with { type: "file" };

const DUMMY_API_KEY = "mandate-codex-oauth";
const PROMPT_CACHE_KEY_MAX_CHARS = 64;
const SESSION_AFFINITY_HEADERS = ["session-id", "session_id", "thread-id", "x-client-request-id"] as const;

interface CodexOAuthProviderConfig {
  providerName: string;
  model: string;
  baseURL?: string;
  serviceTier?: string;
  httpClient?: HttpClient;
  authStore?: CodexAuthStoreSource;
}

export class CodexHttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly statusCode: number;
  readonly statusText: string;
  readonly detail?: string;
  readonly requestId?: string;
  /** The request parameter the error names (`error.param`), if any. */
  readonly param?: string;

  constructor(input: {
    status: number;
    statusText: string;
    detail?: string;
    requestId?: string | null;
    param?: string | null;
  }) {
    const statusText = input.statusText.trim();
    const title = `ChatGPT plan API HTTP ${input.status} ${statusText}`.trim();
    const requestId = input.requestId?.trim();
    const detail = input.detail?.trim();
    super([
      title,
      detail,
      requestId ? `request_id=${requestId}` : ""
    ].filter(Boolean).join(": "));
    this.name = "CodexHttpError";
    if (input.param) this.param = input.param;
    this.code = `codex_http_${input.status}`;
    this.status = input.status;
    this.statusCode = input.status;
    this.statusText = statusText;
    if (detail) this.detail = detail;
    if (requestId) this.requestId = requestId;
  }
}

export class CodexTransportError extends Error {
  constructor(cause: unknown) {
    super(`Codex request failed: ${formatErrorMessage(cause, "transport error")}`, { cause });
    this.name = "CodexTransportError";
  }
}

export function createCodexOAuthLanguageModel(cfg: CodexOAuthProviderConfig) {
  const httpClient = cfg.httpClient ?? globalHttpClient;
  const provider = createOpenAI({
    name: "codex",
    apiKey: DUMMY_API_KEY,
    baseURL: stripTrailingSlash(cfg.baseURL || CHATGPT_PLAN_RESOURCE),
    // Cast: Bun's fetch type carries a `preconnect` member a plain function
    // does not; the SDK only ever calls it.
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.throwIfAborted();
      const profile = await waitForCodexAccess(
        resolveCodexAccess(cfg.providerName, cfg.authStore, { httpClient }), init?.signal
      );
      // This fetch belongs exclusively to the Codex provider, including custom
      // proxy base URLs. Protocol adaptation must not depend on the hostname.
      const requestInit = normalizeCodexResponsesRequest(init, cfg.serviceTier);
      const send = async (credential: CodexAuthProfile) => {
        init?.signal?.throwIfAborted();
        const headers = withMandateUserAgent(requestInit?.headers);
        headers.set("authorization", `Bearer ${credential.access}`);
        try {
          return await httpClient.fetch(input, { ...requestInit, headers });
        } catch (error) {
          throw codexTransportErrorFromCause(error);
        }
      };
      let response = await send(profile);
      if (response.status === 401) {
        await response.body?.cancel();
        init?.signal?.throwIfAborted();
        const refreshed = await waitForCodexAccess(resolveCodexAccess(cfg.providerName, cfg.authStore, {
          httpClient,
          rejectedAccessToken: profile.access
        }), init?.signal);
        if (refreshed.subject !== profile.subject) {
          throw new Error("ChatGPT account changed during request recovery. Retry the request.");
        }
        response = await send(refreshed);
      }
      if (!response.ok) {
        throw await codexHttpErrorFromResponse(response);
      }
      return response;
    }) as unknown as typeof fetch
  });
  return wrapLanguageModel({
    model: provider.responses(cfg.model),
    middleware: {
      transformParams: async ({ params }) => ({
        ...params,
        providerOptions: {
          ...params.providerOptions,
          openai: { ...params.providerOptions?.openai, store: false }
        }
      }),
      wrapStream: async ({ model, params }) => {
        const result = await model.doStream({ ...params, includeRawChunks: true });
        return {
          ...result,
          stream: codexResponsesStream(result.stream, params.abortSignal, params.includeRawChunks)
        };
      }
    }
  });
}

function waitForCodexAccess(access: Promise<CodexAuthProfile>, signal?: AbortSignal | null) {
  if (!signal) return access;
  // Cancel this caller's wait, not the refresh owned by the shared auth store.
  return new Promise<CodexAuthProfile>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    access.then(profile => {
      signal.removeEventListener("abort", onAbort);
      resolve(profile);
    }, error => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

export function codexTransportErrorFromCause(cause: unknown): CodexTransportError {
  return new CodexTransportError(cause);
}

/** Request-body fields the ChatGPT plan route rejects (its preview limits:
 *  https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations). */
const UNSUPPORTED_FIELDS = [
  "background", "conversation", "max_output_tokens", "max_tool_calls", "metadata", "moderation", "multi_agent",
  "prompt", "prompt_cache_retention", "safety_identifier", "temperature", "top_logprobs", "top_p", "truncation",
  "user", "previous_response_id"
] as const;

/** The route takes function tools only inside a namespace; every one of
 *  Mandate's goes in this one, and each call the history replays names it. */
export const CODEX_TOOL_NAMESPACE = { name: "mandate", description: "Tools for this conversation." } as const;

export function normalizeCodexResponsesRequest(
  init: RequestInit | undefined,
  serviceTier?: string
): RequestInit | undefined {
  const body = init?.body;
  if (typeof body !== "string") return init;

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return init;
  }

  if (!isRecord(payload) || !Array.isArray(payload.input)) {
    return init;
  }

  const instructions: string[] = [];
  const nextInput: unknown[] = [];
  for (const item of payload.input) {
    if (isSystemInputItem(item)) {
      const text = textFromInputContent(item.content);
      if (text) instructions.push(text);
    } else {
      // Stored item IDs are not usable references with store:false. Keep
      // function call IDs, content, encrypted reasoning and message phase.
      if (isRecord(item) && (item.type === "reasoning" || item.type === "function_call"
        || item.role === "assistant")) delete item.id;
      if (isRecord(item) && item.type === "function_call" && typeof item.namespace !== "string") {
        item.namespace = CODEX_TOOL_NAMESPACE.name;
      }
      nextInput.push(item);
    }
  }

  const currentInstructions = typeof payload.instructions === "string" ? payload.instructions.trim() : "";
  payload.instructions = [currentInstructions, ...instructions].filter(Boolean).join("\n\n")
    || renderPromptFile(codexDefaultInstructionsPath);
  payload.input = nextInput;
  payload.store = false;
  payload.stream = true;
  for (const field of UNSUPPORTED_FIELDS) delete payload[field];
  if (Array.isArray(payload.tools)) payload.tools = namespacedTools(payload.tools);
  payload.include = [...new Set([
    ...(Array.isArray(payload.include) ? payload.include : []),
    "reasoning.encrypted_content"
  ])];
  const normalizedServiceTier = normalizeCodexServiceTier(serviceTier);
  if (normalizedServiceTier) {
    payload.service_tier = normalizedServiceTier;
  } else if (typeof payload.service_tier === "string") {
    const existingServiceTier = normalizeCodexServiceTier(payload.service_tier);
    if (existingServiceTier) {
      payload.service_tier = existingServiceTier;
    } else {
      delete payload.service_tier;
    }
  }

  const cacheKey = clampPromptCacheKey(payload.prompt_cache_key);
  let headers = init?.headers;
  if (cacheKey) {
    payload.prompt_cache_key = cacheKey;
    const headerValue = toSessionHeaderValue(cacheKey);
    const nextHeaders = new Headers(init?.headers);
    for (const name of SESSION_AFFINITY_HEADERS) {
      if (!nextHeaders.has(name)) nextHeaders.set(name, headerValue);
    }
    headers = nextHeaders;
  } else {
    delete payload.prompt_cache_key;
  }

  return {
    ...init,
    ...(headers !== undefined ? { headers } : {}),
    body: JSON.stringify(payload)
  };
}

function clampPromptCacheKey(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  const codePoints = Array.from(trimmed);
  return (codePoints.length > PROMPT_CACHE_KEY_MAX_CHARS
    ? codePoints.slice(0, PROMPT_CACHE_KEY_MAX_CHARS).join("")
    : trimmed).trim();
}

function toSessionHeaderValue(cacheKey: string): string {
  if (/^[\x20-\x7e]+$/.test(cacheKey)) return cacheKey;
  return encodeURIComponent(cacheKey).slice(0, PROMPT_CACHE_KEY_MAX_CHARS);
}

/** Top-level function tools gathered into Mandate's namespace; any other tool stays as it is. */
function namespacedTools(tools: unknown[]): unknown[] {
  const functions = tools.filter((tool) => isRecord(tool) && tool.type === "function");
  if (functions.length === 0) return tools;
  return [
    { type: "namespace", ...CODEX_TOOL_NAMESPACE, tools: functions },
    ...tools.filter((tool) => !(isRecord(tool) && tool.type === "function"))
  ];
}

function isSystemInputItem(item: unknown) {
  return isRecord(item) && (item.role === "system" || item.role === "developer");
}

function textFromInputContent(content: unknown) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!isRecord(part)) return "";
      const item = part;
      return typeof item.text === "string" ? item.text.trim() : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

export async function codexHttpErrorFromResponse(response: Response) {
  const body = await response.clone().text().catch(() => "");
  const requestId = response.headers.get("x-oai-request-id");
  const detail = detailFromErrorBody(body);
  return new CodexHttpError({
    status: response.status,
    statusText: response.statusText,
    detail,
    requestId,
    param: paramFromErrorBody(body)
  });
}

function paramFromErrorBody(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    const param = isRecord(parsed) && isRecord(parsed.error) ? parsed.error.param : null;
    return typeof param === "string" ? param : null;
  } catch {
    return null;
  }
}

function detailFromErrorBody(body: string) {
  if (!body.trim()) return "";
  try {
    const parsed = JSON.parse(body);
    if (!isRecord(parsed)) return body.slice(0, 500);
    const error = isRecord(parsed.error) ? parsed.error : null;
    if (typeof parsed.detail === "string") return parsed.detail;
    // The plan route's codes (subscription_sharing_*) decide the recovery,
    // so they stay in the words the retry policy reads.
    if (typeof error?.message === "string") return typeof error.code === "string" && error.code ? `${error.code}: ${error.message}` : error.message;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    return body.slice(0, 500);
  }
  return body.slice(0, 500);
}

function stripTrailingSlash(value: string) {
  return value.replace(/\/+$/, "");
}

function normalizeCodexServiceTier(value: unknown) {
  if (typeof value !== "string") return "";
  const tier = value.trim().toLowerCase();
  if (!tier) return "";
  if (tier === "fast") return "priority";
  if (tier === "priority" || tier === "flex" || tier === "ultrafast") return tier;
  return "";
}
