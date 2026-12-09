// Wraps the llm_calls write surface for every model call Mandate makes
// (an agent's steps, compression, memory, the manager checks, the side chat,
// web search): one row per `streamText` or `generateText` call, so each shows
// up in the same Activity feed.

import type { LlmApi } from "../../../shared/llm-api.js";
import { firstOutputOf } from "../llm/first-output.js";
import type { LlmCallWriteStore } from "./llm-call-store.js";
import {
  extractUsage, errorForLog, sanitizeForLlmLog
} from "./llm-call-logging.js";
import { isRecord } from "../../../shared/guards.js";
import { CallFactsCollector, resolveCallFacts, type CallFactCandidates } from "../pricing/call-facts.js";
import { logError } from "../../platform/logger.js";
import { stallWatch } from "../../platform/diagnostics/stall-watch.js";

interface AgentLlmCallRecorderConfig {
  store: LlmCallWriteStore | null;
  provider: string;
  /** Stable provider connection id (`prv_...` or legacy key). Defaults to `providerName`. */
  providerId?: string;
  providerName?: string;
  /** User-facing provider display name (or lazy resolver) for the `provider_name` snapshot. */
  providerDisplayName?: string | (() => string);
  /** The API the model speaks; kept in the call's metadata for Activity. */
  api?: LlmApi;
  /** The service tier Mandate asked for on this call (if any), kept in metadata
   *  alongside the provider-returned `service_tier` column so Activity can show both. */
  requestedServiceTier?: string;
  /** The connection's type when the model runs as another family (a Kilo
   *  model on Messages runs as anthropic): who reported a cost is read by it. */
  providerType?: string;
  model: string;
  baseURL: string;
  apiMode: string;
}

interface StartCallInput {
  purpose: string;
  scopeType: string;
  scopeId: string;
  metadata?: Record<string, unknown>;
}

interface FinishCallInput {
  status: "succeeded" | "failed";
  result?: unknown;
  /** Streaming pathway: pass usage directly when no `result.totalUsage` exists. */
  usage?: unknown;
  metadata?: Record<string, unknown>;
  latencyMs?: number;
  /** Elapsed to the provider's first output part, or null when it never sent
   *  one. Without it, what the result or error carries (`firstOutputMs`,
   *  from collectStream and the text model) is read. */
  ttftMs?: number | null;
  error?: unknown;
}

/**
 * The llm_calls row of each model call, for reading later (Activity). A row
 * the database refuses (an outside writer holding it past the busy timeout)
 * is logged and skipped, never thrown: thrown, it failed the call itself — a
 * reply that had come back was dropped and tried again as a model failure.
 * A row left running is closed by the startup sweep.
 */
export class AgentLlmCallRecorder {
  constructor(private cfg: AgentLlmCallRecorderConfig) {}

  startCall(input: StartCallInput): string | null {
    try {
      return stallWatch.run("llm call record", () => this.writeStart(input));
    } catch (err) {
      logError(`llm call (${input.purpose}) could not be recorded`, err);
      return null;
    }
  }

  private resolvedProviderId(): string | undefined {
    return (this.cfg.providerId ?? this.cfg.providerName)?.trim() || undefined;
  }

  private resolvedProviderDisplayName(): string | undefined {
    const raw = typeof this.cfg.providerDisplayName === "function"
      ? this.cfg.providerDisplayName()
      : this.cfg.providerDisplayName;
    return raw?.trim() || this.resolvedProviderId();
  }

  /** The model this recorder files calls under, `provider/model` as Settings
   *  names it; null when it names no provider or model. */
  modelRef(): string | null {
    const id = this.resolvedProviderId();
    return id && this.cfg.model ? `${id}/${this.cfg.model}` : null;
  }

  /** Removes a call row this recorder started, while it is still running: the
   *  call skipped its model (model-pauses.ts). Never throws. */
  discardCall(id: string | null): void {
    if (!id || !this.cfg.store) return;
    try {
      this.cfg.store.discardRunningLlmCall(id);
    } catch (err) {
      logError("llm call could not be discarded", err);
    }
  }

  finishCall(id: string | null, input: FinishCallInput): void {
    try {
      stallWatch.run("llm call record", () => { this.writeFinish(id, input); });
    } catch (err) {
      logError(`llm call ${id} could not be recorded`, err);
    }
  }

  /** Lays `patch` over a finished call's metadata (nested objects merge, a
   *  null removes a key): what is learned of a call after its answer. */
  mergeMetadata(id: string | null, patch: Record<string, unknown>): void {
    try {
      if (!id || !this.cfg.store) return;
      this.cfg.store.mergeLlmCallMetadata(id, sanitizeForLlmLog(patch));
    } catch (err) {
      logError(`llm call ${id} could not be recorded`, err);
    }
  }

  private writeStart(input: StartCallInput): string | null {
    if (!this.cfg.store) return null;
    const r = this.cfg.store.startLlmCall({
      purpose: input.purpose,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      provider: this.cfg.provider,
      model: this.cfg.model,
      baseURL: this.cfg.baseURL,
      apiMode: this.cfg.apiMode,
      providerId: this.resolvedProviderId(),
      providerName: this.resolvedProviderDisplayName(),
      metadataJson: this.metadataForLog(input.metadata)
    });
    return r?.id ?? null;
  }

  private writeFinish(id: string | null, input: FinishCallInput): void {
    if (!id || !this.cfg.store) return;
    const result = isRecord(input.result) ? input.result : {};
    const error = isRecord(input.error) ? input.error : {};
    // A failed stream carries the usage it had: it may still have been billed.
    const usage = extractUsage(input.usage ?? result.totalUsage ?? result.usage ?? error.usageSoFar);
    const facts = resolveCallFacts(this.factsOf(input.result, error), this.cfg.providerType ?? this.cfg.provider, this.cfg.baseURL);
    this.cfg.store.finishLlmCall(id, {
      status: input.status,
      usageJson: usage.raw ? sanitizeForLlmLog(usage.raw) : null,
      metadataJson: input.metadata ? this.metadataForLog(input.metadata) : undefined,
      ...(typeof result.finishReason === "string" ? { finishReason: result.finishReason } : {}),
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      reasoningTokens: usage.reasoningTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      errorJson: input.error ? sanitizeForLlmLog(errorForLog(input.error)) : null,
      latencyMs: input.latencyMs,
      // A null passed in is a reading (the wake loop saw no output) and stands.
      ttftMs: input.ttftMs !== undefined ? input.ttftMs : firstOutputOf(input.result) ?? firstOutputOf(input.error),
      reportedCostMicros: facts.reportedMicros,
      reportedCostField: facts.reportedField,
      cacheWrite1hTokens: facts.cacheWrite1hTokens,
      cacheWrite5mTokens: facts.cacheWrite5mTokens,
      serviceTier: facts.serviceTier
    });
  }

  /** A streamed result (or a failed stream's error) brings its facts; a
   *  whole result is read for them here. */
  private factsOf(result: unknown, error: Record<string, unknown>): CallFactCandidates {
    if (isRecord(result) && isRecord(result.facts)) return result.facts as CallFactCandidates;
    if (isRecord(error.facts)) return error.facts as CallFactCandidates;
    const collector = new CallFactsCollector();
    collector.noteResult(result);
    return collector.candidates();
  }

  private metadataForLog(metadata?: Record<string, unknown>): unknown {
    const providerId = this.resolvedProviderId();
    const providerName = this.resolvedProviderDisplayName();
    const api = this.cfg.api;
    const requestedServiceTier = this.cfg.requestedServiceTier?.trim();
    if (!metadata && !providerId && !providerName && !api && !requestedServiceTier) return null;
    return sanitizeForLlmLog({
      ...metadata,
      ...(providerId ? { providerId } : {}),
      ...(providerName ? { providerName } : {}),
      ...(api ? { api } : {}),
      ...(requestedServiceTier ? { requestedServiceTier } : {})
    });
  }
}
