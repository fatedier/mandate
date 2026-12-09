import {
  DEFAULT_CHAT_MAX_TABLE_BYTES,
  DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
  DEFAULT_IDLE_COMPACTION_LEAD_MINUTES,
  DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  DEFAULT_VOICE_CONTEXT_MESSAGE_COUNT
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
  logging: {
    level: "info",
    stacks: false,
    streamTrace: true
  },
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
    extractionModel: { model: "", reasoningEffort: "provider-default" },
    extractionModelFallbacks: [],
    extractionFallbacks: [],
    subagentModel: { model: "", reasoningEffort: "provider-default" },
    subagentModelFallbacks: [],
    subagentFallbacks: [],
    subagentRouteSet: false,
    pageModel: { model: "", reasoningEffort: "provider-default" },
    pageModelFallbacks: [],
    pageFallbacks: [],
    pageRouteSet: false,
    skillReviewModel: { model: "", reasoningEffort: "provider-default" },
    skillReviewModelFallbacks: [],
    skillReviewFallbacks: [],
    skillReviewRouteSet: false,
    decisionsEnabled: false,
    decisionsModel: { model: "", reasoningEffort: "provider-default" },
    decisionsModelFallbacks: [],
    decisionsFallbacks: [],
    managerRequestCheckModel: { model: "", reasoningEffort: "provider-default" },
    managerRequestCheckModelFallbacks: [],
    managerRequestCheckFallbacks: [],
    managerRequestCheckRouteSet: false,
    managerRequestCheckEnabled: true,
    managerStopCheckModel: { model: "", reasoningEffort: "provider-default" },
    managerStopCheckModelFallbacks: [],
    managerStopCheckFallbacks: [],
    managerStopCheckRouteSet: false,
    managerStopCheckEnabled: false,
    memoryRepeatCheckModel: { model: "", reasoningEffort: "provider-default" },
    memoryRepeatCheckModelFallbacks: [],
    memoryRepeatCheckFallbacks: [],
    memoryRepeatCheckRouteSet: false,
    memoryRepeatCheckEnabled: false,
    toolReviewEnabled: false,
    toolReviewRules: "",
    toolReviewScreenModel: { model: "", reasoningEffort: "provider-default" },
    toolReviewScreenModelFallbacks: [],
    toolReviewScreenFallbacks: [],
    toolReviewScreenRouteSet: false,
    toolReviewSecondLookModel: { model: "", reasoningEffort: "provider-default" },
    toolReviewSecondLookModelFallbacks: [],
    toolReviewSecondLookFallbacks: [],
    toolReviewSecondLookRouteSet: false,
    manager: emptyResolvedProvider(),
    worker: emptyResolvedProvider(),
    personal: emptyResolvedProvider(),
    voiceAssistant: emptyResolvedProvider(),
    dream: emptyResolvedProvider(),
    extraction: emptyResolvedProvider(),
    subagent: emptyResolvedProvider(),
    page: emptyResolvedProvider(),
    skillReview: emptyResolvedProvider(),
    decisions: emptyResolvedProvider(),
    managerRequestCheck: emptyResolvedProvider(),
    managerStopCheck: emptyResolvedProvider(),
    memoryRepeatCheck: emptyResolvedProvider(),
    toolReviewScreen: emptyResolvedProvider(),
    toolReviewSecondLook: emptyResolvedProvider(),
    compressionThresholdTokens: DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
    idleCompactionEnabled: true,
    idleCompactionLeadMinutes: DEFAULT_IDLE_COMPACTION_LEAD_MINUTES,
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
    apiKey: "",
    model: "gpt-live-1",
    voice: "marin",
    language: "auto",
    idleTimeoutMs: 5 * 60 * 1000,
    maxSessionMs: 25 * 60 * 1000,
    /** Number of recent user/assistant dialogue messages from the personal agent's
     *  thread to seed into the voice assistant when a voice call starts.
     *  0 = full amnesia. Tool calls and summary messages are filtered out
     *  before counting. Clamped to [0, 100]. */
    contextMessageCount: DEFAULT_VOICE_CONTEXT_MESSAGE_COUNT,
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
    proxy: ""
  }
};
