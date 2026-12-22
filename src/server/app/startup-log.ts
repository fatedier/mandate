import type { Config, ResolvedProviderConfig } from "../config.js";
import {
  quickJudgementChain,
  toolReviewAvailable,
  toolReviewScreenChain,
  toolReviewSecondLookChain
} from "../config/model-resolution.js";
import { voiceConfigured } from "../modules/voice/voice-configured.js";
import type { TmuxProbeResult } from "../platform/tmux/tmux.js";
import { formatBindUrl, localUrl } from "./server-address-file.js";

export { formatBindUrl };

/** Listening banner line; adds a local loopback URL when binding wildcard
 *  addresses (`0.0.0.0` / `::`) so browsers get a secure loopback context. */
export function formatListenLine(host: string, port: number): string {
  const bindUrl = formatBindUrl(host, port);
  const browserUrl = localUrl(host, port);
  if (bindUrl === browserUrl) return `Mandate listening on ${bindUrl}`;
  return `Mandate listening on ${bindUrl} (local: ${browserUrl})`;
}

/** True once at least one provider or primary agent model route is configured. */
export function hasConfiguredModel(config: Config): boolean {
  return Boolean(
    Object.keys(config.models.providers).length > 0
    || config.models.default.model.trim()
    || config.agent.manager.model?.trim()
    || config.agent.worker.model?.trim()
    || config.agent.personal.model?.trim()
  );
}

/** Startup guidance when no model is configured yet (replaces the verbose
 *  all-disabled model route dump on a brand-new install). */
export function formatFirstRunStartupLines(host: string, port: number): string[] {
  return [`Open ${localUrl(host, port)} in your browser to connect a model and finish setup.`];
}

/** Non-blocking startup notice when `tmux` is unavailable on PATH. */
export function formatTmuxStartupLine(probe: TmuxProbeResult): string | null {
  if (probe.ok) return null;
  if (probe.notInstalled) {
    return "Note: tmux was not found on PATH. Chat, tasks, and notes still work; install tmux to run coding workers (macOS: brew install tmux, Ubuntu/Debian: sudo apt install tmux).";
  }
  const detail = probe.error?.trim();
  return detail
    ? `Note: tmux check failed (${detail}). Chat, tasks, and notes still work, but coding workers require tmux.`
    : "Note: tmux check failed. Chat, tasks, and notes still work, but coding workers require tmux.";
}

export function formatStartupModelLines(config: Config): string[] {
  const lines = [
    "Models:",
    `  Agent manager: ${formatResolvedModel(config.agent.manager)}`,
    `  Agent worker: ${formatResolvedModel(config.agent.worker)}`,
    `  Personal agent: ${formatResolvedModel(config.agent.personal)}`,
    `  Fast tasks: ${config.agent.fastRouteSet ? formatResolvedModel(config.agent.fast) : `the default (${formatResolvedModel(config.agent.fast)})`}`,
    `  Page updates: ${config.agent.fastRouteSet ? `Fast tasks (${formatResolvedModel(config.agent.fast)})` : "Personal agent's route"}`,
    `  Quick judgements: ${formatQuickJudgements(config)}`,
    `  Tool-call review: ${formatToolReview(config)}`,
    `  Dream: ${formatResolvedModel(config.agent.dream)}`,
    `  Voice: ${formatVoiceModel(config.voice)}`
  ];
  const embedding = config.memory.embedding.model.trim();
  if (embedding) {
    lines.push(`  Memory embedding: ${embedding}`);
  }
  return lines;
}

/** Decision model → Judgement LLM, or off when both slots are unset. */
function formatQuickJudgements(config: Config): string {
  const chain = quickJudgementChain(config);
  if (chain.length === 0) return "off";
  return chain.map(formatResolvedModel).join(" → ");
}

/** The screen's first model → the second look's, or off (switched off, or no
 *  second look to run it on). */
function formatToolReview(config: Config): string {
  if (!config.agent.toolReviewEnabled || !toolReviewAvailable(config)) return "off";
  const screen = toolReviewScreenChain(config)[0];
  return `${screen ? formatResolvedModel(screen) : "no screen"} → ${formatResolvedModel(toolReviewSecondLookChain(config)[0]!)}`;
}

function formatResolvedModel(input: ResolvedProviderConfig): string {
  const modelRef = input.modelRef?.trim();
  if (modelRef) return modelRef;

  const model = input.model?.trim();
  if (!model) return "disabled";

  const provider = input.providerName?.trim() || input.provider?.trim() || input.providerType?.trim();
  return provider ? `${provider}/${model}` : model;
}

function formatVoiceModel(voice: Config["voice"]): string {
  if (!voiceConfigured(voice)) return "disabled";
  const model = voice.model.trim();
  if (!model) return "disabled";
  const provider = voice.providerName.trim() || voice.provider.trim() || voice.providerType.trim();
  const label = provider ? `${provider}/${model}` : model;
  const base = voice.voice ? `${label} (${voice.voice})` : label;
  if (voice.delegationMode === "responses" && voice.delegationModel.trim()) {
    return `${base}, delegation: responses/${voice.delegationModel.trim()}`;
  }
  return base;
}

/** Said at start only when the check of a request's origin is off. */
export function formatStartupOriginLines(config: Pick<Config, "checkOrigin">): string[] {
  if (config.checkOrigin) return [];
  return ["Origin check is off: a page of any site open in a browser on this machine can send requests to Mandate."];
}
