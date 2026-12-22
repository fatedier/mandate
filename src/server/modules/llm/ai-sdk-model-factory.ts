import { createAnthropic } from "@ai-sdk/anthropic";
import { getModelCapabilities } from "@ai-sdk/anthropic/internal";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { createOpenAI } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, wrapLanguageModel, type EmbeddingModel, type LanguageModel } from "ai";
import { isOpenCodeProviderType } from "../../../shared/settings.js";
import { createProxyFetch, createProxyHttpClient } from "../../platform/http/proxy-fetch.js";
import type { ResolvedBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { createCodexOAuthLanguageModel } from "../codex/codex-oauth-provider.js";
import {
  CINDY_PLACEHOLDER_API_KEY,
  CINDY_PLACEHOLDER_ORIGIN,
  createCindyGatewayFetch
} from "../cindy/cindy-fetch.js";
import {
  createOpenCodeFetch,
  opencodeAnthropicBaseUrl,
  opencodeGoogleBaseUrl,
  opencodeOpenAiBaseUrl
} from "../opencode/opencode-api.js";
import { createOpenCodeChatModel } from "../opencode/opencode-chat-model.js";
import { anthropicApiBase } from "./anthropic-base-url.js";
import { kiloChatMiddleware } from "./kilo-chat-middleware.js";
import { createOpenResponsesModel, isOpenAiModelId } from "./open-responses-model.js";

export type AiProviderType =
  | "anthropic"
  | "openai"
  | "openai-compatible"
  | "kilo"
  | "codex"
  | "google"
  | "";

interface AiLanguageModelConfig {
  provider: AiProviderType;
  /** The configured type when the model runs as another family: a Kilo
   *  model on Messages runs as Anthropic, on Responses as OpenAI-compatible. */
  providerType?: string;
  providerName?: string;
  apiKey?: string;
  baseURL?: string;
  organizationId?: string;
  /** The service tier the requests ask for: Codex's, an OpenAI-style API's
   *  and Gemini's; the Anthropic family has no such field. */
  serviceTier?: string;
  model: string;
  proxy?: ResolvedBunProxyOption;
  fetch?: typeof fetch;
  /** An OpenAI-style model on Chat Completions rather than Responses. */
  openaiModelApi?: "chat";
  /** Build a Responses model with `@ai-sdk/openai` whatever model it is: a
   *  caller that needs that package's own tools (model search's web_search). */
  responsesSdk?: "openai";
}

interface AiEmbeddingModelConfig {
  providerType: string;
  providerName: string;
  apiKey?: string;
  baseURL?: string;
  organizationId?: string;
  model: string;
  proxy?: ResolvedBunProxyOption;
  fetch?: typeof fetch;
}

export function createAiSdkLanguageModel(cfg: AiLanguageModelConfig): LanguageModel | null {
  if (!cfg.model) return null;
  const isCindy = cfg.providerType === "cindy";
  const openCodeKind = isOpenCodeProviderType(cfg.providerType) ? cfg.providerType : null;
  if (cfg.provider !== "codex" && !isCindy && !cfg.apiKey) return null;
  const base = createProxyFetch(cfg.proxy, cfg.fetch);
  const effectiveFetch = isCindy
    ? createCindyGatewayFetch({
        providerName: cfg.providerName || "cindy",
        modelId: cfg.model,
        baseFetch: base,
        googleKeyHeader: cfg.provider === "google"
      })
    : openCodeKind
      ? createOpenCodeFetch({
          baseFetch: base,
          organizationId: cfg.organizationId,
          fallbackSessionId: `mandate-${cfg.providerName || openCodeKind}`
        })
      : base;
  const effectiveApiKey = isCindy ? CINDY_PLACEHOLDER_API_KEY : cfg.apiKey;
  const effectiveBaseURL = isCindy
    ? (cfg.provider === "google" ? `${CINDY_PLACEHOLDER_ORIGIN}/v1beta` : `${CINDY_PLACEHOLDER_ORIGIN}/v1`)
    : openCodeKind
      ? (cfg.provider === "anthropic"
          ? opencodeAnthropicBaseUrl(cfg.baseURL, openCodeKind)
          : cfg.provider === "google"
            ? opencodeGoogleBaseUrl(cfg.baseURL, openCodeKind)
            : opencodeOpenAiBaseUrl(cfg.baseURL, openCodeKind))
      : cfg.baseURL;
  const openAiFetch = withServiceTier(effectiveFetch, cfg.serviceTier);

  switch (cfg.provider) {
    case "anthropic": {
      const sdkModel = anthropicSdkModelId(cfg.model);
      const fetch = sdkModel === cfg.model ? effectiveFetch : withRequestModel(effectiveFetch, sdkModel, cfg.model);
      // Kilo and Cindy take their gateway keys as Bearer tokens rather than x-api-key.
      const model = withUnknownModelOutputCap(createAnthropic(cfg.providerType === "kilo"
        ? { authToken: effectiveApiKey, baseURL: kiloApiBase(effectiveBaseURL), headers: kiloHeaders(cfg.organizationId), fetch }
        : isCindy
          ? { authToken: effectiveApiKey, baseURL: anthropicApiBase(effectiveBaseURL), fetch }
          : { apiKey: effectiveApiKey, baseURL: anthropicApiBase(effectiveBaseURL), fetch })(sdkModel));
      // Outside, the model keeps its configured id.
      return sdkModel === cfg.model ? model : wrapLanguageModel({ model, middleware: { specificationVersion: "v4" }, modelId: cfg.model });
    }
    case "openai-compatible":
      // A model that is not OpenAI's own, on Responses: the package that
      // carries its raw reasoning back (open-responses-model.ts).
      if (cfg.openaiModelApi !== "chat" && cfg.responsesSdk !== "openai" && !isOpenAiModelId(cfg.model)) {
        const kilo = cfg.providerType === "kilo";
        return createOpenResponsesModel({
          model: cfg.model,
          url: `${kilo ? kiloApiBase(effectiveBaseURL) : (effectiveBaseURL ?? "").replace(/\/+$/, "")}/responses`,
          apiKey: effectiveApiKey,
          ...(kilo ? { headers: kiloHeaders(cfg.organizationId) } : {}),
          fetch: openAiFetch
        });
      }
      if (openCodeKind && cfg.openaiModelApi === "chat") {
        return createOpenCodeChatModel({
          model: cfg.model,
          apiKey: effectiveApiKey,
          baseURL: effectiveBaseURL,
          fetch: openAiFetch
        });
      }
      if (cfg.providerType === "kilo") {
        return createOpenAI({
          apiKey: effectiveApiKey,
          baseURL: kiloApiBase(effectiveBaseURL),
          name: cfg.providerName ?? "kilo",
          headers: kiloHeaders(cfg.organizationId),
          fetch: openAiFetch
        })(cfg.model);
      }
    // falls through
    case "openai": {
      const provider = createOpenAI({
        apiKey: effectiveApiKey,
        baseURL: effectiveBaseURL || undefined,
        fetch: openAiFetch
      });
      return cfg.openaiModelApi === "chat" ? provider.chat(cfg.model) : provider(cfg.model);
    }
    case "kilo":
      // A Kilo model on Chat, through OpenRouter's SDK as Kilo's own client
      // builds it: it carries the model's reasoning_details back.
      return wrapLanguageModel({
        model: createOpenRouter({
          apiKey: effectiveApiKey,
          baseURL: kiloApiBase(effectiveBaseURL),
          headers: kiloHeaders(cfg.organizationId),
          fetch: effectiveFetch
        })(cfg.model),
        middleware: kiloChatMiddleware
      });
    case "codex":
      return createCodexOAuthLanguageModel({
        providerName: cfg.providerName || "codex",
        model: cfg.model,
        baseURL: cfg.baseURL || undefined,
        serviceTier: cfg.serviceTier || undefined,
        httpClient: cfg.fetch ? { fetch: base } : createProxyHttpClient(cfg.proxy)
      });
    case "google": {
      // `@ai-sdk/google` treats any model id containing `/` as a complete
      // resource path instead of prefixing `models/`. Cindy namespaced IDs
      // (such as `google/gemini-2.5-pro` or `byok-google/gemini-2.5-pro`)
      // still target `/v1beta/models/<id>:generateContent`, while keeping the
      // configured `modelId` on the outer LanguageModel.
      const sdkModel = (isCindy || openCodeKind !== null) && cfg.model.includes("/") && !cfg.model.startsWith("models/")
        ? `models/${cfg.model}`
        : cfg.model;
      const model = createGoogleGenerativeAI({
        apiKey: effectiveApiKey,
        baseURL: effectiveBaseURL || undefined,
        fetch: effectiveFetch
      })(sdkModel);
      if (cfg.serviceTier) {
        return wrapLanguageModel({
          model,
          middleware: defaultSettingsMiddleware({ settings: { providerOptions: { google: { serviceTier: cfg.serviceTier } } } }),
          ...(sdkModel !== cfg.model ? { modelId: cfg.model } : {})
        });
      }
      return sdkModel === cfg.model
        ? model
        : wrapLanguageModel({ model, middleware: { specificationVersion: "v4" }, modelId: cfg.model });
    }
    default:
      return null;
  }
}

/** What a Messages model the Anthropic SDK does not know may write in all,
 *  thinking included: the SDK would hold its reply to 4,096 tokens. */
const UNKNOWN_MODEL_MAX_OUTPUT_TOKENS = 32_000;

/** Only a non-Claude id falls to the SDK's conservative default: every id
 *  its table places — known, a legacy family held to 4,096, or newer than the
 *  table — carries `claude-`. The SDK adds a thinking budget on top of the
 *  cap, never more than its table's maximum for the id, so that comes off it;
 *  a caller's own cap still wins. */
function withUnknownModelOutputCap(model: ReturnType<ReturnType<typeof createAnthropic>>) {
  if (model.modelId.includes("claude-")) return model;
  const { maxOutputTokens } = getModelCapabilities(model.modelId);
  return wrapLanguageModel({
    model,
    middleware: defaultSettingsMiddleware({
      settings: { maxOutputTokens: UNKNOWN_MODEL_MAX_OUTPUT_TOKENS - maxOutputTokens }
    })
  });
}

/**
 * The name the Anthropic SDK reads a model's limits from (output cap, thinking,
 * effort). It knows Claude versions dashed (`claude-haiku-4-5`); a gateway that
 * writes them with a dot (Kilo, OpenRouter: `anthropic/claude-haiku-4.5`) would
 * be read as an unknown model or an older one. The dashed name when the SDK
 * knows it, else the id as configured.
 */
function anthropicSdkModelId(model: string): string {
  const dashed = model.replace(/(\d)\.(\d)/g, "$1-$2");
  return dashed !== model && getModelCapabilities(dashed).isKnownModel ? dashed : model;
}

/** Whether the Anthropic SDK has this model think adaptively (no thinking
 *  budget added to its output cap), as it reads the id. */
export function anthropicThinkingIsAdaptive(model: string): boolean {
  return getModelCapabilities(anthropicSdkModelId(model)).supportsAdaptiveThinking === true;
}

/** Sends the configured id in the request when the SDK was given another name. */
function withRequestModel(base: typeof fetch | undefined, sdkModel: string, model: string): typeof fetch {
  return withJsonBody(base, (body) => (body.model === sdkModel ? { ...body, model } : null));
}

/** Sends a step's service tier in an OpenAI-style request, as chosen. The
 *  SDK's own option goes out only for the model names it takes to have that
 *  tier, and a gateway's names are its own. */
function withServiceTier(base: typeof fetch | undefined, serviceTier: string | undefined): typeof fetch | undefined {
  return serviceTier ? withJsonBody(base, (body) => ({ ...body, service_tier: serviceTier })) : base;
}

/** A fetch whose JSON object bodies go out as `change` returns them; null,
 *  and any other body, as they are. */
function withJsonBody(
  base: typeof fetch | undefined,
  change: (body: Record<string, unknown>) => Record<string, unknown> | null
): typeof fetch {
  // The global fetch as it is at each call (a test or a wrapper may replace it).
  const send = (input: RequestInfo | URL, init?: RequestInit) => (base ?? globalThis.fetch)(input, init);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body !== "string") return send(input, init);
    let body: unknown;
    try {
      body = JSON.parse(init.body);
    } catch {
      return send(input, init);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return send(input, init);
    const changed = change(body as Record<string, unknown>);
    return changed ? send(input, { ...init, body: JSON.stringify(changed) }) : send(input, init);
  }) as typeof fetch;
}

/** Kilo's gateway with its version segment (Kilo's client calls `/api/gateway/v1`). */
function kiloApiBase(baseURL: string | undefined): string {
  const base = (baseURL ?? "").replace(/\/+$/, "");
  return base.endsWith("/v1") ? base : `${base}/v1`;
}

function kiloHeaders(organizationId: string | undefined) {
  const trimmed = organizationId?.trim();
  return trimmed ? { "X-KiloCode-OrganizationId": trimmed } : undefined;
}

export function createAiSdkEmbeddingModel(cfg: AiEmbeddingModelConfig): EmbeddingModel | null {
  const fetch = createProxyFetch(cfg.proxy, cfg.fetch);
  switch (cfg.providerType) {
    case "openai": {
      const provider = createOpenAI({
        apiKey: cfg.apiKey,
        fetch
      });
      return provider.embedding(cfg.model as never);
    }
    case "custom": {
      const provider = createOpenAI({
        name: cfg.providerName,
        apiKey: cfg.apiKey,
        baseURL: cfg.baseURL || undefined,
        fetch
      });
      return provider.embedding(cfg.model as never);
    }
    case "google": {
      const provider = createGoogleGenerativeAI({
        apiKey: cfg.apiKey,
        fetch
      });
      return provider.embedding(cfg.model as never);
    }
    case "cindy": {
      const cindyFetch = createCindyGatewayFetch({
        providerName: cfg.providerName || "cindy",
        modelId: cfg.model,
        baseFetch: fetch
      });
      const provider = createOpenAI({
        name: cfg.providerName || "cindy",
        apiKey: CINDY_PLACEHOLDER_API_KEY,
        baseURL: `${CINDY_PLACEHOLDER_ORIGIN}/v1`,
        fetch: cindyFetch
      });
      return provider.embedding(cfg.model as never);
    }
    case "opencode-go":
    case "opencode": {
      const opencodeFetch = createOpenCodeFetch({
        baseFetch: fetch,
        organizationId: cfg.organizationId,
        fallbackSessionId: `mandate-embed-${cfg.providerName || cfg.providerType}`
      });
      const provider = createOpenAI({
        name: cfg.providerName || cfg.providerType,
        apiKey: cfg.apiKey,
        baseURL: opencodeOpenAiBaseUrl(cfg.baseURL, cfg.providerType),
        fetch: opencodeFetch
      });
      return provider.embedding(cfg.model as never);
    }
    default:
      return null;
  }
}

export function createDisabledLanguageModel(message: string): LanguageModel {
  const fail = async () => {
    throw new Error(message);
  };
  return {
    specificationVersion: "v4",
    provider: "mandate",
    modelId: "not-configured",
    supportedUrls: {},
    doGenerate: fail,
    doStream: fail
  } as LanguageModel;
}
