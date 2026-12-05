import type { AcpProviderConfig, ModelInputType, ProviderType, SettingsConfigPayload } from "../settings.js";
import type { ApiErrorResponse } from "./common.js";

export type SettingsConfigResponseEnvelope = ({
  ok: true;
} & SettingsConfigPayload) | ApiErrorResponse;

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
      providerName: string;
      status: "ok";
      groupName: string;
      buckets: AcpQuotaBucketDto[];
      fetchedAt: string;
      cached: boolean;
    }
  | {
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
