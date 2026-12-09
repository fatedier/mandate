import type { Database } from "bun:sqlite";
import type { JSONValue, LanguageModel, ModelMessage } from "ai";
import type { z } from "zod";
import { isToolImageResultContent, MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../agent/wake-message-adapter.js";
import type { RecordedStepResult } from "../agent/recorded-llm-step.js";
import { limitToolText } from "../agent/tool-result-format.js";
import type { AgentMessage } from "../agent/agent-store.js";
import { newId } from "../../platform/ids.js";
import { nowIso } from "../../platform/time/time.js";
import { parseJsonRecord } from "../../platform/json.js";
import { formatErrorMessage } from "../../platform/errors.js";
import { errorText } from "../../../shared/error-text.js";
import type { MemoryEntry } from "./types.js";
import { jsonOrNull } from "./local-provider-helpers.js";
import { describeAge } from "./age.js";
import type { LearnedSkill } from "../skills/learned-skill-store.js";
import { userStatedAt, type MemoryDreamPartition } from "./dream-rules.js";
import type { ACTION_SCHEMA } from "./dream-schema.js";

/** One step of a run: the tools it called, in order. */
export interface DreamStepLog {
  step: number;
  tools: DreamToolLog[];
  /** Its model call failed (the run ends there). */
  failed?: true;
}

/** One tool call as a run keeps it: its arguments cut short, how many
 *  characters of result the model got back, and the result's status when
 *  it has one (an action's "applied" or "rejected"). */
export interface DreamToolLog {
  name: string;
  args: string;
  chars: number;
  status?: string;
  error?: true;
}

/** A run's end refused by the database (another writer holding it) is tried
 *  again after these waits, then left for the next start to close. */
const FINISH_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000, 4000];

/** How much of a tool call's arguments a run's step log keeps. */
const TOOL_LOG_ARGS_CHARS = 300;

/** Why a run left running was closed: it was cut off, not finished. */
const RESTARTED = "The server restarted during this run.";

/** A merge's target; any other action has none, whatever it names. */
export function mergeTarget(action: z.infer<typeof ACTION_SCHEMA>): string | null {
  return action.type === "merge" ? action.targetMemoryId ?? null : null;
}

/**
 * Closes the runs that were in flight when the server stopped (a restart, a
 * deploy): nothing resumes them, and left "running" the Memory page draws them
 * as live and keeps re-reading. They close as failed, saying why, with what
 * they applied counted; what they applied stands, and as they wrote no brief
 * the next run takes their partition again. Called at startup, before any run.
 */
export function closeInterruptedDreamRuns(db: Database): number {
  return db.transaction(() => {
    const rows = db.prepare(`select id, metadata_json from memory_dream_runs where status = 'running'`).all() as Array<{ id: string; metadata_json: string | null }>;
    const close = db.prepare(`
      update memory_dream_runs set
        status = 'failed',
        applied_count = (select count(*) from memory_dream_actions where run_id = ? and status = 'applied'),
        error_json = ?,
        metadata_json = ?,
        finished_at = ?
      where id = ? and status = 'running'
    `);
    for (const row of rows) {
      const metadata = { ...(parseJsonRecord(row.metadata_json) ?? {}), finishReason: RESTARTED };
      close.run(row.id, JSON.stringify({ message: RESTARTED }), JSON.stringify(metadata), nowIso(), row.id);
    }
    return rows.length;
  }).immediate();
}

export class DreamRunStore {
  constructor(
    private readonly db: Database,
    private readonly finishRetryDelaysMs?: readonly number[]
  ) {}

  /** What earlier runs did to a memory, newest first. */
  actionsOn(memoryId: string): Array<{ at: string; actionType: string; status: string; reason: string }> {
    return this.db.prepare(`
      select created_at as at, action_type as actionType, status, reason
      from memory_dream_actions
      where memory_id = ? or target_memory_id = ?
      -- One batch's actions share a millisecond: they keep the order written.
      order by created_at desc, rowid asc
      limit 10
    `).all(memoryId, memoryId) as Array<{ at: string; actionType: string; status: string; reason: string }>;
  }

  insertRun(input: {
    id: string;
    trigger: string;
    partition: MemoryDreamPartition;
    status: "running" | "succeeded" | "failed";
    provider: string;
    model: string;
    appliedCount: number;
    startedAt: string;
    availableCountBefore: number;
  }): void {
    this.db.prepare(`
      insert into memory_dream_runs (
        id, trigger, status, provider, model, phase, project_id, applied_count,
        started_at, available_count_before
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.trigger,
      input.status,
      input.provider,
      input.model,
      input.partition.kind,
      input.partition.kind === "project" ? input.partition.projectId : null,
      input.appliedCount,
      input.startedAt,
      input.availableCountBefore
    );
  }

  /** Records how the run ended. A write the database refused is tried again
   *  (FINISH_RETRY_DELAYS_MS); refused every time, the run is left running for
   *  the next start to close (closeInterruptedDreamRuns), and nothing throws:
   *  what the run did stands either way. */
  async finishRun(runId: string, input: {
    status: "succeeded" | "failed";
    appliedCount: number;
    metadata?: Record<string, unknown>;
    error?: unknown;
    availableCountAfter: number | null;
  }): Promise<void> {
    const delays = this.finishRetryDelaysMs ?? FINISH_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        this.writeRunEnd(runId, input);
        return;
      } catch (error) {
        if (attempt >= delays.length) {
          console.warn(`[mandate] memory dream run ${runId} could not be recorded as ended: ${errorText(error)}`);
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
    }
  }

  private writeRunEnd(runId: string, input: Parameters<DreamRunStore["finishRun"]>[1]): void {
    this.db.prepare(`
      update memory_dream_runs set
        status = ?,
        applied_count = ?,
        error_json = ?,
        metadata_json = ?,
        finished_at = ?,
        available_count_after = ?
      where id = ?
    `).run(
      input.status,
      input.appliedCount,
      input.error ? jsonOrNull(errorForJson(input.error)) : null,
      input.metadata ? jsonOrNull(input.metadata) : null,
      nowIso(),
      input.availableCountAfter,
      runId
    );
  }

  recordAction(runId: string, action: z.infer<typeof ACTION_SCHEMA>, input: {
    status: "applied" | "rejected" | "failed";
    before?: MemoryEntry | null;
    after?: MemoryEntry | null;
    reason: string;
    source?: Record<string, unknown>;
    error?: unknown;
  }): void {
    const now = nowIso();
    this.db.prepare(`
      insert into memory_dream_actions (
        id, run_id, action_type, status, memory_id, target_memory_id,
        before_json, after_json, reason, source_json, error_json,
        created_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      newId("dma"),
      runId,
      action.type,
      input.status,
      action.memoryId,
      mergeTarget(action),
      input.before ? jsonOrNull(input.before) : null,
      input.after ? jsonOrNull(input.after) : null,
      input.reason,
      input.source ? jsonOrNull(input.source) : null,
      input.error ? jsonOrNull(errorForJson(input.error)) : null,
      now
    );
  }
}

export class MemoryDreamStepError extends Error {
  readonly runId: string;
  readonly trigger: string;
  readonly step: number;
  readonly maxSteps: number;
  readonly latencyMs: number;

  constructor(input: {
    cause: unknown;
    runId: string;
    trigger: string;
    step: number;
    maxSteps: number;
    latencyMs: number;
  }) {
    const causeMessage = formatErrorMessage(input.cause, "LLM call failed");
    super(
      `memory dream step ${input.step}/${input.maxSteps} failed after ${input.latencyMs}ms: ${causeMessage}`,
      { cause: input.cause }
    );
    this.name = "MemoryDreamStepError";
    this.runId = input.runId;
    this.trigger = input.trigger;
    this.step = input.step;
    this.maxSteps = input.maxSteps;
    this.latencyMs = input.latencyMs;
  }
}

/** Whether a learned skill is visible to the partition being curated. */
export function skillInPartitionReach(skill: LearnedSkill, partition: MemoryDreamPartition): boolean {
  if (skill.where.scope === "user") return true;
  return partition.kind === "project" && skill.where.projectId === partition.projectId;
}

/** The text an action carried, kept with its record. */
export function actionText(action: z.infer<typeof ACTION_SCHEMA>): Record<string, unknown> | undefined {
  if (action.content === undefined && action.parts === undefined) return undefined;
  return {
    ...(action.content !== undefined ? { content: action.content } : {}),
    ...(action.parts !== undefined ? { parts: action.parts } : {})
  };
}

/** When the user said a memory they stated, for the model to order them as the rules do. */
export function statedOf(entry: MemoryEntry): { stated?: string } {
  return entry.source === "user" ? { stated: describeAge(userStatedAt(entry)) } : {};
}

type DreamToolCall = RecordedStepResult["toolCalls"][number];
type DispatchedTool = { result?: unknown; isError?: boolean; error?: string };

/** A tool's result as the model gets it. A text result is cut where an
 *  agent's is (the shell's output can be long). */
export function toolOutput(dispatched: DispatchedTool) {
  return dispatched.isError
    ? { type: "error-text" as const, value: dispatched.error ?? "tool error" }
    : typeof dispatched.result === "string"
      ? { type: "text" as const, value: limitToolText(dispatched.result, MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS).text }
      : { type: "json" as const, value: toJsonValue(dispatched.result) };
}

export function toolLog(call: DreamToolCall, dispatched: DispatchedTool, output: ReturnType<typeof toolOutput>): DreamToolLog {
  const result = dispatched.result;
  const status = result && typeof result === "object" && typeof (result as { status?: unknown }).status === "string"
    ? (result as { status: string }).status
    : null;
  return {
    name: call.toolName,
    args: (JSON.stringify(call.args) ?? "").slice(0, TOOL_LOG_ARGS_CHARS),
    chars: typeof output.value === "string" ? output.value.length : JSON.stringify(output.value).length,
    ...(status !== null ? { status } : {}),
    ...(dispatched.isError ? { error: true as const } : {})
  };
}

export function toolResultMessage(call: DreamToolCall, output: ReturnType<typeof toolOutput>): ModelMessage {
  return {
    role: "tool",
    content: [{
      type: "tool-result",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      output
    }]
  };
}

function toJsonValue(value: unknown): JSONValue {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value)) as JSONValue;
}

export function formatSourceMessage(message: AgentMessage) {
  return {
    id: message.id,
    threadId: message.threadId,
    wakeId: message.wakeId,
    role: message.role,
    source: message.source,
    createdAt: message.createdAt,
    text: messageContentText(message).slice(0, 1200)
  };
}

function messageContentText(message: AgentMessage) {
  const content = message.content;
  switch (content.type) {
    case "text":
      return content.text;
    case "assistant":
      return [
        content.text ?? "",
        ...(content.toolCalls ?? []).map((call) => `tool:${call.toolName}`)
      ].filter(Boolean).join(" ");
    case "tool_result":
      if (content.isError) return `${content.toolName}: ${content.error ?? "error"}`;
      if (isToolImageResultContent(content.result)) {
        return `${content.toolName}: ${content.result.message} (${content.result.image.mediaType}, ${content.result.image.sizeBytes} bytes)`;
      }
      return `${content.toolName}: ${JSON.stringify(content.result ?? null)}`;
    case "summary":
      return content.summary;
    case "wake_failure":
      return "";
  }
}

export function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function errorForJson(error: unknown) {
  const output: Record<string, unknown> = {
    message: formatErrorMessage(error, "Error")
  };
  const record = error && typeof error === "object" && !Array.isArray(error)
    ? error as Record<string, unknown>
    : {};
  copyJsonErrorField(record, output, "name");
  copyJsonErrorField(record, output, "code");
  copyJsonErrorField(record, output, "runId");
  copyJsonErrorField(record, output, "trigger");
  copyJsonErrorField(record, output, "step");
  copyJsonErrorField(record, output, "maxSteps");
  copyJsonErrorField(record, output, "latencyMs");
  if (error instanceof Error && error.stack) output.stack = error.stack;
  return output;
}

function copyJsonErrorField(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string
) {
  const value = source[key];
  if (typeof value === "string" && value.trim()) {
    target[key] = value.trim();
  } else if (typeof value === "number" && Number.isFinite(value)) {
    target[key] = value;
  }
}

export function languageModelId(model: LanguageModel) {
  if (typeof model === "object" && model && "modelId" in model && typeof model.modelId === "string") {
    return model.modelId;
  }
  return "";
}
