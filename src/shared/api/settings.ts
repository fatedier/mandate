import type {
  AcpProviderConfig,
  CindyAccountKind,
  CindyAuthRealm,
  DecisionScreenTask,
  ModelCapabilitySettings,
  ModelInputType,
  ModelKind,
  ModelProtocol,
  ProviderSettings,
  ProviderSettingsUpdate,
  ProviderType,
  SettingsConfigPayload
} from "../settings.js";
import type { ApiErrorResponse } from "./common.js";

export interface DecisionScreenCalibrationTaskDto {
  threshold: number;
  samples: number;
  positives: number;
  shadows: number;
  warmupTarget: number;
  warmupThreshold: number;
  fallbackThreshold: number;
  updatedAt: string | null;
}

export interface DecisionScreenCalibrationModelDto {
  monitorCheck: DecisionScreenCalibrationTaskDto;
  toolReview: DecisionScreenCalibrationTaskDto;
}

export interface DecisionScreenSecondLookAvailability {
  monitorCheck: boolean;
  toolReview: boolean;
}

export type DecisionScreenCalibrationMap = Record<string, DecisionScreenCalibrationModelDto>;

export type DecisionScreenCalibrationResponseEnvelope = ({
  ok: true;
  models: DecisionScreenCalibrationMap;
  secondLook: DecisionScreenSecondLookAvailability;
}) | ApiErrorResponse;

export interface ResetDecisionScreenCalibrationRequest {
  modelId: string;
  task?: DecisionScreenTask;
}

export type SettingsConfigResponseEnvelope = ({
  ok: true;
} & SettingsConfigPayload) | ApiErrorResponse;

export interface PinnedModelsResponse {
  pinned: string[];
}

export type PinnedModelsResponseEnvelope = ({
  ok: true;
} & PinnedModelsResponse) | ApiErrorResponse;

export type UpdatePinnedModelsRequest =
  | { ref: string; pinned: boolean }
  | { pinned: string[] };

export type CreateProviderRequest = ProviderSettingsUpdate & {
  name: string;
  type: ProviderType;
};

export type UpdateProviderRequest = Partial<ProviderSettingsUpdate>;

export type ProviderMutationResponseEnvelope = ({
  ok: true;
  id: string;
  provider: ProviderSettings;
  config: SettingsConfigPayload;
}) | ApiErrorResponse;

export interface ReorderProvidersRequest {
  /** Every provider id, in the order Settings and the model menus list them. */
  ids: string[];
}

export type ReorderProvidersResponseEnvelope =
  | { ok: true; config: SettingsConfigPayload }
  | ApiErrorResponse;

export type DeleteProviderResponseEnvelope =
  | {
      ok: true;
      id: string;
      config: SettingsConfigPayload;
    }
  | {
      ok: false;
      error: string;
      references?: string[];
    };

export interface ProviderModelCatalogItem {
  id: string;
  input: ModelInputType[];
  supportsReasoning?: boolean;
  /** Present when the catalog entry is not a chat model: "decision" for the
   *  Decisions API (e.g. Cindy `mode: "evaluation"`), or "embedding" for
   *  Memory embeddings. */
  kind?: ModelKind;
  /** What the provider's own model list declares, only when it declares it
   *  (OpenRouter-shaped lists such as kilo's): false = the list says the model
   *  lacks it. Drives the editor's source note. */
  declared?: { image?: boolean; reasoning?: boolean };
  /** Context window reported by the provider's own live model list, when present.
   *  Used only as an opt-in suggestion in Settings; never overrides runtime alone. */
  contextWindowTokens?: number;
  /** Default wire protocol detected by the provider (e.g. Cindy's model list),
   *  used to initialize new chat models to a concrete protocol without an opaque Auto state. */
  protocol?: ModelProtocol;
}

type ProviderModelCatalogSource = "plan" | "configured" | "live";

export interface CodexModelProviderOptionDto {
  id: string;
  name: string;
  isDefault?: boolean;
}

export type ProviderModelsResponseEnvelope = ({
  ok: true;
  providerName: string;
  providerType: string;
  source: ProviderModelCatalogSource;
  cached: boolean;
  models: ProviderModelCatalogItem[];
  codexProviders?: CodexModelProviderOptionDto[];
}) | ApiErrorResponse;

export interface ProbeProviderModelsRequest {
  type: ProviderType;
  providerName?: string;
  baseURL?: string;
  proxy?: string;
  apiKey?: string;
  organizationId?: string;
  acp?: Partial<AcpProviderConfig>;
}

export type ProbeProviderModelsResponseEnvelope = ({
  ok: true;
  providerType: string;
  source: ProviderModelCatalogSource;
  models: ProviderModelCatalogItem[];
  listedCount?: number;
  codexProviders?: CodexModelProviderOptionDto[];
  failure?: { message: string; httpStatus?: number };
}) | ApiErrorResponse;

/** A provider's check: its model list read with the saved settings (no
 *  prompt is sent). Codex is its sign-in; a provider without a key is not
 *  checked. */
export type ProviderCheckResult =
  | { result: "ready"; modelCount: number; checkedAt: string }
  | { result: "failed"; message: string; httpStatus?: number; checkedAt: string }
  | { result: "unchecked"; reason: "no-key" | "signed-in-only" | "no-command" };

export type ProviderCheckResponseEnvelope = ({ ok: true; providerName: string } & ProviderCheckResult) | ApiErrorResponse;

/** The Web search check: one real search with the saved settings. Works:
 *  how many pages, how long, the answer (a few lines) and the first pages.
 *  Failed: why, and what a model wrote instead of searching. */
export type WebSearchCheckResult =
  | { result: "works"; count: number; ms: number; answer?: string; top: Array<{ title: string; url: string }> }
  | { result: "failed"; message: string; reply?: string };

export type WebSearchCheckResponseEnvelope = ({ ok: true } & WebSearchCheckResult) | ApiErrorResponse;

/** Live voice connection check: opens one WebSocket handshake with the saved
 *  voice settings and closes immediately (no microphone or audio frames). */
export type VoiceCheckResult =
  | { result: "works"; ms: number; model: string }
  | { result: "failed"; kind: "auth" | "rate-limit" | "network" | "protocol"; message: string }
  | { result: "unchecked"; reason: "no-key" | "no-model" };

export type VoiceCheckResponseEnvelope = ({ ok: true } & VoiceCheckResult) | ApiErrorResponse;

/** Live voice timbre preview: generates one short WAV clip using the saved
 *  provider credentials and an optional draft voice/model override. */
export interface VoicePreviewRequest {
  provider?: "openai" | "qwen";
  voice?: string;
  model?: string;
}

export type VoicePreviewResult =
  | {
      result: "ok";
      audioBase64: string;
      mimeType: "audio/wav";
      durationMs: number;
      model: string;
      voice: string;
      transcript?: string;
    }
  | {
      result: "failed";
      kind: "auth" | "rate-limit" | "network" | "protocol";
      message: string;
    }
  | {
      result: "unchecked";
      reason: "no-key" | "no-model" | "no-voice";
    };

export type VoicePreviewResponseEnvelope = ({ ok: true } & VoicePreviewResult) | ApiErrorResponse;

export interface AcpQuotaBucketDto {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  remainingPercent: number;
  resetAt: string | null;
}

export type AcpProviderQuotaEntry =
  | {
      /** Stable provider connection id (`prv_...` or legacy key). */
      providerId?: string;
      /** User-facing provider display name. */
      providerName: string;
      status: "ok";
      groupName: string;
      buckets: AcpQuotaBucketDto[];
      /** Structured Cindy personal balance or org quota when this entry is for a Cindy provider. */
      balance?: CindyBalanceDto;
      fetchedAt: string;
      cached: boolean;
    }
  | {
      /** Stable provider connection id (`prv_...` or legacy key). */
      providerId?: string;
      /** User-facing provider display name. */
      providerName: string;
      status: "error";
      error: string;
      fetchedAt: string;
    }
  | {
      /** Stable provider connection id (`prv_...` or legacy key). */
      providerId?: string;
      /** User-facing provider display name. */
      providerName: string;
      status: "unfetched";
      /** Default pool label derived from provider config before the first live fetch. */
      groupName?: string;
      isCindy?: boolean;
    };

export type AcpQuotasResponseEnvelope =
  | {
      ok: true;
      providers: AcpProviderQuotaEntry[];
    }
  | ApiErrorResponse;

export type CindySocialProvider = "wechat" | "google" | "apple";

export interface CindyAuthProvidersDto {
  region: CindyAuthRealm;
  phone: boolean;
  email: boolean;
  social: CindySocialProvider[];
  emailRequiresCaptcha: boolean;
}

export interface CindySsoConnectionDto {
  connectionId: string;
  protocol: "oidc" | "saml" | "cas";
  connectionName: string;
}

export interface CindySsoDiscoveryDto {
  region: CindyAuthRealm;
  orgName: string;
  connections: CindySsoConnectionDto[];
}

export interface CindyAccountOptionDto {
  id: string;
  kind: CindyAccountKind;
  displayName: string;
  email: string | null;
  orgName: string | null;
}

export type CindyLoginStatusDto =
  | { status: "pending"; providerName: string; realm: CindyAuthRealm; startedAt: string }
  | {
      status: "authenticated";
      providerName: string;
      realm: CindyAuthRealm;
      kind: CindyAccountKind;
      displayName: string;
      email: string;
      orgName: string;
      accountTier: string;
      models: string[];
      modelCapabilities?: Array<Pick<ModelCapabilitySettings, "id" | "input" | "supportsReasoning">>;
    }
  | {
      status: "select_account";
      providerName: string;
      realm: CindyAuthRealm;
      sessionId: string;
      accounts: CindyAccountOptionDto[];
    }
  | {
      status: "sso_verification";
      providerName: string;
      realm: CindyAuthRealm;
      sessionId: string;
      channel: "email" | "sms";
      targetMasked: string;
    }
  | { status: "failed"; providerName: string; error: string; cancelled?: boolean };

/** Cindy derives an organization's daily soft spending limit as
 *  `(maxBudget / 30) * 4.5` (15% of monthly budget) when `dailyLimitEnabled` is true. */
export const CINDY_DAILY_SOFT_LIMIT_FACTOR = 4.5;

export type CindyBalanceDto =
  | {
      kind: "personal";
      available: string;
      planCredits: string;
      purchasedCredits: string;
      promotionalCredits: string;
      accountTier?: string;
      observedAt: string;
    }
  | {
      kind: "org";
      unlimited: boolean;
      spend: number;
      maxBudget: number | null;
      currency: "CNY" | "USD";
      budgetResetAt: string | null;
      todaySpend: number | null;
      dailyLimitEnabled: boolean;
      orgName?: string;
    }
  | {
      kind: "unavailable";
      reason: string;
    };

export type CindyBalanceResponseEnvelope = ({ ok: true; balance: CindyBalanceDto }) | ApiErrorResponse;
