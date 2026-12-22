import * as path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import type { ResolvedProviderConfig } from "../../config/types.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import type { RegisteredToolDefinition } from "../agent/tool-registry.js";
import type { AgentScope as AgentToolScope } from "../agent/tool-scope.js";
import type { ToolCallSpec, ToolDispatcher } from "../agent/wake-loop.js";
import { isToolImageResultContent, toolImageOutputFor } from "../agent/wake-message-adapter.js";
import type { RepeatFailureTracker } from "../agent/repeat-failures.js";
import { mcpInlineMaxBytesForPreset } from "../agent/tool-output-spool.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import type { ImageCapableCandidate } from "../agent/loop-images.js";
import { carryFirstOutput } from "../llm/first-output.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import { OUTPUT_LIMIT_FAILURE } from "../llm/output-limit-failure.js";
import { ACP_STREAM_IDLE_TIMEOUT_MS, DEFAULT_TEXT_MODEL_LLM_TIMEOUT } from "../llm/timeouts.js";
import { isAllowedAcpModelId } from "../../../shared/settings.js";
import {
  AcpClientManager,
  normalizeAcpError,
  type AcpUsageSummary,
  type ManagedAcpProcess
} from "./acp-client-manager.js";
import { acpBackendKey } from "./acp-session-store.js";
import { selectAcpMcpServerSpec } from "./acp-protocol.js";
import { watchAgyPromptOutcome } from "./agy-turn-outcome.js";
import {
  MANDATE_MCP_TOOL_PREFIX,
  MandateMcpServer,
  type AcpMcpToolExecutionEvent
} from "./mandate-mcp-server.js";
import { CODEX_DYNAMIC_TOOL_PREFIX, codexContextWindowForThreshold } from "./codex-app-server.js";
import {
  acpContextMetadata,
  buildAcpTaskRoutingAddendum,
  createAcpErrorStopReasonError,
  createAcpPromptWatchdog,
  extractErrorAcpUsage,
  formatRecordedAcpUsage,
  normalizeAcpUsage,
  resolveAcpContextTokens
} from "./acp-turn-helpers.js";

const MAX_BUILTIN_REJECTION_RECOVERIES = 2;
const DEFAULT_TASK_IDLE_TIMEOUT_MS = ACP_STREAM_IDLE_TIMEOUT_MS;
const DEFAULT_CANCEL_GRACE_MS = 5_000;
const DEFAULT_WAVE_COALESCE_MS = 150;
const MIN_MAX_TOOL_CALLS = 500;
const TOOL_CALLS_PER_STEP_MULTIPLIER = 10;
const MAX_POST_LIMIT_REJECTED_CALLS = 200;
const MAX_POST_LIMIT_TERMINAL_CALLS = 3;

type StepLimitKind = "turn" | "tool_call";

class AcpStepLimitError extends Error {
  constructor(limit: number, kind: StepLimitKind = "turn") {
    super(
      kind === "tool_call"
        ? `ACP task reached tool call limit (${limit})`
        : `ACP task reached tool step limit (${limit})`
    );
    this.name = "AcpStepLimitError";
  }
}

class AcpTerminalToolDoneError extends Error {
  constructor() {
    super("ACP task completed via terminal tool");
    this.name = "AcpTerminalToolDoneError";
  }
}

interface AcpStepBudgetOptions {
  maxSteps?: number;
  maxToolCalls?: number;
  allowOnStepLimit?: (call: ToolCallSpec) => boolean;
  beforeToolCall?: (call: ToolCallSpec) => string | null;
  waveCoalesceMs: number;
  now: () => number;
}

/**
 * Tracks ACP tool-use waves (matching Native's per-LLM-turn maxSteps) and enforces
 * both the soft turn limit (with optional finish-tool allowance) and the hard
 * absolute tool-call safety ceiling.
 */
class AcpStepBudget {
  readonly maxSteps: number | undefined;
  readonly maxToolCalls: number | undefined;
  private readonly allowOnStepLimit?: (call: ToolCallSpec) => boolean;
  private readonly beforeToolCall?: (call: ToolCallSpec) => string | null;
  private readonly waveCoalesceMs: number;
  private readonly now: () => number;

  activeCalls = 0;
  turnSteps = 0;
  toolSteps = 0;
  stepLimitExceeded = false;
  stepLimitKind: StepLimitKind | null = null;
  cancelRequested = false;

  private lastToolEndedAt: number | null = null;
  private sawModelActivitySinceToolEnd = true;
  private firstRejectedTurn: number | null = null;
  private postLimitRejections = 0;
  private postLimitTerminalCalls = 0;

  constructor(opts: AcpStepBudgetOptions) {
    this.maxSteps = opts.maxSteps;
    this.maxToolCalls =
      opts.maxToolCalls ??
      (opts.maxSteps !== undefined
        ? Math.max(opts.maxSteps * TOOL_CALLS_PER_STEP_MULTIPLIER, MIN_MAX_TOOL_CALLS)
        : undefined);
    this.allowOnStepLimit = opts.allowOnStepLimit;
    this.beforeToolCall = opts.beforeToolCall;
    this.waveCoalesceMs = opts.waveCoalesceMs;
    this.now = opts.now;
  }

  get hasReviewGate(): boolean {
    return Boolean(this.beforeToolCall || this.maxSteps !== undefined || this.maxToolCalls !== undefined);
  }

  get hardToolCallExhausted(): boolean {
    return this.maxToolCalls !== undefined && this.toolSteps >= this.maxToolCalls;
  }

  resetAttemptWave(): void {
    this.lastToolEndedAt = null;
    this.sawModelActivitySinceToolEnd = true;
  }

  onModelActivity(): void {
    if (this.activeCalls === 0) {
      this.sawModelActivitySinceToolEnd = true;
    }
  }

  onToolStart(): void {
    if (this.activeCalls === 0) {
      const elapsed =
        this.lastToolEndedAt !== null ? Math.max(0, this.now() - this.lastToolEndedAt) : null;
      if (
        this.turnSteps === 0 ||
        this.sawModelActivitySinceToolEnd ||
        (elapsed !== null && elapsed >= this.waveCoalesceMs)
      ) {
        this.turnSteps++;
      }
      this.sawModelActivitySinceToolEnd = false;
      this.lastToolEndedAt = null;
    }
    this.activeCalls++;
  }

  onToolEnd(): boolean {
    this.activeCalls = Math.max(0, this.activeCalls - 1);
    if (this.activeCalls === 0) {
      this.lastToolEndedAt = this.now();
      return true;
    }
    return false;
  }

  recordUncheckedCall(): void {
    if (!this.hasReviewGate) {
      this.toolSteps++;
    }
  }

  reviewCalls(calls: readonly ToolCallSpec[]): {
    held: Map<string, string>;
    cancelLimit: { limit: number; kind: StepLimitKind } | null;
  } {
    const held = new Map<string, string>();
    let cancelLimit: { limit: number; kind: StepLimitKind } | null = null;

    for (const call of calls) {
      if (this.cancelRequested) {
        const kind = this.stepLimitKind ?? "turn";
        const limit = kind === "tool_call" ? this.maxToolCalls! : this.maxSteps!;
        held.set(call.toolCallId, this.formatLimitMessage(kind, limit, false));
        continue;
      }

      const overToolCallLimit = this.hardToolCallExhausted;
      const overTurnLimit = this.maxSteps !== undefined && this.turnSteps > this.maxSteps;
      if (overToolCallLimit || overTurnLimit) {
        this.stepLimitExceeded = true;
        if (overToolCallLimit) {
          this.stepLimitKind = "tool_call";
        } else if (this.stepLimitKind === null) {
          this.stepLimitKind = "turn";
        }

        // allowOnStepLimit applies only to the soft turn limit; maxToolCalls is a hard ceiling.
        const allowTerminal =
          !overToolCallLimit &&
          Boolean(this.allowOnStepLimit?.(call)) &&
          this.postLimitTerminalCalls < MAX_POST_LIMIT_TERMINAL_CALLS;
        if (!allowTerminal) {
          if (this.firstRejectedTurn === null) {
            this.firstRejectedTurn = this.turnSteps;
          }
          this.postLimitRejections++;
          const kind: StepLimitKind = overToolCallLimit ? "tool_call" : "turn";
          const limit = overToolCallLimit ? this.maxToolCalls! : this.maxSteps!;
          held.set(
            call.toolCallId,
            this.formatLimitMessage(kind, limit, !overToolCallLimit && Boolean(this.allowOnStepLimit))
          );

          const shouldCancel =
            overToolCallLimit ||
            !this.allowOnStepLimit ||
            this.postLimitTerminalCalls >= MAX_POST_LIMIT_TERMINAL_CALLS ||
            this.turnSteps > this.firstRejectedTurn ||
            this.postLimitRejections >= MAX_POST_LIMIT_REJECTED_CALLS;
          if (shouldCancel) {
            this.cancelRequested = true;
            cancelLimit = { limit, kind };
          }
          continue;
        }
        this.postLimitTerminalCalls++;
      }

      const reason = this.beforeToolCall?.(call) ?? null;
      // Reserve budget synchronously before yielding so parallel calls or
      // repeated beforeToolCall rejections cannot bypass maxToolCalls.
      this.toolSteps++;
      if (reason !== null) {
        held.set(call.toolCallId, reason);
      }
    }

    return { held, cancelLimit };
  }

  resolveLimitKind(includeExactTurnBoundary: boolean): StepLimitKind | undefined {
    if (this.hardToolCallExhausted) return "tool_call";
    if (this.stepLimitKind !== null) return this.stepLimitKind;
    if (includeExactTurnBoundary && this.maxSteps !== undefined && this.turnSteps >= this.maxSteps) {
      return "turn";
    }
    return this.stepLimitExceeded ? "turn" : undefined;
  }

  private formatLimitMessage(kind: StepLimitKind, limit: number, nudgeFinish: boolean): string {
    if (kind === "tool_call") return `Tool call limit (${limit}) reached. Finish now.`;
    if (nudgeFinish) {
      return `Tool step limit (${limit}) reached. Do not call more tools — call your finish tool now.`;
    }
    return `Tool step limit (${limit}) reached. Finish now.`;
  }
}

export interface AcpTaskToolsConfig {
  definitions: RegisteredToolDefinition[];
  dispatcher: ToolDispatcher;
  toolScope: AgentToolScope;
  /** When false, tool results are returned inline without disk spooling (for tasks lacking a `read` tool). */
  spoolResults?: boolean;
  /** Optional cap on LLM tool-use turns (parallel tool calls in one wave count as one step). */
  maxSteps?: number;
  /** Optional absolute cap on total processed tool calls across the run. Defaults to max(maxSteps * 10, 500) when maxSteps is set. */
  maxToolCalls?: number;
  /** Optional predicate identifying terminal finish tools that remain allowed after the soft turn limit (maxSteps) is reached. */
  allowOnStepLimit?: (call: ToolCallSpec) => boolean;
  /** Optional synchronous gate run before dispatching each tool call; return a non-null string to reject. */
  beforeToolCall?: (call: ToolCallSpec) => string | null;
  /** Optional predicate checked after each tool execution; once true, the ACP
   *  prompt is cancelled immediately and the task resolves as completed even if
   *  trailing CLI output disconnects or fails. */
  isComplete?: () => boolean;
  onToolExecuted?: (event: AcpMcpToolExecutionEvent & { step: number }) => void;
  repeatFailures?: RepeatFailureTracker;
}

export interface AcpTaskRunInput {
  runId: string;
  target: ResolvedProviderConfig;
  system: string;
  prompt: string;
  cwd?: string;
  tools?: AcpTaskToolsConfig;
  signal?: AbortSignal;
  purpose: string;
  scopeType: string;
  scopeId: string;
  metadata?: Record<string, unknown>;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** When true, stopReason === "max_tokens" throws OUTPUT_LIMIT_FAILURE and records the call as failed. */
  failOnCutOff?: boolean;
  onUsage?: (inputTokens: number) => void;
  recorder: AgentLlmCallRecorder;
}

export interface AcpTaskRunOutcome {
  text: string;
  cutOff: boolean;
  stopReason: string;
  usage?: AcpUsageSummary;
  contextTokens: number | null;
  stepCount: number;
  /** Number of tool calls processed (including calls rejected by beforeToolCall). */
  toolSteps: number;
  /** True when the run reached or exceeded tools.maxSteps or tools.maxToolCalls. */
  stepLimitHit: boolean;
  /** Which budget tripped when stepLimitHit is true. */
  stepLimitKind?: "turn" | "tool_call";
  callId: string | null;
  latencyMs: number;
}

/** A background job route step executed through an ephemeral AcpTaskRunner session. */
export interface AcpBackgroundCandidate extends ImageCapableCandidate {
  kind: "acp";
  provider: string;
  modelName: string;
  target: ResolvedProviderConfig;
  runner: Pick<AcpTaskRunner, "run">;
  recorder: AgentLlmCallRecorder;
  /** Optional working directory override for the ephemeral ACP session. */
  cwd?: string;
}

export function isAcpBackgroundCandidate(candidate: unknown): candidate is AcpBackgroundCandidate {
  return typeof candidate === "object" && candidate !== null && (candidate as { kind?: unknown }).kind === "acp";
}

/** Wraps a ToolDispatcher for an ACP candidate so image tool results are replaced
 *  with the standard omitted-image text when the candidate cannot accept images. */
export function filterDispatcherImagesForAcp(
  dispatcher: ToolDispatcher,
  candidate: ImageCapableCandidate
): ToolDispatcher {
  if (candidate.supportsImageInput !== false && candidate.supportsToolResultImages !== false) {
    return dispatcher;
  }
  return {
    registry: dispatcher.registry,
    dispatch: async (call, ctx) => {
      const outcome = await dispatcher.dispatch(call, ctx);
      if (!outcome.isError && isToolImageResultContent(outcome.result)) {
        const omitted = toolImageOutputFor(outcome.result, false, null);
        return { result: omitted.type === "text" ? omitted.value : outcome.result.message };
      }
      return outcome;
    }
  };
}

export type CandidateSegment<TNative> =
  | { kind: "native"; startIndex: number; candidates: TNative[] }
  | { kind: "acp"; startIndex: number; candidate: AcpBackgroundCandidate };

/** Groups contiguous native candidates and single ACP candidates in route order
 *  so multi-step background jobs can run native segments together and fall back
 *  across native/ACP boundaries. */
export function splitCandidateSegments<TNative>(
  candidates: readonly (TNative | AcpBackgroundCandidate)[]
): CandidateSegment<TNative>[] {
  const segments: CandidateSegment<TNative>[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (isAcpBackgroundCandidate(candidate)) {
      segments.push({ kind: "acp", startIndex: i, candidate });
      continue;
    }
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === "native") {
      prev.candidates.push(candidate);
    } else {
      segments.push({ kind: "native", startIndex: i, candidates: [candidate] });
    }
  }
  return segments;
}

export interface PauseCandidateRef {
  recorder?: { modelRef(): string | null };
}

export function candidatePausedUntil(
  pauses: ModelPauses | undefined,
  candidate: PauseCandidateRef
): { model: string; until: string } | null {
  if (!pauses) return null;
  const ref = candidate.recorder?.modelRef() ?? null;
  if (!ref) return null;
  const untilMs = pauses.blockedUntil(ref);
  return untilMs !== null ? { model: ref, until: new Date(untilMs).toISOString() } : null;
}

export function hasUnpausedCandidateAfter<TNative extends PauseCandidateRef>(
  segments: readonly CandidateSegment<TNative>[],
  afterSegmentIndex: number,
  pauses: ModelPauses | undefined
): boolean {
  for (let j = afterSegmentIndex + 1; j < segments.length; j++) {
    const seg = segments[j]!;
    if (seg.kind === "acp") {
      if (candidatePausedUntil(pauses, seg.candidate) === null) return true;
    } else if (seg.candidates.some((c) => candidatePausedUntil(pauses, c) === null)) {
      return true;
    }
  }
  return false;
}

export interface AcpTaskRunnerDeps {
  clientManager: AcpClientManager;
  mcpServer: MandateMcpServer;
  /** Current Mandate compaction threshold (tokens), used to size Codex app-server
   *  `model_context_window` above the configured threshold. */
  compressionThresholdTokens?: () => number;
  cancelGraceMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  /** Coalescing window (ms) for sequential tool calls within the same wave. */
  waveCoalesceMs?: number;
  /** Injectable clock for deterministic wave-coalescing tests. */
  now?: () => number;
}

/**
 * Runs a self-contained ephemeral ACP task (either a 0-tool one-shot call or a
 * scoped custom-tool loop) and terminates its subprocess when done.
 */
export class AcpTaskRunner {
  constructor(private readonly deps: AcpTaskRunnerDeps) {}

  async run(input: AcpTaskRunInput): Promise<AcpTaskRunOutcome> {
    const signal = input.signal ?? new AbortController().signal;
    if (signal.aborted) throw new WakeCanceledError();

    const { runId, target } = input;
    const acpConfig = target.acp;
    if (!acpConfig || !acpConfig.command.trim()) {
      throw new Error(`ACP provider ${target.providerName} has no command configured`);
    }
    if (!isAllowedAcpModelId(acpConfig.preset, target.model)) {
      throw new Error(`Model "${target.model}" is not allowed on the "${acpConfig.preset}" ACP preset`);
    }

    const backendKey = acpBackendKey(target.providerName, acpConfig);
    let managed: ManagedAcpProcess | null = null;
    let turnBegun = false;
    try {
      managed = await this.deps.clientManager.ensureProcess(runId, backendKey, acpConfig, signal);
      this.deps.clientManager.beginTurn(managed);
      turnBegun = true;
      return await this.runWithProcess(input, managed, signal);
    } finally {
      if (managed && turnBegun) {
        this.deps.clientManager.endTurn(managed);
      }
      // Ephemeral tasks never reuse subprocesses across runs.
      this.deps.clientManager.terminateThread(runId);
    }
  }

  private async runWithProcess(
    input: AcpTaskRunInput,
    managed: ManagedAcpProcess,
    signal: AbortSignal
  ): Promise<AcpTaskRunOutcome> {
    const { runId, target } = input;
    if (signal.aborted) throw new WakeCanceledError();

    const isCodexAppServer = managed.config.preset === "codex";
    const hasTools = Boolean(input.tools && input.tools.definitions.length > 0);
    const toolNames = hasTools ? input.tools!.definitions.map((d) => d.name) : [];
    const cwd = path.resolve(input.cwd ?? process.cwd());

    // Task-owned abort controller so timeout/watchdog termination aborts any
    // in-flight local MCP tool handlers before drainTurn() waits for them.
    const taskAbort = new AbortController();
    const forwardAbort = () => taskAbort.abort(signal.reason);
    if (signal.aborted) taskAbort.abort(signal.reason);
    else signal.addEventListener("abort", forwardAbort, { once: true });

    const registered = hasTools
      ? this.deps.mcpServer.registerSession({
          threadId: runId,
          getDefinitions: () => input.tools!.definitions,
          getDispatcher: () => input.tools!.dispatcher,
          getToolScope: () => input.tools!.toolScope,
          spoolResults: input.tools!.spoolResults,
          inlineResultMaxBytes: mcpInlineMaxBytesForPreset(managed.config.preset)
        })
      : null;

    let sessionId: string | null = null;
    try {
      const addendum = buildAcpTaskRoutingAddendum({ isCodex: isCodexAppServer, toolNames });
      const fullSystemPrompt = `${input.system.trim()}\n${addendum}`;
      const mcpSpec = registered ? selectAcpMcpServerSpec(managed, registered) : null;
      const dynamicTools =
        isCodexAppServer && registered ? this.deps.mcpServer.listSessionTools(registered.token) : [];
      const codexContextWindow = isCodexAppServer
        ? codexContextWindowForThreshold(this.deps.compressionThresholdTokens?.())
        : null;

      const meta = await this.deps.clientManager.createSession(
        managed,
        {
          cwd,
          ...(target.model ? { model: target.model } : {}),
          mcpServers: !isCodexAppServer && mcpSpec ? [mcpSpec] : [],
          systemPromptAppend: fullSystemPrompt,
          ...(isCodexAppServer
            ? {
                ...(codexContextWindow !== null ? { contextWindowTokens: codexContextWindow } : {}),
                dynamicTools,
                invokeTool: registered
                  ? (toolName: string, args: unknown) =>
                      this.deps.mcpServer.invokeSessionTool(registered.token, toolName, args)
                  : async () => ({
                      isError: true,
                      content: [{ type: "text" as const, text: "Tools are disabled for this task." }]
                    })
              }
            : {})
        },
        taskAbort.signal
      );
      sessionId = meta.sessionId;
      if (signal.aborted) throw new WakeCanceledError();

      await this.deps.clientManager.applyModelAndEffort(
        managed,
        meta,
        target.model,
        target.reasoningEffort,
        taskAbort.signal,
        target.serviceTier
      );
      if (signal.aborted) throw new WakeCanceledError();

      const promptText = meta.systemPromptApplied
        ? input.prompt
        : `<system_instructions>\n${fullSystemPrompt.trim()}\n</system_instructions>\n\n${input.prompt}`;

      return await this.executePromptLoop({
        input,
        managed,
        sessionId: meta.sessionId,
        mcpToken: registered?.token ?? null,
        isCodexAppServer,
        hasTools,
        toolNames,
        initialBlocks: [{ type: "text", text: promptText }],
        signal,
        taskAbort
      });
    } finally {
      // Abort any lingering local tool calls (e.g. after watchdog deadline) before draining.
      if (!taskAbort.signal.aborted) taskAbort.abort();
      signal.removeEventListener("abort", forwardAbort);
      if (registered) {
        this.deps.mcpServer.bindTurn(registered.token, null);
        await this.deps.mcpServer.drainTurn(registered.token);
        this.deps.mcpServer.unregisterSession(registered.token);
      }
      if (sessionId) {
        this.deps.clientManager.releaseSession(managed, sessionId);
      }
    }
  }

  private async executePromptLoop(ctx: {
    input: AcpTaskRunInput;
    managed: ManagedAcpProcess;
    sessionId: string;
    mcpToken: string | null;
    isCodexAppServer: boolean;
    hasTools: boolean;
    toolNames: readonly string[];
    initialBlocks: acp.ContentBlock[];
    signal: AbortSignal;
    taskAbort: AbortController;
  }): Promise<AcpTaskRunOutcome> {
    const { input, managed, sessionId, mcpToken, isCodexAppServer, hasTools, toolNames, signal, taskAbort } = ctx;
    const baseCallMetadata: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      acpSessionId: sessionId,
      acpProvider: input.target.providerName
    };

    const idleTimeoutMs = input.idleTimeoutMs ?? this.deps.idleTimeoutMs ?? DEFAULT_TASK_IDLE_TIMEOUT_MS;
    const totalTimeoutMs =
      input.totalTimeoutMs ?? this.deps.totalTimeoutMs ?? DEFAULT_TEXT_MODEL_LLM_TIMEOUT.totalMs;
    const cancelGraceMs = this.deps.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    const budget = new AcpStepBudget({
      maxSteps: input.tools?.maxSteps,
      maxToolCalls: input.tools?.maxToolCalls,
      allowOnStepLimit: input.tools?.allowOnStepLimit,
      beforeToolCall: input.tools?.beforeToolCall,
      waveCoalesceMs: this.deps.waveCoalesceMs ?? DEFAULT_WAVE_COALESCE_MS,
      now: this.deps.now ?? Date.now
    });
    const callSteps = new Map<string, number>();
    let terminalCompleted = false;
    let stuckReason: string | null = null;
    let attemptStartedAt = Date.now();
    let attemptFirstTokenAt: number | null = null;
    let bufferedText = "";
    let contextTokens: number | null = null;
    let attemptResolvedContextTokens: number | null = null;
    let attemptNormalizedUsage: AcpUsageSummary | undefined;
    let attemptMetadata: Record<string, unknown> = baseCallMetadata;
    let rejectedInAttempt: string[] = [];
    let sawProgressSinceLastRejection = false;
    let activeCallId: string | null = null;

    const resolveCatchUsage = (err: unknown) => {
      const usage = attemptNormalizedUsage ?? extractErrorAcpUsage(err);
      const resolvedContextTokens =
        attemptResolvedContextTokens ??
        resolveAcpContextTokens({
          streamedContextTokens: contextTokens,
          usage
        });
      return { usage, resolvedContextTokens };
    };

    const finishAndReturn = (opts: {
      finishReason: string;
      stopReason: string;
      cutOff: boolean;
      stepLimitKind?: StepLimitKind;
      metadata: Record<string, unknown>;
      usage: AcpUsageSummary | undefined;
      resolvedContextTokens: number | null;
    }): AcpTaskRunOutcome => {
      const latencyMs = Date.now() - attemptStartedAt;
      const finishedCallId = activeCallId;
      if (finishedCallId !== null) {
        input.recorder.finishCall(finishedCallId, {
          status: "succeeded",
          result: { finishReason: opts.finishReason },
          metadata: {
            ...opts.metadata,
            ...(opts.stepLimitKind === "tool_call" ? { acpStepLimitKind: "tool_call" } : {}),
            ...acpContextMetadata(opts.resolvedContextTokens, opts.usage)
          },
          usage: formatRecordedAcpUsage(opts.usage, opts.resolvedContextTokens),
          ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
          latencyMs
        });
        activeCallId = null;
      }
      return {
        text: bufferedText,
        cutOff: opts.cutOff,
        stopReason: opts.stopReason,
        usage: opts.usage,
        contextTokens: opts.resolvedContextTokens,
        stepCount: Math.max(1, budget.turnSteps),
        toolSteps: budget.toolSteps,
        stepLimitHit: opts.stepLimitKind !== undefined,
        ...(opts.stepLimitKind !== undefined ? { stepLimitKind: opts.stepLimitKind } : {}),
        callId: finishedCallId,
        latencyMs
      };
    };

    const watchdog = createAcpPromptWatchdog({
      clientManager: this.deps.clientManager,
      managed,
      sessionId,
      signal,
      cancelGraceMs,
      idleTimeoutMs,
      idleTimeoutMessage: `ACP task (${input.purpose}) timed out after ${idleTimeoutMs}ms without activity`,
      canArmIdle: () => budget.activeCalls === 0,
      totalTimeoutMs,
      totalTimeoutMessage: `ACP task (${input.purpose}) exceeded total timeout of ${totalTimeoutMs}ms`,
      onStall: () => {
        if (!taskAbort.signal.aborted) taskAbort.abort();
      }
    });

    if (mcpToken && input.tools) {
      const toolsCfg = input.tools;
      this.deps.mcpServer.bindTurn(mcpToken, {
        wakeId: input.runId,
        signal: taskAbort.signal,
        ...(toolsCfg.repeatFailures ? { repeatFailures: toolsCfg.repeatFailures } : {}),
        ...(toolsCfg.repeatFailures
          ? {
              onRepeatStop: (reason) => {
                if (stuckReason === null) stuckReason = reason;
                watchdog.armCancelGrace(() => new Error(reason));
              }
            }
          : {}),
        ...(budget.hasReviewGate
          ? {
              toolReview: {
                reviewStep: async (_tid, _wid, calls) => {
                  const { held, cancelLimit } = budget.reviewCalls(calls);
                  if (cancelLimit) {
                    watchdog.armCancelGrace(() => new AcpStepLimitError(cancelLimit.limit, cancelLimit.kind));
                  }
                  return held;
                }
              }
            }
          : {}),
        onToolStart: () => {
          budget.onToolStart();
          sawProgressSinceLastRejection = true;
          watchdog.clearIdleTimer();
        },
        onToolEnd: () => {
          if (budget.onToolEnd()) {
            watchdog.resetIdleTimer();
          }
        },
        onToolBeforeDispatch: (call) => {
          callSteps.set(call.toolCallId, Math.max(1, budget.turnSteps));
          budget.recordUncheckedCall();
        },
        onToolExecuted: (event) => {
          const step = callSteps.get(event.call.toolCallId) ?? Math.max(1, budget.turnSteps);
          callSteps.delete(event.call.toolCallId);
          toolsCfg.onToolExecuted?.({ ...event, step });
          if (!terminalCompleted && toolsCfg.isComplete?.()) {
            terminalCompleted = true;
            watchdog.armCancelGrace(() => new AcpTerminalToolDoneError());
          }
        }
      });
    }

    const unsubscribe = this.deps.clientManager.subscribeSession(managed, sessionId, (update) => {
      watchdog.resetIdleTimer();
      if (update.sessionUpdate === "agent_message_chunk") {
        const content = update.content;
        if (content.type === "text" && content.text) {
          budget.onModelActivity();
          if (attemptFirstTokenAt === null) attemptFirstTokenAt = Date.now();
          bufferedText += content.text;
          sawProgressSinceLastRejection = true;
        }
      } else if (update.sessionUpdate === "agent_thought_chunk") {
        budget.onModelActivity();
        if (attemptFirstTokenAt === null) attemptFirstTokenAt = Date.now();
      } else if (update.sessionUpdate === "usage_update") {
        budget.onModelActivity();
        const used = typeof update.used === "number" && Number.isFinite(update.used) ? update.used : null;
        if (used !== null && used > 0) {
          contextTokens = used;
          input.onUsage?.(used);
        }
      }
    });

    const unsubscribePermission = this.deps.clientManager.subscribePermissionRejection(
      managed,
      sessionId,
      (toolLabel) => {
        rejectedInAttempt.push(toolLabel);
        sawProgressSinceLastRejection = false;
      }
    );

    const onAbort = () => watchdog.armCancelGrace(() => new WakeCanceledError());
    signal.addEventListener("abort", onAbort, { once: true });

    let currentBlocks = ctx.initialBlocks;
    let recoveryAttempts = 0;

    try {
      watchdog.armTotalTimer();

      for (;;) {
        attemptStartedAt = Date.now();
        attemptFirstTokenAt = null;
        budget.resetAttemptWave();
        bufferedText = "";
        contextTokens = null;
        attemptResolvedContextTokens = null;
        attemptNormalizedUsage = undefined;
        rejectedInAttempt = [];
        sawProgressSinceLastRejection = false;
        attemptMetadata = {
          ...baseCallMetadata,
          ...(recoveryAttempts > 0 ? { acpBuiltinRejectionRecovery: recoveryAttempts } : {})
        };
        activeCallId = input.recorder.startCall({
          purpose: input.purpose,
          scopeType: input.scopeType,
          scopeId: input.scopeId,
          metadata: attemptMetadata
        });

        watchdog.resetIdleTimer();
        const checkAgyOutcome = watchAgyPromptOutcome(managed.config, sessionId);
        const promptPromise = this.deps.clientManager.prompt(managed, sessionId, currentBlocks);
        promptPromise.catch(() => {});
        const promptResult = await Promise.race([promptPromise, watchdog.stallPromise]);
        if (mcpToken) {
          await Promise.race([this.deps.mcpServer.drainTurn(mcpToken), watchdog.stallPromise]);
        }

        attemptNormalizedUsage = promptResult.usage ? normalizeAcpUsage(promptResult.usage) : undefined;
        const resolvedContextTokens = resolveAcpContextTokens({
          streamedContextTokens: contextTokens,
          promptContextTokens: promptResult.contextTokens,
          usage: attemptNormalizedUsage
        });
        attemptResolvedContextTokens = resolvedContextTokens;
        if (resolvedContextTokens !== null && contextTokens === null) {
          input.onUsage?.(resolvedContextTokens);
        }

        if (signal.aborted) {
          throw new WakeCanceledError();
        }
        if (terminalCompleted) {
          return finishAndReturn({
            finishReason: "end_turn",
            stopReason: "end_turn",
            cutOff: false,
            metadata: attemptMetadata,
            usage: attemptNormalizedUsage,
            resolvedContextTokens
          });
        }
        const cutOff = promptResult.stopReason === "max_tokens";
        if (cutOff && input.failOnCutOff) {
          const cutErr = Object.assign(new Error(OUTPUT_LIMIT_FAILURE), {
            acpStopReason: promptResult.stopReason
          });
          carryFirstOutput(cutErr, attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null);
          throw cutErr;
        }
        if (promptResult.stopReason === "refusal") {
          const agyRefusalError = checkAgyOutcome({
            stopReason: promptResult.stopReason,
            bufferedText
          });
          if (agyRefusalError) {
            throw agyRefusalError;
          }
          throw Object.assign(new Error(`ACP task (${input.purpose}) stopped with ${promptResult.stopReason}`), {
            acpStopReason: promptResult.stopReason
          });
        }
        const stopReasonError = createAcpErrorStopReasonError(promptResult, `ACP task (${input.purpose})`);
        if (stopReasonError) {
          throw stopReasonError;
        }
        if (budget.stepLimitExceeded) {
          return finishAndReturn({
            finishReason: "step_limit",
            stopReason: promptResult.stopReason,
            cutOff: false,
            stepLimitKind: budget.resolveLimitKind(false) ?? "turn",
            metadata: attemptMetadata,
            usage: attemptNormalizedUsage,
            resolvedContextTokens
          });
        }
        if (promptResult.stopReason === "cancelled") {
          throw new WakeCanceledError();
        }
        if (promptResult.stopReason !== "end_turn" && !cutOff) {
          throw Object.assign(new Error(`ACP task (${input.purpose}) stopped with ${promptResult.stopReason}`), {
            acpStopReason: promptResult.stopReason
          });
        }
        if (stuckReason !== null) {
          throw new Error(stuckReason);
        }
        const agyOutcomeError = checkAgyOutcome({
          stopReason: promptResult.stopReason,
          bufferedText
        });
        if (agyOutcomeError) {
          throw agyOutcomeError;
        }

        if (
          !budget.hardToolCallExhausted &&
          promptResult.stopReason === "end_turn" &&
          rejectedInAttempt.length > 0 &&
          !sawProgressSinceLastRejection &&
          recoveryAttempts < MAX_BUILTIN_REJECTION_RECOVERIES
        ) {
          const blockedTools = [...new Set(rejectedInAttempt)].join(", ");
          input.recorder.finishCall(activeCallId, {
            status: "succeeded",
            result: { finishReason: promptResult.stopReason },
            metadata: {
              ...attemptMetadata,
              acpBuiltinRejectionBlockedTools: blockedTools,
              ...acpContextMetadata(resolvedContextTokens, attemptNormalizedUsage)
            },
            usage: formatRecordedAcpUsage(attemptNormalizedUsage, resolvedContextTokens),
            ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
            latencyMs: Date.now() - attemptStartedAt
          });
          activeCallId = null;
          recoveryAttempts++;
          const prefix = isCodexAppServer ? CODEX_DYNAMIC_TOOL_PREFIX : MANDATE_MCP_TOOL_PREFIX;
          const listed = toolNames.map((n) => `\`${prefix}${n}\``).join(", ");
          currentBlocks = [
            {
              type: "text",
              text: hasTools
                ? `[Mandate runtime notice] Built-in CLI tool (${blockedTools}) is blocked. Continue using ONLY Mandate's provided tools (${listed}) and complete the task.`
                : `[Mandate runtime notice] Built-in CLI tool (${blockedTools}) is blocked and all tools are disabled for this task. Reply directly with text only.`
            }
          ];
          continue;
        }

        return finishAndReturn({
          finishReason: cutOff ? "length" : promptResult.stopReason,
          stopReason: promptResult.stopReason,
          cutOff,
          stepLimitKind: budget.resolveLimitKind(true),
          metadata: attemptMetadata,
          usage: attemptNormalizedUsage,
          resolvedContextTokens
        });
      }
    } catch (err) {
      if (terminalCompleted && !signal.aborted) {
        const { usage, resolvedContextTokens } = resolveCatchUsage(err);
        return finishAndReturn({
          finishReason: "end_turn",
          stopReason: "end_turn",
          cutOff: false,
          metadata: attemptMetadata,
          usage,
          resolvedContextTokens
        });
      }
      const hasExplicitStopReason =
        typeof err === "object" &&
        err !== null &&
        typeof (err as { acpStopReason?: unknown }).acpStopReason === "string";
      const isAcpInlineOutcomeError =
        typeof err === "object" &&
        err !== null &&
        (err as { acpInlineError?: unknown }).acpInlineError === true;
      if (
        !signal.aborted &&
        !(err instanceof WakeCanceledError) &&
        !hasExplicitStopReason &&
        !isAcpInlineOutcomeError &&
        (err instanceof AcpStepLimitError || (budget.cancelRequested && stuckReason === null))
      ) {
        const { usage, resolvedContextTokens } = resolveCatchUsage(err);
        return finishAndReturn({
          finishReason: "step_limit",
          stopReason: "step_limit",
          cutOff: false,
          stepLimitKind: budget.resolveLimitKind(false) ?? "turn",
          metadata: attemptMetadata,
          usage,
          resolvedContextTokens
        });
      }
      const canceled = err instanceof WakeCanceledError || signal.aborted;
      const normalizedErr = canceled ? new WakeCanceledError() : normalizeAcpError(err);
      if (activeCallId !== null) {
        const { usage, resolvedContextTokens } = resolveCatchUsage(err);
        input.recorder.finishCall(activeCallId, {
          status: "failed",
          error: normalizedErr,
          metadata: {
            ...attemptMetadata,
            ...acpContextMetadata(resolvedContextTokens, usage)
          },
          usage: formatRecordedAcpUsage(usage, resolvedContextTokens),
          ttftMs: attemptFirstTokenAt !== null ? attemptFirstTokenAt - attemptStartedAt : null,
          latencyMs: Date.now() - attemptStartedAt
        });
        activeCallId = null;
      }
      throw normalizedErr;
    } finally {
      watchdog.dispose();
      signal.removeEventListener("abort", onAbort);
      unsubscribe();
      unsubscribePermission();
    }
  }
}
