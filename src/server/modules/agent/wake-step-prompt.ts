import type {
  LanguageModel,
  ModelMessage,
  SystemModelMessage,
  ToolSet
} from "ai";
import {
  endsItsTurn as messageEndsItsTurn,
  findCurrentTurnStartIndex,
  type AgentMessage,
  type AgentStore,
  type CurrentTurnBoundaryOptions
} from "./agent-store.js";
import {
  messagesHaveToolResultImages,
  messagesHaveUserImages,
  type ModelInputType
} from "../../../shared/agent-message-types.js";
import { wakeCandidateRef, type WakeLlmCandidate } from "./wake-llm-attempts.js";
import { WakeCanceledError } from "./wake-canceled-error.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import { replayTargetFor, withCacheMarksFor } from "./replay-target.js";
import { prepareAiSdkMessages } from "./wake-message-adapter.js";
import { ANTHROPIC_CACHE_CONTROL, type AnthropicCacheTtl } from "../llm/anthropic-cache.js";
import type { CacheSealer } from "./cache-seal/cache-sealer.js";
import type { toUserFacingError } from "../../platform/errors.js";
import { localTimeZone } from "../../platform/time/agent-time.js";
import type { FittedImages } from "./model-images.js";
import type { OfferedToolSpec } from "./tool-set.js";
import type { ResolvedProviderConfig } from "../../config/types.js";
import { AcpImageUnsupportedError } from "../acp/acp-turn-runner.js";

/** One ordered candidate in a thread's wake turn chain: either an ACP CLI
 *  backend or a direct AI SDK model. Mixed chains execute in configured order. */
export type WakeTurnCandidate =
  | { kind: "acp"; target: ResolvedProviderConfig; supportsImageInput?: boolean }
  | { kind: "native"; candidate: WakeLlmCandidate };

/** The prompt a thread's next step sends, as the step builds it: its tools,
 *  its system instruction (with the cache mark), the candidates that can take
 *  it, and each candidate's history (with its provider state and cache marks). */
export interface StepPrompt {
  tools: ToolSet;
  /** The same tools as specs for the model-call worker; null or absent when
   *  one cannot go there. */
  toolSpecs?: OfferedToolSpec[] | null;
  systemContent: string;
  system: string | SystemModelMessage;
  candidates: WakeLlmCandidate[];
  messagesFor: (candidate: WakeLlmCandidate) => ModelMessage[];
  /** What the first candidate is sent: the request logged. */
  messages: ModelMessage[];
  promptMaxSeq: number;
  /** The lifetime a candidate's message marks take (an Anthropic one's). */
  cacheTtlFor?: (candidate: WakeLlmCandidate) => AnthropicCacheTtl;
}

export interface ThreadLlm {
  model: LanguageModel;
  llmCallRecorder?: AgentLlmCallRecorder;
  candidates?: WakeLlmCandidate[];
  /** Ordered mixed ACP + native turn candidates; when present, supersedes
   *  `candidates` and `acpTurnForThread` for wake execution. */
  turnCandidates?: WakeTurnCandidate[];
}

export interface IndexedTurnCandidate {
  candidate: WakeTurnCandidate;
  originalIndex: number;
}

export type TurnCandidateSegment =
  | { kind: "acp"; target: ResolvedProviderConfig; ref: string | null; originalIndex: number }
  | { kind: "native"; candidates: WakeLlmCandidate[]; originalIndices: number[] };

export interface StepPromptDeps {
  agentStore: AgentStore;
  supportsInputForThread?: (threadId: string, input: ModelInputType) => boolean;
  supportsToolResultImagesForThread?: (threadId: string) => boolean;
  llmCallRecorder?: AgentLlmCallRecorder;
  timeZone?: string;
  inputNoteForThread?: (threadId: string) => string | null;
  stepRecordingForThread?: (threadId: string) => { purpose: string; metadata: Record<string, unknown> } | null;
  cacheSeal?: Pick<CacheSealer, "shortMarksFor">;
}

export interface ResolveTurnCandidatesDeps {
  turnCandidatesForThread?: (threadId: string) => WakeTurnCandidate[];
  acpTurnForThread?: (threadId: string) => ResolvedProviderConfig | null;
  hasAcpRunner: boolean;
  llmCallRecorder?: AgentLlmCallRecorder;
  threadLlm: (threadId: string) => ThreadLlm;
}

/** A step's prompt: the history as stored, the candidates that can take it,
 *  the system instruction and the tools. */
export function buildStepPrompt(
  deps: StepPromptDeps,
  threadId: string,
  dispatcher: { registry: { tools: ToolSet; offeredSpecs?(): OfferedToolSpec[] | null } },
  llm: ThreadLlm,
  active: AgentMessage[],
  fitted: FittedImages,
  opts: {
    stepMarks: boolean;
    claimProbe?: boolean;
    includeImages?: boolean;
    includeToolResultImages?: boolean;
    continuationNote?: string;
    omitContinuationNoteForRef?: string;
    toolResultNotes?: ReadonlyMap<string, string>;
  }
): StepPrompt {
  const promptMaxSeq = active.reduce((max, message) => Math.max(max, message.seq), 0);
  // System-role messages are persisted separately as the immutable first
  // instruction. The LLM-facing messages[] stream stays append-only user /
  // assistant / tool history plus context snapshots.
  const includeImages = opts.includeImages ?? deps.supportsInputForThread?.(threadId, "image") ?? true;
  const includeToolResultImages =
    opts.includeToolResultImages
    ?? (opts.includeImages !== undefined ? opts.includeImages : undefined)
    ?? deps.supportsToolResultImagesForThread?.(threadId)
    ?? includeImages;
  const allCandidates = normalizeLlmCandidates(llm, deps.llmCallRecorder);
  const timeZone = deps.timeZone ?? localTimeZone();
  const imageDataDir = deps.agentStore.dataDir();
  const imageForModel = (image: { id: string; data: string; blobId?: string; mediaType: string }, messageId: string) => fitted.forModel(image, messageId);
  const inputNote = deps.inputNoteForThread?.(threadId) ?? null;
  const noted = {
    ...(inputNote ? { inputNote } : {}),
    ...(opts.toolResultNotes && opts.toolResultNotes.size > 0 ? { toolResultNotes: opts.toolResultNotes } : {})
  };
  // Each candidate model gets the history it can take: a step's stored
  // provider state goes back only to the model id that wrote it. Built once
  // per model id; a candidate that names none gets the history as stored.
  const continuationNote = opts.continuationNote?.trim() ?? "";
  const omitContinuationNoteForRef = opts.omitContinuationNoteForRef ?? null;
  const appendContinuationNote = (list: ModelMessage[], includeNote: boolean): ModelMessage[] =>
    includeNote && continuationNote ? [...list, { role: "user", content: continuationNote }] : list;
  const byModel = new Map<string, ModelMessage[]>();
  const builtFor = (candidate: WakeLlmCandidate): ModelMessage[] => {
    const { target, key } = replayTargetFor(candidate);
    const includeNote = !omitContinuationNoteForRef || wakeCandidateRef(candidate) !== omitContinuationNoteForRef;
    const cacheKey = `${key}::${includeNote ? "1" : "0"}`;
    let built = byModel.get(cacheKey);
    if (!built) {
      built = appendContinuationNote(
        prepareAiSdkMessages(active, { includeImages, includeToolResultImages, timeZone, imageForModel, imageDataDir, ...noted, ...target }),
        includeNote
      );
      byModel.set(cacheKey, built);
    }
    return built;
  };
  // Who can take the history's images, judged on it before any cache mark
  // (a mark changes no image).
  const unmarked = allCandidates[0]
    ? builtFor(allCandidates[0])
    : appendContinuationNote(
        prepareAiSdkMessages(active, { includeImages, includeToolResultImages, timeZone, imageForModel, imageDataDir, ...noted }),
        true
      );
  const candidates = filterCandidatesForPromptImages(allCandidates, unmarked);
  if (candidates.length === 0) {
    throw new Error("current agent model candidates do not support image input");
  }
  // What a wake step marks its messages for. Its leader — the first candidate the images leave —
  // five minutes while it takes part and is not paused: its quiet thread is
  // sealed for an hour. A fallback five minutes too, never sealed: it answers
  // only when the leader fails, rarely twice in a row, so an hour there is
  // paid for and not read. With no sealer, a subagent's step, a compaction
  // or a seal: an hour, as before sealing.
  const sealedStep = opts.stepMarks && !deps.stepRecordingForThread?.(threadId);
  const leader = candidates[0];
  // Fixed once asked for (when the candidate's messages are built): what the
  // request sent, whatever the model's pause says after.
  const ttls = new Map<WakeLlmCandidate, AnthropicCacheTtl>();
  const cacheTtlFor = (candidate: WakeLlmCandidate): AnthropicCacheTtl => {
    let ttl = ttls.get(candidate);
    if (!ttl) {
      const seal = deps.cacheSeal;
      const short = sealedStep && seal !== undefined && (candidate === leader ? seal.shortMarksFor(candidate, threadId, { claim: opts.claimProbe === true }) : true);
      ttl = short ? "5m" : "1h";
      ttls.set(candidate, ttl);
    }
    return ttl;
  };
  const messagesFor = (candidate: WakeLlmCandidate): ModelMessage[] => withCacheMarksFor(candidate, builtFor(candidate), cacheTtlFor(candidate));
  // What the first candidate is sent: the request logged for the step.
  const messages = allCandidates[0] ? messagesFor(allCandidates[0]) : unmarked;

  const systemContent = systemContentForThread(deps.agentStore, threadId);
  // Wrap as a SystemModelMessage so we can attach cacheControl to the
  // immutable system instruction. Runtime state is stored as user-role
  // context messages, cached with the conversation by its own marks
  // (withAnthropicCacheBreakpoints).
  const system: string | SystemModelMessage = systemContent
    ? {
        role: "system" as const,
        content: systemContent,
        providerOptions: { anthropic: { cacheControl: ANTHROPIC_CACHE_CONTROL } }
      }
    : "";

  return { tools: dispatcher.registry.tools, toolSpecs: dispatcher.registry.offeredSpecs?.() ?? null, systemContent, system, candidates, messagesFor, messages, promptMaxSeq, cacheTtlFor };
}

/** Ordered turn candidates for `threadId` paired with their original route
 *  indices, skipping any ref that already failed earlier in the same wake
 *  unless every candidate has failed. */
export function resolveTurnCandidates(
  deps: ResolveTurnCandidatesDeps,
  threadId: string,
  failedRefs: ReadonlySet<string>
): IndexedTurnCandidate[] {
  let all: WakeTurnCandidate[];
  if (deps.turnCandidatesForThread) {
    all = deps.turnCandidatesForThread(threadId);
  } else {
    const llm = deps.threadLlm(threadId);
    if (llm.turnCandidates && llm.turnCandidates.length > 0) {
      all = llm.turnCandidates;
    } else {
      const acpTarget = deps.hasAcpRunner ? (deps.acpTurnForThread?.(threadId) ?? null) : null;
      if (acpTarget) {
        all = [{ kind: "acp", target: acpTarget }];
      } else {
        all = normalizeLlmCandidates(llm, deps.llmCallRecorder).map((candidate) => ({
          kind: "native" as const,
          candidate
        }));
      }
    }
  }
  if (!deps.hasAcpRunner) {
    all = all.filter((c) => c.kind === "native");
  }
  const indexed: IndexedTurnCandidate[] = all.map((candidate, originalIndex) => ({
    candidate,
    originalIndex
  }));
  if (failedRefs.size === 0 || indexed.length <= 1) return indexed;
  const remaining = indexed.filter(({ candidate }) => {
    const ref = turnCandidateRef(candidate);
    return !ref || !failedRefs.has(ref);
  });
  return remaining.length > 0 ? remaining : indexed;
}

export function filterEligibleTurnCandidates(
  remaining: readonly IndexedTurnCandidate[],
  active: readonly AgentMessage[],
  opts: {
    includeImages: boolean;
    includeToolResultImages: boolean;
    acpTurnBoundary?: CurrentTurnBoundaryOptions;
  }
): { eligible: IndexedTurnCandidate[]; promptHasImages: boolean; acpPromptHasImages: boolean } {
  const currentTurnMessages = active.slice(findCurrentTurnStartIndex(active, opts.acpTurnBoundary));
  const currentTurnHasUserImage = messagesHaveUserImages(currentTurnMessages);
  const currentTurnHasToolImage = opts.includeToolResultImages && messagesHaveToolResultImages(currentTurnMessages);
  const anyRemainingSupportsImages = remaining.some(({ candidate }) =>
    candidate.kind === "acp" ? candidate.supportsImageInput !== false : candidate.candidate.supportsImageInput !== false
  );
  // Preserve image eligibility for already-accepted current-turn user attachments
  // even after an automatic fallback makes a text-only model sticky (`includeImages=false`),
  // as long as the remaining chain still offers an image-capable candidate.
  const effectiveIncludeImages = opts.includeImages || (currentTurnHasUserImage && anyRemainingSupportsImages);
  const promptHasUserImage = effectiveIncludeImages && messagesHaveUserImages(active);
  const promptHasToolImage =
    effectiveIncludeImages && opts.includeToolResultImages && messagesHaveToolResultImages(active);
  const promptHasImages = promptHasUserImage || promptHasToolImage;
  const acpPromptHasImages = effectiveIncludeImages && (currentTurnHasUserImage || currentTurnHasToolImage);
  const eligible = promptHasImages
    ? remaining.filter(({ candidate }) => {
        if (candidate.kind === "acp") {
          return !acpPromptHasImages || candidate.supportsImageInput !== false;
        }
        if (candidate.candidate.supportsImageInput === false) return false;
        if (promptHasToolImage && candidate.candidate.supportsToolResultImages === false) return false;
        return true;
      })
    : [...remaining];
  return { eligible, promptHasImages, acpPromptHasImages };
}

export function hasUnpausedAfter(
  segments: readonly TurnCandidateSegment[],
  segmentIndex: number,
  isRefBlocked: (ref: string | null) => number | null
): boolean {
  for (let i = segmentIndex + 1; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.kind === "acp") {
      if (isRefBlocked(seg.ref) === null) return true;
    } else if (seg.candidates.some((c) => isRefBlocked(wakeCandidateRef(c)) === null)) {
      return true;
    }
  }
  return false;
}

function systemContentForThread(agentStore: AgentStore, threadId: string): string {
  const message = agentStore.getSystemMessage(threadId);
  if (!message || message.content.type !== "text") return "";
  return message.content.text;
}

function normalizeLlmCandidates(
  llm: { model: LanguageModel; llmCallRecorder?: AgentLlmCallRecorder; candidates?: WakeLlmCandidate[] },
  fallbackRecorder?: AgentLlmCallRecorder
): WakeLlmCandidate[] {
  return llm.candidates?.length
    ? llm.candidates
    : [{ model: llm.model, llmCallRecorder: llm.llmCallRecorder ?? fallbackRecorder }];
}

function filterCandidatesForPromptImages(
  candidates: WakeLlmCandidate[],
  messages: ModelMessage[]
): WakeLlmCandidate[] {
  if (!promptContainsImageInput(messages)) return candidates;
  const hasToolResultImage = promptContainsToolResultImageInput(messages);
  return candidates.filter((candidate) =>
    candidate.supportsImageInput !== false &&
    (!hasToolResultImage || candidate.supportsToolResultImages !== false)
  );
}

export function promptContainsImageInput(messages: ModelMessage[]): boolean {
  return messages.some((message) => valueContainsImageInput((message as Record<string, unknown>).content));
}

function promptContainsToolResultImageInput(messages: ModelMessage[]): boolean {
  return messages.some((message) => valueContainsToolResultImageInput((message as Record<string, unknown>).content));
}

function valueContainsImageInput(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(valueContainsImageInput);
  const record = value as Record<string, unknown>;
  if (
    record.type === "image" ||
    record.type === "image-data" ||
    record.type === "image-url" ||
    record.type === "image-file-id"
  ) {
    return true;
  }
  if (record.type === "content" && valueContainsImageInput(record.value)) return true;
  if (record.type === "tool-result" && valueContainsImageInput(record.output)) return true;
  if (record.type === "file" && isImageMediaType(record.mediaType)) return true;
  if (record.type === "media" && typeof record.mediaType === "string" && record.mediaType.startsWith("image/")) {
    return true;
  }
  return false;
}

function valueContainsToolResultImageInput(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(valueContainsToolResultImageInput);
  const record = value as Record<string, unknown>;
  if (record.type === "tool-result") return valueContainsImageInput(record.output);
  return false;
}

function isImageMediaType(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const mediaType = value.trim().toLowerCase();
  return mediaType === "image" || mediaType.startsWith("image/");
}

export function wakeErrorLogMessage(error: ReturnType<typeof toUserFacingError>): string {
  const parts = [
    error.message,
    error.category ? `category=${error.category}` : "",
    error.code ? `code=${error.code}` : "",
    error.detail && error.detail !== error.message ? `detail=${error.detail}` : ""
  ].filter(Boolean);
  return parts.join(" ");
}

export function resolveNumber(value: number | (() => number) | undefined): number | undefined {
  return typeof value === "function" ? value() : value;
}

export function throwIfCanceled(signal: AbortSignal): void {
  if (signal.aborted) throw new WakeCanceledError();
}

/** Whether the history's last word is a reply that ended its turn
 *  (endsItsTurn): a tool call still owed its result, or words the turn went
 *  on after, leave the turn going on. */
export function endedItsTurn(active: readonly AgentMessage[]): boolean {
  const last = active.findLast((message) => message.role !== "system");
  return last !== undefined && messageEndsItsTurn(last);
}

export function isAcpImageUnsupportedError(error: unknown): boolean {
  if (error instanceof AcpImageUnsupportedError) return true;
  if (error instanceof Error) {
    return /^ACP model .+ does not support image input$/i.test(error.message);
  }
  return false;
}

export function turnCandidateRef(candidate: WakeTurnCandidate): string | null {
  if (candidate.kind === "acp") {
    return candidate.target.providerName && candidate.target.model
      ? `${candidate.target.providerName}/${candidate.target.model}`
      : null;
  }
  return wakeCandidateRef(candidate.candidate);
}

/** Groups consecutive native candidates into single WakeLlmAttempts runs while
 *  preserving each candidate's original route index across ACP and native boundaries. */
export function partitionTurnCandidates(candidates: readonly IndexedTurnCandidate[]): TurnCandidateSegment[] {
  const segments: TurnCandidateSegment[] = [];
  for (const { candidate, originalIndex } of candidates) {
    if (candidate.kind === "acp") {
      segments.push({
        kind: "acp",
        target: candidate.target,
        ref: turnCandidateRef(candidate),
        originalIndex
      });
    } else {
      const prev = segments.at(-1);
      if (prev && prev.kind === "native") {
        prev.candidates.push(candidate.candidate);
        prev.originalIndices.push(originalIndex);
      } else {
        segments.push({ kind: "native", candidates: [candidate.candidate], originalIndices: [originalIndex] });
      }
    }
  }
  return segments;
}
