import { createHash } from "node:crypto";
import type { LanguageModel } from "ai";
import type { ReasoningEffort } from "../../../shared/settings.js";
import type { LlmApi } from "../../../shared/llm-api.js";
import {
  createAiSdkLanguageModel,
  createDisabledLanguageModel,
  type AiProviderType
} from "../llm/ai-sdk-model-factory.js";

export interface AgentProviderConfig {
  provider: AiProviderType;
  /** The configured type, when it differs from the API family the model
   *  runs as (a custom provider's Messages model runs as Anthropic). */
  providerType?: string;
  providerName?: string;
  apiKey?: string;
  baseURL?: string;
  organizationId?: string;
  /** The tier the model's requests ask for: a Codex provider's, or the
   *  route step's on an API that has the field. */
  serviceTier?: string;
  reasoningEffort: ReasoningEffort;
  supportsReasoning?: boolean;
  /** Chat Completions instead of Responses, for a custom provider's model. */
  openaiModelApi?: "chat";
  /** The API the model speaks (from resolution). */
  api?: LlmApi;
  /** Build a Responses model with `@ai-sdk/openai` whatever model it is. */
  responsesSdk?: "openai";
  /** What the model's requests go through instead of the global fetch. */
  fetch?: typeof fetch;
  model: string;
}

/** The plain config a model is built from: what another thread needs to
 *  build the same model (createAgentProvider). Never a function. */
export type AgentProviderSnapshot = Omit<AgentProviderConfig, "fetch">;

export interface AgentProviderInstance {
  model: LanguageModel;
  /** What this model was built from, when another thread can build it the
   *  same way: absent for a model with this thread's own fetch (Codex's
   *  sign-in) or none configured. */
  construction?: AgentProviderSnapshot;
  meta: {
    provider: string;
    providerType: string;
    providerName: string;
    model: string;
    baseURL: string;
    reasoningEffort: ReasoningEffort;
    supportsReasoning?: boolean;
    api?: LlmApi;
    serviceTier?: string;
  };
}

/**
 * Build a LanguageModel instance from agent config. Returns the configured
 * model and metadata used for logging and provider-specific behavior.
 */
export function createAgentProvider(cfg: AgentProviderConfig): AgentProviderInstance {
  const instance = createAgentProviderFor(cfg);
  const withApi = cfg.api ? { ...instance, meta: { ...instance.meta, api: cfg.api } } : instance;
  const construction = snapshotOf(cfg);
  return construction ? { ...withApi, construction } : withApi;
}

function snapshotOf(cfg: AgentProviderConfig): AgentProviderSnapshot | undefined {
  if (cfg.fetch || cfg.provider === "codex" || !cfg.provider || !cfg.model) return undefined;
  const { fetch: _fetch, ...snapshot } = cfg;
  return Object.freeze(snapshot);
}

/** A snapshot's identity: the same for the same content, whatever its key order. */
export function snapshotKey(snapshot: AgentProviderSnapshot): string {
  const sorted = Object.fromEntries(Object.entries(snapshot).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b)));
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

function createAgentProviderFor(cfg: AgentProviderConfig): AgentProviderInstance {
  if (!cfg.provider || !cfg.model) {
    return {
      model: createDisabledModel("Agent model is not configured."),
      meta: {
        provider: cfg.provider || "not-configured",
        providerType: cfg.providerType || cfg.provider || "not-configured",
        providerName: cfg.providerName || "",
        model: cfg.model || "",
        baseURL: cfg.baseURL || "",
        reasoningEffort: cfg.reasoningEffort,
        supportsReasoning: cfg.supportsReasoning
      }
    };
  }
  switch (cfg.provider) {
    case "anthropic": {
      return {
        model:
          createAiSdkLanguageModel({
            provider: "anthropic",
            providerType: cfg.providerType,
            providerName: cfg.providerName,
            model: cfg.model,
            apiKey: cfg.apiKey,
            baseURL: cfg.baseURL,
            organizationId: cfg.organizationId,
            ...(cfg.fetch ? { fetch: cfg.fetch } : {})
          }) ?? createDisabledModel("Anthropic agent provider is missing model or API key."),
        meta: {
          provider: "anthropic",
          providerType: cfg.providerType || cfg.provider || "not-configured",
        providerName: cfg.providerName || "",
          model: cfg.model,
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning
        }
      };
    }
    case "openai": {
      return {
        model:
          createAiSdkLanguageModel({
            provider: "openai",
            model: cfg.model,
            apiKey: cfg.apiKey,
            baseURL: cfg.baseURL,
            serviceTier: cfg.serviceTier
          }) ?? createDisabledModel("OpenAI agent provider is missing model or API key."),
        meta: {
          provider: "openai",
          providerType: cfg.providerType || cfg.provider || "not-configured",
        providerName: cfg.providerName || "",
          model: cfg.model,
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning,
          ...(cfg.serviceTier ? { serviceTier: cfg.serviceTier } : {})
        }
      };
    }
    case "openai-compatible": {
      return {
        model:
          createAiSdkLanguageModel({
            provider: "openai-compatible",
            providerType: cfg.providerType,
            providerName: cfg.providerName,
            model: cfg.model,
            apiKey: cfg.apiKey,
            baseURL: cfg.baseURL,
            organizationId: cfg.organizationId,
            serviceTier: cfg.serviceTier,
            openaiModelApi: cfg.openaiModelApi,
            ...(cfg.responsesSdk ? { responsesSdk: cfg.responsesSdk } : {})
          }) ??
          createDisabledModel("OpenAI-compatible agent provider is missing model or API key."),
        meta: {
          provider: "openai-compatible",
          providerType: cfg.providerType || cfg.provider || "not-configured",
        providerName: cfg.providerName || "",
          model: cfg.model,
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning,
          ...(cfg.serviceTier ? { serviceTier: cfg.serviceTier } : {})
        }
      };
    }
    case "kilo": {
      return {
        model:
          createAiSdkLanguageModel({
            provider: "kilo",
            model: cfg.model,
            apiKey: cfg.apiKey,
            baseURL: cfg.baseURL,
            organizationId: cfg.organizationId
          }) ?? createDisabledModel("Kilo Gateway agent provider is missing model or API key."),
        meta: {
          provider: "kilo",
          providerType: cfg.providerType || cfg.provider || "not-configured",
        providerName: cfg.providerName || "",
          model: cfg.model,
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning
        }
      };
    }
    case "codex": {
      const providerName = cfg.providerName || "codex";
      return {
        model:
          createAiSdkLanguageModel({
            provider: "codex",
            providerName,
            model: cfg.model,
            baseURL: cfg.baseURL,
            serviceTier: cfg.serviceTier
          }) ?? createDisabledModel("Codex agent provider is missing model."),
        meta: {
          provider: "codex",
          providerType: cfg.providerType || cfg.provider,
          providerName,
          model: cfg.model,
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning,
          ...(cfg.serviceTier ? { serviceTier: cfg.serviceTier } : {})
        }
      };
    }
    case "google": {
      return {
        model:
          createAiSdkLanguageModel({
            provider: "google",
            model: cfg.model,
            apiKey: cfg.apiKey,
            baseURL: cfg.baseURL,
            serviceTier: cfg.serviceTier
          }) ?? createDisabledModel("Google agent provider is missing model or API key."),
        meta: {
          provider: "google",
          providerType: cfg.providerType || cfg.provider || "not-configured",
        providerName: cfg.providerName || "",
          model: cfg.model,
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning,
          ...(cfg.serviceTier ? { serviceTier: cfg.serviceTier } : {})
        }
      };
    }
    default:
      return {
        model: createDisabledModel(
          cfg.providerType === "acp"
            ? "ACP providers run through the ACP turn runner and cannot be called as a direct LLM route."
            : `Unknown agent provider: ${cfg.provider}`
        ),
        meta: {
          provider: cfg.provider || "unknown",
          providerType: cfg.providerType || cfg.provider || "not-configured",
          providerName: cfg.providerName || "",
          model: cfg.model || "",
          baseURL: cfg.baseURL || "",
          reasoningEffort: cfg.reasoningEffort,
          supportsReasoning: cfg.supportsReasoning
        }
      };
  }
}

function createDisabledModel(message: string): LanguageModel {
  return createDisabledLanguageModel(message);
}
