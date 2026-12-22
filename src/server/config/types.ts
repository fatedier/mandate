import type {
  AcpProviderConfig,
  AgentModelSelection,
  ModelCapabilitySettings,
  ModelKind,
  ModelProtocol,
  ReasoningEffort,
  ServiceTier,
  VoiceDelegationMode,
  VoiceEndpointMode,
  VoiceProviderType,
  VoiceQwenRegion
} from "../../shared/settings.js";
import type { RetentionPolicy } from "../platform/db/retention.js";
import type { ProviderBilling } from "../../shared/api/pricing.js";

import type { LlmApi } from "../../shared/llm-api.js";
export type JsonObject = Record<string, unknown>;
export type { ModelInputType } from "../../shared/settings.js";

export type ModelCapabilityConfig = ModelCapabilitySettings;

export interface ProviderConfig {
  /** User-facing display name (mutable); falls back to the provider id when omitted. */
  name?: string;
  type: string;
  baseURL: string;
  proxy?: string;
  organizationId?: string;
  apiKey: string;
  serviceTier?: string;
  billing?: ProviderBilling;
  acp?: AcpProviderConfig;
  quotaPauseBelowPercent?: number;
  models: ModelCapabilityConfig[];
}

export interface ResolvedProviderConfig {
  providerName: string;
  provider: string;
  providerType: string;
  model: string;
  modelRef: string;
  reasoningEffort: ReasoningEffort;
  supportsReasoning?: boolean;
  /** A model's explicit wire protocol override (`openai-compatible` or `cindy`). */
  protocol?: ModelProtocol;
  /** The API the model speaks (absent only for an unresolved selection). */
  api?: LlmApi;
  /** Non-chat model kind (see ModelCapabilitySettings.kind). */
  kind?: ModelKind;
  baseURL: string;
  proxy?: string;
  organizationId: string;
  apiKey: string;
  serviceTier: string;
  acp?: AcpProviderConfig;
}

export interface MemoryConfig {
  embedding: {
    model: string;
  };
  dream: {
    enabled: boolean;
  };
}

export type RetentionConfig = RetentionPolicy;

/** The routes a model chain can be set for; each is the default's unless it
 *  has its own, except: `extraction` inherits `fast` when unset, and `page`
 *  inherits `fast` when `fast` is set (else Personal agent's route). General
 *  subagents always inherit the asking agent's route, and skill review / tidy
 *  jobs always run on the `dream` route. */
export type AgentRoute = "manager" | "worker" | "personal" | "voiceAssistant" | "dream" | "fast";

/** One place notifications go: a kind's own values (a secret among them)
 *  under a name the user gave it. A kind this build lacks is kept as the
 *  file has it. */
export interface NotificationChannelConfig {
  id: string;
  kind: string;
  name: string;
  enabled: boolean;
  /** Off: only the title goes to the channel. */
  includeText: boolean;
  values: Record<string, string>;
}

/** The background jobs' pacing (config/runtime-config.ts). */
export interface RuntimeConfig {
  pricingPassEveryMs: number;
  scheduleTickMs: number;
  scheduleBootStaggerMs: number;
  dreamCheckEveryMs: number;
  priceDataFirstMs: number;
  priceDataEveryMs: number;
  retentionEveryMs: number;
  historyWordsMergeEveryMs: number;
  memoryVectorsWarmMs: number;
  checkpointEveryMs: number;
  activitySlicesCheckEveryMs: number;
  sseHeartbeatMs: number;
}

export interface OpenAiVoiceProfileConfig {
  endpoint: VoiceEndpointMode;
  apiKey: string;
  model: string;
  voice: string;
  baseURL: string;
  deployment: string;
  proxy: string;
  delegationMode: VoiceDelegationMode;
  delegationModel: string;
  delegationReasoningEffort: ReasoningEffort;
  delegationWebSearch: boolean;
}

export interface QwenVoiceProfileConfig {
  region: VoiceQwenRegion;
  workspaceId: string;
  baseURL: string;
  apiKey: string;
  model: string;
  voice: string;
  proxy: string;
  delegationMode: VoiceDelegationMode;
  delegationModel: string;
  delegationWebSearch: boolean;
}

export interface VoiceProfilesConfig {
  openai: OpenAiVoiceProfileConfig;
  qwen: QwenVoiceProfileConfig;
}

export interface Config {
  port: number;
  host: string;
  /** Refuse a write or a WebSocket handshake that a page of another site sent
   *  (app/http-app.ts). On unless the config file turns it off. */
  checkOrigin: boolean;
  pollIntervalMs: number;
  captureLines: number;
  runtime: RuntimeConfig;
  schedules: {
    /** false stops every schedule: no check runs, and none can be made or
     *  run. Read once at start, so an agent that rewrites the file cannot
     *  turn them back on before a restart. File only. */
    enabled: boolean;
  };
  skills: {
    /** More folders of skills, read at start beside the data dir's skills/;
     *  `~/` is the home directory, a relative one is inside the data dir.
     *  File only. */
    extraDirs: string[];
  };
  models: {
    default: {
      model: string;
      reasoningEffort: ReasoningEffort;
      /** The first step's service tier; absent, none. */
      serviceTier?: ServiceTier;
      modelFallbacks: AgentModelSelection[];
    };
    providers: Record<string, ProviderConfig>;
    /** Explicit provider ordering from SQLite (survives JS numeric-key sorting). */
    providerOrder?: string[];
    /** Price data refreshes daily unless turned off. */
    prices: { autoUpdate: boolean };
  };
  agent: {
    preferences: string;
    managerModel: AgentModelSelection;
    managerModelFallbacks: AgentModelSelection[];
    managerFallbacks: ResolvedProviderConfig[];
    workerModel: AgentModelSelection;
    workerModelFallbacks: AgentModelSelection[];
    workerFallbacks: ResolvedProviderConfig[];
    /** Personal agent's route; unset, the default's. */
    personalModel: AgentModelSelection;
    personalModelFallbacks: AgentModelSelection[];
    personalFallbacks: ResolvedProviderConfig[];
    /** Voice assistant's route; unset, the default's. */
    voiceAssistantModel: AgentModelSelection;
    voiceAssistantModelFallbacks: AgentModelSelection[];
    voiceAssistantFallbacks: ResolvedProviderConfig[];
    /** Whether the file sets the voice assistant's route, read from the file alone. */
    voiceAssistantRouteSet: boolean;
    /** The dream's route; unset, the default's. */
    dreamModel: AgentModelSelection;
    dreamModelFallbacks: AgentModelSelection[];
    dreamFallbacks: ResolvedProviderConfig[];
    /** Shared fast-tasks tier (memory extraction and page updates); unset, the default's. */
    fastModel: AgentModelSelection;
    fastModelFallbacks: AgentModelSelection[];
    fastFallbacks: ResolvedProviderConfig[];
    /** Whether the file sets the fast-tasks tier, read from the file alone. */
    fastRouteSet: boolean;
    /** Optional fast classifier tried first for quick judgements and screening.
     *  Unset, empty — never inherits `models.default`. */
    decisionModel: AgentModelSelection;
    /** Optional fast non-ACP chat model (and fallbacks) used for quick-judgement
     *  fallback and second-look reviews. Unset, empty — never inherits `models.default`
     *  unless `judgementLlmFollowFast` is explicitly enabled. */
    judgementLlmModel: AgentModelSelection;
    judgementLlmModelFallbacks: AgentModelSelection[];
    judgementLlmFallbacks: ResolvedProviderConfig[];
    /** Whether Judgement LLM inherits Fast tasks (filtered to non-ACP chat models at low effort). */
    judgementLlmFollowFast: boolean;
    /** Whether the tool-call review runs: off until the user turns it on. */
    toolReviewEnabled: boolean;
    /** The user's own rules for the review, in their words: the review and
     *  the agents read them as the user's. "" when none. */
    toolReviewRules: string;
    manager: ResolvedProviderConfig;
    worker: ResolvedProviderConfig;
    personal: ResolvedProviderConfig;
    voiceAssistant: ResolvedProviderConfig;
    dream: ResolvedProviderConfig;
    fast: ResolvedProviderConfig;
    decision: ResolvedProviderConfig;
    judgementLlm: ResolvedProviderConfig;
    compressionThresholdTokens: number;
    /** Idle compaction: on unless the file says false; the smallest context it
     *  compacts (at least 1,000, default 200,000). */
    idleCompactionEnabled: boolean;
    idleCompactionMinTokens: number;
    /** The personal agent's name; "" until the user names it. */
    personalAgentName: string;
  };
  memory: MemoryConfig;
  retention: RetentionConfig;
  /** Web search: the backend chosen ("off" or a kind's id) and each kind's
   *  own values, kept apart so a kind's setup stays while another is
   *  chosen. A kind this build lacks is kept as the file has it. */
  webSearch: {
    use: string;
    kinds: Record<string, Record<string, string>>;
  };
  /** Where the personal agent's notices reach the user outside Mandate's window. */
  notifications: {
    /** The address other devices open Mandate at; "" leaves external notices without a link. */
    linkBase: string;
    /** The desktop app shows system notifications only while this is on. */
    desktopApp: boolean;
    /** The Telegram Bot API server: the public one unless the file names a
     *  self-hosted one. The config file's alone. */
    telegramApiBase: string;
    channels: NotificationChannelConfig[];
  };
  voice: {
    provider: VoiceProviderType;
    providerName: string;
    providerType: VoiceProviderType;
    endpoint: VoiceEndpointMode;
    region: VoiceQwenRegion;
    workspaceId: string;
    apiKey: string;
    model: string;
    voice: string;
    language: string;
    maxSessionMs: number;
    baseURL: string;
    deployment: string;
    proxy: string;
    delegationMode: VoiceDelegationMode;
    delegationModel: string;
    delegationReasoningEffort: ReasoningEffort;
    delegationWebSearch: boolean;
    profiles: VoiceProfilesConfig;
  };
}
