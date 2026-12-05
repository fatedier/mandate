import type { ProviderType } from "@shared/settings";

export type QuickModelForm = {
  providerName: string;
  providerType: ProviderType;
  model: string;
  baseURL: string;
  organizationId: string;
  apiKey: string;
  /** The models a ChatGPT sign-in in this setup listed, saved with the provider. */
  planModels?: string[];
};

export type SaveTarget = "" | "models" | "codex";
