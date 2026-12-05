import { createHash } from "node:crypto";
import * as path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { ResolvedProviderConfig } from "../../config/types.js";
import type { AgentMessage, AgentStore, AssistantContent } from "../agent/agent-store.js";
import type { ToolCallReview, ToolDispatcher } from "../agent/wake-loop.js";
import type { RegisteredToolDefinition } from "../agent/tool-registry.js";
import type { AgentScope as AgentToolScope } from "../agent/tool-scope.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import { modelImages, type ModelImageFitter } from "../agent/model-images.js";
import { readImageBase64 } from "../agent/message-image-blobs.js";
import { formatTextMessageForModel, isToolImageResultContent } from "../agent/wake-message-adapter.js";
import type { RepeatFailureTracker } from "../agent/repeat-failures.js";
import { normalizeCompressionSummaryText } from "../agent/compression.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import { throwIfCutOff } from "../llm/output-limit-failure.js";
import { DEFAULT_TEXT_MODEL_LLM_TIMEOUT } from "../llm/timeouts.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import { isAllowedAcpModelId } from "../../../shared/settings.js";
import { formatAgentTime, localTimeZone } from "../../platform/time/agent-time.js";
import {
  AcpClientManager,
  normalizeAcpError,
  type AcpSessionMeta,
  type AcpUsageSummary,
  type ManagedAcpProcess
} from "./acp-client-manager.js";
import { AcpSessionStore, acpBackendKey } from "./acp-session-store.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  MandateMcpServer,
  type AcpMcpToolExecutionEvent,
  type SessionToolDefinition
} from "./mandate-mcp-server.js";
import { DROID_MCP_TOOL_PREFIX } from "./droid-gate.js";
import { GROK_MCP_TOOL_PREFIX } from "./grok-gate.js";
import { CODEX_DYNAMIC_TOOL_PREFIX } from "./codex-app-server.js";

const MAX_BUILTIN_REJECTION_RECOVERIES = 2;

/** Thrown before prompting when an image-bearing turn reaches an ACP agent
 *  whose live capabilities (or thread policy) do not support image input. */
export class AcpImageUnsupportedError extends Error {
  constructor(modelLabel: string) {
    super(`ACP model ${modelLabel} does not support image input`);
    this.name = "AcpImageUnsupportedError";
  }
}

const ACP_TOOL_ROUTING_ADDENDUM = [
  "",
  "## Mandate ACP Runtime Rules",
  `- You are running inside Mandate. Mandate's tools are provided via the \`${MANDATE_MCP_SERVER_NAME}\` MCP server (exposed as \`${MANDATE_MCP_TOOL_PREFIX}*\`, \`${DROID_MCP_TOOL_PREFIX}*\`, \`${GROK_MCP_TOOL_PREFIX}*\`, or \`tools.mcp.${MANDATE_MCP_SERVER_NAME}.*\` via ToolSearch/Script/GetDynamicTools/GetMcpTools/search_tool).`,
  "- For EVERY shell command, file read/write/edit, pane/worker/thread action, task, sticky note, calendar, schedule, memory, canvas, secret, web search, subagent, or user question, you MUST use the Mandate MCP tools.",
  `- Specifically, use Mandate's MCP tools such as \`${MANDATE_MCP_TOOL_PREFIX}bash\`, \`${MANDATE_MCP_TOOL_PREFIX}read\`, \`${MANDATE_MCP_TOOL_PREFIX}write\`, and \`${MANDATE_MCP_TOOL_PREFIX}edit\` (or their \`${DROID_MCP_TOOL_PREFIX}*\` / \`${GROK_MCP_TOOL_PREFIX}*\` equivalents) — NEVER built-in CLI tools like \`run_command\`, \`Shell\`, \`read_file\`, \`Read\`, \`write_file\`, \`edit_file\`, \`search_web\`, or built-in subagent tools, which are blocked by Mandate's policy gate and may terminate the turn early.`,
  `- If the CLI truncates a large tool output and mentions a local \`output.txt\` path, you MUST inspect it with Mandate's \`${MANDATE_MCP_TOOL_PREFIX}read\` / \`${GROK_MCP_TOOL_PREFIX}read\` / \`read\` MCP tool (never a built-in \`read_file\` or \`Read\` tool).`,
  "- Follow the Mandate system prompt instructions above for your role, tool boundaries, and communication rules strictly."
].join("\n");

const CODEX_TOOL_ROUTING_ADDENDUM = [
  "",
  "## Mandate Runtime Rules",
  `- You are running inside Mandate via Codex app-server. Every Mandate tool is exposed as a \`${CODEX_DYNAMIC_TOOL_PREFIX}*\` function tool (\`${CODEX_DYNAMIC_TOOL_PREFIX}bash\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}read\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}write\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}edit\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}update_plan\`, etc.).`,
  `- For EVERY shell command, file read/write/edit, plan update, pane/worker/thread action, task, sticky note, calendar, schedule, memory, canvas, secret, web search, subagent, or user question, you MUST use Mandate's \`${CODEX_DYNAMIC_TOOL_PREFIX}*\` function tools.`,
  "- NEVER call Codex built-in tools such as `apply_patch`, `update_plan`, or `request_user_input`, or request direct shell/file execution outside Mandate's provided tools; they are blocked by Mandate's policy gate.",
  "- Follow the Mandate system prompt instructions above for your role, tool boundaries, and communication rules strictly."
].join("\n");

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

const COMPACTION_TOOLS_DISABLED_MESSAGE =
  "Tools are disabled during context compaction. Output ONLY the plain-text compaction summary.";

const COMPACTION_ACP_SUFFIX =
  "\n\nImportant: Output ONLY the plain-text compaction summary. Do NOT call any tools.";

function formatRecordedAcpUsage(
  normalizedUsage: AcpUsageSummary | undefined,
  contextTokens: number | null
) {
  const recordedInputTokens = normalizedUsage?.inputTokens ?? contextTokens ?? undefined;
  if (!normalizedUsage && recordedInputTokens === undefined) return undefined;
  return {
    inputTokens: recordedInputTokens,
    outputTokens: normalizedUsage?.outputTokens,
    totalTokens: normalizedUsage?.totalTokens,
    inputTokenDetails: normalizedUsage
      ? {
          cacheReadTokens: normalizedUsage.cachedReadTokens,
          cacheWriteTokens: normalizedUsage.cachedWriteTokens
        }
      : undefined,
    outputTokenDetails: normalizedUsage
      ? {
          reasoningTokens: normalizedUsage.thoughtTokens
        }
      : undefined
  };
}

function extractErrorAcpUsage(err: unknown): AcpUsageSummary | undefined {
  if (!err || typeof err !== "object") return undefined;
  const raw = (err as { acpUsage?: unknown }).acpUsage;
  if (!raw || typeof raw !== "object") return undefined;
  return normalizeAcpUsage(raw as AcpUsageSummary);
}

function computeDynamicToolsDigest(tools: readonly SessionToolDefinition[]): string {
  const hash = createHash("sha256");
  const normalized = tools.map((t) => [t.name, t.description, t.inputSchema] as const);
  hash.update(JSON.stringify(normalized));
  return hash.digest("hex");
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
    const { threadId, target } = input;
    const signal = input.signal ?? new AbortController().signal;
    if (signal.aborted) throw new WakeCanceledError();
    const acpConfig = target.acp;
    if (!acpConfig || !acpConfig.command.trim()) {
      throw new Error(`ACP provider ${target.providerName} has no command configured`);
    }
    if (!isAllowedAcpModelId(acpConfig.preset, target.model)) {
      throw new Error(`Model "${target.model}" is not allowed on the "${acpConfig.preset}" ACP preset`);
    }

    const backendKey = acpBackendKey(target.providerName, acpConfig);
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
      return await this.compactSessionWithProcess(input, backendKey, managed);
    } finally {
      this.deps.clientManager.endTurn?.(managed);
    }
  }

  private async compactSessionWithProcess(
    input: AcpCompactSessionInput,
    backendKey: string,
    managed: ManagedAcpProcess
  ): Promise<{ summaryText: string }> {
    const { threadId, target } = input;
    const signal = input.signal ?? new AbortController().signal;
    if (signal.aborted) throw new WakeCanceledError();

    const activeMessages = this.deps.agentStore.getActiveMessages(threadId);
    const supportsImages =
      Boolean(managed.initResult.agentCapabilities?.promptCapabilities?.image) &&
      (this.deps.supportsImageForThread?.(threadId, target) ?? true);
    if (input.requireImageSupport && !supportsImages && messagesContainImages(activeMessages)) {
      throw new AcpImageUnsupportedError(target.modelRef || target.model);
    }

    let { live, freshSession } = await this.ensureLiveSession(
      threadId,
      backendKey,
      managed,
      signal,
      target.model
    );
    if (signal.aborted) {
      this.invalidateSession(threadId);
      throw new WakeCanceledError();
    }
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
      if (signal.aborted) {
        this.invalidateSession(threadId);
        throw new WakeCanceledError();
      }
    }

    try {
      const applied = await this.deps.clientManager.applyModelAndEffort(
        managed,
        live.meta,
        target.model,
        target.reasoningEffort,
        signal,
        target.serviceTier
      );
      live.activeModel = target.model;
      live.activeReasoningEffort = target.reasoningEffort ?? null;
      this.deps.sessionStore.updateModel(threadId, applied.modelId, applied.thoughtLevel);
    } catch (err) {
      this.invalidateSession(threadId);
      throw err;
    }
    if (signal.aborted) {
      this.invalidateSession(threadId);
      throw new WakeCanceledError();
    }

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
    if (signal?.aborted) {
      this.invalidateSession(threadId);
      throw new WakeCanceledError();
    }
    const promptBlocks: acp.ContentBlock[] = [
      ...unsyncedBlocks,
      { type: "text", text: `${input.compactPrompt}${COMPACTION_ACP_SUFFIX}` }
    ];

    const recorder = this.deps.createCallRecorder(target);
    const baseCallMetadata: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      threadScope: this.deps.agentStore.getThreadById(threadId)?.scope ?? null,
      acpSessionId: live.meta.sessionId,
      acpProvider: target.providerName,
      acpCompaction: true
    };
    const startedAt = Date.now();
    let firstTokenAt: number | null = null;
    let bufferedText = "";
    let contextTokens: number | null = null;
    let normalizedUsage: AcpUsageSummary | undefined;
    let disposed = false;

    const cancelGraceMs = this.deps.cancelGraceMs ?? 5_000;
    const idleTimeoutMs = this.deps.idleTimeoutMs ?? 5 * 60_000;
    const totalTimeoutMs =
      input.totalTimeoutMs ??
      this.deps.compactionTotalTimeoutMs ??
      DEFAULT_TEXT_MODEL_LLM_TIMEOUT.totalMs;
    let cancelTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let rejectOnStall: ((err: Error) => void) | null = null;
    const stallPromise = new Promise<never>((_, reject) => {
      rejectOnStall = reject;
    });
    stallPromise.catch(() => {});

    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const clearTotalTimer = () => {
      if (totalTimer !== null) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
    };
    const resetIdleTimer = () => {
      clearIdleTimer();
      if (disposed || signal?.aborted || idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        clearTotalTimer();
        void this.deps.clientManager.cancel(managed, live.meta.sessionId);
        this.deps.clientManager.terminateProcess(managed, { force: true });
        rejectOnStall?.(new Error(`ACP compaction timed out after ${idleTimeoutMs}ms without activity`));
      }, idleTimeoutMs);
    };
    const armCancelGrace = () => {
      clearIdleTimer();
      clearTotalTimer();
      if (disposed) return;
      void this.deps.clientManager.cancel(managed, live.meta.sessionId);
      if (cancelTimer !== null) return;
      cancelTimer = setTimeout(() => {
        cancelTimer = null;
        this.deps.clientManager.terminateProcess(managed, { force: true });
        rejectOnStall?.(new WakeCanceledError());
      }, cancelGraceMs);
    };

    // Block all Mandate MCP tool executions while summarizing so compaction
    // remains strictly side-effect-free and writes nothing to the transcript.
    this.deps.mcpServer.bindTurn(live.mcpToken, {
      wakeId: `compact_${startedAt}`,
      signal,
      toolReview: {
        reviewStep: async (_tid, _wid, calls) =>
          new Map(calls.map((call) => [call.toolCallId, COMPACTION_TOOLS_DISABLED_MESSAGE]))
      }
    });

    const unsubscribe = this.deps.clientManager.subscribeSession(managed, live.meta.sessionId, (update) => {
      resetIdleTimer();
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

    const onAbort = () => armCancelGrace();
    signal?.addEventListener("abort", onAbort, { once: true });

    const callId = recorder.startCall({
      purpose: "agent_compression",
      scopeType: "agent_thread",
      scopeId: threadId,
      metadata: baseCallMetadata
    });

    try {
      resetIdleTimer();
      if (totalTimeoutMs > 0) {
        totalTimer = setTimeout(() => {
          totalTimer = null;
          clearIdleTimer();
          void this.deps.clientManager.cancel(managed, live.meta.sessionId);
          this.deps.clientManager.terminateProcess(managed, { force: true });
          rejectOnStall?.(new Error(`ACP compaction exceeded total timeout of ${totalTimeoutMs}ms`));
        }, totalTimeoutMs);
      }
      const promptPromise = this.deps.clientManager.prompt(managed, live.meta.sessionId, promptBlocks);
      promptPromise.catch(() => {});
      const promptResult = await Promise.race([promptPromise, stallPromise]);
      normalizedUsage = promptResult.usage ? normalizeAcpUsage(promptResult.usage) : undefined;
      if (
        contextTokens === null &&
        typeof normalizedUsage?.inputTokens === "number" &&
        normalizedUsage.inputTokens > 0
      ) {
        contextTokens = normalizedUsage.inputTokens;
      }
      if (signal?.aborted || promptResult.stopReason === "cancelled") {
        throw new WakeCanceledError();
      }
      if (promptResult.stopReason === "max_tokens") {
        throwIfCutOff({
          finishReason: "length",
          firstOutputMs: firstTokenAt !== null ? firstTokenAt - startedAt : null
        });
      }
      if (promptResult.stopReason !== "end_turn") {
        throw new Error(`ACP compaction stopped with ${promptResult.stopReason}`);
      }
      const summaryText = normalizeCompressionSummaryText(bufferedText);
      recorder.finishCall(callId, {
        status: "succeeded",
        result: { finishReason: promptResult.stopReason },
        metadata: {
          ...baseCallMetadata,
          ...(contextTokens !== null ? { contextInputTokens: contextTokens } : {})
        },
        usage: formatRecordedAcpUsage(normalizedUsage, contextTokens),
        ttftMs: firstTokenAt !== null ? firstTokenAt - startedAt : null,
        latencyMs: Date.now() - startedAt
      });
      return { summaryText };
    } catch (err) {
      const canceled = err instanceof WakeCanceledError || Boolean(signal?.aborted);
      const normalizedErr = canceled ? new WakeCanceledError() : normalizeAcpError(err);
      const catchUsage = normalizedUsage ?? extractErrorAcpUsage(err);
      const catchContextTokens =
        contextTokens ??
        (typeof catchUsage?.inputTokens === "number" && catchUsage.inputTokens > 0 ? catchUsage.inputTokens : null);
      recorder.finishCall(callId, {
        status: "failed",
        error: normalizedErr,
        metadata: {
          ...baseCallMetadata,
          ...(catchContextTokens !== null ? { contextInputTokens: catchContextTokens } : {})
        },
        usage: formatRecordedAcpUsage(catchUsage, catchContextTokens),
        ttftMs: firstTokenAt !== null ? firstTokenAt - startedAt : null,
        latencyMs: Date.now() - startedAt
      });
      throw normalizedErr;
    } finally {
      disposed = true;
      clearIdleTimer();
      clearTotalTimer();
      if (cancelTimer !== null) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      this.deps.mcpServer.bindTurn(live.mcpToken, null);
      await this.deps.mcpServer.drainTurn(live.mcpToken);
      // Always invalidate after a compaction attempt (whether it succeeded or
      // failed) so the compaction prompt never pollutes future turns.
      this.invalidateSession(threadId);
    }
  }

  async runTurn(input: AcpRunTurnInput): Promise<AcpRunTurnOutcome> {
    const { threadId, target, signal } = input;
    if (signal.aborted) throw new WakeCanceledError();
    const acpConfig = target.acp;
    if (!acpConfig || !acpConfig.command.trim()) {
      throw new Error(`ACP provider ${target.providerName} has no command configured`);
    }
    if (!isAllowedAcpModelId(acpConfig.preset, target.model)) {
      throw new Error(`Model "${target.model}" is not allowed on the "${acpConfig.preset}" ACP preset`);
    }

    input.onModelStart?.(target);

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
      const currentDigest = computeConsumedTranscriptDigest(
        preCheckMessages,
        preStored.lastSyncedSeq
      );
      if (currentDigest !== preStored.syncedDigest) {
        this.invalidateSession(threadId);
      }
    }

    const managed = await this.deps.clientManager.ensureProcess(threadId, backendKey, acpConfig, signal);
    this.deps.clientManager.beginTurn?.(managed);
    try {
      return await this.runTurnWithProcess(input, backendKey, managed);
    } finally {
      this.deps.clientManager.endTurn?.(managed);
    }
  }

  private async runTurnWithProcess(
    input: AcpRunTurnInput,
    backendKey: string,
    managed: ManagedAcpProcess
  ): Promise<AcpRunTurnOutcome> {
    const { threadId, wakeId, target, signal } = input;
    if (signal.aborted) throw new WakeCanceledError();

    let { live, freshSession } = await this.ensureLiveSession(
      threadId,
      backendKey,
      managed,
      signal,
      target.model
    );
    if (signal.aborted) throw new WakeCanceledError();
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
      if (signal.aborted) throw new WakeCanceledError();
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
    if (signal.aborted) throw new WakeCanceledError();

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
    if (input.requireImageSupport && !supportsImages && messagesContainImages(unsynced)) {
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

    const cancelGraceMs = this.deps.cancelGraceMs ?? 5_000;
    const idleTimeoutMs = this.deps.idleTimeoutMs ?? 5 * 60_000;
    let activeToolCalls = 0;
    let turnDisposed = false;
    let stuckReason: string | null = null;
    let cancelTimer: ReturnType<typeof setTimeout> | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let rejectPromptOnStall: ((err: Error) => void) | null = null;
    const stallPromise = new Promise<never>((_, reject) => {
      rejectPromptOnStall = reject;
    });
    stallPromise.catch(() => {});

    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const resetIdleTimer = () => {
      clearIdleTimer();
      if (turnDisposed || activeToolCalls > 0 || signal.aborted || stuckReason !== null || idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        void this.deps.clientManager.cancel(managed, live.meta.sessionId);
        this.deps.clientManager.terminateProcess(managed, { force: true });
        rejectPromptOnStall?.(new Error(`ACP prompt timed out after ${idleTimeoutMs}ms without activity`));
      }, idleTimeoutMs);
    };

    const armCancelGrace = (reason: "abort" | "stuck") => {
      clearIdleTimer();
      if (turnDisposed) return;
      void this.deps.clientManager.cancel(managed, live.meta.sessionId);
      if (cancelTimer !== null) return;
      cancelTimer = setTimeout(() => {
        cancelTimer = null;
        // Subprocess ignored session/cancel: force-kill it so the wake lock is released.
        this.deps.clientManager.terminateProcess(managed, { force: true });
        rejectPromptOnStall?.(
          reason === "stuck" && stuckReason
            ? new Error(stuckReason)
            : new WakeCanceledError()
        );
      }, cancelGraceMs);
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
        clearIdleTimer();
      },
      onToolEnd: () => {
        activeToolCalls = Math.max(0, activeToolCalls - 1);
        resetIdleTimer();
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
      resetIdleTimer();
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
      let promptResult: { stopReason: acp.StopReason; usage?: AcpUsageSummary } = { stopReason: "end_turn" };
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
        resetIdleTimer();
        const promptPromise = this.deps.clientManager.prompt(managed, live.meta.sessionId, currentBlocks);
        promptPromise.catch(() => {});
        promptResult = await Promise.race([promptPromise, stallPromise]);
        const normalizedAttempt = promptResult.usage ? normalizeAcpUsage(promptResult.usage) : undefined;
        attemptNormalizedUsage = normalizedAttempt;
        let resolvedContextTokens: number | null = attemptContextTokens;
        if (
          resolvedContextTokens === null &&
          typeof normalizedAttempt?.inputTokens === "number" &&
          normalizedAttempt.inputTokens > 0
        ) {
          resolvedContextTokens = normalizedAttempt.inputTokens;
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
              ...(resolvedContextTokens !== null ? { contextInputTokens: resolvedContextTokens } : {})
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
                ...(resolvedContextTokens !== null ? { contextInputTokens: resolvedContextTokens } : {})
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
                ...(resolvedContextTokens !== null ? { contextInputTokens: resolvedContextTokens } : {})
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
                ...(resolvedContextTokens !== null ? { contextInputTokens: resolvedContextTokens } : {})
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
                    : `Continue handling the request now using ONLY Mandate MCP tools (for example, use \`${MANDATE_MCP_TOOL_PREFIX}bash\` instead of \`run_command\`, or \`${MANDATE_MCP_TOOL_PREFIX}read\` instead of \`read_file\` to inspect a truncated \`output.txt\` file) and send your complete final reply.`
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
            ...(finalContextTokens !== null ? { contextInputTokens: finalContextTokens } : {}),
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
        attemptContextTokens ??
        (typeof catchUsage?.inputTokens === "number" && catchUsage.inputTokens > 0 ? catchUsage.inputTokens : null);
      const attemptMetadata = {
        ...baseCallMetadata,
        ...(catchContextTokens !== null ? { contextInputTokens: catchContextTokens } : {}),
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
      turnDisposed = true;
      clearIdleTimer();
      if (cancelTimer !== null) {
        clearTimeout(cancelTimer);
        cancelTimer = null;
      }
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
      getToolScope: () => this.deps.buildToolScope(threadId)
    });
    const mcpSpec = managed.initResult.agentCapabilities?.mcpCapabilities?.http
      ? registered.httpSpec
      : registered.stdioSpec;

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

  private async packMessagesToContentBlocks(
    messages: AgentMessage[],
    freshSession: boolean,
    supportsImages: boolean,
    fallbackSystemPrompt?: string
  ): Promise<acp.ContentBlock[]> {
    const imageDataDir = this.deps.agentStore.dataDir();
    const fitted = supportsImages
      ? await (this.deps.modelImages ?? modelImages).prepare(messages, { dataDir: imageDataDir })
      : null;
    const tz = this.deps.timeZone ?? localTimeZone();
    const blocks: acp.ContentBlock[] = [];
    const textParts: string[] = [];

    if (fallbackSystemPrompt?.trim()) {
      textParts.push(`<system_instructions>\n${fallbackSystemPrompt.trim()}\n</system_instructions>`);
    }

    if (freshSession && messages.length > 1) {
      textParts.push("[Context restored from Mandate conversation history]");
    }

    for (const msg of messages) {
      const stamp = formatAgentTime(msg.createdAt, tz);
      const prefix = stamp ? `[${stamp}] ` : "";
      const content = msg.content;
      if (content.type === "summary") {
        textParts.push(`${prefix}[Conversation summary]\n${content.summary}`);
      } else if (content.type === "text") {
        const tag =
          msg.source === "runtime-context"
            ? ""
            : msg.source === "voice" || content.voiceHandoff || content.voiceCall
              ? "[Voice] "
              : content.sideChat
                ? "[Side chat] "
                : msg.source !== "user"
                  ? `[${msg.source}] `
                  : "";
        const formattedText = formatTextMessageForModel(msg).trim();
        if (formattedText) {
          textParts.push(`${prefix}${tag}${formattedText}`);
        }
        if (Array.isArray(content.attachments) && content.attachments.length > 0) {
          const imageAttachments = content.attachments.filter((img) => img.type === "image");
          if (imageAttachments.length > 0 && !supportsImages) {
            const labels = imageAttachments.map((img) => img.name?.trim() || img.id).join(", ");
            textParts.push(
              `${prefix}[Image attachments omitted because the current model does not support image input: ${labels}]`
            );
          } else {
            for (const img of imageAttachments) {
              const prepared = fitted?.forModel(img, msg.id) ?? null;
              const data = prepared?.data ?? readImageBase64(msg.threadId, img, imageDataDir);
              if (data) {
                blocks.push({
                  type: "image",
                  data,
                  mimeType: prepared?.mediaType ?? img.mediaType
                });
              } else {
                textParts.push(`${prefix}[Image attachment unavailable: ${img.name?.trim() || img.id}]`);
              }
            }
          }
        }
      } else if (content.type === "assistant") {
        const parts: string[] = [];
        if (content.text?.trim()) {
          parts.push(content.text.trim());
        }
        if (Array.isArray(content.toolCalls) && content.toolCalls.length > 0) {
          for (const tc of content.toolCalls) {
            const argsJson = safeTruncateJson(tc.args, 1500);
            parts.push(`[Tool call: ${tc.toolName}(${argsJson})]`);
          }
        }
        if (parts.length > 0) {
          textParts.push(`${prefix}[Previous assistant reply]\n${parts.join("\n")}`);
        }
      } else if (content.type === "tool_result") {
        if (content.isError) {
          textParts.push(`${prefix}[Tool error: ${content.toolName}]\n${truncateReplayText(content.error ?? "Tool execution failed.", 4000)}`);
        } else if (isToolImageResultContent(content.result)) {
          textParts.push(`${prefix}[Tool result: ${content.toolName}]\n${content.result.message}`);
          if (supportsImages) {
            const prepared = fitted?.forModel(content.result.image, msg.id) ?? null;
            const data = prepared?.data ?? readImageBase64(msg.threadId, content.result.image, imageDataDir);
            if (data) {
              blocks.push({
                type: "image",
                data,
                mimeType: prepared?.mediaType ?? content.result.image.mediaType
              });
            } else {
              textParts.push(`${prefix}[Image unavailable: ${content.result.image.displayPath || content.result.image.name}]`);
            }
          }
        } else {
          const rendered = typeof content.result === "string"
            ? truncateReplayText(content.result, 4000)
            : safeTruncateJson(content.result, 4000);
          textParts.push(`${prefix}[Tool result: ${content.toolName}]\n${rendered}`);
        }
      }
    }

    const joined = textParts.join("\n\n").trim();
    if (joined) {
      blocks.unshift({ type: "text", text: joined });
    }
    return blocks;
  }

  async dispose(): Promise<void> {
    for (const live of this.liveSessions.values()) {
      this.deps.mcpServer.unregisterSession(live.mcpToken);
    }
    this.liveSessions.clear();
  }
}

/**
 * Normalizes an ACP prompt's usage summary to Mandate's `llm_calls` contract:
 * `inputTokens` is TOTAL input (including `cachedReadTokens` and `cachedWriteTokens`),
 * and `outputTokens` is TOTAL output (including `thoughtTokens`).
 *
 * Some ACP backends report non-cached fresh input in `inputTokens` (so
 * `inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens === totalTokens`),
 * whereas others report inclusive totals. Reconciling against `totalTokens` and
 * the subset invariants keeps cache hit rates accurate in [0%, 100%].
 */
export function normalizeAcpUsage(usage: AcpUsageSummary): {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
} {
  const rawIn = usage.inputTokens;
  const rawOut = usage.outputTokens;
  const cacheIn = (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
  const thought = usage.thoughtTokens ?? 0;

  let inputTokens = rawIn;
  let outputTokens = rawOut;

  if (rawIn !== undefined && rawOut !== undefined && usage.totalTokens !== undefined) {
    const candidates: Array<{ input: number; output: number; valid: boolean }> = [
      { input: rawIn, output: rawOut, valid: cacheIn <= rawIn && thought <= rawOut },
      { input: rawIn + cacheIn, output: rawOut, valid: thought <= rawOut },
      { input: rawIn, output: rawOut + thought, valid: cacheIn <= rawIn },
      { input: rawIn + cacheIn, output: rawOut + thought, valid: true }
    ];
    let best = candidates.find((c) => c.valid)!;
    let bestDiff = Math.abs(best.input + best.output - usage.totalTokens);
    for (const cand of candidates) {
      if (!cand.valid) continue;
      const diff = Math.abs(cand.input + cand.output - usage.totalTokens);
      if (diff < bestDiff) {
        best = cand;
        bestDiff = diff;
      }
    }
    inputTokens = best.input;
    outputTokens = best.output;
  } else {
    if (rawIn !== undefined && cacheIn > rawIn) {
      inputTokens = rawIn + cacheIn;
    }
    if (rawOut !== undefined && thought > rawOut) {
      outputTokens = rawOut + thought;
    }
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens:
      usage.totalTokens ??
      (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined),
    cachedReadTokens: usage.cachedReadTokens,
    cachedWriteTokens: usage.cachedWriteTokens,
    thoughtTokens: usage.thoughtTokens
  };
}

function truncateReplayText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function safeTruncateJson(value: unknown, maxChars: number): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return "";
    return truncateReplayText(serialized, maxChars);
  } catch {
    return "[unserializable]";
  }
}

/** Stable digest of every non-system active message already consumed by an ACP
 *  session (seq <= lastSyncedSeq), so deleting any consumed message immediately
 *  invalidates the external session. */
function computeConsumedTranscriptDigest(
  activeMessages: readonly AgentMessage[],
  lastSyncedSeq: number
): string {
  const hash = createHash("sha256");
  for (const msg of activeMessages) {
    if (msg.role === "system") continue;
    if (msg.seq <= lastSyncedSeq) {
      hash.update(String(msg.seq));
      hash.update(":");
      hash.update(msg.id);
      hash.update("\n");
    }
  }
  return hash.digest("hex").slice(0, 24);
}

function messagesContainImages(messages: readonly AgentMessage[]): boolean {
  return messages.some(
    (msg) =>
      (msg.content.type === "text" &&
        Array.isArray(msg.content.attachments) &&
        msg.content.attachments.some((att) => att.type === "image")) ||
      (msg.content.type === "tool_result" && isToolImageResultContent(msg.content.result))
  );
}
