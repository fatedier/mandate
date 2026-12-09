import type {
  AcpProviderConfig,
  ModelInputType,
  ProviderSettings,
  ProviderSettingsUpdate,
  ProviderType,
  SettingsConfigPayload
} from "../settings.js";
import type { ApiErrorResponse } from "./common.js";

export type SettingsConfigResponseEnvelope = ({
  ok: true;
} & SettingsConfigPayload) | ApiErrorResponse;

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
  /** What the provider's own model list declares, only when it declares it
   *  (OpenRouter-shaped lists such as kilo's): false = the list says the model
   *  lacks it. Drives the editor's source note. */
  declared?: { image?: boolean; reasoning?: boolean };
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
    };

export type AcpQuotasResponseEnvelope =
  | {
      ok: true;
      providers: AcpProviderQuotaEntry[];
    }
  | ApiErrorResponse;
