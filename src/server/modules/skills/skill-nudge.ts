import { streamText, type ModelMessage, type TimeoutConfiguration, type ToolSet } from "ai";
import { AGENT_WAKE_STEP_LLM_TIMEOUT, LLM_STREAM_IDLE_TIMEOUT_MS } from "../llm/timeouts.js";
import { withoutAnthropicCacheMarks } from "../llm/anthropic-cache.js";
import { idleGuardedStreamOptions } from "../llm/stream-timeout.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import { llmAttemptMetadata, runLlmCandidates, type LlmAttempt } from "../llm/run-candidates.js";
import type { AgentLlmCallRecorder } from "../activity/llm-call-recorder.js";
import type { ToolCall } from "../agent/agent-store.js";
import { collectStream } from "../agent/stream-collector.js";
import { candidateCallOptions, wakeCandidateRef, type WakeLlmCandidate } from "../agent/wake-llm-attempts.js";
import { sealKeyOf } from "../agent/cache-seal/cache-sealer.js";
import type { StepPrompt, WakeExecutedBy } from "../agent/wake-loop.js";
import { SKILL_TOOL_NAME } from "./skill-shared.js";

/** What the agent reads after a finished piece of work. */
export const SKILL_NUDGE_NOTE = "[runtime_context]\nThe work above is finished. Call `skill` (`action: \"review\"`) only if: (1) this kind of recurring work has no skill yet, (2) the user corrected the method or changed the rules, or (3) a step in an existing skill failed or was clearly slower than a better workaround found here. Do not request a review for routine runs that succeeded as expected or for minor edge-case checks. Otherwise do nothing: no reply is needed.";

/** A turn of this many tool calls finished a piece of work of its own. */
export const SKILL_NUDGE_MIN_TOOL_CALLS = 10;

/** Recorded as this purpose; Activity counts it with the skill reviews. */
export const SKILL_NUDGE_PURPOSE = "skill_review_nudge";

const LEGACY_SKILL_WRITERS = new Set(["request_skill_review", "manage_skill"]);

/** Whether a tool call changed a learned skill or requested a skill review
 *  (as opposed to merely reading a skill or its references). */
export function isSkillWriteOrReviewCall(call: { toolName: string; args?: unknown }): boolean {
  if (LEGACY_SKILL_WRITERS.has(call.toolName)) return true;
  if (call.toolName !== SKILL_TOOL_NAME) return false;
  const action = call.args && typeof call.args === "object" ? (call.args as { action?: unknown }).action : undefined;
  return typeof action === "string" && action !== "read";
}

/** Whether a nudge tool call is a `skill({ action: "review" })` request. */
export function isSkillReviewCall(call: { toolName: string; args?: unknown }): boolean {
  if (call.toolName !== SKILL_TOOL_NAME) return false;
  const action = call.args && typeof call.args === "object" ? (call.args as { action?: unknown }).action : undefined;
  return action === "review";
}

/** What is known of a turn as it ended. */
export interface EndedTurn {
  status: "finished" | "error" | "canceled" | "stuck" | "cut_off";
  scope: string | null;
  /** A duty thread's round: its checks are its schedule's. */
  duty: boolean;
  /** Its tool calls, by name. */
  toolNames: readonly string[];
  /** Whether this turn already changed a learned skill or requested a review. */
  skillChanged?: boolean;
  /** A worker reported its work done to this turn. */
  workDone: boolean;
  /** True when the wake ended without making a model call. */
  notCalled?: boolean;
  /** Which backend/model executed the wake's last completed step. */
  executedBy?: WakeExecutedBy;
}

/**
 * Whether a turn finished a piece of work the agent may want kept as a
 * skill: a personal agent's turn (the only scope permitted to call
 * `skill({ action: "review" })`) that a worker's done report reached or that
 * made SKILL_NUDGE_MIN_TOOL_CALLS tool calls, and that neither asked for a
 * review nor changed a skill itself.
 */
export function finishedWork(turn: EndedTurn): boolean {
  if (turn.status !== "finished") return false;
  if (turn.notCalled) return false;
  if (turn.executedBy?.kind === "acp") return false;
  if (turn.scope !== "personal") return false;
  if (turn.duty) return false;
  if (turn.skillChanged) return false;
  if (turn.toolNames.some((name) => LEGACY_SKILL_WRITERS.has(name))) return false;
  return turn.workDone || turn.toolNames.length >= SKILL_NUDGE_MIN_TOOL_CALLS;
}

export interface SkillNudgeDeps {
  endedTurn(threadId: string, wakeId: string, status: "finished" | "error" | "canceled" | "stuck"): EndedTurn | null;
  /** The thread's next step's prompt (its cache is the turn's), marked as
   *  a step marks it. */
  stepPromptFor(threadId: string): Promise<Pick<StepPrompt, "system" | "tools" | "candidates" | "messagesFor">>;
  send(input: { threadId: string; candidate: WakeLlmCandidate; at: LlmAttempt; system: StepPrompt["system"]; tools: ToolSet; messages: ModelMessage[] }): Promise<{ toolCalls: ToolCall[] }>;
  /** Carries out a review request as the thread's own tool call. */
  requestReview(threadId: string, wakeId: string, call: ToolCall): Promise<void>;
  /** Shared pause table: paused leaders are skipped up front so the nudge rides
   *  the fallback candidate's warm prompt cache, and any nudge failure is fed back. */
  modelPauses?: ModelPauses;
}

/**
 * After a finished piece of work, one call on the thread's own prompt, as its
 * next step would send it, with SKILL_NUDGE_NOTE after it: the agent may ask
 * for a skill review. Only that request is carried out; the rest of the reply
 * is dropped, and nothing is written to the conversation. It goes the moment
 * the turn ends, before anyone knows whether the thread goes quiet, so it
 * leaves the thread's cache seal and idle clock alone and writes nothing the
 * seal writes: it reads what the turn's last step wrote, marked as that step
 * marked it, and nothing from the turn's last reply on is marked (the seal
 * marks the reply for an hour; a five-minute entry there would only be
 * refreshed for five minutes by it).
 */
export function createSkillNudge(deps: SkillNudgeDeps): {
  afterTurn(
    threadId: string,
    info: {
      wakeId: string;
      status: "finished" | "error" | "canceled" | "stuck";
      notCalled?: boolean;
      executedBy?: WakeExecutedBy;
    }
  ): Promise<void>;
} {
  return {
    async afterTurn(threadId, info) {
      // Skip before building a step prompt when no model ran or the turn ran on
      // ACP (no warm native prompt cache exists to piggyback on).
      if (info.notCalled || info.executedBy?.kind === "acp") return;
      const ended = deps.endedTurn(threadId, info.wakeId, info.status);
      if (!ended || !finishedWork(ended)) return;
      const executed = ended.executedBy ?? info.executedBy;
      if (executed?.kind === "acp") return;
      const prompt = await deps.stepPromptFor(threadId);
      const candidates =
        executed?.kind === "native"
          ? prompt.candidates.filter((candidate) =>
              executed.candidateKey
                ? sealKeyOf(candidate) === executed.candidateKey
                : executed.ref
                  ? wakeCandidateRef(candidate) === executed.ref
                  : true
            )
          : prompt.candidates;
      if (candidates.length === 0) return;
      const reply = await runLlmCandidates({
        candidates,
        ...(deps.modelPauses ? { pauses: { record: deps.modelPauses, modelOf: wakeCandidateRef } } : {}),
        // Optional post-turn nudge: ride only the warm model that executed the
        // turn, report failures to ModelPauses, and never retry or pay a cold
        // fallback on a transient error.
        onFailure: () => "throw",
        attempt: (candidate, at) => {
          const messages: ModelMessage[] = [...readOnlyFromReply(prompt.messagesFor(candidate)), { role: "user", content: [{ type: "text", text: SKILL_NUDGE_NOTE }] }];
          return deps.send({ threadId, candidate, at, system: prompt.system, tools: prompt.tools, messages });
        }
      });
      for (const call of reply.toolCalls) {
        if (isSkillReviewCall(call)) await deps.requestReview(threadId, info.wakeId, call);
      }
    }
  };
}

/** The step's messages with no cache mark from the last assistant message
 *  on: the marks before it are where the turn's last step wrote. */
function readOnlyFromReply(messages: ModelMessage[]): ModelMessage[] {
  const reply = messages.findLastIndex((message) => message.role === "assistant");
  return reply < 0 ? messages : [...messages.slice(0, reply), ...withoutAnthropicCacheMarks(messages.slice(reply))];
}

/** Sends the nudge as a call of its own, as a seal is sent: the step's call
 *  options, no retries, a step's time limits; recorded in its thread. */
export function createSkillNudgeSender(deps: {
  recorderFor(candidate: WakeLlmCandidate): AgentLlmCallRecorder | null;
  threadScope(threadId: string): string | null;
  now(): number;
  timeout?: TimeoutConfiguration<ToolSet>;
}): SkillNudgeDeps["send"] {
  return async (input) => {
    const recorder = deps.recorderFor(input.candidate);
    const callId = recorder?.startCall({
      purpose: SKILL_NUDGE_PURPOSE,
      scopeType: "agent_thread",
      scopeId: input.threadId,
      metadata: {
        threadScope: deps.threadScope(input.threadId),
        ...llmAttemptMetadata(input.at, {
          provider: input.candidate.meta?.provider,
          model: input.candidate.meta?.model,
          reasoningEffort: input.candidate.meta?.reasoningEffort
        })
      }
    }) ?? null;
    const startedAt = deps.now();
    const idle = idleGuardedStreamOptions({ model: input.candidate.model, timeout: deps.timeout ?? AGENT_WAKE_STEP_LLM_TIMEOUT, idleMs: LLM_STREAM_IDLE_TIMEOUT_MS });
    try {
      const stream = streamText({
        ...candidateCallOptions(input.candidate, input.threadId, { askSummary: false }),
        system: input.system,
        tools: input.tools,
        messages: input.messages,
        maxRetries: 0,
        ...idle.options
      });
      const collected = await collectStream(stream.fullStream);
      recorder?.finishCall(callId, { status: "succeeded", result: collected, usage: collected.usage, latencyMs: deps.now() - startedAt });
      return { toolCalls: collected.toolCalls };
    } catch (error) {
      recorder?.finishCall(callId, { status: "failed", error, latencyMs: deps.now() - startedAt });
      throw error;
    } finally {
      idle.cleanup();
    }
  };
}
