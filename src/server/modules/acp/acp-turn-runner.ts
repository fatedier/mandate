import * as path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { ResolvedProviderConfig } from "../../config/types.js";
import type { AgentMessage, AgentStore, AssistantContent } from "../agent/agent-store.js";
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
import { normalizeCompressionSummaryText } from "../agent/compression.js";
import { mcpInlineMaxBytesForPreset } from "../agent/tool-output-spool.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import { throwIfCutOff } from "../llm/output-limit-failure.js";
import { DEFAULT_TEXT_MODEL_LLM_TIMEOUT } from "../llm/timeouts.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import { isAllowedAcpModelId } from "../../../shared/settings.js";
import {
  AcpClientManager,
  normalizeAcpError,
  type AcpSessionMeta,
  type AcpUsageSummary,
  type ManagedAcpProcess
} from "./acp-client-manager.js";
import { AcpSessionStore, acpBackendKey } from "./acp-session-store.js";
import { selectAcpMcpServerSpec, type AcpPromptResult } from "./acp-protocol.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  MandateMcpServer,
  type AcpMcpToolExecutionEvent
} from "./mandate-mcp-server.js";
import { CODEX_DYNAMIC_TOOL_PREFIX } from "./codex-app-server.js";
import {
  ACP_TOOL_ROUTING_ADDENDUM,
  CODEX_TOOL_ROUTING_ADDENDUM,
  COMPACTION_ACP_SUFFIX,
  COMPACTION_TOOLS_DISABLED_MESSAGE,
  SIDE_CHAT_SUMMARY_ACP_SUFFIX,
  SIDE_CHAT_SUMMARY_TOOLS_DISABLED_MESSAGE,
  acpContextMetadata,
  computeConsumedTranscriptDigest,
  computeDynamicToolsDigest,
  createAcpPromptWatchdog,
  extractErrorAcpUsage,
  formatRecordedAcpUsage,
  normalizeAcpUsage,
  packMessagesToContentBlocks,
  resolveAcpContextTokens
} from "./acp-turn-helpers.js";

export { normalizeAcpUsage };

const MAX_BUILTIN_REJECTION_RECOVERIES = 2;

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

export interface AcpTurnRunnerDeps {
  agentStore: AgentStore;
  sessionStore: AcpSessionStore;
  clientManager: AcpClientManager;
  mcpServer: MandateMcpServer;
  sse: SseEmitterLike;
  toolReview?: ToolCallReview;
  modelImages?: ModelImageFitter;
  timeZone?: string;
  /** Grace period after `session/cancel` before force-terminating an unresponsive ACP process. */
  cancelGraceMs?: number;
  /** Maximum inactivity window (without session updates or active MCP tool calls)
   *  before terminating a stalled ACP prompt (defaults to 5 minutes). */
  idleTimeoutMs?: number;
  /** Maximum total wall-clock duration for a single ACP compaction prompt
   *  (defaults to 8 minutes, matching native `DEFAULT_TEXT_MODEL_LLM_TIMEOUT.totalMs`). */
  compactionTotalTimeoutMs?: number;
  /** Whether the selected model on `threadId` is configured to accept image inputs. */
  supportsImageForThread?: (threadId: string, target?: ResolvedProviderConfig) => boolean;
  /** Optional Activity call purpose and metadata override (e.g. `subagent_step` / `page_subagent_step`). */
  stepRecordingForThread?: (threadId: string) => { purpose: string; metadata: Record<string, unknown> } | null;
  buildSystemPrompt: (threadId: string) => string | Promise<string>;
  buildToolScope: (threadId: string) => AgentToolScope;
  toolDefinitionsForThread: (threadId: string) => RegisteredToolDefinition[];
  toolDispatcherForThread: (threadId: string) => ToolDispatcher;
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
}

export interface AcpLiveSessionInfo {
  backendKey: string;
  model: string | null;
  reasoningEffort: string | null;
}

export interface AcpRunTurnInput {
  threadId: string;
  wakeId: string;
  target: ResolvedProviderConfig;
  signal: AbortSignal;
  repeatFailures?: RepeatFailureTracker;
  /** Optional Activity metadata for fallback attempts (e.g. `fallbackAttempt`, `candidateIndex`, `pausedSkipped`). */
  attemptMetadata?: Record<string, unknown>;
  /** When true, fail before prompting if the unsynced turn contains images
   *  and this ACP agent/model cannot accept image inputs (allowing a later
   *  vision-capable fallback candidate to handle the request). */
  requireImageSupport?: boolean;
  onUsage?: (inputTokens: number) => void;
  onModelStart?: (target: ResolvedProviderConfig) => void;
}

export interface AcpRunTurnOutcome {
  stepCount: number;
  notCalled?: boolean;
  /** Non-null when the repeated-tool-failure tracker stopped this ACP turn. */
  stuck?: string | null;
  /** True when the ACP agent stopped due to max output tokens (`stopReason: "max_tokens"`). */
  cutOff?: boolean;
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

  constructor(private readonly deps: AcpTurnRunnerDeps) {}

  /** Invalidates any persisted & in-memory ACP session for `threadId` so the
   *  next wake opens a fresh `session/new` (called after compaction). */
  invalidateSession(threadId: string): void {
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
    this.invalidateSession(threadId);
    this.deps.clientManager.terminateThread?.(threadId);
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
      reasoningEffort: live.activeReasoningEffort
    };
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

    const { live, freshSession } = await this.prepareSessionForTarget({
      threadId,
      backendKey,
      managed,
      target,
      signal,
      invalidateOnAbort: true
    });

    const stored = this.deps.sessionStore.get(threadId);
    const sinceSeq = freshSession ? 0 : (stored?.lastSyncedSeq ?? 0);
    const unsynced = activeMessages.filter((msg) => msg.seq > sinceSeq && msg.role !== "system");
    const unsyncedBlocks =
      unsynced.length > 0
        ? await this.packMessagesToContentBlocks(
            unsynced,
            freshSession,
            supportsImages,
            live.pendingSystemPrompt ?? undefined
          )
        : [];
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

    const idleTimeoutMs = this.deps.idleTimeoutMs ?? 5 * 60_000;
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
    return this.withCheckedOutProcess({
      threadId: input.threadId,
      target: input.target,
      signal: input.signal,
      beforeEnsure: () => input.onModelStart?.(input.target),
      run: (backendKey, managed) => this.runTurnWithProcess(input, backendKey, managed)
    });
  }

  private async runTurnWithProcess(
    input: AcpRunTurnInput,
    backendKey: string,
    managed: ManagedAcpProcess
  ): Promise<AcpRunTurnOutcome> {
    const { threadId, wakeId, target, signal } = input;
    if (signal.aborted) throw new WakeCanceledError();

    const { live, freshSession } = await this.prepareSessionForTarget({
      threadId,
      backendKey,
      managed,
      target,
      signal,
      invalidateOnAbort: false
    });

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
    if (
      input.requireImageSupport &&
      !supportsImages &&
      (messagesHaveUserImages(unsynced) || messagesHaveToolResultImages(unsynced))
    ) {
      throw new AcpImageUnsupportedError(target.modelRef || target.model);
    }
    const blocks = await this.packMessagesToContentBlocks(
      unsynced,
      freshSession,
      supportsImages,
      live.pendingSystemPrompt ?? undefined
    );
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
    const ownSeqs = new Set<number>();

    const flushBufferedAssistantText = (
      extraToolCall?: AcpMcpToolExecutionEvent["call"],
      opts?: { endTurn?: boolean }
    ) => {
      const text = bufferedText;
      bufferedText = "";
      if (text) this.deps.sse.flushMessageDelta?.(threadId, wakeId);
      if (!text && !extraToolCall) return;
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

    const idleTimeoutMs = this.deps.idleTimeoutMs ?? 5 * 60_000;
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
    let rejectedInAttempt: string[] = [];
    let sawProgressSinceLastRejection = false;

    this.deps.mcpServer.bindTurn(live.mcpToken, {
      wakeId,
      signal,
      toolReview: this.deps.toolReview,
      repeatFailures: input.repeatFailures,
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
      },
      onToolBeforeDispatch: (call) => {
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
      } else if (update.sessionUpdate === "usage_update") {
        const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : null;
        if (used !== null && used > 0) {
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
        const promptPromise = this.deps.clientManager.prompt(managed, live.meta.sessionId, currentBlocks);
        promptPromise.catch(() => {});
        promptResult = await Promise.race([promptPromise, watchdog.stallPromise]);
        const normalizedAttempt = promptResult.usage ? normalizeAcpUsage(promptResult.usage) : undefined;
        attemptNormalizedUsage = normalizedAttempt;
        const resolvedContextTokens = resolveAcpContextTokens({
          streamedContextTokens: attemptContextTokens,
          promptContextTokens: promptResult.contextTokens,
          usage: normalizedAttempt
        });
        if (attemptContextTokens === null && resolvedContextTokens !== null) {
          input.onUsage?.(resolvedContextTokens);
        }
        attemptResolvedContextTokens = resolvedContextTokens;

        if (stuckReason !== null) {
          shouldInvalidateSession = true;
          recorder.finishCall(activeCallId, {
            status: "succeeded",
            result: { finishReason: "stuck" },
            metadata: {
              ...attemptMetadata,
              ...acpContextMetadata(resolvedContextTokens, normalizedAttempt)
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
                ...acpContextMetadata(resolvedContextTokens, normalizedAttempt)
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
                ...acpContextMetadata(resolvedContextTokens, normalizedAttempt)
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
                ...acpContextMetadata(resolvedContextTokens, normalizedAttempt)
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
      const interleavedExternal = postTurnMessages.some(
        (m) => m.role !== "system" && m.seq > sinceSeq && m.seq < maxConsumedSeq && !sentAndOwn.has(m.seq)
      );
      if (interleavedExternal || this.liveSessions.get(threadId) !== live) {
        shouldInvalidateSession = true;
      } else {
        const syncedDigest = computeConsumedTranscriptDigest(postTurnMessages, maxConsumedSeq);
        this.deps.sessionStore.updateSyncedSeq(threadId, maxConsumedSeq, syncedDigest);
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
            ...acpContextMetadata(finalContextTokens, finalNormalizedUsage),
            ...(recoveryAttempts > 0 ? { acpBuiltinRejectionRecoveryAttempt: recoveryAttempts } : {})
          },
          usage: formatRecordedUsage(finalNormalizedUsage, finalContextTokens),
          ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
          latencyMs: Date.now() - attemptStartedAt
        });
        activeCallId = null;
      }

      return {
        stepCount,
        ...(promptResult.stopReason === "max_tokens" ? { cutOff: true } : {})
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
        ...acpContextMetadata(catchContextTokens, catchUsage),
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
      watchdog.dispose();
      signal.removeEventListener("abort", onAbortSignal);
      unsubscribe();
      unsubscribePermissionRejection();
      this.deps.mcpServer.bindTurn(live.mcpToken, null);
      // Wait for any already-executing local Mandate MCP tool call to finish
      // (including its transcript writes) before invalidating and releasing the wake lock.
      await this.deps.mcpServer.drainTurn(live.mcpToken);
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
    const preCheckMessages = this.deps.agentStore.getActiveMessages(threadId);
    const preStored = this.deps.sessionStore.get(threadId);
    if (
      preStored &&
      preStored.backendKey === backendKey &&
      preStored.lastSyncedSeq > 0 &&
      preStored.syncedDigest !== null
    ) {
      const currentDigest = computeConsumedTranscriptDigest(preCheckMessages, preStored.lastSyncedSeq);
      if (currentDigest !== preStored.syncedDigest) {
        this.invalidateSession(threadId);
      }
    }

    const managed = await this.deps.clientManager.ensureProcess(threadId, backendKey, acpConfig, signal);
    this.deps.clientManager.beginTurn?.(managed);
    try {
      return await input.run(backendKey, managed);
    } finally {
      this.deps.clientManager.endTurn?.(managed);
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
  }): Promise<{ live: LiveAcpSession; freshSession: boolean }> {
    const { threadId, backendKey, managed, target, signal, invalidateOnAbort } = input;
    const throwIfAborted = () => {
      if (!signal.aborted) return;
      if (invalidateOnAbort) this.invalidateSession(threadId);
      throw new WakeCanceledError();
    };

    let { live, freshSession } = await this.ensureLiveSession(
      threadId,
      backendKey,
      managed,
      signal,
      target.model
    );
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
        target.model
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
    live.activeModel = target.model;
    live.activeReasoningEffort = target.reasoningEffort ?? null;
    this.deps.sessionStore.updateModel(threadId, applied.modelId, applied.thoughtLevel);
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
    initialModel?: string
  ): Promise<{ live: LiveAcpSession; freshSession: boolean }> {
    const existingLive = this.liveSessions.get(threadId);
    if (
      existingLive &&
      existingLive.backendKey === backendKey &&
      existingLive.managed === managed &&
      !managed.closed
    ) {
      const toolsChanged =
        managed.config.preset === "codex" &&
        computeDynamicToolsDigest(this.deps.mcpServer.listSessionTools(existingLive.mcpToken)) !==
          existingLive.dynamicToolsDigest;
      if (!toolsChanged) {
        return { live: existingLive, freshSession: false };
      }
    }
    if (existingLive) {
      this.deps.mcpServer.unregisterSession(existingLive.mcpToken);
      this.deps.clientManager.releaseSession?.(existingLive.managed, existingLive.meta.sessionId);
      this.liveSessions.delete(threadId);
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

      const stored = this.deps.sessionStore.get(threadId);
      if (stored && stored.backendKey === backendKey && stored.lastSyncedSeq > 0) {
        const loaded = await this.deps.clientManager.loadSession(
          managed,
          {
            sessionId: stored.acpSessionId,
            cwd,
            mcpServers: [mcpSpec],
            systemPromptAppend: fullSystemPrompt,
            defaultThoughtLevel: stored.defaultThoughtLevel
          },
          signal
        );
        if (loaded) {
          const live: LiveAcpSession = {
            backendKey,
            managed,
            mcpToken: registered.token,
            meta: loaded,
            pendingSystemPrompt: null,
            activeModel: stored.modelId,
            activeReasoningEffort: stored.thoughtLevel,
            dynamicToolsDigest: null
          };
          this.liveSessions.set(threadId, live);
          return { live, freshSession: false };
        }
      }

      const isCodexAppServer = managed.config.preset === "codex";
      const dynamicTools = isCodexAppServer ? this.deps.mcpServer.listSessionTools(registered.token) : undefined;
      const meta = await this.deps.clientManager.createSession(
        managed,
        {
          cwd,
          ...(initialModel ? { model: initialModel } : {}),
          mcpServers: isCodexAppServer ? [] : [mcpSpec],
          systemPromptAppend: fullSystemPrompt,
          ...(isCodexAppServer
            ? {
                dynamicTools,
                invokeTool: (toolName: string, args: unknown) =>
                  this.deps.mcpServer.invokeSessionTool(registered.token, toolName, args)
              }
            : {})
        },
        signal
      );

      const initialThoughtDefault =
        meta.configOptions.find((o) => o.category === "thought_level" || o.id === "thought_level")
          ?.defaultValue ?? null;

      this.deps.sessionStore.upsert({
        threadId,
        backendKey,
        acpSessionId: meta.sessionId,
        lastSyncedSeq: 0,
        modelId: meta.currentModelId,
        thoughtLevel: initialThoughtDefault,
        defaultThoughtLevel: initialThoughtDefault
      });

      const live: LiveAcpSession = {
        backendKey,
        managed,
        mcpToken: registered.token,
        meta,
        pendingSystemPrompt: meta.systemPromptApplied ? null : fullSystemPrompt,
        activeModel: null,
        activeReasoningEffort: null,
        dynamicToolsDigest: dynamicTools ? computeDynamicToolsDigest(dynamicTools) : null
      };
      this.liveSessions.set(threadId, live);
      return { live, freshSession: true };
    } catch (err) {
      this.deps.mcpServer.unregisterSession(registered.token);
      throw err;
    }
  }

  private packMessagesToContentBlocks(
    messages: AgentMessage[],
    freshSession: boolean,
    supportsImages: boolean,
    fallbackSystemPrompt?: string
  ): Promise<acp.ContentBlock[]> {
    return packMessagesToContentBlocks({
      messages,
      freshSession,
      supportsImages,
      fallbackSystemPrompt,
      imageDataDir: this.deps.agentStore.dataDir(),
      imageFitter: this.deps.modelImages,
      timeZone: this.deps.timeZone
    });
  }

  async dispose(): Promise<void> {
    for (const live of this.liveSessions.values()) {
      this.deps.mcpServer.unregisterSession(live.mcpToken);
    }
    this.liveSessions.clear();
  }
}
