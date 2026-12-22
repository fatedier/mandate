import {
  DEFAULT_CHAT_MAX_TABLE_BYTES,
  DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
  DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  DEFAULT_OPENAI_VOICE_MODEL,
  DEFAULT_OPENAI_VOICE_PRESET,
  DEFAULT_QWEN_VOICE_MODEL,
  DEFAULT_QWEN_VOICE_PRESET
} from "../../shared/settings.js";
import { DEFAULT_RUNTIME_CONFIG } from "./runtime-config.js";
import type { Config, ResolvedProviderConfig } from "./types.js";

export function emptyResolvedProvider(): ResolvedProviderConfig {
  return {
    providerName: "",
    provider: "",
    providerType: "",
    model: "",
    modelRef: "",
    reasoningEffort: "provider-default",
    supportsReasoning: undefined,
    baseURL: "",
    organizationId: "",
    apiKey: "",
    serviceTier: ""
  };
}

export const DEFAULT_CONFIG: Config = {
  port: 4173,
  // Listen address. Default 127.0.0.1 keeps Mandate localhost-only since it
  // holds LLM API keys + agent control. Override to 0.0.0.0 (or a specific
  // LAN IP) via --host or `host` here when explicit LAN access is wanted.
  host: "127.0.0.1",
  // Mandate has no login, and a browser lets any page send a write or open a
  // WebSocket to an address it can reach, this one included. The server
  // therefore refuses those from a page it did not serve. Off only for a setup
  // the check gets wrong (a proxy that rewrites the Host header, say).
  checkOrigin: true,
  pollIntervalMs: 5000,
  captureLines: 120,
  runtime: DEFAULT_RUNTIME_CONFIG,
  schedules: {
    enabled: true
  },
  skills: {
    extraDirs: []
  },
  models: {
    default: {
      model: "",
      reasoningEffort: "provider-default",
      modelFallbacks: []
    },
    providers: {},
    prices: { autoUpdate: true }
  },
  agent: {
    preferences: "",
    managerModel: { model: "", reasoningEffort: "provider-default" },
    managerModelFallbacks: [],
    managerFallbacks: [],
    workerModel: { model: "", reasoningEffort: "provider-default" },
    workerModelFallbacks: [],
    workerFallbacks: [],
    personalModel: { model: "", reasoningEffort: "provider-default" },
    personalModelFallbacks: [],
    personalFallbacks: [],
    voiceAssistantModel: { model: "", reasoningEffort: "provider-default" },
    voiceAssistantModelFallbacks: [],
    voiceAssistantFallbacks: [],
    voiceAssistantRouteSet: false,
    dreamModel: { model: "", reasoningEffort: "provider-default" },
    dreamModelFallbacks: [],
    dreamFallbacks: [],
    fastModel: { model: "", reasoningEffort: "provider-default" },
    fastModelFallbacks: [],
    fastFallbacks: [],
    fastRouteSet: false,
    decisionModel: { model: "", reasoningEffort: "provider-default" },
    judgementLlmModel: { model: "", reasoningEffort: "provider-default" },
    judgementLlmModelFallbacks: [],
    judgementLlmFallbacks: [],
    judgementLlmFollowFast: false,
    toolReviewEnabled: false,
    toolReviewRules: "",
    manager: emptyResolvedProvider(),
    worker: emptyResolvedProvider(),
    personal: emptyResolvedProvider(),
    voiceAssistant: emptyResolvedProvider(),
    dream: emptyResolvedProvider(),
    fast: emptyResolvedProvider(),
    decision: emptyResolvedProvider(),
    judgementLlm: emptyResolvedProvider(),
    compressionThresholdTokens: DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
    idleCompactionEnabled: true,
    idleCompactionMinTokens: DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
    /** The personal agent's name; "" until the user names it (the guide shows). */
    personalAgentName: ""
  },
  memory: {
    embedding: {
      model: ""
    },
    dream: {
      enabled: true
    }
  },
  webSearch: {
    use: "off",
    kinds: {}
  },
  notifications: {
    linkBase: "",
    desktopApp: false,
    telegramApiBase: "https://api.telegram.org",
    channels: []
  },
  retention: {
    chatRetentionDays: 90,
    chatMaxTableBytes: DEFAULT_CHAT_MAX_TABLE_BYTES,
    chatToolResultHeadChars: 2000
  },
  voice: {
    provider: "openai",
    providerName: "",
    providerType: "openai",
    endpoint: "openai",
    region: "cn-beijing",
    workspaceId: "",
    apiKey: "",
    model: DEFAULT_OPENAI_VOICE_MODEL,
    voice: DEFAULT_OPENAI_VOICE_PRESET,
    language: "auto",
    maxSessionMs: 25 * 60 * 1000,
    /** Override the Live API WebSocket base URL. Defaults to OpenAI's
     *  `wss://api.openai.com/v1/live/sessions`. Set to your Azure Foundry
     *  endpoint (`wss://<resource>.openai.azure.com/openai/v1/live/sessions`)
     *  to use Azure OpenAI; the provider detects Azure by host or deployment
     *  and switches to api-key auth automatically. */
    baseURL: "",
    /** Azure OpenAI only: deployment name. Falls back to `model` when blank. */
    deployment: "",
    /** Independent proxy override for live voice WebSocket calls: "" (system
     *  default), "direct", or an http(s)/socks5(h) proxy URL. */
    proxy: "",
    /** Delegation mode for live voice: "client" runs Mandate's Voice assistant
     *  route locally; "responses" delegates server-side via Responses API. */
    delegationMode: "client",
    /** Responses model ID used when `delegationMode` is `"responses"`. */
    delegationModel: "",
    /** Optional reasoning effort forwarded to Responses delegation (OpenAI/Azure). */
    delegationReasoningEffort: "provider-default",
    /** Attach server-side built-in `web_search` in Responses delegation. */
    delegationWebSearch: false,
    profiles: {
      openai: {
        endpoint: "openai",
        apiKey: "",
        model: DEFAULT_OPENAI_VOICE_MODEL,
        voice: DEFAULT_OPENAI_VOICE_PRESET,
        baseURL: "",
        deployment: "",
        proxy: "",
        delegationMode: "client",
        delegationModel: "",
        delegationReasoningEffort: "provider-default",
        delegationWebSearch: false
      },
      qwen: {
        region: "cn-beijing",
        workspaceId: "",
        baseURL: "",
        apiKey: "",
        model: DEFAULT_QWEN_VOICE_MODEL,
        voice: DEFAULT_QWEN_VOICE_PRESET,
        proxy: "",
        delegationMode: "client",
        delegationModel: "",
        delegationWebSearch: false
      }
    }
  }
};
