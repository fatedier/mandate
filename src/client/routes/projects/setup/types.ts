import type { AcpPreset, ModelProtocol, ProviderProxyMode, ProviderType } from "@shared/settings";

export type SetupProviderCategory = "api" | "plan" | "acp";

export type QuickModelForm = {
  /** Immutable provider id (`prv_...` or legacy key) when editing a saved provider; null for a new provider. */
  providerId: string | null;
  /** User-facing display name (free text; server assigns an immutable `prv_` id on create). */
  displayName: string;
  providerType: ProviderType;
  model: string;
  /** Wire API protocol for `openai-compatible` models (`chat` | `responses` | `messages`). */
  protocol: ModelProtocol;
  /** True once the user explicitly selected a protocol in the current form session. */
  protocolTouched?: boolean;
  baseURL: string;
  organizationId: string;
  apiKey: string;
  /** Optional per-provider outbound proxy (non-ACP providers only). */
  proxyMode: ProviderProxyMode;
  proxy: string;
  proxyAuthConfigured: boolean;
  clearProxyAuth: boolean;
  /** Local ACP CLI configuration (used when `providerType === "acp"`). */
  acpPreset: AcpPreset;
  acpCommand: string;
  acpArgs: string;
  acpAppDataDir: string;
  acpModelProvider: string;
  acpEnv: string;
  /** Models listed by a ChatGPT sign-in during setup, saved with the provider. */
  planModels?: string[];
};

export type SaveTarget = "" | "models" | "codex";
