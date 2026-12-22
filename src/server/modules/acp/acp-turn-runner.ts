import * as path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { ResolvedProviderConfig } from "../../config/types.js";
import type { AgentMessage, AgentStore, AssistantContent, RuntimeSectionBaseline } from "../agent/agent-store.js";
import type { ToolCallReview, ToolDispatcher } from "../agent/wake-loop.js";
import type { RegisteredToolDefinition } from "../agent/tool-registry.js";
import type { AgentScope as AgentToolScope } from "../agent/tool-scope.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import type { ModelImageFitter } from "../agent/model-images.js";
import {
  messagesHaveToolResultImages,
  messagesHaveUserImages
} from "../../../shared/agent-message-types.js";
import type { RepeatFailureTracker } from "../agent/repeat-failures.js";
import type { PersonalLookupNudgeTracker } from "../agent/personal-lookup-nudge.js";
import { normalizeCompressionSummaryText } from "../agent/compression.js";
import { mcpInlineMaxBytesForPreset } from "../agent/tool-output-spool.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import { throwIfCutOff } from "../llm/output-limit-failure.js";
import { ACP_STREAM_IDLE_TIMEOUT_MS, DEFAULT_TEXT_MODEL_LLM_TIMEOUT } from "../llm/timeouts.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import { isAllowedAcpModelId } from "../../../shared/settings.js";
import {
  AcpClientManager,
  normalizeAcpError,
  supportsAcpForkSession,
  type AcpSessionMeta,
  type AcpUsageSummary,
  type ManagedAcpProcess
} from "./acp-client-manager.js";
import { AcpSessionStore, acpBackendKey } from "./acp-session-store.js";
import { selectAcpMcpServerSpec, type AcpPromptResult } from "./acp-protocol.js";
import { watchAgyPromptOutcome } from "./agy-turn-outcome.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  MandateMcpServer,
  toSessionToolDefinitions,
  type AcpMcpToolExecutionEvent
} from "./mandate-mcp-server.js";
import { CODEX_DYNAMIC_TOOL_PREFIX, codexContextWindowForThreshold } from "./codex-app-server.js";
import {
  ACP_CONTEXT_WINDOW_MIN_TOKENS,
  ACP_REPLAY_DIGEST_RESERVE_BYTES,
  ACP_TOOL_ROUTING_ADDENDUM,
  AGY_SUMMARY_PROMPT_MAX_BYTES,
  CODEX_TOOL_ROUTING_ADDENDUM,
  COMPACTION_ACP_SUFFIX,
  COMPACTION_TOOLS_DISABLED_MESSAGE,
  SIDE_CHAT_SUMMARY_ACP_SUFFIX,
  SIDE_CHAT_SUMMARY_TOOLS_DISABLED_MESSAGE,
  acpContextMetadata,
  computeConsumedTranscriptDigest,
  computeDynamicToolsDigest,
  createAcpErrorStopReasonError,
  createAcpPromptWatchdog,
  detectSilentAcpCompaction,
  extractErrorAcpUsage,
  formatRecordedAcpUsage,
  isChangesRuntimeContextMessage,
  isFullRuntimeContextMessage,
  isInitialRuntimeContextMessage,
  isSectionsRuntimeContextMessage,
  normalizeAcpUsage,
  packMessagesToContentBlocksWithMeta,
  resolveAcpContextTokens,
  type PackedAcpPrompt
} from "./acp-turn-helpers.js";

export { normalizeAcpUsage };

const MAX_BUILTIN_REJECTION_RECOVERIES = 2;
/** Legacy persisted marker from older builds that conflated missing runtime
 *  context and omitted conversation history; read conservatively as both for
 *  stored-data compatibility across upgrades. */
const LEGACY_LOSSY_DIGEST_SUFFIX = ":lossy";
/** Appended to persisted `synced_digest` when an ACP session experienced an
 *  omitted runtime-context baseline/update so warm delta turns recover it even
 *  across server restarts without forcing a cold compaction rebuild. */
const RUNTIME_LOSSY_DIGEST_SUFFIX = ":runtime-lossy";
/** Appended to persisted `synced_digest` when an ACP session omitted earlier
 *  conversation history without a complete bridging replay digest so compaction
 *  does not hide unsummarized history behind a partial warm session. */
const UNBRIDGED_DIGEST_SUFFIX = ":unbridged";
/** Appended to persisted `synced_digest` for Codex app-server sessions so
 *  `thread/resume` and `thread/fork` verify the saved rollout's dynamic tools
 *  still match Mandate's current tool catalog without a SQLite schema change. */
const TOOLS_DIGEST_PREFIX = "|tools=";

interface ParsedSyncedDigest {
  baseDigest: string | null;
  runtimeLossy: boolean;
  unbridgedHistory: boolean;
  toolsDigest: string | null;
}

function parseSyncedDigest(raw: string | null): ParsedSyncedDigest {
  if (typeof raw !== "string") {
    return { baseDigest: null, runtimeLossy: false, unbridgedHistory: false, toolsDigest: null };
  }
  let rest = raw;
  let toolsDigest: string | null = null;
  const toolsIdx = rest.indexOf(TOOLS_DIGEST_PREFIX);
  if (toolsIdx !== -1) {
    toolsDigest = rest.slice(toolsIdx + TOOLS_DIGEST_PREFIX.length) || null;
    rest = rest.slice(0, toolsIdx);
  }
  let runtimeLossy = false;
  let unbridgedHistory = false;
  while (true) {
    if (rest.endsWith(UNBRIDGED_DIGEST_SUFFIX)) {
      unbridgedHistory = true;
      rest = rest.slice(0, rest.length - UNBRIDGED_DIGEST_SUFFIX.length);
    } else if (rest.endsWith(RUNTIME_LOSSY_DIGEST_SUFFIX)) {
      runtimeLossy = true;
      rest = rest.slice(0, rest.length - RUNTIME_LOSSY_DIGEST_SUFFIX.length);
    } else if (rest.endsWith(LEGACY_LOSSY_DIGEST_SUFFIX)) {
      // Legacy `:lossy` rows may represent omitted history; treat conservatively.
      runtimeLossy = true;
      unbridgedHistory = true;
      rest = rest.slice(0, rest.length - LEGACY_LOSSY_DIGEST_SUFFIX.length);
    } else {
      break;
    }
  }
  return { baseDigest: rest, runtimeLossy, unbridgedHistory, toolsDigest };
}

function formatSyncedDigest(
  baseDigest: string,
  opts: { runtimeLossy?: boolean; unbridgedHistory?: boolean; toolsDigest?: string | null } = {}
): string {
  const withRuntimeLossy = opts.runtimeLossy
    ? `${baseDigest}${RUNTIME_LOSSY_DIGEST_SUFFIX}`
    : baseDigest;
  const withUnbridged = opts.unbridgedHistory
    ? `${withRuntimeLossy}${UNBRIDGED_DIGEST_SUFFIX}`
    : withRuntimeLossy;
  return opts.toolsDigest ? `${withUnbridged}${TOOLS_DIGEST_PREFIX}${opts.toolsDigest}` : withUnbridged;
}

interface PendingAcpForkSeed {
  sourceThreadId: string;
  sourceBackendKey: string;
  sourceAcpSessionId: string;
  sourceSyncedSeq: number;
  sourceSyncedDigest: string | null;
  sourceModelId: string | null;
  sourceThoughtLevel: string | null;
  sourceDefaultThoughtLevel: string | null;
  sourceContextTokens: number | null;
  sourceContextWindowTokens: number | null;
  sourceWasLossy: boolean;
  sourceWasUnbridged: boolean;
  sourceDynamicToolsDigest: string | null;
  sourceTurnEpoch: number;
  sideSyncedSeq: number;
  sideSyncedDigest: string;
}

export interface AcpForkTokenBaseline {
  sourceThreadId: string;
  previousInputTokens: number | null;
  previousPromptMaxSeq: number;
  contextWindowTokens: number | null;
}

/** Presets known to advertise native session forking (`session/fork` or Codex
 *  `thread/fork`) when `willReplayFullHistory` checks before process launch. */
const NATIVE_FORK_CAPABLE_PRESETS = new Set(["agy", "droid", "codex"]);

/** Thrown before prompting when an image-bearing turn reaches an ACP agent
 *  whose live capabilities (or thread policy) do not support image input. */
export class AcpImageUnsupportedError extends Error {
  constructor(modelLabel: string) {
    super(`ACP model ${modelLabel} does not support image input`);
    this.name = "AcpImageUnsupportedError";
  }
}

interface SseEmitterLike {
  emit(event: string, data: unknown): void;
  flushMessageDelta?(threadId: string, wakeId: string): void;
}

export interface AcpMidTurnSteerQueue {
  subscribe: (listener: (threadId: string) => void) => () => void;
  claimQueued: (threadId: string) => { items: unknown[]; previews: AgentMessage[] } | null;
  commitSteered: (
    threadId: string,
    items: readonly unknown[],
    wakeId: string
  ) => { written: AgentMessage[]; remaining: readonly unknown[] };
  releaseSteered: (items: readonly unknown[]) => void;
  /** Optional snapshot key representing the thread's effective route/model
   *  selection; if it changes mid-turn, steering stops so queued messages wait
   *  for normal next-turn model routing. */
  selectionKey?: (threadId: string) => string;
}

export interface AcpTurnRunnerDeps {
  agentStore: AgentStore;
  sessionStore: AcpSessionStore;
  clientManager: AcpClientManager;
  mcpServer: MandateMcpServer;
  sse: SseEmitterLike;
  midTurnSteer?: AcpMidTurnSteerQueue;
  toolReview?: ToolCallReview;
  modelImages?: ModelImageFitter;
  timeZone?: string;
  /** Grace period after `session/cancel` before force-terminating an unresponsive ACP process. */
  cancelGraceMs?: number;
  /** Maximum inactivity window (without session updates or active MCP tool calls)
   *  before terminating a stalled ACP prompt (defaults to 2 minutes, matching
   *  `ACP_STREAM_IDLE_TIMEOUT_MS`). */
  idleTimeoutMs?: number;
  /** Maximum total wall-clock duration for a single ACP compaction prompt
   *  (defaults to 8 minutes, matching native `DEFAULT_TEXT_MODEL_LLM_TIMEOUT.totalMs`). */
  compactionTotalTimeoutMs?: number;
  /** Current Mandate compaction threshold (tokens), used to size Codex app-server
   *  `model_context_window` above the threshold so Mandate compacts first. */
  compressionThresholdTokens?: () => number;
  /** Whether the selected model on `threadId` is configured to accept image inputs. */
  supportsImageForThread?: (threadId: string, target?: ResolvedProviderConfig) => boolean;
  /** Optional Activity call purpose and metadata override (e.g. `subagent_step` / `page_subagent_step`). */
  stepRecordingForThread?: (threadId: string) => { purpose: string; metadata: Record<string, unknown> } | null;
  /** Optional per-turn input reminder (e.g. duty NO_REPORT reminder) appended to non-empty prompts. */
  inputNoteForThread?: (threadId: string) => string | null;
  buildSystemPrompt: (threadId: string) => string | Promise<string>;
  buildToolScope: (threadId: string) => AgentToolScope;
  toolDefinitionsForThread: (threadId: string) => RegisteredToolDefinition[];
  toolDispatcherForThread: (threadId: string) => ToolDispatcher;
  /** Optional fast-model summarizer for conversation history omitted by Stage 2
   *  of an ACP replay prompt (never mutates SQLite; fails open to the standard
   *  omission notice on provider error or timeout). */
  summarizeOmittedReplay?: (input: {
    threadId: string;
    wakeId: string;
    omittedMessages: readonly AgentMessage[];
    omittedText: string;
    maxOutputBytes: number;
    signal: AbortSignal;
  }) => Promise<string | { text: string; truncated?: boolean } | null>;
  createCallRecorder: (target: ResolvedProviderConfig) => AgentLlmCallRecorder;
}

interface LiveAcpSession {
  backendKey: string;
  managed: ManagedAcpProcess;
  mcpToken: string;
  meta: AcpSessionMeta;
  /** Full Mandate system prompt when the ACP agent lacked sessionCapabilities.systemPrompt. */
  pendingSystemPrompt: string | null;
  /** Last applied target model/effort on this live session so compaction
   *  prioritizes the exact warm model instead of switching back to a cold sibling. */
  activeModel: string | null;
  activeReasoningEffort: string | null;
  /** Digest of dynamicTools registered on a Codex app-server thread so tool
   *  availability changes (e.g. toggling web_search) refresh the thread. */
  dynamicToolsDigest: string | null;
  /** Requested `model_context_window` passed to `thread/start` on a Codex
   *  app-server thread so compaction threshold changes refresh the thread. */
  codexContextWindow: number | null;
  /** Latest reported context window size (`usage_update.size`) for the active
   *  model on this warm session, or null when unreported. */
  contextWindowTokens: number | null;
  /** Latest measured single-step context size (`used` / resolved context) on
   *  this warm session, used to detect silent CLI-side compaction drops. */
  lastContextTokens: number | null;
  /** True if any budget-trimmed replay on this session omitted earlier
   *  conversation history without a bridging replay digest; compaction must
   *  rebuild cold (or fall back) instead of hiding unsummarized history. */
  historyOmitted: boolean;
  /** True if the static `[initial_context]` message was omitted on an earlier
   *  turn (tracked independently of newer dynamic snapshots so a later compact
   *  update cannot suppress recovering identity, skills, and memory). */
  runtimeInitialMissing: boolean;
  /** True if a full `[runtime_context]` digest was omitted on an earlier turn;
   *  the next warm turn retries the active baseline (and any trailing cumulative
   *  update) once budget allows. */
  runtimeBaselineMissing: boolean;
  /** True if a cumulative `[runtime_context update]` or per-section update was
   *  omitted on an earlier warm turn while the baseline was already delivered;
   *  the next warm turn retries missed updates once budget allows. */
  runtimeUpdateMissing: boolean;
  /** Highest `seq` of a runtime-context message delivered in a non-omitted turn
   *  on this warm session; bounds how far back recovery scans for missed clears. */
  lastRuntimeDeliveredSeq: number;
}

export interface AcpLiveSessionInfo {
  backendKey: string;
  model: string | null;
  reasoningEffort: string | null;
  contextWindowTokens?: number | null;
}

export interface AcpRunTurnInput {
  threadId: string;
  wakeId: string;
  target: ResolvedProviderConfig;
  signal: AbortSignal;
  repeatFailures?: RepeatFailureTracker;
  /** Optional personal-chat exploratory tool-call nudge tracker scoped to this wake. */
  lookupNudge?: PersonalLookupNudgeTracker;
  /** Optional Activity metadata for fallback attempts (e.g. `fallbackAttempt`, `candidateIndex`, `pausedSkipped`). */
  attemptMetadata?: Record<string, unknown>;
  /** When true, fail before prompting if the unsynced turn contains images
   *  and this ACP agent/model cannot accept image inputs (allowing a later
   *  vision-capable fallback candidate to handle the request). */
  requireImageSupport?: boolean;
  /** Optional ephemeral continuation note appended to the prompt when taking
   *  over mid-turn after completed tool calls from another model. */
  continuationNote?: string;
  /** Invoked once right before the first assistant message of this turn is
   *  persisted, allowing callers to place a boundary notice directly above it. */
  onBeforeFirstPersist?: () => void;
  /** When true, if an optimistic `session/load` returns null, clear the dead
   *  stored session, release the checked-out process, and return
   *  `sessionLoadFallback: true` so the caller can run full-replay compaction
   *  and restore runtime context outside the process checkout before retrying. */
  abortOnLoadFallback?: boolean;
  onUsage?: (inputTokens: number) => void;
  onModelStart?: (target: ResolvedProviderConfig) => void;
}

export interface AcpCompactionEvent {
  tokensBefore?: number;
  tokensAfter?: number;
  /** Highest contiguous active message seq that belonged to the pre-compaction
   *  context window, used as a memory-extraction cutoff watermark. */
  extractedThroughSeq?: number;
}

export interface AcpRunTurnOutcome {
  stepCount: number;
  notCalled?: boolean;
  /** True when an optimistic `session/load` failed and the runner returned
   *  early (with the dead stored session cleared and no process held) so the
   *  caller can recheck full-replay compaction before opening a fresh session. */
  sessionLoadFallback?: boolean;
  /** Non-null when the repeated-tool-failure tracker stopped this ACP turn. */
  stuck?: string | null;
  /** True when the ACP agent stopped due to max output tokens (`stopReason: "max_tokens"`). */
  cutOff?: boolean;
  /** Present when the external ACP CLI compacted its own context internally
   *  during this succeeded turn. */
  acpCompaction?: AcpCompactionEvent;
}

export interface AcpCompactSessionInput {
  threadId: string;
  target: ResolvedProviderConfig;
  compactPrompt: string;
  metadata?: Record<string, unknown>;
  /** When true, fail before prompting if the active transcript contains images
   *  and this ACP agent/model cannot accept image inputs (allowing an image-capable
   *  fallback to summarize without losing image context). */
  requireImageSupport?: boolean;
  /** Optional override for the total wall-clock timeout of this compaction prompt. */
  totalTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface AcpSummarizeSideChatInput {
  threadId: string;
  target: ResolvedProviderConfig;
  promptText: string;
  metadata?: Record<string, unknown>;
  /** When true, fail before prompting if the transcript contains images and
   *  this ACP model/agent cannot accept image inputs. */
  requireImageSupport?: boolean;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Drives a Mandate wake turn through an external ACP agent subprocess while
 * keeping Mandate's SQLite transcript, SSE stream, MCP tool execution,
 * ToolReviewGate, Activity call logging, and compaction lifecycle intact.
 */
export class AcpTurnRunner {
  private liveSessions = new Map<string, LiveAcpSession>();
  /** Earliest sequence of an external message that interleaved during an ACP
   *  prompt (and was therefore NOT consumed by that prompt's final reply),
   *  paired with the highest sequence consumed by that turn so any later closed
   *  turn boundary or summary supersedes a stale marker. */
  private readonly unconsumedInterleavedSeq = new Map<string, { seq: number; supersededAfterSeq: number }>();
  /** In-memory native-fork seeds recorded when a side chat copies a parent
   *  thread whose ACP session is settled; consumed or cleared on first turn. */
  private readonly pendingForkSeeds = new Map<string, PendingAcpForkSeed>();
  /** Refcounted threads currently inside `withCheckedOutProcess` so fork seed
   *  capture/execution never races with an in-flight parent turn. */
  private readonly activeTurnCounts = new Map<string, number>();
  /** Monotonic per-thread counter incremented whenever an ACP turn starts or
   *  a session is invalidated, catching parent turns that begin and finish
   *  while an asynchronous child `forkSession` RPC is in flight. */
  private readonly threadTurnEpochs = new Map<string, number>();

  constructor(private readonly deps: AcpTurnRunnerDeps) {}

  private bumpThreadTurnEpoch(threadId: string): void {
    this.threadTurnEpochs.set(threadId, (this.threadTurnEpochs.get(threadId) ?? 0) + 1);
  }

  /** Records a pending native ACP fork seed for a freshly opened side chat
   *  when its parent thread has a settled, non-diverged ACP session. */
  registerForkSeed(input: {
    parentThreadId: string;
    sideChatId: string;
    copiedSeqByOrigSeq: ReadonlyMap<number, number>;
  }): void {
    const { parentThreadId, sideChatId, copiedSeqByOrigSeq } = input;
    this.pendingForkSeeds.delete(sideChatId);
    if (this.isThreadTurnActive(parentThreadId)) return;
    const parentStored = this.deps.sessionStore.get(parentThreadId);
    if (!parentStored || parentStored.lastSyncedSeq <= 0) return;
    if (this.hasTranscriptDiverged(parentThreadId, parentStored.backendKey)) return;

    let sideSyncedSeq = 0;
    for (const [origSeq, copiedSeq] of copiedSeqByOrigSeq) {
      if (origSeq <= parentStored.lastSyncedSeq && copiedSeq > sideSyncedSeq) {
        sideSyncedSeq = copiedSeq;
      }
    }
    if (sideSyncedSeq <= 0) return;

    const sideActive = this.deps.agentStore.getActiveMessages(sideChatId);
    const sideSyncedDigest = computeConsumedTranscriptDigest(sideActive, sideSyncedSeq);
    const parsedParentDigest = parseSyncedDigest(parentStored.syncedDigest);
    const parentLive = this.liveSessions.get(parentThreadId);
    const matchingLive =
      parentLive && !parentLive.managed.closed && parentLive.backendKey === parentStored.backendKey
        ? parentLive
        : null;

    this.pendingForkSeeds.set(sideChatId, {
      sourceThreadId: parentThreadId,
      sourceBackendKey: parentStored.backendKey,
      sourceAcpSessionId: parentStored.acpSessionId,
      sourceSyncedSeq: parentStored.lastSyncedSeq,
      sourceSyncedDigest: parentStored.syncedDigest,
      sourceModelId: parentStored.modelId,
      sourceThoughtLevel: parentStored.thoughtLevel,
      sourceDefaultThoughtLevel: parentStored.defaultThoughtLevel,
      sourceContextTokens: matchingLive?.lastContextTokens ?? parentStored.lastContextTokens,
      sourceContextWindowTokens: matchingLive?.contextWindowTokens ?? null,
      sourceWasLossy: parsedParentDigest.runtimeLossy,
      sourceWasUnbridged: parsedParentDigest.unbridgedHistory,
      sourceDynamicToolsDigest: matchingLive?.dynamicToolsDigest ?? parsedParentDigest.toolsDigest,
      sourceTurnEpoch: this.threadTurnEpochs.get(parentThreadId) ?? 0,
      sideSyncedSeq,
      sideSyncedDigest
    });
  }

  /** Invalidates any persisted & in-memory ACP session for `threadId` so the
   *  next wake opens a fresh `session/new` (called after compaction). */
  invalidateSession(threadId: string): void {
    this.bumpThreadTurnEpoch(threadId);
    this.pendingForkSeeds.delete(threadId);
    const live = this.liveSessions.get(threadId);
    if (live) {
      this.deps.mcpServer.unregisterSession(live.mcpToken);
      this.deps.clientManager.releaseSession?.(live.managed, live.meta.sessionId);
      this.liveSessions.delete(threadId);
    }
    this.deps.sessionStore.clear(threadId);
  }

  /** Tears down a retired/completed thread's ACP session and subprocess
   *  (called when a subagent ends or a manager/worker thread is archived). */
  disposeThread(threadId: string): void {
    this.unconsumedInterleavedSeq.delete(threadId);
    this.invalidateSession(threadId);
    this.threadTurnEpochs.delete(threadId);
    this.deps.clientManager.terminateThread?.(threadId);
  }

  /** Returns any active interleaved-message boundary for `threadId` so scheduler
   *  candidate filtering mirrors ACP replay image eligibility. */
  getPendingInterleavedBoundary(
    threadId: string
  ): { minPendingSeq: number; minPendingSupersededAfterSeq: number } | null {
    const pending = this.unconsumedInterleavedSeq.get(threadId);
    return pending
      ? { minPendingSeq: pending.seq, minPendingSupersededAfterSeq: pending.supersededAfterSeq }
      : null;
  }

  /** Whether `threadId` currently has an active in-memory ACP session whose
   *  subprocess is still alive (indicating a warm ACP session cache). */
  hasLiveSession(threadId: string): boolean {
    const live = this.liveSessions.get(threadId);
    return Boolean(live && !live.managed.closed);
  }

  /** Identity of `threadId`'s currently alive in-memory ACP session, or null. */
  liveSessionInfo(threadId: string): AcpLiveSessionInfo | null {
    const live = this.liveSessions.get(threadId);
    if (!live || live.managed.closed) return null;
    return {
      backendKey: live.backendKey,
      model: live.activeModel,
      reasoningEffort: live.activeReasoningEffort,
      contextWindowTokens: live.contextWindowTokens
    };
  }

  /** Interactive conversation threads persist their Codex rollouts (`ephemeral: false`)
   *  so idle eviction, server restarts, and Side chat forks resume/fork natively;
   *  subagents and unknown synthetic threads remain ephemeral. */
  private shouldPersistCodexSession(threadId: string): boolean {
    const scope = this.deps.agentStore.getThreadById(threadId)?.scope;
    return scope === "personal" || scope === "manager" || scope === "worker" || scope === "side_chat";
  }

  private isThreadTurnActive(threadId: string): boolean {
    return (
      (this.activeTurnCounts.get(threadId) ?? 0) > 0 ||
      Boolean(this.deps.clientManager.hasActiveTurn?.(threadId)) ||
      Boolean(this.deps.agentStore.getRunningWakeForThread(threadId))
    );
  }

  private currentDynamicToolsDigest(threadId: string): string {
    return computeDynamicToolsDigest(toSessionToolDefinitions(this.deps.toolDefinitionsForThread(threadId)));
  }

  private effortMatchesStored(
    storedThoughtLevel: string | null,
    storedDefaultThoughtLevel: string | null,
    targetEffort: string | null | undefined
  ): boolean {
    return (
      (storedThoughtLevel === null && storedDefaultThoughtLevel === null) ||
      (!targetEffort || targetEffort === "provider-default"
        ? storedThoughtLevel === null || storedThoughtLevel === storedDefaultThoughtLevel
        : storedThoughtLevel === targetEffort)
    );
  }

  private isForkSourceStillConsistent(seed: PendingAcpForkSeed): boolean {
    if (this.isThreadTurnActive(seed.sourceThreadId)) return false;
    if ((this.threadTurnEpochs.get(seed.sourceThreadId) ?? 0) !== seed.sourceTurnEpoch) {
      return false;
    }
    const parentStored = this.deps.sessionStore.get(seed.sourceThreadId);
    if (
      !parentStored ||
      parentStored.backendKey !== seed.sourceBackendKey ||
      parentStored.acpSessionId !== seed.sourceAcpSessionId ||
      parentStored.lastSyncedSeq !== seed.sourceSyncedSeq ||
      parentStored.syncedDigest !== seed.sourceSyncedDigest
    ) {
      return false;
    }
    return !this.hasTranscriptDiverged(seed.sourceThreadId, seed.sourceBackendKey);
  }

  private evaluatePendingForkSeed(
    threadId: string,
    backendKey: string,
    preset: string | undefined,
    targetModel: string | undefined,
    targetEffort: string | null | undefined,
    currentToolsDigest: string | null
  ): PendingAcpForkSeed | null {
    const seed = this.pendingForkSeeds.get(threadId);
    if (!seed || seed.sourceBackendKey !== backendKey) return null;
    if (preset === "grok") return null;
    if (!this.isForkSourceStillConsistent(seed)) return null;

    const parentStored = this.deps.sessionStore.get(seed.sourceThreadId);
    if (!parentStored) return null;
    if (preset === "codex") {
      if (parentStored.supportsLoadSession !== true) return null;
      if (!seed.sourceDynamicToolsDigest || seed.sourceDynamicToolsDigest !== currentToolsDigest) {
        return null;
      }
    }
    if (seed.sourceModelId !== null && targetModel && seed.sourceModelId !== targetModel) {
      return null;
    }
    if (!this.effortMatchesStored(seed.sourceThoughtLevel, seed.sourceDefaultThoughtLevel, targetEffort)) {
      return null;
    }
    const sideActive = this.deps.agentStore.getActiveMessages(threadId);
    if (computeConsumedTranscriptDigest(sideActive, seed.sideSyncedSeq) !== seed.sideSyncedDigest) {
      return null;
    }
    return seed;
  }

  /** Returns the inherited context baseline for a fresh side chat that is
   *  eligible for native ACP forking on `target`, so pre-turn compaction gates
   *  measure from the parent's native context size instead of re-estimating the
   *  entire copied transcript before the first forked turn. */
  pendingForkBaseline(threadId: string, target: ResolvedProviderConfig): AcpForkTokenBaseline | null {
    if (!target.acp?.preset || !NATIVE_FORK_CAPABLE_PRESETS.has(target.acp.preset)) return null;
    const live = this.liveSessions.get(threadId);
    if (live && !live.managed.closed) return null;
    const backendKey = acpBackendKey(target.providerName, target.acp);
    const stored = this.deps.sessionStore.get(threadId);
    if (stored && stored.backendKey === backendKey && stored.lastSyncedSeq > 0) return null;
    const toolsDigest =
      target.acp.preset === "codex" ? this.currentDynamicToolsDigest(threadId) : null;
    const forkSeed = this.evaluatePendingForkSeed(
      threadId,
      backendKey,
      target.acp.preset,
      target.model,
      target.reasoningEffort,
      toolsDigest
    );
    if (!forkSeed) return null;
    return {
      sourceThreadId: forkSeed.sourceThreadId,
      previousInputTokens: forkSeed.sourceContextTokens,
      previousPromptMaxSeq: forkSeed.sideSyncedSeq,
      contextWindowTokens: forkSeed.sourceContextWindowTokens
    };
  }

  /** Whether running `target` on `threadId` right now is expected to open a
   *  fresh `session/new` that replays the full active SQLite transcript.
   *  Idle-evicted or post-restart sessions on `session/load` / `thread/resume`-
   *  capable backends (and fresh side chats with an eligible native fork seed)
   *  return `false` so the pre-turn gate does not force premature compaction
   *  before native resume/fork is attempted. */
  willReplayFullHistory(threadId: string, target: ResolvedProviderConfig): boolean {
    if (!target.acp) return false;
    const backendKey = acpBackendKey(target.providerName, target.acp);
    const live = this.liveSessions.get(threadId);
    if (!live || live.managed.closed) {
      if (target.acp.preset === "grok") return true;
      const stored = this.deps.sessionStore.get(threadId);
      if (stored && stored.backendKey === backendKey && stored.lastSyncedSeq > 0) {
        if (this.hasTranscriptDiverged(threadId, backendKey)) return true;
        if (stored.modelId !== null && stored.modelId !== target.model) return true;
        if (!this.effortMatchesStored(stored.thoughtLevel, stored.defaultThoughtLevel, target.reasoningEffort)) {
          return true;
        }
        if (target.acp.preset === "codex") {
          if (stored.supportsLoadSession !== true) return true;
          const storedTools = parseSyncedDigest(stored.syncedDigest).toolsDigest;
          return !storedTools || storedTools !== this.currentDynamicToolsDigest(threadId);
        }
        if (stored.supportsLoadSession === true) return false;
        if (stored.supportsLoadSession === false) return true;
        // Legacy rows written before `supports_load_session` existed: `agy`
        // always advertises `loadSession: true`; other presets stay conservative
        // until their next session records the actual capability.
        return target.acp.preset !== "agy";
      }
      if (target.acp.preset && NATIVE_FORK_CAPABLE_PRESETS.has(target.acp.preset)) {
        const toolsDigest =
          target.acp.preset === "codex" ? this.currentDynamicToolsDigest(threadId) : null;
        const forkSeed = this.evaluatePendingForkSeed(
          threadId,
          backendKey,
          target.acp.preset,
          target.model,
          target.reasoningEffort,
          toolsDigest
        );
        if (forkSeed) return false;
      }
      return true;
    }
    if (live.backendKey !== backendKey) return true;
    if (this.hasTranscriptDiverged(threadId, backendKey)) return true;
    if (live.activeModel !== target.model || live.activeReasoningEffort !== (target.reasoningEffort ?? null)) {
      return true;
    }
    if (
      live.managed.config.preset === "codex" &&
      (computeDynamicToolsDigest(this.deps.mcpServer.listSessionTools(live.mcpToken)) !== live.dynamicToolsDigest ||
        codexContextWindowForThreshold(this.deps.compressionThresholdTokens?.()) !== live.codexContextWindow)
    ) {
      return true;
    }
    return false;
  }

  private hasTranscriptDiverged(threadId: string, backendKey: string): boolean {
    const preStored = this.deps.sessionStore.get(threadId);
    if (
      !preStored ||
      preStored.backendKey !== backendKey ||
      preStored.lastSyncedSeq <= 0 ||
      preStored.syncedDigest === null
    ) {
      return false;
    }
    const preCheckMessages = this.deps.agentStore.getActiveMessages(threadId);
    return (
      computeConsumedTranscriptDigest(preCheckMessages, preStored.lastSyncedSeq) !==
      parseSyncedDigest(preStored.syncedDigest).baseDigest
    );
  }

  /**
   * Produces a context-compaction summary on `threadId`'s ACP session (riding
   * its warm session cache when already loaded), with all MCP tool execution
   * blocked during the compaction prompt and no transcript/SSE side effects.
   * Always invalidates the ACP session before returning so the compaction
   * prompt never lingers in session state.
   */
  async compactSession(input: AcpCompactSessionInput): Promise<{ summaryText: string }> {
    const signal = input.signal ?? new AbortController().signal;
    const result = await this.withCheckedOutProcess({
      threadId: input.threadId,
      target: input.target,
      signal,
      run: (backendKey, managed) =>
        this.summarizeSessionWithProcess(
          {
            threadId: input.threadId,
            target: input.target,
            promptText: `${input.compactPrompt}${COMPACTION_ACP_SUFFIX}`,
            disabledToolsMessage: COMPACTION_TOOLS_DISABLED_MESSAGE,
            purpose: "agent_compression",
            wakePrefix: "compact",
            label: "ACP compaction",
            extraMetadata: { ...(input.metadata ?? {}), acpCompaction: true },
            requireImageSupport: input.requireImageSupport,
            totalTimeoutMs: input.totalTimeoutMs,
            throwOnCutOff: true,
            transformText: normalizeCompressionSummaryText
          },
          backendKey,
          managed,
          signal
        )
    });
    return { summaryText: result.text };
  }

  /**
   * Produces a side-chat hand-off summary on `threadId`'s ACP session (riding
   * its warm session cache when already loaded), with all MCP tools blocked and
   * no transcript/SSE side effects. Always invalidates the ACP session before
   * returning so the summary prompt never lingers if the user cancels Send.
   */
  async summarizeSideChat(input: AcpSummarizeSideChatInput): Promise<{ text: string; cutOff: boolean }> {
    const signal = input.signal ?? new AbortController().signal;
    return this.withCheckedOutProcess({
      threadId: input.threadId,
      target: input.target,
      signal,
      run: (backendKey, managed) =>
        this.summarizeSessionWithProcess(
          {
            threadId: input.threadId,
            target: input.target,
            promptText: `${input.promptText}${SIDE_CHAT_SUMMARY_ACP_SUFFIX}`,
            disabledToolsMessage: SIDE_CHAT_SUMMARY_TOOLS_DISABLED_MESSAGE,
            purpose: "side_chat",
            wakePrefix: "side_chat",
            label: "ACP side chat summary",
            extraMetadata: { ...(input.metadata ?? {}), acpSideChatSummary: true },
            requireImageSupport: input.requireImageSupport,
            totalTimeoutMs: input.totalTimeoutMs,
            throwOnCutOff: false
          },
          backendKey,
          managed,
          signal
        )
    });
  }

  private async summarizeSessionWithProcess(
    input: {
      threadId: string;
      target: ResolvedProviderConfig;
      promptText: string;
      disabledToolsMessage: string;
      purpose: "agent_compression" | "side_chat";
      wakePrefix: string;
      label: string;
      extraMetadata: Record<string, unknown>;
      requireImageSupport?: boolean;
      totalTimeoutMs?: number;
      throwOnCutOff: boolean;
      transformText?: (raw: string) => string;
    },
    backendKey: string,
    managed: ManagedAcpProcess,
    signal: AbortSignal
  ): Promise<{ text: string; cutOff: boolean }> {
    const { threadId, target } = input;
    if (signal.aborted) throw new WakeCanceledError();

    const activeMessages = this.deps.agentStore.getActiveMessages(threadId);
    const supportsImages =
      Boolean(managed.initResult.agentCapabilities?.promptCapabilities?.image) &&
      (this.deps.supportsImageForThread?.(threadId, target) ?? true);
    if (
      input.requireImageSupport &&
      !supportsImages &&
      (messagesHaveUserImages(activeMessages) || messagesHaveToolResultImages(activeMessages))
    ) {
      throw new AcpImageUnsupportedError(target.modelRef || target.model);
    }

    // Keep live/resumed warm sessions in place for compaction when history is
    // complete or bridged by a replay digest (including after Stage 1 tool
    // compaction or omitted runtime context). Only rebuild cold when earlier
    // omitted conversation history could not be bridged by a digest, so
    // compaction never hides unsummarized history behind an incomplete summary.
    let { live, freshSession } = await this.prepareSessionForTarget({
      threadId,
      backendKey,
      managed,
      target,
      signal,
      invalidateOnAbort: true,
      allowContextWindowDrift: true
    });
    if (!freshSession && live.historyOmitted) {
      this.invalidateSession(threadId);
      ({ live, freshSession } = await this.prepareSessionForTarget({
        threadId,
        backendKey,
        managed,
        target,
        signal,
        invalidateOnAbort: true,
        allowContextWindowDrift: true
      }));
    }

    const stored = this.deps.sessionStore.get(threadId);
    const sinceSeq = freshSession ? 0 : (stored?.lastSyncedSeq ?? 0);
    const unsynced = activeMessages.filter((msg) => msg.seq > sinceSeq && msg.role !== "system");
    let unsyncedBlocks: acp.ContentBlock[] = [];
    if (unsynced.length > 0) {
      const catchingUpExternalTurn =
        !freshSession && unsynced.some((m) => m.role === "assistant" || m.role === "tool");
      try {
        const packed = await this.packMessagesToContentBlocksWithMeta(
          unsynced,
          freshSession,
          supportsImages,
          live.pendingSystemPrompt ?? undefined,
          {
            // Never silently omit history during compaction/summary: tools are
            // disabled, so omitted turns would vanish from the replacement range.
            // On `agy`, fail fast above its 192 KB single-prompt cliff so the
            // controller falls back to native compaction instead of truncating.
            maxPromptBytes:
              managed.config.preset === "agy" ? AGY_SUMMARY_PROMPT_MAX_BYTES : Number.POSITIVE_INFINITY,
            reserveBytes: Buffer.byteLength(input.promptText, "utf8") + 2,
            includeHistoricalImages: true,
            allowHistoryOmission: false,
            catchingUpExternalTurn,
            runtimeSectionBaseline: (freshSession || catchingUpExternalTurn)
              ? (this.deps.agentStore.getRuntimeSectionBaseline?.(threadId) ?? null)
              : null
          }
        );
        unsyncedBlocks = packed.blocks;
      } catch (err) {
        this.invalidateSession(threadId);
        throw err;
      }
    }
    if (signal.aborted) {
      this.invalidateSession(threadId);
      throw new WakeCanceledError();
    }
    const promptBlocks: acp.ContentBlock[] = [
      ...unsyncedBlocks,
      { type: "text", text: input.promptText }
    ];

    const recorder = this.deps.createCallRecorder(target);
    const baseCallMetadata: Record<string, unknown> = {
      ...input.extraMetadata,
      threadScope: this.deps.agentStore.getThreadById(threadId)?.scope ?? null,
      acpSessionId: live.meta.sessionId,
      acpProvider: target.providerName
    };
    const startedAt = Date.now();
    let firstTokenAt: number | null = null;
    let bufferedText = "";
    let contextTokens: number | null = null;
    let normalizedUsage: AcpUsageSummary | undefined;

    const idleTimeoutMs = this.deps.idleTimeoutMs ?? ACP_STREAM_IDLE_TIMEOUT_MS;
    const totalTimeoutMs =
      input.totalTimeoutMs ??
      this.deps.compactionTotalTimeoutMs ??
      DEFAULT_TEXT_MODEL_LLM_TIMEOUT.totalMs;
    const watchdog = this.createPromptWatchdog({
      managed,
      sessionId: live.meta.sessionId,
      signal,
      idleTimeoutMs,
      idleTimeoutMessage: `${input.label} timed out after ${idleTimeoutMs}ms without activity`,
      totalTimeoutMs,
      totalTimeoutMessage: `${input.label} exceeded total timeout of ${totalTimeoutMs}ms`
    });

    // Block all Mandate MCP tool executions while summarizing so summary calls
    // remain strictly side-effect-free and write nothing to the transcript.
    this.deps.mcpServer.bindTurn(live.mcpToken, {
      wakeId: `${input.wakePrefix}_${startedAt}`,
      signal,
      toolReview: {
        reviewStep: async (_tid, _wid, calls) =>
          new Map(calls.map((call) => [call.toolCallId, input.disabledToolsMessage]))
      }
    });

    const unsubscribe = this.deps.clientManager.subscribeSession(managed, live.meta.sessionId, (update) => {
      watchdog.resetIdleTimer();
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = update.content;
        if (content.type === "text" && content.text) {
          if (firstTokenAt === null) firstTokenAt = Date.now();
          bufferedText += content.text;
        }
      } else if (update.sessionUpdate === "agent_thought_chunk") {
        if (firstTokenAt === null) firstTokenAt = Date.now();
      } else if (update.sessionUpdate === "usage_update") {
        const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : null;
        if (used !== null && used > 0) contextTokens = used;
      }
    });

    const onAbort = () => watchdog.armCancelGrace(() => new WakeCanceledError());
    signal.addEventListener("abort", onAbort, { once: true });

    const callId = recorder.startCall({
      purpose: input.purpose,
      scopeType: "agent_thread",
      scopeId: threadId,
      metadata: baseCallMetadata
    });

    try {
      watchdog.resetIdleTimer();
      watchdog.armTotalTimer();
      const checkAgyOutcome = watchAgyPromptOutcome(managed.config, live.meta.sessionId);
      const promptPromise = this.deps.clientManager.prompt(managed, live.meta.sessionId, promptBlocks);
      promptPromise.catch(() => {});
      const promptResult = await Promise.race([promptPromise, watchdog.stallPromise]);
      normalizedUsage = promptResult.usage ? normalizeAcpUsage(promptResult.usage) : undefined;
      contextTokens = resolveAcpContextTokens({
        streamedContextTokens: contextTokens,
        promptContextTokens: promptResult.contextTokens,
        usage: normalizedUsage
      });
      if (signal.aborted || promptResult.stopReason === "cancelled") {
        throw new WakeCanceledError();
      }
      const cutOff = promptResult.stopReason === "max_tokens";
      if (cutOff && input.throwOnCutOff) {
        throwIfCutOff({
          finishReason: "length",
          firstOutputMs: firstTokenAt !== null ? firstTokenAt - startedAt : null
        });
      }
      const agyOutcomeError = checkAgyOutcome({
        stopReason: promptResult.stopReason,
        bufferedText
      });
      if (agyOutcomeError) {
        throw agyOutcomeError;
      }
      const stopReasonError = createAcpErrorStopReasonError(promptResult, input.label);
      if (stopReasonError) {
        throw stopReasonError;
      }
      if (promptResult.stopReason !== "end_turn" && !cutOff) {
        throw new Error(`${input.label} stopped with ${promptResult.stopReason}`);
      }
      // Validate/normalize output before recording success so an empty compaction
      // summary is recorded as failed in Activity.
      const finalText = input.transformText ? input.transformText(bufferedText) : bufferedText;
      recorder.finishCall(callId, {
        status: "succeeded",
        result: { finishReason: cutOff ? "length" : promptResult.stopReason },
        metadata: {
          ...baseCallMetadata,
          ...acpContextMetadata(contextTokens, normalizedUsage)
        },
        usage: formatRecordedAcpUsage(normalizedUsage, contextTokens),
        ttftMs: firstTokenAt !== null ? firstTokenAt - startedAt : null,
        latencyMs: Date.now() - startedAt
      });
      return { text: finalText, cutOff };
    } catch (err) {
      const canceled = err instanceof WakeCanceledError || signal.aborted;
      const normalizedErr = canceled ? new WakeCanceledError() : normalizeAcpError(err);
      const catchUsage = normalizedUsage ?? extractErrorAcpUsage(err);
      const catchContextTokens = resolveAcpContextTokens({
        streamedContextTokens: contextTokens,
        usage: catchUsage
      });
      recorder.finishCall(callId, {
        status: "failed",
        error: normalizedErr,
        metadata: {
          ...baseCallMetadata,
          ...acpContextMetadata(catchContextTokens, catchUsage)
        },
        usage: formatRecordedAcpUsage(catchUsage, catchContextTokens),
        ttftMs: firstTokenAt !== null ? firstTokenAt - startedAt : null,
        latencyMs: Date.now() - startedAt
      });
      throw normalizedErr;
    } finally {
      watchdog.dispose();
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
      this.deps.mcpServer.bindTurn(live.mcpToken, null);
      await this.deps.mcpServer.drainTurn(live.mcpToken);
      // Always invalidate after a summary attempt (whether it succeeded or
      // failed) so the summary prompt never pollutes future turns.
      this.invalidateSession(threadId);
    }
  }

  async runTurn(input: AcpRunTurnInput): Promise<AcpRunTurnOutcome> {
    const initialSelection = {
      version: this.deps.agentStore.threadModelSelectionVersion(input.threadId),
      settings: this.deps.agentStore.threadModelSettings(input.threadId),
      key: this.deps.midTurnSteer?.selectionKey?.(input.threadId) ?? null
    };
    return this.withCheckedOutProcess({
      threadId: input.threadId,
      target: input.target,
      signal: input.signal,
      beforeEnsure: () => input.onModelStart?.(input.target),
      run: (backendKey, managed) => this.runTurnWithProcess(input, backendKey, managed, initialSelection)
    });
  }

  private async runTurnWithProcess(
    input: AcpRunTurnInput,
    backendKey: string,
    managed: ManagedAcpProcess,
    initialSelection: {
      version: number;
      settings: ReturnType<AgentStore["threadModelSettings"]>;
      key: string | null;
    }
  ): Promise<AcpRunTurnOutcome> {
    const { threadId, wakeId, target, signal } = input;
    if (signal.aborted) throw new WakeCanceledError();

    const prepared = await this.prepareSessionForTarget({
      threadId,
      backendKey,
      managed,
      target,
      signal,
      invalidateOnAbort: false,
      abortOnLoadFallback: input.abortOnLoadFallback
    });
    if ("sessionLoadFallback" in prepared) {
      return { stepCount: 0, sessionLoadFallback: true };
    }
    const { live, freshSession } = prepared;

    const activeMessages = this.deps.agentStore.getActiveMessages(threadId);
    const stored = this.deps.sessionStore.get(threadId);
    const sinceSeq = freshSession ? 0 : (stored?.lastSyncedSeq ?? 0);
    // Include ALL non-system messages not yet in this ACP session — including
    // intervening assistant replies and tool exchanges produced while another
    // model was selected on the thread.
    const unsynced = activeMessages.filter((msg) => msg.seq > sinceSeq && msg.role !== "system");

    if (unsynced.length === 0) {
      return { stepCount: 0, notCalled: true };
    }

    const supportsImages =
      Boolean(managed.initResult.agentCapabilities?.promptCapabilities?.image) &&
      (this.deps.supportsImageForThread?.(threadId, target) ?? true);
    // If an earlier budget-trimmed turn omitted `[initial_context]`, its
    // runtime-context baseline, or an incremental update, retry the missing
    // pieces on the next warm turn even if runtime state has not changed since.
    let messagesToPack = unsynced;
    if (
      !freshSession &&
      (live.runtimeInitialMissing || live.runtimeBaselineMissing || live.runtimeUpdateMissing)
    ) {
      const unsyncedHasInitial = unsynced.some(isInitialRuntimeContextMessage);
      if (!unsyncedHasInitial) {
        const unsyncedHasFull = unsynced.some(isFullRuntimeContextMessage);
        const unsyncedHasLegacyChanges = unsynced.some(
          (m) => isChangesRuntimeContextMessage(m) && !isSectionsRuntimeContextMessage(m)
        );
        const missingInitialMsg = live.runtimeInitialMissing
          ? activeMessages.findLast(
              (m) => m.role !== "system" && m.seq <= sinceSeq && isInitialRuntimeContextMessage(m)
            )
          : undefined;
        // When recovering a missing `[initial_context]` without a newer full
        // snapshot in `unsynced`, also include the active baseline/section
        // updates after it so `selectReplayMessages` strips any stale state
        // embedded in the old `[initial_context]` instead of re-sending it.
        const needBaselineReplay =
          (live.runtimeBaselineMissing || Boolean(missingInitialMsg)) && !unsyncedHasFull;
        if (needBaselineReplay) {
          const baselineMsg = activeMessages.findLast(
            (m) => m.role !== "system" && m.seq <= sinceSeq && isFullRuntimeContextMessage(m)
          );
          if (baselineMsg) {
            const baselineIsInitial = isInitialRuntimeContextMessage(baselineMsg);
            const initialMsg = !baselineIsInitial
              ? activeMessages.findLast(
                  (m) =>
                    m.role !== "system" &&
                    m.seq < baselineMsg.seq &&
                    isInitialRuntimeContextMessage(m)
                )
              : undefined;
            const preFloor = Math.max(initialMsg?.seq ?? 0, live.lastRuntimeDeliveredSeq);
            const preBaselineSectionUpdates = baselineIsInitial
              ? []
              : activeMessages.filter(
                  (m) =>
                    m.role !== "system" &&
                    m.seq > preFloor &&
                    m.seq < baselineMsg.seq &&
                    isSectionsRuntimeContextMessage(m)
                );
            const postBaselineSectionUpdates = activeMessages.filter(
              (m) =>
                m.role !== "system" &&
                m.seq > baselineMsg.seq &&
                m.seq <= sinceSeq &&
                isSectionsRuntimeContextMessage(m)
            );
            const latestLegacyChanges =
              postBaselineSectionUpdates.length === 0 && !unsyncedHasLegacyChanges
                ? activeMessages.findLast(
                    (m) =>
                      m.role !== "system" &&
                      m.seq > baselineMsg.seq &&
                      m.seq <= sinceSeq &&
                      isChangesRuntimeContextMessage(m) &&
                      !isSectionsRuntimeContextMessage(m)
                  )
                : undefined;
            messagesToPack = [
              ...(initialMsg ? [initialMsg] : []),
              ...preBaselineSectionUpdates,
              baselineMsg,
              ...postBaselineSectionUpdates,
              ...(latestLegacyChanges ? [latestLegacyChanges] : []),
              ...unsynced
            ];
          }
        } else {
          const latestInitialSeq =
            activeMessages.findLast(
              (m) => m.role !== "system" && m.seq <= sinceSeq && isInitialRuntimeContextMessage(m)
            )?.seq ?? 0;
          const sectionFloor = Math.max(latestInitialSeq, live.lastRuntimeDeliveredSeq);
          const priorSectionUpdates =
            live.runtimeBaselineMissing || live.runtimeUpdateMissing
              ? activeMessages.filter(
                  (m) =>
                    m.role !== "system" &&
                    m.seq > sectionFloor &&
                    m.seq <= sinceSeq &&
                    isSectionsRuntimeContextMessage(m)
                )
              : [];
          const prefix: AgentMessage[] = [];
          if (missingInitialMsg) prefix.push(missingInitialMsg);
          if (priorSectionUpdates.length > 0) {
            // Carry forward undelivered per-section updates (including clears)
            // even when `unsynced` holds a newer compact snapshot.
            prefix.push(...priorSectionUpdates);
          } else if (
            live.runtimeUpdateMissing &&
            !live.runtimeBaselineMissing &&
            !unsyncedHasFull &&
            !unsyncedHasLegacyChanges
          ) {
            const latestBaselineSeq =
              activeMessages.findLast(
                (m) => m.role !== "system" && m.seq <= sinceSeq && isFullRuntimeContextMessage(m)
              )?.seq ?? 0;
            const latestChangesMsg = activeMessages.findLast(
              (m) =>
                m.role !== "system" &&
                m.seq > latestBaselineSeq &&
                m.seq <= sinceSeq &&
                isChangesRuntimeContextMessage(m)
            );
            if (latestChangesMsg) {
              prefix.push(latestChangesMsg);
            }
          }
          if (prefix.length > 0) {
            messagesToPack = [...prefix, ...unsynced];
          }
        }
      }
    }
    const wake = this.deps.agentStore.getWakeById(wakeId);
    const activeWakeIds = [wakeId, ...(wake?.metadata?.recovery?.wakeIds ?? [])];
    const pendingInterleaved = this.unconsumedInterleavedSeq.get(threadId) ?? null;
    const minPendingSeq = pendingInterleaved?.seq ?? null;
    // When returning to a warm ACP session after one or more turns executed
    // outside this session (e.g. a native model turn), include any saved
    // self-write baseline so the resumed session receives full post-write state
    // even when intervening tool-call arguments are truncated in catch-up replay.
    const catchingUpExternalTurn =
      !freshSession && unsynced.some((m) => m.role === "assistant" || m.role === "tool");
    const inputNote = this.deps.inputNoteForThread?.(threadId) ?? null;
    const hasChatHistory = this.deps.toolDefinitionsForThread(threadId).some((def) => def.name === "chat_history");
    const summarizeOmittedReplay = this.deps.summarizeOmittedReplay;
    const packed = await this.packMessagesToContentBlocksWithMeta(
      messagesToPack,
      freshSession,
      supportsImages,
      live.pendingSystemPrompt ?? undefined,
      {
        runtimeBaselineMissing: !freshSession && live.runtimeBaselineMissing,
        runtimeUpdateMissing: !freshSession && live.runtimeUpdateMissing,
        triggerMessageId: wake?.triggerMessageId ?? null,
        minPendingSeq,
        minPendingSupersededAfterSeq: pendingInterleaved?.supersededAfterSeq ?? null,
        activeWakeIds,
        ...(input.continuationNote ? { continuationNote: input.continuationNote } : {}),
        ...(inputNote ? { inputNote } : {}),
        hasChatHistory,
        catchingUpExternalTurn,
        ...(summarizeOmittedReplay
          ? {
              reserveOmittedDigestBytes: ACP_REPLAY_DIGEST_RESERVE_BYTES,
              skipOmittedDigestOnUnsupportedImages: Boolean(input.requireImageSupport && !supportsImages),
              summarizeOmittedHistory: ({ omittedMessages, omittedText, maxDigestBytes }) =>
                summarizeOmittedReplay({
                  threadId,
                  wakeId,
                  omittedMessages,
                  omittedText,
                  maxOutputBytes: maxDigestBytes,
                  signal
                })
            }
          : {}),
        runtimeSectionBaseline: (
          freshSession ||
          live.runtimeInitialMissing ||
          live.runtimeBaselineMissing ||
          live.runtimeUpdateMissing ||
          catchingUpExternalTurn
        )
          ? (this.deps.agentStore.getRuntimeSectionBaseline?.(threadId) ?? null)
          : null
      }
    );
    if (input.requireImageSupport && !supportsImages && packed.hasEligibleImages) {
      throw new AcpImageUnsupportedError(target.modelRef || target.model);
    }
    const blocks = packed.blocks;
    if (signal.aborted) throw new WakeCanceledError();
    if (blocks.length === 0) {
      return { stepCount: 0, notCalled: true };
    }

    const initialPromptMaxSeq = unsynced.reduce((max, m) => Math.max(max, m.seq), sinceSeq);
    const recording = this.deps.stepRecordingForThread?.(threadId) ?? null;
    const purpose = recording?.purpose ?? "agent_wake_step";
    const baseCallMetadata = {
      ...(recording?.metadata ?? {}),
      ...(input.attemptMetadata ?? {}),
      wakeId,
      threadScope: this.deps.agentStore.getThreadById(threadId)?.scope ?? null,
      wakeReason: this.deps.agentStore.getWakeById(wakeId)?.reason ?? null,
      promptMaxSeq: initialPromptMaxSeq,
      acpSessionId: live.meta.sessionId,
      acpProvider: target.providerName
    };
    const recorder = this.deps.createCallRecorder(target);
    let attemptStartedAt = Date.now();
    let attemptFirstTokenAt: number | null = null;
    let bufferedText = "";
    let stepCount = 0;
    let firedBeforeFirstPersist = false;
    const ownSeqs = new Set<number>();

    const flushBufferedAssistantText = (
      extraToolCall?: AcpMcpToolExecutionEvent["call"],
      opts?: { endTurn?: boolean }
    ) => {
      const text = bufferedText;
      bufferedText = "";
      if (text) this.deps.sse.flushMessageDelta?.(threadId, wakeId);
      if (!text && !extraToolCall) return;
      if (!firedBeforeFirstPersist) {
        firedBeforeFirstPersist = true;
        input.onBeforeFirstPersist?.();
      }
      const content: AssistantContent = { type: "assistant" };
      if (text) content.text = text;
      if (extraToolCall) content.toolCalls = [extraToolCall];
      if (opts?.endTurn === false) content.endTurn = false;
      content.writtenBy = { provider: target.providerName, model: target.model };
      const msg = this.deps.agentStore.appendMessage({
        threadId,
        role: "assistant",
        source: "self",
        wakeId,
        content
      });
      ownSeqs.add(msg.seq);
      this.deps.sse.emit(SSE_EVENTS.agentMessageAppended, { threadId, message: msg });
      stepCount++;
    };

    const idleTimeoutMs = this.deps.idleTimeoutMs ?? ACP_STREAM_IDLE_TIMEOUT_MS;
    let activeToolCalls = 0;
    let stuckReason: string | null = null;
    const watchdog = this.createPromptWatchdog({
      managed,
      sessionId: live.meta.sessionId,
      signal,
      idleTimeoutMs,
      idleTimeoutMessage: `ACP prompt timed out after ${idleTimeoutMs}ms without activity`,
      canArmIdle: () => activeToolCalls === 0 && stuckReason === null
    });
    const armCancelGrace = (reason: "abort" | "stuck") => {
      watchdog.armCancelGrace(() => (
        reason === "stuck" && stuckReason ? new Error(stuckReason) : new WakeCanceledError()
      ));
    };

    let attemptContextTokens: number | null = null;
    let attemptContextWindowTokens: number | null = live.contextWindowTokens;
    let attemptPeakContextTokens: number | null = freshSession ? null : live.lastContextTokens;
    let attemptSawCliCompaction = false;
    let compactionTokensBefore: number | null = null;
    let compactionTokensAfter: number | null = null;
    let compactionCutoffSeq: number | null = null;
    const currentConsumedSeq = () => {
      let max = sinceSeq;
      for (const m of unsynced) {
        if (m.seq > max) max = m.seq;
      }
      for (const seq of ownSeqs) {
        if (seq > max) max = seq;
      }
      return max;
    };
    let rejectedInAttempt: string[] = [];
    let sawProgressSinceLastRejection = false;

    const steerQueue = this.deps.midTurnSteer;
    const steerSupported = Boolean(steerQueue && this.deps.clientManager.canSteer?.(managed));
    const isSelectionUnchanged = () => {
      if (this.deps.agentStore.threadModelSelectionVersion(threadId) !== initialSelection.version) {
        return false;
      }
      const curSettings = this.deps.agentStore.threadModelSettings(threadId);
      if (
        curSettings.reasoningEffort !== initialSelection.settings.reasoningEffort ||
        curSettings.serviceTier !== initialSelection.settings.serviceTier
      ) {
        return false;
      }
      if (initialSelection.key !== null && steerQueue?.selectionKey?.(threadId) !== initialSelection.key) {
        return false;
      }
      return true;
    };
    let promptActive = false;
    let steerDisabled = false;
    let steerChain: Promise<void> = Promise.resolve();
    const pendingSteerCommits: Array<readonly unknown[]> = [];
    const failedSteerCommits: Array<readonly unknown[]> = [];
    const flushPendingSteerCommits = () => {
      if (!steerQueue || pendingSteerCommits.length === 0 || activeToolCalls > 0) return;
      while (pendingSteerCommits.length > 0 && activeToolCalls === 0) {
        const items = pendingSteerCommits.shift()!;
        if (promptActive && !signal.aborted && bufferedText) {
          const snapshot = bufferedText;
          try {
            flushBufferedAssistantText(undefined, { endTurn: false });
          } catch {
            // Preserve both the pre-steer assistant text and accepted steer
            // batch on SQLite contention so recovery handles them cleanly.
            bufferedText = snapshot + bufferedText;
            steerDisabled = true;
            shouldInvalidateSession = true;
            failedSteerCommits.push(items);
            continue;
          }
        }
        const { written, remaining } = steerQueue.commitSteered(threadId, items, wakeId);
        for (const msg of written) {
          ownSeqs.add(msg.seq);
        }
        if (remaining.length > 0) {
          // Stop further mid-turn steering for this turn so already-accepted
          // input is never retransmitted while persistence recovers.
          steerDisabled = true;
          shouldInvalidateSession = true;
          failedSteerCommits.push(remaining);
        }
      }
    };
    const retryFailedSteerCommits = (releaseOnFailure: boolean) => {
      if (!steerQueue || failedSteerCommits.length === 0) return;
      const batches = failedSteerCommits.splice(0, failedSteerCommits.length);
      for (const items of batches) {
        const { written, remaining } = steerQueue.commitSteered(threadId, items, wakeId);
        for (const msg of written) {
          ownSeqs.add(msg.seq);
        }
        if (remaining.length > 0) {
          shouldInvalidateSession = true;
          if (releaseOnFailure) {
            steerQueue.releaseSteered(remaining);
          } else {
            failedSteerCommits.push(remaining);
          }
        }
      }
    };
    const canSteerNow = () =>
      steerSupported &&
      !steerDisabled &&
      promptActive &&
      activeToolCalls === 0 &&
      !signal.aborted &&
      stuckReason === null &&
      !attemptSawCliCompaction &&
      isSelectionUnchanged();
    const drainSteerQueue = async (): Promise<void> => {
      if (!steerQueue || !steerSupported) return;
      while (canSteerNow()) {
        const claimed = steerQueue.claimQueued(threadId);
        if (!claimed) return;
        let committed = false;
        let acceptedHandled = false;
        const handleSteerAccepted = () => {
          if (acceptedHandled) return;
          acceptedHandled = true;
          committed = true;
          pendingSteerCommits.push(claimed.items);
          flushPendingSteerCommits();
          if (promptActive) {
            watchdog.resetIdleTimer();
          }
        };
        try {
          const packedSteer = await this.packMessagesToContentBlocksWithMeta(
            claimed.previews,
            false,
            supportsImages,
            undefined,
            { triggerMessageId: claimed.previews[claimed.previews.length - 1]?.id ?? null }
          );
          if (
            !canSteerNow() ||
            packedSteer.blocks.length === 0 ||
            (!supportsImages && packedSteer.hasEligibleImages)
          ) {
            return;
          }
          const steerResult = await this.deps.clientManager.steer!(
            managed,
            live.meta.sessionId,
            packedSteer.blocks,
            { onAccepted: handleSteerAccepted }
          );
          if (!steerResult.steered) {
            if (steerResult.indeterminate) {
              // Steer RPC timed out or lost transport without explicit rejection:
              // Codex may still have accepted it, so halt further steering in
              // this turn and invalidate the session on completion.
              steerDisabled = true;
              shouldInvalidateSession = true;
            }
            return;
          }
          handleSteerAccepted();
        } catch {
          return;
        } finally {
          if (!committed) {
            steerQueue.releaseSteered(claimed.items);
          }
        }
      }
    };
    const scheduleSteer = () => {
      if (!canSteerNow()) return;
      steerChain = steerChain.then(drainSteerQueue, drainSteerQueue);
    };
    const unsubscribeSteerQueue = steerSupported
      ? steerQueue!.subscribe((changedThreadId) => {
          if (changedThreadId === threadId) {
            scheduleSteer();
          }
        })
      : () => {};

    this.deps.mcpServer.bindTurn(live.mcpToken, {
      wakeId,
      threadScope: this.deps.agentStore.getThreadById(threadId)?.scope ?? null,
      signal,
      toolReview: this.deps.toolReview,
      repeatFailures: input.repeatFailures,
      ...(input.lookupNudge ? { lookupNudge: input.lookupNudge } : {}),
      onRepeatStop: (reason) => {
        if (stuckReason !== null) return;
        stuckReason = reason;
        armCancelGrace("stuck");
      },
      onToolStart: () => {
        if (attemptFirstTokenAt === null) attemptFirstTokenAt = Date.now();
        // Record MCP progress at request arrival (before ToolReviewGate) so a
        // parallel MCP call that started *before* a built-in denial cannot be
        // miscounted as post-denial recovery when review completes during drain.
        if (rejectedInAttempt.length > 0) {
          sawProgressSinceLastRejection = true;
        }
        activeToolCalls++;
        watchdog.clearIdleTimer();
      },
      onToolEnd: () => {
        activeToolCalls = Math.max(0, activeToolCalls - 1);
        watchdog.resetIdleTimer();
        if (activeToolCalls === 0) {
          flushPendingSteerCommits();
          retryFailedSteerCommits(false);
          scheduleSteer();
        }
      },
      onToolBeforeDispatch: (call) => {
        if (activeToolCalls <= 1) {
          retryFailedSteerCommits(false);
        }
        flushBufferedAssistantText(call);
      },
      onToolExecuted: (event) => {
        const toolMsg = this.deps.agentStore.appendMessage({
          threadId,
          role: "tool",
          source: "self",
          wakeId,
          content: {
            type: "tool_result",
            toolCallId: event.call.toolCallId,
            toolName: event.call.toolName,
            ...event.outcome
          }
        });
        ownSeqs.add(toolMsg.seq);
        this.deps.sse.emit(SSE_EVENTS.agentMessageAppended, { threadId, message: toolMsg });
      }
    });

    const unsubscribePermissionRejection =
      this.deps.clientManager.subscribePermissionRejection?.(
        managed,
        live.meta.sessionId,
        (toolLabel) => {
          rejectedInAttempt.push(toolLabel);
          sawProgressSinceLastRejection = false;
        }
      ) ?? (() => {});
    const unsubscribe = this.deps.clientManager.subscribeSession(managed, live.meta.sessionId, (update) => {
      watchdog.resetIdleTimer();
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = update.content;
        if (content.type === "text" && content.text) {
          if (attemptFirstTokenAt === null) attemptFirstTokenAt = Date.now();
          if (content.text.trim().length > 0) {
            sawProgressSinceLastRejection = true;
          }
          bufferedText += content.text;
          this.deps.sse.emit(SSE_EVENTS.agentMessageDelta, {
            threadId,
            wakeId,
            deltaText: content.text
          });
        }
      } else if (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "tool_call") {
        if (attemptFirstTokenAt === null) attemptFirstTokenAt = Date.now();
      } else if ((update as { sessionUpdate?: string }).sessionUpdate === "compaction_update") {
        attemptSawCliCompaction = true;
        if (compactionTokensBefore === null && attemptPeakContextTokens !== null) {
          compactionTokensBefore = attemptPeakContextTokens;
        }
        if (compactionCutoffSeq === null) {
          compactionCutoffSeq = currentConsumedSeq();
        }
      } else if (update.sessionUpdate === "usage_update") {
        const size = typeof update.size === "number" && Number.isFinite(update.size) ? Math.floor(update.size) : null;
        if (size !== null && size >= ACP_CONTEXT_WINDOW_MIN_TOKENS) {
          attemptContextWindowTokens = size;
          live.contextWindowTokens = size;
        }
        const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : null;
        if (used !== null && used > 0) {
          if (detectSilentAcpCompaction(attemptPeakContextTokens, used)) {
            attemptSawCliCompaction = true;
            if (compactionTokensBefore === null && attemptPeakContextTokens !== null) {
              compactionTokensBefore = attemptPeakContextTokens;
            }
            compactionTokensAfter = used;
            if (compactionCutoffSeq === null) {
              compactionCutoffSeq = currentConsumedSeq();
            }
            attemptPeakContextTokens = used;
          } else {
            if (attemptSawCliCompaction && compactionTokensAfter === null) {
              compactionTokensAfter = used;
            }
            attemptPeakContextTokens = Math.max(attemptPeakContextTokens ?? 0, used);
          }
          attemptContextTokens = used;
          input.onUsage?.(used);
        }
      }
    });

    const onAbortSignal = () => armCancelGrace("abort");
    signal.addEventListener("abort", onAbortSignal, { once: true });

    const formatRecordedUsage = formatRecordedAcpUsage;

    let shouldInvalidateSession = false;
    let activeCallId: string | null = null;
    let recoveryAttempts = 0;
    let attemptNormalizedUsage: AcpUsageSummary | undefined;
    let attemptResolvedContextTokens: number | null = null;

    try {
      let currentBlocks = blocks;
      let promptResult: AcpPromptResult = { stopReason: "end_turn" };
      let finalNormalizedUsage: AcpUsageSummary | undefined;
      let finalContextTokens: number | null = null;

      // Record one Activity llm_calls row per session/prompt RPC (matching
      // native WakeScheduler per-step recording) so recovery prompts report
      // their own latency, TTFT, context size, and usage without cross-prompt
      // summation heuristics or losing attempt 1's usage if recovery fails.
      for (;;) {
        if (signal.aborted) {
          armCancelGrace("abort");
          throw new WakeCanceledError();
        }
        rejectedInAttempt = [];
        sawProgressSinceLastRejection = false;
        attemptContextTokens = null;
        attemptNormalizedUsage = undefined;
        attemptResolvedContextTokens = null;
        attemptStartedAt = Date.now();
        attemptFirstTokenAt = null;
        const attemptMetadata = {
          ...baseCallMetadata,
          ...(recoveryAttempts > 0 ? { acpBuiltinRejectionRecoveryAttempt: recoveryAttempts } : {})
        };
        activeCallId = recorder.startCall({
          purpose,
          scopeType: "agent_thread",
          scopeId: threadId,
          metadata: attemptMetadata
        });
        watchdog.resetIdleTimer();
        const checkAgyOutcome = watchAgyPromptOutcome(managed.config, live.meta.sessionId);
        promptActive = true;
        const promptPromise = this.deps.clientManager.prompt(
          managed,
          live.meta.sessionId,
          currentBlocks,
          steerSupported ? { onTurnReady: scheduleSteer } : undefined
        );
        promptPromise.catch(() => {});
        try {
          promptResult = await Promise.race([promptPromise, watchdog.stallPromise]);
        } finally {
          promptActive = false;
        }
        await steerChain;
        if (pendingSteerCommits.length > 0 || failedSteerCommits.length > 0) {
          await this.deps.mcpServer.drainTurn(live.mcpToken);
          flushPendingSteerCommits();
          retryFailedSteerCommits(false);
        }
        const normalizedAttempt = promptResult.usage ? normalizeAcpUsage(promptResult.usage) : undefined;
        attemptNormalizedUsage = normalizedAttempt;
        const resolvedContextTokens = resolveAcpContextTokens({
          streamedContextTokens: attemptContextTokens,
          promptContextTokens: promptResult.contextTokens,
          usage: normalizedAttempt
        });
        if (attemptContextTokens === null && resolvedContextTokens !== null) {
          if (detectSilentAcpCompaction(attemptPeakContextTokens, resolvedContextTokens)) {
            attemptSawCliCompaction = true;
            if (compactionTokensBefore === null && attemptPeakContextTokens !== null) {
              compactionTokensBefore = attemptPeakContextTokens;
            }
            compactionTokensAfter = resolvedContextTokens;
            if (compactionCutoffSeq === null) {
              compactionCutoffSeq = currentConsumedSeq();
            }
            attemptPeakContextTokens = resolvedContextTokens;
          } else {
            if (attemptSawCliCompaction && compactionTokensAfter === null) {
              compactionTokensAfter = resolvedContextTokens;
            }
            attemptPeakContextTokens = Math.max(attemptPeakContextTokens ?? 0, resolvedContextTokens);
          }
          input.onUsage?.(resolvedContextTokens);
        }
        attemptResolvedContextTokens = resolvedContextTokens;
        const contextMetaOpts = {
          contextWindowTokens: attemptContextWindowTokens,
          acpCompacted: attemptSawCliCompaction
        };

        if (stuckReason !== null) {
          shouldInvalidateSession = true;
          recorder.finishCall(activeCallId, {
            status: "succeeded",
            result: { finishReason: "stuck" },
            metadata: {
              ...attemptMetadata,
              ...acpContextMetadata(resolvedContextTokens, normalizedAttempt, contextMetaOpts)
            },
            usage: formatRecordedUsage(normalizedAttempt, resolvedContextTokens),
            ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
            latencyMs: Date.now() - attemptStartedAt
          });
          activeCallId = null;
          return { stepCount: Math.max(1, stepCount), stuck: stuckReason };
        }
        if (signal.aborted || promptResult.stopReason === "cancelled") {
          throw new WakeCanceledError();
        }
        const agyOutcomeError = checkAgyOutcome({
          stopReason: promptResult.stopReason,
          bufferedText
        });
        if (agyOutcomeError) {
          bufferedText = "";
          this.deps.sse.emit(SSE_EVENTS.agentMessageDelta, {
            threadId,
            wakeId,
            deltaText: "",
            totalText: ""
          });
          throw agyOutcomeError;
        }
        const stopReasonError = createAcpErrorStopReasonError(promptResult, "ACP turn");
        if (stopReasonError) {
          bufferedText = "";
          this.deps.sse.emit(SSE_EVENTS.agentMessageDelta, {
            threadId,
            wakeId,
            deltaText: "",
            totalText: ""
          });
          throw stopReasonError;
        }
        live.pendingSystemPrompt = null;

        // Some ACP CLIs (such as agy) immediately end the turn with stopReason
        // "end_turn" when Mandate denies a built-in CLI tool permission, before
        // the model can retry with Mandate's MCP tools or reply to the user.
        if (
          promptResult.stopReason === "end_turn" &&
          rejectedInAttempt.length > 0 &&
          !sawProgressSinceLastRejection &&
          recoveryAttempts < MAX_BUILTIN_REJECTION_RECOVERIES
        ) {
          await this.deps.mcpServer.drainTurn(live.mcpToken);
          if (stuckReason !== null) {
            shouldInvalidateSession = true;
            recorder.finishCall(activeCallId, {
              status: "succeeded",
              result: { finishReason: "stuck" },
              metadata: {
                ...attemptMetadata,
                ...acpContextMetadata(resolvedContextTokens, normalizedAttempt, contextMetaOpts)
              },
              usage: formatRecordedUsage(normalizedAttempt, resolvedContextTokens),
              ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
              latencyMs: Date.now() - attemptStartedAt
            });
            activeCallId = null;
            return { stepCount: Math.max(1, stepCount), stuck: stuckReason };
          }
          if (signal.aborted) {
            recorder.finishCall(activeCallId, {
              status: "succeeded",
              result: { finishReason: promptResult.stopReason },
              metadata: {
                ...attemptMetadata,
                ...acpContextMetadata(resolvedContextTokens, normalizedAttempt, contextMetaOpts)
              },
              usage: formatRecordedUsage(normalizedAttempt, resolvedContextTokens),
              ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
              latencyMs: Date.now() - attemptStartedAt
            });
            activeCallId = null;
            throw new WakeCanceledError();
          }
          if (!sawProgressSinceLastRejection) {
            const blockedTools = [...new Set(rejectedInAttempt)].join(", ");
            if (bufferedText) {
              // Mark pre-recovery text non-final so the client keeps the wake
              // running (and Stop enabled) while the recovery prompt executes.
              flushBufferedAssistantText(undefined, { endTurn: false });
            }
            recorder.finishCall(activeCallId, {
              status: "succeeded",
              result: { finishReason: promptResult.stopReason },
              metadata: {
                ...attemptMetadata,
                acpBuiltinRejectionBlockedTools: blockedTools,
                ...acpContextMetadata(resolvedContextTokens, normalizedAttempt, contextMetaOpts)
              },
              usage: formatRecordedUsage(normalizedAttempt, resolvedContextTokens),
              ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
              latencyMs: Date.now() - attemptStartedAt
            });
            activeCallId = null;
            recoveryAttempts++;
            currentBlocks = [
              {
                type: "text",
                text: [
                  `[Mandate runtime notice] Your previous call to built-in CLI tool (${blockedTools}) was blocked by Mandate's policy gate, which ended the turn before you replied to the user.`,
                  managed.config.preset === "codex"
                    ? `Continue handling the request now using ONLY Mandate's provided \`${CODEX_DYNAMIC_TOOL_PREFIX}*\` function tools (such as \`${CODEX_DYNAMIC_TOOL_PREFIX}bash\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}read\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}write\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}edit\`) and send your complete final reply.`
                    : `Continue handling the request now using ONLY Mandate MCP tools (via \`${MANDATE_MCP_TOOL_PREFIX}*\` or \`call_mcp_tool\` targeting the \`${MANDATE_MCP_SERVER_NAME}\` server — for example, Mandate \`bash\` instead of \`run_command\`, or Mandate \`read\` instead of \`read_file\` to inspect a file or truncated \`output.txt\`) and send your complete final reply.`
                ].join("\n")
              }
            ];
            continue;
          }
        }

        finalNormalizedUsage = normalizedAttempt;
        finalContextTokens = resolvedContextTokens;
        break;
      }

      if (bufferedText) {
        flushBufferedAssistantText();
      } else if (stepCount === 0) {
        stepCount = 1;
      }

      // Advance the monotonic sync cursor if no external message interleaved
      // before our own reply; otherwise invalidate the external ACP session so
      // the next wake rebuilds cleanly from Mandate's exact ordered transcript.
      const sentAndOwn = new Set<number>([
        ...unsynced.map((m) => m.seq),
        ...ownSeqs
      ]);
      let maxConsumedSeq = sinceSeq;
      for (const seq of sentAndOwn) {
        if (seq > maxConsumedSeq) maxConsumedSeq = seq;
      }
      const postTurnMessages = this.deps.agentStore.getActiveMessages(threadId);
      const interleavedMessages = postTurnMessages.filter(
        (m) => m.role !== "system" && m.seq > sinceSeq && m.seq < maxConsumedSeq && !sentAndOwn.has(m.seq)
      );
      const interleavedExternal = interleavedMessages.length > 0;
      if (interleavedExternal) {
        const minInterleavedSeq = interleavedMessages.reduce(
          (min, m) => Math.min(min, m.seq),
          interleavedMessages[0]!.seq
        );
        this.unconsumedInterleavedSeq.set(threadId, {
          seq: minInterleavedSeq,
          supersededAfterSeq: maxConsumedSeq
        });
      } else if (minPendingSeq !== null && maxConsumedSeq >= minPendingSeq) {
        this.unconsumedInterleavedSeq.delete(threadId);
      }
      if (interleavedExternal || shouldInvalidateSession || this.liveSessions.get(threadId) !== live) {
        shouldInvalidateSession = true;
      } else {
        if (packed.omittedHistoryCount > 0 && !packed.omittedHistoryDigestComplete) {
          live.historyOmitted = true;
        }
        if (packed.omittedInitialRuntime) {
          live.runtimeInitialMissing = true;
        } else if (packed.deliveredInitialRuntime) {
          live.runtimeInitialMissing = false;
        }
        if (packed.omittedFullRuntime) {
          live.runtimeBaselineMissing = true;
        } else if (packed.deliveredFullRuntime) {
          live.runtimeBaselineMissing = false;
        }
        if (packed.omittedChangesRuntime) {
          live.runtimeUpdateMissing = true;
        } else if (packed.deliveredChangesRuntime || packed.deliveredFullRuntime) {
          live.runtimeUpdateMissing = false;
        }
        if (
          !packed.omittedFullRuntime &&
          !packed.omittedChangesRuntime &&
          (packed.deliveredFullRuntime || packed.deliveredChangesRuntime)
        ) {
          live.lastRuntimeDeliveredSeq = messagesToPack.reduce(
            (max, m) => (m.source === "runtime-context" && m.seq > max ? m.seq : max),
            live.lastRuntimeDeliveredSeq
          );
        }
        const baseDigest = computeConsumedTranscriptDigest(postTurnMessages, maxConsumedSeq);
        const syncedDigest = formatSyncedDigest(baseDigest, {
          // Persist `:runtime-lossy` for missing runtime-context recovery and
          // `:unbridged` when omitted history lacks a complete bridging digest.
          runtimeLossy:
            live.runtimeInitialMissing ||
            live.runtimeBaselineMissing ||
            live.runtimeUpdateMissing,
          unbridgedHistory: live.historyOmitted,
          toolsDigest: live.dynamicToolsDigest
        });
        const nextContextTokens = finalContextTokens ?? live.lastContextTokens;
        this.deps.sessionStore.updateSyncedSeq(threadId, maxConsumedSeq, syncedDigest, nextContextTokens);
        if (finalContextTokens !== null) {
          live.lastContextTokens = finalContextTokens;
        }
      }

      const finalPromptMaxSeq = interleavedExternal
        ? initialPromptMaxSeq
        : Math.max(initialPromptMaxSeq, maxConsumedSeq);
      if (activeCallId !== null) {
        recorder.finishCall(activeCallId, {
          status: "succeeded",
          result: { finishReason: promptResult.stopReason },
          metadata: {
            ...baseCallMetadata,
            promptMaxSeq: finalPromptMaxSeq,
            ...acpContextMetadata(finalContextTokens, finalNormalizedUsage, {
              contextWindowTokens: attemptContextWindowTokens,
              acpCompacted: attemptSawCliCompaction
            }),
            ...(recoveryAttempts > 0 ? { acpBuiltinRejectionRecoveryAttempt: recoveryAttempts } : {})
          },
          usage: formatRecordedUsage(finalNormalizedUsage, finalContextTokens),
          ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
          latencyMs: Date.now() - attemptStartedAt
        });
        activeCallId = null;
      }

      let acpCompaction: AcpCompactionEvent | undefined;
      if (attemptSawCliCompaction) {
        const before = compactionTokensBefore !== null && compactionTokensBefore > 0
          ? Math.round(compactionTokensBefore)
          : undefined;
        const rawAfter = compactionTokensAfter ?? finalContextTokens;
        const after = rawAfter !== null && rawAfter > 0 ? Math.round(rawAfter) : undefined;
        const rawCutoff = interleavedExternal
          ? sinceSeq
          : Math.min(maxConsumedSeq, compactionCutoffSeq ?? Math.max(sinceSeq, initialPromptMaxSeq));
        acpCompaction = {
          ...(before ? { tokensBefore: before } : {}),
          ...(after ? { tokensAfter: after } : {}),
          ...(rawCutoff > 0 ? { extractedThroughSeq: rawCutoff } : {})
        };
      }

      return {
        stepCount,
        ...(promptResult.stopReason === "max_tokens" ? { cutOff: true } : {}),
        ...(acpCompaction ? { acpCompaction } : {})
      };
    } catch (err) {
      if (bufferedText) {
        this.deps.sse.flushMessageDelta?.(threadId, wakeId);
      }
      const catchUsage = attemptNormalizedUsage ?? extractErrorAcpUsage(err);
      const catchContextTokens =
        attemptResolvedContextTokens ??
        resolveAcpContextTokens({
          streamedContextTokens: attemptContextTokens,
          usage: catchUsage
        });
      const attemptMetadata = {
        ...baseCallMetadata,
        ...acpContextMetadata(catchContextTokens, catchUsage, {
          contextWindowTokens: attemptContextWindowTokens,
          acpCompacted: attemptSawCliCompaction
        }),
        ...(recoveryAttempts > 0 ? { acpBuiltinRejectionRecoveryAttempt: recoveryAttempts } : {})
      };
      if (stuckReason !== null && !signal.aborted) {
        shouldInvalidateSession = true;
        if (activeCallId !== null) {
          recorder.finishCall(activeCallId, {
            status: "succeeded",
            result: { finishReason: "stuck" },
            metadata: attemptMetadata,
            usage: formatRecordedUsage(catchUsage, catchContextTokens),
            ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
            latencyMs: Date.now() - attemptStartedAt
          });
          activeCallId = null;
        }
        return { stepCount: Math.max(1, stepCount), stuck: stuckReason };
      }
      const canceled = err instanceof WakeCanceledError || signal.aborted;
      const normalizedErr = canceled ? new WakeCanceledError() : normalizeAcpError(err);
      if (activeCallId !== null) {
        recorder.finishCall(activeCallId, {
          status: "failed",
          error: normalizedErr,
          metadata: attemptMetadata,
          usage: formatRecordedUsage(catchUsage, catchContextTokens),
          ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
          latencyMs: Date.now() - attemptStartedAt
        });
        activeCallId = null;
      }
      // After an aborted or failed prompt, the external ACP session's internal
      // state may diverge from Mandate's transcript (e.g. accepted prompt or
      // partial tool execution). Mark for invalidation after draining local tools.
      shouldInvalidateSession = true;
      throw normalizedErr;
    } finally {
      promptActive = false;
      unsubscribeSteerQueue();
      watchdog.dispose();
      signal.removeEventListener("abort", onAbortSignal);
      unsubscribe();
      unsubscribePermissionRejection();
      this.deps.mcpServer.bindTurn(live.mcpToken, null);
      // Wait for any already-executing local Mandate MCP tool call or in-flight
      // steer RPC cleanup to settle before invalidating and releasing the wake lock.
      await Promise.all([
        this.deps.mcpServer.drainTurn(live.mcpToken),
        steerChain.catch(() => {})
      ]);
      activeToolCalls = 0;
      flushPendingSteerCommits();
      retryFailedSteerCommits(true);
      if (shouldInvalidateSession) {
        this.invalidateSession(threadId);
      }
    }
  }

  /** Validates target config, invalidates any session whose consumed transcript
   *  diverged, checks out the managed subprocess, and brackets `run` with
   *  `beginTurn`/`endTurn`. */
  private async withCheckedOutProcess<T>(input: {
    threadId: string;
    target: ResolvedProviderConfig;
    signal: AbortSignal;
    beforeEnsure?: () => void;
    run: (backendKey: string, managed: ManagedAcpProcess) => Promise<T>;
  }): Promise<T> {
    const { threadId, target, signal } = input;
    if (signal.aborted) throw new WakeCanceledError();
    const acpConfig = target.acp;
    if (!acpConfig || !acpConfig.command.trim()) {
      throw new Error(`ACP provider ${target.providerName} has no command configured`);
    }
    if (!isAllowedAcpModelId(acpConfig.preset, target.model)) {
      throw new Error(`Model "${target.model}" is not allowed on the "${acpConfig.preset}" ACP preset`);
    }

    input.beforeEnsure?.();

    const backendKey = acpBackendKey(target.providerName, acpConfig);
    // Invalidate any live or persisted ACP session if previously consumed
    // messages were deleted from the transcript since the last sync.
    if (this.hasTranscriptDiverged(threadId, backendKey)) {
      this.invalidateSession(threadId);
    }

    this.bumpThreadTurnEpoch(threadId);
    const managed = await this.deps.clientManager.ensureProcess(threadId, backendKey, acpConfig, signal);
    this.activeTurnCounts.set(threadId, (this.activeTurnCounts.get(threadId) ?? 0) + 1);
    this.deps.clientManager.beginTurn?.(managed);
    try {
      return await input.run(backendKey, managed);
    } finally {
      this.deps.clientManager.endTurn?.(managed);
      const nextCount = (this.activeTurnCounts.get(threadId) ?? 1) - 1;
      if (nextCount <= 0) this.activeTurnCounts.delete(threadId);
      else this.activeTurnCounts.set(threadId, nextCount);
    }
  }

  /** Ensures a live session on `managed`, resets it when the backend requires a
   *  fresh session for a model/effort switch, and applies the target model,
   *  reasoning effort, and service tier. */
  private async prepareSessionForTarget(input: {
    threadId: string;
    backendKey: string;
    managed: ManagedAcpProcess;
    target: ResolvedProviderConfig;
    signal: AbortSignal;
    invalidateOnAbort: boolean;
    abortOnLoadFallback?: false;
    allowContextWindowDrift?: boolean;
  }): Promise<{ live: LiveAcpSession; freshSession: boolean }>;
  private async prepareSessionForTarget(input: {
    threadId: string;
    backendKey: string;
    managed: ManagedAcpProcess;
    target: ResolvedProviderConfig;
    signal: AbortSignal;
    invalidateOnAbort: boolean;
    abortOnLoadFallback?: boolean;
    allowContextWindowDrift?: boolean;
  }): Promise<{ live: LiveAcpSession; freshSession: boolean } | { sessionLoadFallback: true }>;
  private async prepareSessionForTarget(input: {
    threadId: string;
    backendKey: string;
    managed: ManagedAcpProcess;
    target: ResolvedProviderConfig;
    signal: AbortSignal;
    invalidateOnAbort: boolean;
    abortOnLoadFallback?: boolean;
    allowContextWindowDrift?: boolean;
  }): Promise<{ live: LiveAcpSession; freshSession: boolean } | { sessionLoadFallback: true }> {
    const {
      threadId,
      backendKey,
      managed,
      target,
      signal,
      invalidateOnAbort,
      abortOnLoadFallback,
      allowContextWindowDrift
    } = input;
    const throwIfAborted = () => {
      if (!signal.aborted) return;
      if (invalidateOnAbort) this.invalidateSession(threadId);
      throw new WakeCanceledError();
    };

    const initial = await this.ensureLiveSession(
      threadId,
      backendKey,
      managed,
      signal,
      target.model,
      { abortOnLoadFallback, allowContextWindowDrift, targetEffort: target.reasoningEffort }
    );
    if ("sessionLoadFallback" in initial) {
      return initial;
    }
    let { live, freshSession } = initial;
    throwIfAborted();
    if (
      !freshSession &&
      (await this.deps.clientManager.needsSessionResetForModelOrEffort?.(
        managed,
        live.meta.sessionId,
        target.model,
        target.reasoningEffort,
        signal
      ))
    ) {
      this.invalidateSession(threadId);
      ({ live, freshSession } = await this.ensureLiveSession(
        threadId,
        backendKey,
        managed,
        signal,
        target.model,
        { targetEffort: target.reasoningEffort }
      ));
      throwIfAborted();
    }

    let applied: { modelId: string; thoughtLevel: string | null };
    try {
      applied = await this.deps.clientManager.applyModelAndEffort(
        managed,
        live.meta,
        target.model,
        target.reasoningEffort,
        signal,
        target.serviceTier
      );
    } catch (err) {
      // An interrupted or failed config change may still settle on the remote
      // ACP session, desynchronizing cached configOptions from server state.
      this.invalidateSession(threadId);
      throw err;
    }
    if (live.activeModel !== target.model) {
      live.contextWindowTokens = null;
    }
    const advertisedContextWindow =
      live.meta.modelContextWindows?.[applied.modelId] ??
      live.meta.modelContextWindows?.[target.model] ??
      null;
    if (live.contextWindowTokens === null && advertisedContextWindow !== null) {
      live.contextWindowTokens = advertisedContextWindow;
    }
    live.activeModel = target.model;
    live.activeReasoningEffort = target.reasoningEffort ?? null;
    const thoughtOpt = live.meta.configOptions.find(
      (o) => o.category === "thought_level" || o.id === "thought_level"
    );
    const refreshedDefaultThoughtLevel = thoughtOpt ? (thoughtOpt.defaultValue ?? null) : undefined;
    this.deps.sessionStore.updateModel(
      threadId,
      applied.modelId,
      applied.thoughtLevel,
      refreshedDefaultThoughtLevel
    );
    throwIfAborted();
    return { live, freshSession };
  }

  /** Coordinates idle timeout, optional total timeout, and forced-kill cancel
   *  grace for a single ACP `session/prompt` execution. */
  private createPromptWatchdog(input: {
    managed: ManagedAcpProcess;
    sessionId: string;
    signal: AbortSignal;
    idleTimeoutMs: number;
    idleTimeoutMessage: string;
    canArmIdle?: () => boolean;
    totalTimeoutMs?: number;
    totalTimeoutMessage?: string;
  }) {
    return createAcpPromptWatchdog({
      clientManager: this.deps.clientManager,
      cancelGraceMs: this.deps.cancelGraceMs ?? 5_000,
      ...input
    });
  }

  private async ensureLiveSession(
    threadId: string,
    backendKey: string,
    managed: ManagedAcpProcess,
    signal: AbortSignal,
    initialModel?: string,
    opts?: { abortOnLoadFallback?: false; allowContextWindowDrift?: boolean; targetEffort?: string | null }
  ): Promise<{ live: LiveAcpSession; freshSession: boolean }>;
  private async ensureLiveSession(
    threadId: string,
    backendKey: string,
    managed: ManagedAcpProcess,
    signal: AbortSignal,
    initialModel?: string,
    opts?: { abortOnLoadFallback?: boolean; allowContextWindowDrift?: boolean; targetEffort?: string | null }
  ): Promise<{ live: LiveAcpSession; freshSession: boolean } | { sessionLoadFallback: true }>;
  private async ensureLiveSession(
    threadId: string,
    backendKey: string,
    managed: ManagedAcpProcess,
    signal: AbortSignal,
    initialModel?: string,
    opts?: { abortOnLoadFallback?: boolean; allowContextWindowDrift?: boolean; targetEffort?: string | null }
  ): Promise<{ live: LiveAcpSession; freshSession: boolean } | { sessionLoadFallback: true }> {
    const isCodexAppServer = managed.config.preset === "codex";
    const desiredCodexContextWindow = isCodexAppServer
      ? codexContextWindowForThreshold(this.deps.compressionThresholdTokens?.())
      : null;
    const existingLive = this.liveSessions.get(threadId);
    const sameLiveProcess = Boolean(
      existingLive &&
      existingLive.backendKey === backendKey &&
      existingLive.managed === managed &&
      !managed.closed
    );
    if (existingLive && sameLiveProcess) {
      const toolsChanged =
        isCodexAppServer &&
        computeDynamicToolsDigest(this.deps.mcpServer.listSessionTools(existingLive.mcpToken)) !==
          existingLive.dynamicToolsDigest;
      const contextWindowChanged =
        isCodexAppServer &&
        !opts?.allowContextWindowDrift &&
        existingLive.codexContextWindow !== desiredCodexContextWindow;
      if (!toolsChanged && !contextWindowChanged) {
        return { live: existingLive, freshSession: false };
      }
    }
    if (existingLive) {
      this.deps.mcpServer.unregisterSession(existingLive.mcpToken);
      this.deps.clientManager.releaseSession?.(existingLive.managed, existingLive.meta.sessionId);
      this.liveSessions.delete(threadId);
      // Only clear the persisted Codex mapping when a live session was evicted
      // because tools or context window changed — NOT after idle eviction.
      if (isCodexAppServer && sameLiveProcess) {
        this.deps.sessionStore.clear(threadId);
      }
    }

    const toolScope = this.deps.buildToolScope(threadId);
    const cwd =
      toolScope.kind === "manager" && toolScope.managerDir
        ? path.resolve(toolScope.managerDir)
        : toolScope.kind === "worker"
          ? path.resolve(toolScope.worker.workingDir ?? toolScope.project.workingDir)
          : process.cwd();

    const registered = this.deps.mcpServer.registerSession({
      threadId,
      getDefinitions: () => this.deps.toolDefinitionsForThread(threadId),
      getDispatcher: () => this.deps.toolDispatcherForThread(threadId),
      getToolScope: () => this.deps.buildToolScope(threadId),
      inlineResultMaxBytes: mcpInlineMaxBytesForPreset(managed.config.preset)
    });
    const mcpSpec = selectAcpMcpServerSpec(managed, registered);

    try {
      const basePrompt = await this.deps.buildSystemPrompt(threadId);
      if (signal.aborted) throw new WakeCanceledError();
      const addendum =
        managed.config.preset === "codex" ? CODEX_TOOL_ROUTING_ADDENDUM : ACP_TOOL_ROUTING_ADDENDUM;
      const fullSystemPrompt = `${basePrompt}\n${addendum}`;

      const dynamicTools = isCodexAppServer ? this.deps.mcpServer.listSessionTools(registered.token) : undefined;
      const currentToolsDigest = dynamicTools ? computeDynamicToolsDigest(dynamicTools) : null;
      const invokeCodexTool = isCodexAppServer
        ? (toolName: string, args: unknown) =>
            this.deps.mcpServer.invokeSessionTool(registered.token, toolName, args)
        : undefined;
      const persistCodex = isCodexAppServer && this.shouldPersistCodexSession(threadId);

      const stored = this.deps.sessionStore.get(threadId);
      if (stored && stored.backendKey === backendKey && stored.lastSyncedSeq > 0) {
        const storedDigest = parseSyncedDigest(stored.syncedDigest);
        const canResumeCodex =
          isCodexAppServer &&
          stored.supportsLoadSession === true &&
          storedDigest.toolsDigest !== null &&
          storedDigest.toolsDigest === currentToolsDigest;
        const expectedResumableLoad = isCodexAppServer
          ? canResumeCodex
          : managed.config.preset !== "grok" &&
            (stored.supportsLoadSession === true ||
              (stored.supportsLoadSession === null && managed.config.preset === "agy") ||
              Boolean(managed.initResult.agentCapabilities?.loadSession));
        const loaded =
          isCodexAppServer && !canResumeCodex
            ? null
            : await this.deps.clientManager.loadSession(
                managed,
                {
                  sessionId: stored.acpSessionId,
                  cwd,
                  ...(initialModel ? { model: initialModel } : {}),
                  mcpServers: isCodexAppServer ? [] : [mcpSpec],
                  systemPromptAppend: fullSystemPrompt,
                  defaultThoughtLevel: stored.defaultThoughtLevel,
                  ...(isCodexAppServer
                    ? {
                        ...(desiredCodexContextWindow !== null
                          ? { contextWindowTokens: desiredCodexContextWindow }
                          : {}),
                        dynamicTools,
                        invokeTool: invokeCodexTool,
                        previousModel: stored.modelId,
                        previousThoughtLevel: stored.thoughtLevel
                      }
                    : {})
                },
                signal
              );
        if (loaded) {
          if (stored.supportsLoadSession !== true) {
            this.deps.sessionStore.markSupportsLoadSession(threadId, true);
          }
          const wasRuntimeLossy = storedDigest.runtimeLossy;
          const wasUnbridged = storedDigest.unbridgedHistory;
          const live: LiveAcpSession = {
            backendKey,
            managed,
            mcpToken: registered.token,
            meta: loaded,
            pendingSystemPrompt: null,
            activeModel: stored.modelId,
            activeReasoningEffort: stored.thoughtLevel,
            dynamicToolsDigest: currentToolsDigest,
            codexContextWindow: desiredCodexContextWindow,
            contextWindowTokens: null,
            lastContextTokens: stored.lastContextTokens,
            historyOmitted: wasUnbridged,
            runtimeInitialMissing: wasRuntimeLossy,
            runtimeBaselineMissing: wasRuntimeLossy,
            runtimeUpdateMissing: false,
            lastRuntimeDeliveredSeq: wasRuntimeLossy ? 0 : stored.lastSyncedSeq
          };
          this.liveSessions.set(threadId, live);
          return { live, freshSession: false };
        }
        // Stored session could not be resumed: drop the stale mapping. When the
        // caller asked to recheck full-replay compaction on fallback, release
        // this session registration and let the caller compact and refresh
        // runtime context outside the process checkout before retrying.
        this.deps.sessionStore.clear(threadId);
        if (expectedResumableLoad && opts?.abortOnLoadFallback) {
          this.deps.mcpServer.unregisterSession(registered.token);
          return { sessionLoadFallback: true };
        }
      } else {
        const rawPendingSeed = this.pendingForkSeeds.get(threadId);
        const forkSeed = this.evaluatePendingForkSeed(
          threadId,
          backendKey,
          managed.config.preset,
          initialModel,
          opts?.targetEffort,
          currentToolsDigest
        );
        // Consume any pending fork seed on the first session open so a stale
        // seed never lingers across retries or subsequent turns.
        this.pendingForkSeeds.delete(threadId);
        if (forkSeed) {
          let forked = supportsAcpForkSession(managed)
            ? await this.deps.clientManager.forkSession?.(
                managed,
                {
                  sourceSessionId: forkSeed.sourceAcpSessionId,
                  cwd,
                  ...(initialModel ? { model: initialModel } : {}),
                  mcpServers: isCodexAppServer ? [] : [mcpSpec],
                  systemPromptAppend: fullSystemPrompt,
                  defaultThoughtLevel: forkSeed.sourceDefaultThoughtLevel,
                  ...(isCodexAppServer
                    ? {
                        ...(desiredCodexContextWindow !== null
                          ? { contextWindowTokens: desiredCodexContextWindow }
                          : {}),
                        ephemeral: !persistCodex,
                        dynamicTools,
                        invokeTool: invokeCodexTool,
                        previousModel: forkSeed.sourceModelId,
                        previousThoughtLevel: forkSeed.sourceThoughtLevel
                      }
                    : {})
                },
                signal
              )
            : null;
          if (forked && !this.isForkSourceStillConsistent(forkSeed)) {
            // The parent thread ran, compacted, or mutated while the async
            // fork RPC was in flight; discard the potentially polluted fork
            // and fall back cleanly to a fresh session with full replay.
            this.deps.clientManager.releaseSession?.(managed, forked.sessionId);
            forked = null;
          }
          if (forked) {
            const supportsLoadSession = isCodexAppServer
              ? persistCodex
              : Boolean(
                  managed.config.preset !== "grok" &&
                  managed.initResult.agentCapabilities?.loadSession
                );
            const persistedDigest = formatSyncedDigest(forkSeed.sideSyncedDigest, {
              runtimeLossy: forkSeed.sourceWasLossy,
              unbridgedHistory: forkSeed.sourceWasUnbridged,
              toolsDigest: currentToolsDigest
            });
            this.deps.sessionStore.upsert({
              threadId,
              backendKey,
              acpSessionId: forked.sessionId,
              lastSyncedSeq: forkSeed.sideSyncedSeq,
              syncedDigest: persistedDigest,
              modelId: forkSeed.sourceModelId ?? forked.currentModelId,
              thoughtLevel: forkSeed.sourceThoughtLevel,
              defaultThoughtLevel: forkSeed.sourceDefaultThoughtLevel,
              supportsLoadSession,
              lastContextTokens: forkSeed.sourceContextTokens
            });
            const live: LiveAcpSession = {
              backendKey,
              managed,
              mcpToken: registered.token,
              meta: forked,
              pendingSystemPrompt: null,
              activeModel: forkSeed.sourceModelId ?? forked.currentModelId,
              activeReasoningEffort: forkSeed.sourceThoughtLevel,
              dynamicToolsDigest: currentToolsDigest,
              codexContextWindow: desiredCodexContextWindow,
              contextWindowTokens: null,
              lastContextTokens: forkSeed.sourceContextTokens,
              historyOmitted: forkSeed.sourceWasUnbridged,
              runtimeInitialMissing: forkSeed.sourceWasLossy,
              runtimeBaselineMissing: forkSeed.sourceWasLossy,
              runtimeUpdateMissing: false,
              lastRuntimeDeliveredSeq: forkSeed.sourceWasLossy ? 0 : forkSeed.sideSyncedSeq
            };
            this.liveSessions.set(threadId, live);
            return { live, freshSession: false };
          }
          if (opts?.abortOnLoadFallback) {
            this.deps.mcpServer.unregisterSession(registered.token);
            return { sessionLoadFallback: true };
          }
        } else if (rawPendingSeed && opts?.abortOnLoadFallback) {
          // A pending fork seed existed (so the pre-turn compaction gate may
          // have trusted its baseline and skipped full-history estimation), but
          // became ineligible before forking (e.g., parent advanced during
          // process startup). Let the caller recheck full-replay compaction
          // before opening a fresh session/new.
          this.deps.mcpServer.unregisterSession(registered.token);
          return { sessionLoadFallback: true };
        }
      }

      const meta = await this.deps.clientManager.createSession(
        managed,
        {
          cwd,
          ...(initialModel ? { model: initialModel } : {}),
          mcpServers: isCodexAppServer ? [] : [mcpSpec],
          systemPromptAppend: fullSystemPrompt,
          ...(isCodexAppServer
            ? {
                ...(desiredCodexContextWindow !== null
                  ? { contextWindowTokens: desiredCodexContextWindow }
                  : {}),
                ephemeral: !persistCodex,
                dynamicTools,
                invokeTool: invokeCodexTool
              }
            : {})
        },
        signal
      );

      const initialThoughtDefault =
        meta.configOptions.find((o) => o.category === "thought_level" || o.id === "thought_level")
          ?.defaultValue ?? null;

      const supportsLoadSession = isCodexAppServer
        ? persistCodex
        : Boolean(
            managed.config.preset !== "grok" &&
            managed.initResult.agentCapabilities?.loadSession
          );

      this.deps.sessionStore.upsert({
        threadId,
        backendKey,
        acpSessionId: meta.sessionId,
        lastSyncedSeq: 0,
        modelId: meta.currentModelId,
        thoughtLevel: initialThoughtDefault,
        defaultThoughtLevel: initialThoughtDefault,
        supportsLoadSession,
        lastContextTokens: null
      });

      const live: LiveAcpSession = {
        backendKey,
        managed,
        mcpToken: registered.token,
        meta,
        pendingSystemPrompt: meta.systemPromptApplied ? null : fullSystemPrompt,
        activeModel: null,
        activeReasoningEffort: null,
        dynamicToolsDigest: currentToolsDigest,
        codexContextWindow: desiredCodexContextWindow,
        contextWindowTokens: null,
        lastContextTokens: null,
        historyOmitted: false,
        runtimeInitialMissing: false,
        runtimeBaselineMissing: false,
        runtimeUpdateMissing: false,
        lastRuntimeDeliveredSeq: 0
      };
      this.liveSessions.set(threadId, live);
      return { live, freshSession: true };
    } catch (err) {
      this.deps.mcpServer.unregisterSession(registered.token);
      throw err;
    }
  }

  private packMessagesToContentBlocksWithMeta(
    messages: AgentMessage[],
    freshSession: boolean,
    supportsImages: boolean,
    fallbackSystemPrompt?: string,
    extra?: {
      maxPromptBytes?: number;
      reserveBytes?: number;
      includeHistoricalImages?: boolean;
      allowHistoryOmission?: boolean;
      runtimeBaselineMissing?: boolean;
      runtimeUpdateMissing?: boolean;
      triggerMessageId?: string | null;
      minPendingSeq?: number | null;
      minPendingSupersededAfterSeq?: number | null;
      activeWakeIds?: readonly string[] | null;
      continuationNote?: string | null;
      inputNote?: string | null;
      hasChatHistory?: boolean;
      catchingUpExternalTurn?: boolean;
      reserveOmittedDigestBytes?: number;
      skipOmittedDigestOnUnsupportedImages?: boolean;
      summarizeOmittedHistory?: (input: {
        omittedMessages: readonly AgentMessage[];
        omittedText: string;
        maxDigestBytes: number;
      }) => Promise<string | { text: string; truncated?: boolean } | null>;
      runtimeSectionBaseline?: RuntimeSectionBaseline | null;
    }
  ): Promise<PackedAcpPrompt> {
    return packMessagesToContentBlocksWithMeta({
      messages,
      freshSession,
      supportsImages,
      fallbackSystemPrompt,
      imageDataDir: this.deps.agentStore.dataDir(),
      imageFitter: this.deps.modelImages,
      timeZone: this.deps.timeZone,
      ...extra
    });
  }

  async dispose(): Promise<void> {
    this.unconsumedInterleavedSeq.clear();
    this.pendingForkSeeds.clear();
    this.activeTurnCounts.clear();
    for (const live of this.liveSessions.values()) {
      this.deps.mcpServer.unregisterSession(live.mcpToken);
    }
    this.liveSessions.clear();
  }
}
