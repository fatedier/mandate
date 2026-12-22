import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import {
  APICallError,
  type JSONObject,
  type LanguageModelV4,
  type LanguageModelV4CallOptions,
  type LanguageModelV4Content,
  type LanguageModelV4FinishReason,
  type LanguageModelV4Prompt,
  type LanguageModelV4StreamPart,
  type LanguageModelV4Usage,
  type SharedV4Warning
} from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import { EventSourceParserStream } from "eventsource-parser/stream";
import { isRecord } from "../../../shared/guards.js";
import { streamErrorMetadata } from "../llm/open-responses-model.js";

/** Provider identifier for OpenCode Chat Completions models wrapped with
 *  `reasoning_content` extraction and replay. Ends with `.chat` so Responses-only
 *  options (`store`, `promptCacheKey`, `reasoningSummary`) stay disabled. */
export const OPENCODE_CHAT_PROVIDER = "opencode.chat";

interface AssistantReasoningReplay {
  text?: string;
  details?: unknown[];
}

interface ChatCallContext {
  reasonings: readonly (AssistantReasoningReplay | undefined)[];
  interceptStream?: {
    url: string;
    requestBody?: unknown;
    response?: Response;
  };
}

/** Per-call context carrying ordered assistant reasoning texts for outgoing
 *  replay and an optional SSE response slot so `doStream` streams reasoning
 *  chunks live without waiting on `@ai-sdk/openai`'s non-reasoning output gate. */
const chatCallStorage = new AsyncLocalStorage<ChatCallContext>();

export function isOpenCodeChatModel(model: LanguageModel): boolean {
  return typeof model !== "string" && model.provider === OPENCODE_CHAT_PROVIDER;
}

function extractAssistantReasonings(prompt: LanguageModelV4Prompt): Array<AssistantReasoningReplay | undefined> {
  const out: Array<AssistantReasoningReplay | undefined> = [];
  for (const message of prompt) {
    if (message.role !== "assistant") continue;
    const chunks: string[] = [];
    const details: unknown[] = [];
    for (const part of message.content) {
      if (part.type !== "reasoning") continue;
      if (typeof part.text === "string" && part.text.length > 0) {
        chunks.push(part.text);
      }
      const opencodeMeta = isRecord(part.providerOptions) && isRecord(part.providerOptions.opencode)
        ? part.providerOptions.opencode
        : null;
      if (opencodeMeta && Array.isArray(opencodeMeta.reasoning_details) && opencodeMeta.reasoning_details.length > 0) {
        details.push(...opencodeMeta.reasoning_details);
      }
    }
    if (chunks.length > 0 || details.length > 0) {
      out.push({
        ...(chunks.length > 0 ? { text: chunks.join("") } : {}),
        ...(details.length > 0 ? { details } : {})
      });
    } else {
      out.push(undefined);
    }
  }
  return out;
}

interface ExtractedChoiceReasoning {
  text: string | null;
  details: Record<string, unknown>[] | null;
}

function mergeReasoningDetail(
  accumulated: Record<string, unknown>[],
  incoming: Record<string, unknown>
): void {
  const last = accumulated.at(-1);
  if (
    last
    && last.type === incoming.type
    && last.index === incoming.index
    && (incoming.type === "reasoning.text" || incoming.type === "reasoning.summary")
  ) {
    if (incoming.type === "reasoning.text" && typeof incoming.text === "string") {
      last.text = `${typeof last.text === "string" ? last.text : ""}${incoming.text}`;
    } else if (incoming.type === "reasoning.summary" && typeof incoming.summary === "string") {
      last.summary = `${typeof last.summary === "string" ? last.summary : ""}${incoming.summary}`;
    }
    if (typeof incoming.signature === "string" && incoming.signature) last.signature = incoming.signature;
    if (typeof incoming.format === "string" && incoming.format) last.format = incoming.format;
    return;
  }
  accumulated.push({ ...incoming });
}

function extractChoiceReasoning(raw: unknown, field: "message" | "delta"): ExtractedChoiceReasoning {
  if (!isRecord(raw) || !Array.isArray(raw.choices)) return { text: null, details: null };
  const first = raw.choices[0];
  if (!isRecord(first)) return { text: null, details: null };
  const container = first[field];
  if (!isRecord(container)) return { text: null, details: null };

  let details: Record<string, unknown>[] | null = null;
  const detailTexts: string[] = [];
  if (Array.isArray(container.reasoning_details) && container.reasoning_details.length > 0) {
    const valid = container.reasoning_details.filter((item): item is Record<string, unknown> => isRecord(item));
    if (valid.length > 0) {
      details = valid;
      for (const item of valid) {
        if (item.type === "reasoning.text" && typeof item.text === "string" && item.text.length > 0) {
          detailTexts.push(item.text);
        } else if (item.type === "reasoning.summary" && typeof item.summary === "string" && item.summary.length > 0) {
          detailTexts.push(item.summary);
        }
      }
    }
  }

  const direct = typeof container.reasoning_content === "string" && container.reasoning_content.length > 0
    ? container.reasoning_content
    : typeof container.reasoning === "string" && container.reasoning.length > 0
      ? container.reasoning
      : "";
  const text = direct || (detailTexts.length > 0 ? detailTexts.join("") : "");
  return { text: text.length > 0 ? text : null, details };
}

function mapFinishReason(raw: unknown): LanguageModelV4FinishReason {
  const value = typeof raw === "string" ? raw : undefined;
  switch (value) {
    case "stop":
      return { unified: "stop", raw: value };
    case "length":
      return { unified: "length", raw: value };
    case "tool_calls":
    case "function_call":
      return { unified: "tool-calls", raw: value };
    case "content_filter":
      return { unified: "content-filter", raw: value };
    default:
      return { unified: value ? "other" : "stop", raw: value };
  }
}

function convertChatUsage(usage: Record<string, unknown> | null | undefined): LanguageModelV4Usage {
  if (!usage) {
    return {
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined }
    };
  }
  const promptTokens = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
  const completionTokens = typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined;
  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : null;
  const completionDetails = isRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : null;
  const cacheRead = typeof promptDetails?.cached_tokens === "number" ? promptDetails.cached_tokens : 0;
  const reasoningTokens = typeof completionDetails?.reasoning_tokens === "number" ? completionDetails.reasoning_tokens : undefined;
  return {
    inputTokens: {
      total: promptTokens,
      noCache: promptTokens !== undefined ? Math.max(0, promptTokens - cacheRead) : undefined,
      cacheRead,
      cacheWrite: undefined
    },
    outputTokens: {
      total: completionTokens,
      text: completionTokens !== undefined
        ? (reasoningTokens !== undefined ? Math.max(0, completionTokens - reasoningTokens) : completionTokens)
        : undefined,
      reasoning: reasoningTokens
    },
    raw: usage as JSONObject
  };
}

function makeStreamApiCallError(
  frame: Record<string, unknown>,
  rawData: string,
  url: string,
  requestBody: unknown,
  responseHeaders: Record<string, string>
): APICallError {
  const errObj = isRecord(frame.error) ? frame.error : frame;
  const message = typeof errObj.message === "string" && errObj.message.trim()
    ? errObj.message.trim()
    : "OpenCode stream error";
  const { statusCode, isRetryable } = streamErrorMetadata({
    code: errObj.code,
    type: errObj.type
  });
  return new APICallError({
    message,
    url,
    requestBodyValues: requestBody,
    statusCode,
    responseHeaders,
    responseBody: rawData,
    isRetryable,
    data: frame
  });
}

function headersRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function withOpenCodeChatFetch(baseFetch?: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const send = baseFetch ?? globalThis.fetch;
    const ctx = chatCallStorage.getStore();
    let effectiveInit = init;
    let parsedBody: unknown;

    if (typeof init?.body === "string") {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = undefined;
      }
      if (ctx?.reasonings.some(Boolean) && isRecord(parsedBody) && Array.isArray(parsedBody.messages)) {
        let assistantIndex = 0;
        let changed = false;
        const messages = parsedBody.messages.map((raw) => {
          if (!isRecord(raw) || raw.role !== "assistant") return raw;
          const reasoning = ctx.reasonings[assistantIndex++];
          if (!reasoning) return raw;
          if (reasoning.details && reasoning.details.length > 0 && raw.reasoning_details === undefined) {
            changed = true;
            return { ...raw, reasoning_details: reasoning.details };
          }
          if (reasoning.text && raw.reasoning_content === undefined) {
            changed = true;
            return { ...raw, reasoning_content: reasoning.text };
          }
          return raw;
        });
        if (changed) {
          parsedBody = { ...parsedBody, messages };
          effectiveInit = { ...init, body: JSON.stringify(parsedBody) };
        }
      }
    }

    const res = await send(input, effectiveInit);
    if (
      ctx?.interceptStream
      && res.ok
      && res.body
      && (res.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
    ) {
      ctx.interceptStream.url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      ctx.interceptStream.requestBody = parsedBody;
      ctx.interceptStream.response = res;
      // Hand `@ai-sdk/openai` an immediately-complete SSE sentinel so its
      // `throwIfOpenAIStreamErrorBeforeOutput` gate does not buffer reasoning
      // chunks while we stream the real response body directly below.
      return new Response("data: [DONE]\n\n", {
        status: res.status,
        statusText: res.statusText,
        headers: new Headers(res.headers)
      });
    }
    return res;
  }) as typeof fetch;
}

async function readWarningsAndClose(stream: ReadableStream<LanguageModelV4StreamPart>): Promise<SharedV4Warning[]> {
  const reader = stream.getReader();
  try {
    const first = await reader.read();
    if (!first.done && first.value.type === "stream-start") {
      return first.value.warnings;
    }
    return [];
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

function createChatEventStream(opts: {
  body: ReadableStream<Uint8Array>;
  warnings: SharedV4Warning[];
  includeRawChunks: boolean;
  url: string;
  requestBody: unknown;
  responseHeaders: Record<string, string>;
}): ReadableStream<LanguageModelV4StreamPart> {
  let metadataEmitted = false;
  let reasoningOpen = false;
  let reasoningSeq = 0;
  let reasoningId = "reasoning-0";
  let accumulatedReasoningDetails: Record<string, unknown>[] = [];
  let textOpen = false;
  let sawFinishReason = false;
  let sawError = false;
  let finishReason: LanguageModelV4FinishReason = { unified: "interrupted", raw: undefined };
  let lastUsage: Record<string, unknown> | null = null;
  const toolCalls = new Map<number, PendingToolCall>();
  const toolCallIndexById = new Map<string, number>();
  let lastToolCallIndex: number | null = null;

  const closeReasoning = (controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) => {
    if (!reasoningOpen) return;
    const providerMetadata = accumulatedReasoningDetails.length > 0
      ? { opencode: { reasoning_details: accumulatedReasoningDetails as unknown as JSONObject[] } }
      : undefined;
    controller.enqueue({
      type: "reasoning-end",
      id: reasoningId,
      ...(providerMetadata ? { providerMetadata } : {})
    });
    accumulatedReasoningDetails = [];
    reasoningOpen = false;
  };
  const closeText = (controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) => {
    if (!textOpen) return;
    controller.enqueue({ type: "text-end", id: "0" });
    textOpen = false;
  };

  return (opts.body as ReadableStream<BufferSource>)
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new EventSourceParserStream())
    .pipeThrough(
      new TransformStream<{ event?: string; id?: string; data: string }, LanguageModelV4StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: opts.warnings });
        },
        transform(event, controller) {
          const data = event.data;
          if (!data || data === "[DONE]") return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch (error) {
            sawError = true;
            finishReason = { unified: "error", raw: undefined };
            controller.enqueue({ type: "error", error });
            return;
          }
          if (opts.includeRawChunks) {
            controller.enqueue({ type: "raw", rawValue: parsed });
          }
          if (!isRecord(parsed)) return;
          if (parsed.error != null) {
            sawError = true;
            finishReason = { unified: "error", raw: undefined };
            controller.enqueue({
              type: "error",
              error: makeStreamApiCallError(parsed, data, opts.url, opts.requestBody, opts.responseHeaders)
            });
            return;
          }

          if (!metadataEmitted) {
            const id = typeof parsed.id === "string" && parsed.id ? parsed.id : undefined;
            const modelId = typeof parsed.model === "string" && parsed.model ? parsed.model : undefined;
            const timestamp = typeof parsed.created === "number" ? new Date(parsed.created * 1000) : undefined;
            if (id || modelId || timestamp) {
              metadataEmitted = true;
              controller.enqueue({
                type: "response-metadata",
                ...(id ? { id } : {}),
                ...(modelId ? { modelId } : {}),
                ...(timestamp ? { timestamp } : {})
              });
            }
          }

          if (isRecord(parsed.usage)) {
            lastUsage = parsed.usage;
          }

          const choice = Array.isArray(parsed.choices) && isRecord(parsed.choices[0])
            ? (parsed.choices[0] as Record<string, unknown>)
            : null;
          if (choice?.finish_reason != null) {
            sawFinishReason = true;
            finishReason = mapFinishReason(choice.finish_reason);
          }
          const delta = choice && isRecord(choice.delta) ? choice.delta : null;
          if (!delta) return;

          const reasoning = extractChoiceReasoning(parsed, "delta");
          if (reasoning.text || reasoning.details) {
            closeText(controller);
            if (reasoning.details) {
              for (const item of reasoning.details) {
                mergeReasoningDetail(accumulatedReasoningDetails, item);
              }
            }
            if (!reasoningOpen) {
              reasoningId = `reasoning-${reasoningSeq++}`;
              controller.enqueue({ type: "reasoning-start", id: reasoningId });
              reasoningOpen = true;
            }
            if (reasoning.text) {
              controller.enqueue({ type: "reasoning-delta", id: reasoningId, delta: reasoning.text });
            }
          }

          if (typeof delta.content === "string" && delta.content.length > 0) {
            closeReasoning(controller);
            if (!textOpen) {
              controller.enqueue({ type: "text-start", id: "0" });
              textOpen = true;
            }
            controller.enqueue({ type: "text-delta", id: "0", delta: delta.content });
          }

          if (Array.isArray(delta.tool_calls)) {
            closeReasoning(controller);
            closeText(controller);
            for (const rawTc of delta.tool_calls) {
              if (!isRecord(rawTc)) continue;
              const fn = isRecord(rawTc.function) ? rawTc.function : null;
              const rawId = typeof rawTc.id === "string" ? rawTc.id : "";
              const rawName = typeof fn?.name === "string" ? fn.name : "";
              let index: number;
              if (typeof rawTc.index === "number") {
                index = rawTc.index;
              } else if (rawId && toolCallIndexById.has(rawId)) {
                index = toolCallIndexById.get(rawId)!;
              } else if (!rawId && !rawName && lastToolCallIndex !== null) {
                index = lastToolCallIndex;
              } else {
                index = toolCalls.size;
              }
              let entry = toolCalls.get(index);
              if (!entry) {
                const id = rawId || `call_${randomUUID()}`;
                entry = { id, name: rawName, arguments: "" };
                toolCalls.set(index, entry);
                if (rawId) toolCallIndexById.set(rawId, index);
                controller.enqueue({ type: "tool-input-start", id: entry.id, toolName: entry.name });
              } else {
                if (rawId && !toolCallIndexById.has(rawId)) toolCallIndexById.set(rawId, index);
                if (!entry.name && rawName) entry.name = rawName;
              }
              lastToolCallIndex = index;
              if (typeof fn?.arguments === "string" && fn.arguments.length > 0) {
                entry.arguments += fn.arguments;
                controller.enqueue({ type: "tool-input-delta", id: entry.id, delta: fn.arguments });
              }
            }
          }

          if (Array.isArray(delta.annotations)) {
            for (const rawAnn of delta.annotations) {
              if (!isRecord(rawAnn) || !isRecord(rawAnn.url_citation)) continue;
              const citation = rawAnn.url_citation;
              if (typeof citation.url !== "string" || !citation.url) continue;
              controller.enqueue({
                type: "source",
                sourceType: "url",
                id: randomUUID(),
                url: citation.url,
                ...(typeof citation.title === "string" ? { title: citation.title } : {})
              });
            }
          }
        },
        flush(controller) {
          closeReasoning(controller);
          closeText(controller);
          if (!sawFinishReason && !sawError) {
            finishReason = { unified: "error", raw: undefined };
            controller.enqueue({
              type: "error",
              error: new APICallError({
                message: "OpenCode chat stream ended before finish_reason.",
                url: opts.url,
                requestBodyValues: opts.requestBody,
                statusCode: 502,
                responseHeaders: opts.responseHeaders,
                isRetryable: true
              })
            });
          } else if (sawFinishReason) {
            for (const [, entry] of [...toolCalls.entries()].sort(([a], [b]) => a - b)) {
              controller.enqueue({ type: "tool-input-end", id: entry.id });
              controller.enqueue({
                type: "tool-call",
                toolCallId: entry.id,
                toolName: entry.name,
                input: entry.arguments || "{}"
              });
            }
          }
          controller.enqueue({
            type: "finish",
            finishReason,
            usage: convertChatUsage(lastUsage)
          });
        }
      })
    );
}

/**
 * Builds an OpenCode Chat Completions model backed by `@ai-sdk/openai`'s chat
 * request builder while preserving OpenCode's `reasoning_content` field in both
 * directions and streaming reasoning chunks immediately without blocking on
 * `@ai-sdk/openai`'s non-reasoning output gate:
 * - Incoming non-streaming (`choices[0].message.reasoning_content`) and live
 *   streaming (`choices[0].delta.reasoning_content`) chunks become standard
 *   AI SDK `reasoning` content/stream parts as soon as they arrive.
 * - Outgoing assistant `reasoning` parts are replayed onto the corresponding
 *   assistant messages as `reasoning_content`, keeping thinking-mode multi-step
 *   tool continuations (DeepSeek, GLM, Kimi, etc.) intact.
 */
export function createOpenCodeChatModel(cfg: {
  model: string;
  apiKey?: string;
  baseURL?: string;
  fetch?: typeof fetch;
}): LanguageModel {
  const inner = createOpenAI({
    apiKey: cfg.apiKey,
    baseURL: cfg.baseURL || undefined,
    fetch: withOpenCodeChatFetch(cfg.fetch)
  }).chat(cfg.model) as unknown as LanguageModelV4;

  const wrapped: LanguageModelV4 = {
    specificationVersion: inner.specificationVersion,
    provider: OPENCODE_CHAT_PROVIDER,
    modelId: inner.modelId,
    supportedUrls: inner.supportedUrls,
    async doGenerate(options: LanguageModelV4CallOptions) {
      const ctx: ChatCallContext = { reasonings: extractAssistantReasonings(options.prompt) };
      const result = await chatCallStorage.run(ctx, () => inner.doGenerate(options));
      const reasoning = extractChoiceReasoning(result.response?.body, "message");
      if ((reasoning.text || reasoning.details) && !result.content.some((part) => part.type === "reasoning")) {
        const providerMetadata = reasoning.details
          ? { opencode: { reasoning_details: reasoning.details as unknown as JSONObject[] } }
          : undefined;
        const content: LanguageModelV4Content[] = [
          {
            type: "reasoning",
            text: reasoning.text ?? "",
            ...(providerMetadata ? { providerMetadata } : {})
          },
          ...result.content
        ];
        return { ...result, content };
      }
      return result;
    },
    async doStream(options: LanguageModelV4CallOptions) {
      const ctx: ChatCallContext = {
        reasonings: extractAssistantReasonings(options.prompt),
        interceptStream: { url: "" }
      };
      const innerResult = await chatCallStorage.run(ctx, () => inner.doStream(options));
      const liveResponse = ctx.interceptStream?.response;
      if (!liveResponse?.body) {
        return innerResult;
      }
      const warnings = await readWarningsAndClose(innerResult.stream);
      const responseHeaders = headersRecord(liveResponse.headers);
      const stream = createChatEventStream({
        body: liveResponse.body,
        warnings,
        includeRawChunks: options.includeRawChunks === true,
        url: ctx.interceptStream?.url ?? "",
        requestBody: ctx.interceptStream?.requestBody ?? innerResult.request?.body,
        responseHeaders
      });
      return {
        stream,
        request: innerResult.request,
        response: { headers: responseHeaders }
      };
    }
  };

  return wrapped;
}
