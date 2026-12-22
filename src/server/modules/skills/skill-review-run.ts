import type { ModelPauses } from "../llm/model-pauses.js";
import { isNonFallbackLlmError } from "../llm/retry-policy.js";
import { llmAttemptMetadata, runLlmCandidates, type FallbackOrigin } from "../llm/run-candidates.js";
import { ACP_STREAM_IDLE_TIMEOUT_MS } from "../llm/timeouts.js";
import * as os from "node:os";
import type { JSONValue, TimeoutConfiguration, ToolSet } from "ai";
import {
  candidatePausedUntil,
  filterDispatcherImagesForAcp,
  hasUnpausedCandidateAfter,
  splitCandidateSegments,
  type AcpBackgroundCandidate,
  type CandidateSegment
} from "../acp/acp-task-runner.js";
import { collectStream } from "../agent/stream-collector.js";
import { OUTPUT_LIMIT_FAILURE, throwIfCutOff } from "../llm/output-limit-failure.js";
import { carryFirstOutput, firstOutputOf } from "../llm/first-output.js";
import { ToolDispatcher, ToolRegistry, type ToolContext, type ToolDefinition } from "../agent/tool-registry.js";
import { isToolImageResultContent } from "../agent/wake-message-adapter.js";
import { toolImageTurn } from "../agent/loop-images.js";
import {
  cachedSystemMessage,
  fallbackScopeForRecordedCall,
  recordedStepTurn,
  renderRecordedMessages,
  runRecordedLlmStep,
  type CollectedStream,
  type RecordedLlmCandidate,
  type RecordedStepResult,
  type RecordedTurn
} from "../agent/recorded-llm-step.js";
import type { ToolImageResultContent } from "../../../shared/agent-message-types.js";
import { errorText } from "../../../shared/error-text.js";

/** A review's one limit: its steps, which bound a review that
 *  keeps reading without finishing (each step resends the growing record)
 *  and the queue it holds. A run that reaches it ends failed with nothing
 *  saved. No output cap (a whole skill's rewrite is one tool call) and no
 *  clock of its own: a step's model call has its own timeouts. */
export const REVIEW_LIMITS = { steps: 50 } as const;

/** Multi-step ACP review/tidy sessions execute their whole loop inside one prompt;
 *  allow a generous wall-clock ceiling while relying on idle timeouts for stalls. */
const DEFAULT_ACP_REVIEW_TOTAL_TIMEOUT_MS = 30 * 60_000;

export const REVIEW_FAILURES = {
  steps: (n: number) => `The review used its ${n} steps without finishing.`,
  toolCalls: (n: number) => `The review used its ${n} tool calls without finishing.`,
  filtered: "The provider filtered the review's reply."
} as const;

export type ReviewCandidate = RecordedLlmCandidate | AcpBackgroundCandidate;

export interface ReviewRunInput {
  runId: string;
  /** The reviewed conversation: what the calls are recorded against. */
  threadId: string;
  /** How its calls are recorded; by default a review's, against the thread. */
  record?: { purpose: string; scopeType: string; scopeId: string };
  candidates: readonly ReviewCandidate[];
  /** The models paused now (model-pauses.ts); absent, none is skipped. */
  modelPauses?: ModelPauses;
  system: string;
  opening: string;
  tools: readonly ToolDefinition[];
  /** The run's own state; its finish tool sets `finished`. */
  state: { finished: { reason: string } | null };
  limits?: { steps?: number };
  /** A step's SDK timeouts and how long its stream may go quiet; a test passes short ones. */
  llmTimeout?: TimeoutConfiguration<ToolSet>;
  streamIdleTimeoutMs?: number;
}

export type ReviewRunEnd = { ok: true; reason: string | null } | { ok: false; error: string };

/** Errors that end the run rather than send the step to the next model or
 *  a retry: a reply cut at the provider's own output limit (a part of a
 *  change is no change), one the provider filtered. Marked, not replaced, so the call's record keeps
 *  what the error carries of the reply (its first output, facts, usage). */
const ENDS_REVIEW = new WeakSet<object>();
function endsReview(error: Error, message?: string): Error {
  if (message !== undefined) {
    try {
      error.message = message;
    } catch {
      /* the message is the lesser part */
    }
  }
  ENDS_REVIEW.add(error);
  return error;
}

function isEndsReviewError(error: unknown): boolean {
  return typeof error === "object" && error !== null && ENDS_REVIEW.has(error);
}

function isMutatingReviewTool(toolName: string, args: unknown): boolean {
  if (toolName === "finish") return true;
  if (toolName !== "skill") return false;
  const action = args && typeof args === "object" ? (args as { action?: unknown }).action : undefined;
  return action !== "read";
}

/**
 * One review: the opening, then steps until the model calls `finish` or
 * stops calling tools. Its tools change nothing until the run ends: the
 * caller writes the staged change when this returns ok. Every step is
 * recorded as a `skill_review` call; the models are tried in order as the
 * dream's are.
 */
export async function runReview(input: ReviewRunInput): Promise<ReviewRunEnd> {
  const limits = { ...REVIEW_LIMITS, ...input.limits };
  const record = input.record ?? { purpose: "skill_review", scopeType: "agent_thread", scopeId: input.threadId };
  const segments = splitCandidateSegments<RecordedLlmCandidate>(input.candidates);
  if (segments.length === 0) return { ok: false, error: "No review model configured." };

  const pauses = input.modelPauses;
  const skipped: Array<{ model: string; until: string }> = [];
  const fallbackOrigin: { current: FallbackOrigin | null } = { current: null };

  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const segment = segments[segIdx]!;
    const hasLaterSegment = segIdx < segments.length - 1;
    const hasLaterUnpaused = hasUnpausedCandidateAfter(segments, segIdx, pauses);

    if (segment.kind === "native") {
      const pausedList = segment.candidates.map((c) => candidatePausedUntil(pauses, c));
      if (hasLaterUnpaused && pausedList.every((p) => p !== null)) {
        for (const p of pausedList) if (p) skipped.push(p);
        continue;
      }
      const outcome = await runNativeReviewSegment({
        input,
        limits,
        record,
        segment,
        hasLaterSegment,
        hasLaterUnpaused,
        priorSkipped: skipped,
        fallbackOrigin
      });
      if (outcome !== "fallback") return outcome;
      continue;
    }

    const paused = candidatePausedUntil(pauses, segment.candidate);
    if (paused && hasLaterUnpaused) {
      skipped.push(paused);
      continue;
    }
    const outcome = await runAcpReviewSegment({
      input,
      limits,
      record,
      segment,
      hasLaterSegment,
      hasLaterUnpaused,
      priorSkipped: skipped,
      fallbackOrigin
    });
    if (outcome !== "fallback") return outcome;
  }

  return { ok: false, error: "No review model succeeded." };
}

async function runNativeReviewSegment(ctx: {
  input: ReviewRunInput;
  limits: { steps: number };
  record: { purpose: string; scopeType: string; scopeId: string };
  segment: Extract<CandidateSegment<RecordedLlmCandidate>, { kind: "native" }>;
  hasLaterSegment: boolean;
  hasLaterUnpaused: boolean;
  priorSkipped: ReadonlyArray<{ model: string; until: string }>;
  fallbackOrigin: { current: FallbackOrigin | null };
}): Promise<ReviewRunEnd | "fallback"> {
  const { input, limits, record, segment } = ctx;
  const registry = new ToolRegistry();
  for (const tool of input.tools) registry.register(tool);
  const system = cachedSystemMessage(input.system);
  const history: RecordedTurn[] = [{ message: { role: "user", content: input.opening } }];
  const messagesFor = (candidate: RecordedLlmCandidate) => renderRecordedMessages(history, candidate);
  let mutated = false;

  for (let step = 1; step <= limits.steps; step += 1) {
    let collected: RecordedStepResult;
    const canFallbackSegment = ctx.hasLaterSegment && !mutated && input.state.finished === null;
    try {
      collected = await runRecordedLlmStep({
        candidates: segment.candidates,
        modelPauses: input.modelPauses,
        ...(canFallbackSegment ? { hasExternalFallback: true } : {}),
        ...(canFallbackSegment && ctx.hasLaterUnpaused ? { hasExternalUnpaused: true } : {}),
        ...(segment.startIndex > 0 ? { candidateIndexOffset: segment.startIndex } : {}),
        ...(ctx.priorSkipped.length > 0 ? { priorSkipped: ctx.priorSkipped } : {}),
        fallbackOrigin: ctx.fallbackOrigin,
        record,
        metadata: { runId: input.runId, step, maxSteps: limits.steps },
        system,
        messagesFor,
        cacheKey: input.runId,
        tools: registry.tools,
        llmTimeout: input.llmTimeout,
        streamIdleTimeoutMs: input.streamIdleTimeoutMs,
        onFailure: (failure) => {
          if (isEndsReviewError(failure.error)) throw failure.error;
        },
        collect: collectReviewStream
      });
    } catch (error) {
      if (canFallbackSegment && !isEndsReviewError(error) && !isNonFallbackLlmError(error)) {
        return "fallback";
      }
      return { ok: false, error: errorText(error) };
    }
    history.push(recordedStepTurn(collected));
    if (collected.toolCalls.length === 0) {
      // A step its model says does not end the turn (a Codex commentary)
      // goes on to the next, as an agent's turn does.
      if (collected.endTurn === false) continue;
      return { ok: true, reason: input.state.finished?.reason ?? (collected.text.trim() || null) };
    }
    for (const call of collected.toolCalls) {
      if (isMutatingReviewTool(call.toolName, call.args)) mutated = true;
      const output = await callTool(input.tools, call, { threadId: input.runId, wakeId: input.runId, scope: { kind: "manager", managerDir: os.homedir(), projectWorkingDirs: [] } });
      // An image read: each model gets the picture as it can take it.
      if ("image" in output) history.push(await toolImageTurn(call, output.image));
      else history.push({ message: { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output }] } });
    }
    if (input.state.finished) return { ok: true, reason: input.state.finished.reason };
  }
  return { ok: false, error: REVIEW_FAILURES.steps(limits.steps) };
}

async function runAcpReviewSegment(ctx: {
  input: ReviewRunInput;
  limits: { steps: number };
  record: { purpose: string; scopeType: string; scopeId: string };
  segment: Extract<CandidateSegment<RecordedLlmCandidate>, { kind: "acp" }>;
  hasLaterSegment: boolean;
  hasLaterUnpaused: boolean;
  priorSkipped: ReadonlyArray<{ model: string; until: string }>;
  fallbackOrigin: { current: FallbackOrigin | null };
}): Promise<ReviewRunEnd | "fallback"> {
  const { input, limits, record, segment } = ctx;
  let mutated = false;
  const hasMutated = () => mutated || input.state.finished !== null;

  const registry = new ToolRegistry();
  for (const tool of input.tools) {
    registry.register({
      ...tool,
      handler: async (args, toolCtx) => {
        if (isMutatingReviewTool(tool.name, args)) mutated = true;
        return tool.handler(args, toolCtx);
      }
    });
  }
  const dispatcher = new ToolDispatcher(registry);
  const toolScope = { kind: "manager" as const, managerDir: os.homedir(), projectWorkingDirs: [] as string[] };
  const pauses = input.modelPauses;
  const totalTimeoutMs =
    typeof input.llmTimeout === "number"
      ? input.llmTimeout
      : input.llmTimeout?.totalMs ?? DEFAULT_ACP_REVIEW_TOTAL_TIMEOUT_MS;

  try {
    const outcome = await runLlmCandidates({
      candidates: [segment.candidate],
      ...(ctx.hasLaterSegment ? { hasExternalFallback: true } : {}),
      ...(pauses
        ? {
            pauses: {
              record: pauses,
              modelOf: (candidate: AcpBackgroundCandidate) => candidate.recorder.modelRef(),
              ...(ctx.hasLaterUnpaused ? { hasExternalUnpaused: true } : {}),
              fallbackScope: fallbackScopeForRecordedCall(record),
              fallbackOrigin: ctx.fallbackOrigin
            }
          }
        : {}),
      onFailure: (failure) => {
        if (isEndsReviewError(failure.error)) throw failure.error;
        if (hasMutated()) return "throw";
        return undefined;
      },
      attempt: async (candidate, at) => {
        const routeAt = {
          ...at,
          candidateIndex: segment.startIndex + at.candidateIndex,
          ...(ctx.priorSkipped.length > 0 ? { skipped: [...ctx.priorSkipped] } : {})
        };
        try {
          return await candidate.runner.run({
            runId: `${input.runId}_acp_${segment.startIndex}_${at.attempt}`,
            target: candidate.target,
            cwd: candidate.cwd ?? toolScope.managerDir,
            system: input.system,
            prompt: input.opening,
            purpose: record.purpose,
            scopeType: record.scopeType,
            scopeId: record.scopeId,
            metadata: {
              runId: input.runId,
              maxSteps: limits.steps,
              ...llmAttemptMetadata(routeAt, {
                provider: candidate.provider,
                model: candidate.modelName
              })
            },
            idleTimeoutMs: input.streamIdleTimeoutMs ?? ACP_STREAM_IDLE_TIMEOUT_MS,
            totalTimeoutMs,
            failOnCutOff: true,
            recorder: candidate.recorder,
            tools: {
              definitions: registry.definitions,
              dispatcher: filterDispatcherImagesForAcp(dispatcher, candidate),
              toolScope,
              spoolResults: false,
              maxSteps: limits.steps,
              allowOnStepLimit: (call) => call.toolName === "finish",
              beforeToolCall: () => (input.state.finished ? "The review has already finished." : null),
              isComplete: () => input.state.finished !== null
            }
          });
        } catch (error) {
          const stopReason =
            typeof error === "object" && error !== null ? (error as { acpStopReason?: unknown }).acpStopReason : undefined;
          if (stopReason === "refusal") {
            throw endsReview(error instanceof Error ? error : new Error(errorText(error)), REVIEW_FAILURES.filtered);
          }
          if (stopReason === "max_tokens" || (error instanceof Error && error.message === OUTPUT_LIMIT_FAILURE)) {
            throw endsReview(error instanceof Error ? error : new Error(OUTPUT_LIMIT_FAILURE));
          }
          throw error;
        }
      }
    });

    if (input.state.finished) return { ok: true, reason: input.state.finished.reason };
    if (outcome.stepLimitHit) {
      return {
        ok: false,
        error:
          outcome.stepLimitKind === "tool_call"
            ? REVIEW_FAILURES.toolCalls(outcome.toolSteps)
            : REVIEW_FAILURES.steps(limits.steps)
      };
    }
    return { ok: true, reason: outcome.text.trim() || null };
  } catch (error) {
    if (input.state.finished) return { ok: true, reason: input.state.finished.reason };
    if (ctx.hasLaterSegment && !hasMutated() && !isEndsReviewError(error) && !isNonFallbackLlmError(error)) {
      return "fallback";
    }
    return { ok: false, error: errorText(error) };
  }
}

/**
 * One tool call, its result handed back whole: a review's results are its
 * own pages (a transcript page, a skill of up to 40,000 characters, a
 * file read within what the model is given inline), sized for the model,
 * so none is spooled to a file. Its tools read the database or a file, and
 * memory_search's embedder has its own timeout.
 */
type CalledTool =
  | { type: "text"; value: string }
  | { type: "error-text"; value: string }
  | { type: "json"; value: JSONValue }
  /** An image a read returned: each model gets it as it can take it. */
  | { image: ToolImageResultContent };

async function callTool(tools: readonly ToolDefinition[], call: { toolCallId: string; toolName: string; args: unknown }, ctx: ToolContext): Promise<CalledTool> {
  const tool = tools.find((t) => t.name === call.toolName);
  if (!tool) return { type: "error-text" as const, value: `unknown tool: ${call.toolName}` };
  const parsed = tool.parameters.safeParse(call.args);
  if (!parsed.success) {
    return { type: "error-text" as const, value: `parameter validation failed: ${parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ")}` };
  }
  try {
    const result: unknown = await tool.handler(parsed.data, ctx);
    if (isToolImageResultContent(result)) return { image: result };
    return typeof result === "string"
      ? { type: "text" as const, value: result }
      : { type: "json" as const, value: JSON.parse(JSON.stringify(result ?? null)) as JSONValue };
  } catch (error) {
    return { type: "error-text" as const, value: errorText(error) };
  }
}

/** Collects a review step's stream, ending the review (no retry or fallback) on
 *  provider content filtering or output-limit truncation. */
async function collectReviewStream(
  fullStream: Parameters<typeof collectStream>[0]
): Promise<CollectedStream> {
  // A reply the provider withheld is no answer: the run ends, nothing
  // saved. Seen on its way through, so it counts even when the collector
  // fails first on a reply with no output and no usage (a retryable error).
  let filtered = false;
  const watched = (async function* () {
    for await (const part of fullStream) {
      const reason = (part as { type?: string; finishReason?: unknown }).finishReason;
      if (reason === "content-filter") filtered = true;
      yield part;
    }
  })();
  let collected: CollectedStream;
  try {
    collected = await collectStream(watched);
  } catch (error) {
    if (filtered && error instanceof Error) throw endsReview(error, REVIEW_FAILURES.filtered);
    throw error;
  }
  if (filtered || collected.finishReason === "content-filter") {
    // A whole reply withheld: its error carries what the reply showed, as the collector's do.
    const error = Object.assign(new Error(REVIEW_FAILURES.filtered), { facts: collected.facts, usageSoFar: collected.usage });
    carryFirstOutput(error, firstOutputOf(collected));
    throw endsReview(error);
  }
  try {
    throwIfCutOff(collected);
  } catch (cut) {
    throw endsReview(cut as Error);
  }
  return collected;
}
