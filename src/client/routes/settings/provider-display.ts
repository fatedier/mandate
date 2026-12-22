import type { ProviderModelCatalogItem } from "@shared/api-contracts";
import type { AgentRoute } from "./routing-form";
import type { AcpPreset, AgentModelSelection, ProviderType, SettingsConfigResponse } from "@shared/settings";

/** The two groups the providers' list shows: a local agent CLI, or
 *  everything that reaches a model API (keys and plan sign-ins). A provider
 *  moves within its own. */
export type ProviderGroup = "acp" | "api";

export function providerGroupOf(provider: { type: ProviderType }): ProviderGroup {
  return provider.type === "acp" ? "acp" : "api";
}

const GROUP_LABELS: Record<ProviderGroup, string> = { acp: "Local agent CLIs", api: "API & subscriptions" };

export function providerGroupLabel(group: ProviderGroup): string {
  return GROUP_LABELS[group];
}

/** The provider type in words, said once under the provider's name. */
const PROVIDER_TYPE_LABELS: Record<ProviderType, string> = {
  openai: "OpenAI API",
  google: "Google",
  kilo: "Kilo Gateway",
  "opencode-go": "OpenCode Go",
  opencode: "OpenCode Console",
  codex: "ChatGPT plan",
  cindy: "Cindy",
  custom: "Custom API",
  acp: "ACP CLI"
};

const ACP_PRESET_LABELS: Record<AcpPreset, string> = {
  codex: "Codex CLI",
  agy: "Antigravity (ACP)",
  grok: "Grok CLI (ACP)",
  droid: "Factory Droid (ACP)",
  custom: "ACP CLI"
};

export function providerTypeLabel(type: ProviderType, acpPreset?: AcpPreset): string {
  if (type === "acp" && acpPreset) return ACP_PRESET_LABELS[acpPreset] ?? PROVIDER_TYPE_LABELS.acp;
  return PROVIDER_TYPE_LABELS[type];
}

/** Where each provider hands out its API keys, as its own docs link it. */
export const API_KEY_PAGES: Partial<Record<ProviderType, string>> = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  kilo: "https://app.kilo.ai",
  "opencode-go": "https://opencode.ai/auth",
  opencode: "https://opencode.ai/auth"
};

/** The letter a mark shows: the first letter or digit, upper-cased. */
export function markLetter(text: string): string {
  const match = /[\p{L}\p{N}]/u.exec(text);
  return match ? match[0].toUpperCase() : "?";
}

const VENDOR_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  "x-ai": "xAI",
  "meta-llama": "Meta",
  mistralai: "Mistral",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  moonshotai: "Moonshot"
};

/** The vendor a provider of one maker serves, for ids without a prefix. */
const PROVIDER_VENDOR: Partial<Record<ProviderType, string>> = {
  openai: "openai",
  codex: "openai",
  google: "google"
};

/** Whose model an id names: the prefix before its first "/", else the
 *  provider's own vendor; "" when neither says. */
export function modelVendor(
  modelId: string,
  providerType: ProviderType
): { prefix: string; label: string; letter: string } {
  const slash = modelId.indexOf("/");
  const prefix = slash > 0 ? modelId.slice(0, slash) : (PROVIDER_VENDOR[providerType] ?? "");
  const label = prefix ? (VENDOR_LABELS[prefix] ?? prefix) : "";
  return { prefix, label, letter: markLetter(label || modelId) };
}

export type RoutingUse = "default" | "fallback" | AgentRoute | "decision" | "judgementLlm";

/** The agents' routes: only a chat model can serve them. */
const OWN_ROUTES: readonly AgentRoute[] = ["personal", "voiceAssistant", "manager", "worker", "fast", "dream"];
const ROUTING_ORDER: readonly RoutingUse[] = ["default", "fallback", ...OWN_ROUTES, "decision", "judgementLlm"];

/** What Routing uses a model for: the default model, a fallback (of the
 *  default route, an agent route that is on, or Judgement LLM), the first
 *  model of an agent route, Decision model, or Judgement LLM. */
export function modelRoutingUses(config: SettingsConfigResponse, modelRef: string): RoutingUse[] {
  return routingUses(config, modelRef, { judgements: true });
}

/** The uses of a model that only a chat model can serve: the default route,
 *  the agents' own routes, and Judgement LLM. A model with one cannot become
 *  a decision model. */
export function modelAgentUses(config: SettingsConfigResponse, modelRef: string): RoutingUse[] {
  return routingUses(config, modelRef, { judgements: false });
}

function routingUses(config: SettingsConfigResponse, modelRef: string, opts: { judgements: boolean }): RoutingUse[] {
  const uses = new Set<RoutingUse>();
  const { models, agent } = config;
  if (models.default.model === modelRef) uses.add("default");
  const fallbacks = [...models.default.modelFallbacks];
  const routes: Array<{ use: RoutingUse; first: AgentModelSelection; rest: readonly AgentModelSelection[] }> = OWN_ROUTES
    .filter((route) => agent.modelOverrides[route])
    .map((route) => ({
      use: route,
      first: agent[`${route}Model` as const] ?? { model: "", reasoningEffort: "provider-default" },
      rest: agent[`${route}ModelFallbacks` as const] ?? []
    }));
  if (agent.judgementLlmModel?.model || agent.judgementLlmModelFallbacks?.length) {
    routes.push({
      use: "judgementLlm",
      first: agent.judgementLlmModel ?? { model: "", reasoningEffort: "provider-default" },
      rest: agent.judgementLlmModelFallbacks ?? []
    });
  }
  if (opts.judgements && agent.decisionModel?.model) {
    routes.push({ use: "decision", first: agent.decisionModel, rest: [] });
  }
  for (const route of routes) {
    if (route.first.model === modelRef) uses.add(route.use);
    fallbacks.push(...route.rest);
  }
  if (fallbacks.some((selection) => selection.model === modelRef)) uses.add("fallback");
  return ROUTING_ORDER.filter((use) => uses.has(use));
}

/** Every use Routing makes of a provider's models. */
export function providerRoutingUses(
  config: SettingsConfigResponse,
  providerName: string,
  modelIds: readonly string[]
): RoutingUse[] {
  const uses = new Set(modelIds.flatMap((id) => modelRoutingUses(config, `${providerName}/${id}`)));
  return ROUTING_ORDER.filter((use) => uses.has(use));
}

const ROUTING_LABELS: Record<RoutingUse, { tag: string; subline: string }> = {
  default: { tag: "Default", subline: "default model" },
  fallback: { tag: "Fallback", subline: "fallback" },
  personal: { tag: "Personal agent", subline: "Personal agent" },
  voiceAssistant: { tag: "Voice assistant", subline: "voice assistant" },
  manager: { tag: "Manager", subline: "manager" },
  worker: { tag: "Worker", subline: "worker" },
  fast: { tag: "Fast tasks", subline: "fast tasks" },
  dream: { tag: "Dream & Skills", subline: "dream & skills" },
  decision: { tag: "Decision model", subline: "decision model" },
  judgementLlm: { tag: "Judgement LLM", subline: "judgement LLM" }
};

export function routingUseLabel(use: RoutingUse, form: "tag" | "subline"): string {
  return ROUTING_LABELS[use][form];
}

/** Why a model, or a provider's models, cannot be removed: what uses them,
 *  Routing (the routes that are on) and Memory's embeddings. Null when
 *  nothing does. */
export function inUseLine(uses: readonly RoutingUse[], embeddings: boolean): string | null {
  const users: string[] = [];
  if (uses.length > 0) users.push(`Routing (${uses.map((use) => routingUseLabel(use, "subline")).join(", ")})`);
  if (embeddings) users.push("Memory embeddings");
  if (users.length === 0) return null;
  return users.length === 1
    ? `In use by ${users[0]}. Change that first.`
    : `In use by ${users.join(" and ")}. Change those first.`;
}

/** A provider's listed models in vendor groups, when it serves two vendors
 *  or more; one unnamed group otherwise. Groups keep first-seen order. */
export function groupCatalog(
  items: readonly ProviderModelCatalogItem[],
  providerType: ProviderType
): Array<{ label: string; items: ProviderModelCatalogItem[] }> {
  const groups = new Map<string, { label: string; items: ProviderModelCatalogItem[] }>();
  for (const item of items) {
    const { prefix, label } = modelVendor(item.id, providerType);
    const group = groups.get(prefix) ?? { label: label || "Other", items: [] };
    group.items.push(item);
    groups.set(prefix, group);
  }
  if (groups.size < 2) return [{ label: "", items: [...items] }];
  return [...groups.values()];
}
