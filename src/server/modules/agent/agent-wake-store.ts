import type { Database } from "bun:sqlite";
import type {
  ActiveWakeDto,
  AgentContextUsageDto,
  AgentScope,
  AgentWakeDto,
  AgentWakeMetadata,
  AgentWakeReason,
  AgentWakeStatus
} from "../../../shared/api-contracts.js";
import { newId } from "../../platform/ids.js";
import { discardRecovery, pendingWakeRecovery } from "./wake-recovery.js";

const WAKE_COLUMNS = `id, thread_id, reason, trigger_message_id, status, step_count,
  error_message, metadata_json, started_at, finished_at`;

interface RawWake {
  id: string;
  thread_id: string;
  reason: string;
  trigger_message_id: string | null;
  status: string;
  step_count: number;
  error_message: string | null;
  metadata_json: string | null;
  started_at: string;
  finished_at: string | null;
}

function parseWakeMetadata(raw: string | null | undefined): AgentWakeMetadata | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AgentWakeMetadata;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function toWake(r: RawWake): AgentWakeDto {
  return {
    id: r.id,
    threadId: r.thread_id,
    reason: r.reason as AgentWakeReason,
    triggerMessageId: r.trigger_message_id,
    status: r.status as AgentWakeStatus,
    stepCount: r.step_count,
    errorMessage: r.error_message,
    metadata: parseWakeMetadata(r.metadata_json),
    startedAt: r.started_at,
    finishedAt: r.finished_at
  };
}

function normalizeBudgetTokens(value: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 1;
}

function positiveIntegerOrNull(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null;
}

export class AgentWakeStore {
  constructor(
    private readonly db: Database,
    private readonly getLatestCompressionSummaryCreatedAt: (threadId: string) => string | null
  ) {}

  /** A thread's turns that finished at or after `since` and that one of
   *  `reasons` started, in the order they started. */
  wakeIdsFinishedSince(threadId: string, since: string, reasons: readonly string[]): string[] {
    if (reasons.length === 0) return [];
    const rows = this.db.prepare(
      `select id from agent_wakes
        where thread_id = ? and finished_at >= ? and reason in (${reasons.map(() => "?").join(", ")})
        order by started_at, rowid`
    ).all(threadId, since, ...reasons) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  createWake(input: {
    threadId: string;
    reason: AgentWakeReason;
    triggerMessageId: string | null;
    metadata?: AgentWakeMetadata | null;
  }): AgentWakeDto {
    const recovery = pendingWakeRecovery(this.db, input.threadId);
    if (recovery) {
      const interrupted = this.getWakeById(recovery.wakeIds[recovery.wakeIds.length - 1]!);
      input = { ...input, metadata: { ...interrupted?.metadata, ...input.metadata, recovery } };
      if (input.reason === "user" && input.triggerMessageId === null) {
        input.reason = recovery.originalReason;
        input.triggerMessageId = recovery.originalTriggerMessageId;
      }
    }
    const id = newId("wake");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `insert into agent_wakes
        (id, thread_id, reason, trigger_message_id, status, step_count, started_at, metadata_json)
       values (?, ?, ?, ?, 'running', 0, ?, ?)`
      )
      .run(
        id,
        input.threadId,
        input.reason,
        input.triggerMessageId,
        now,
        input.metadata ? JSON.stringify(input.metadata) : null
      );
    return this.getWakeById(id)!;
  }

  getWakeById(id: string): AgentWakeDto | null {
    const r = this.db
      .prepare(
        `select ${WAKE_COLUMNS}
       from agent_wakes where id = ?`
      )
      .get(id) as RawWake | undefined;
    return r ? toWake(r) : null;
  }

  getRunningWakeForThread(threadId: string): AgentWakeDto | null {
    const r = this.db
      .prepare(
        `select ${WAKE_COLUMNS}
       from agent_wakes
       where thread_id = ? and status = 'running'
       order by started_at desc limit 1`
      )
      .get(threadId) as RawWake | undefined;
    return r ? toWake(r) : null;
  }

  /** The thread's newest wake — the one created last — whatever its status. */
  getLatestWakeForThread(threadId: string): AgentWakeDto | null {
    const r = this.db
      .prepare(
        `select ${WAKE_COLUMNS}
       from agent_wakes indexed by idx_agent_wakes_thread_rowid
       where thread_id = ?
       order by rowid desc limit 1`
      )
      .get(threadId) as RawWake | undefined;
    return r ? toWake(r) : null;
  }

  /** Bulk version of `getLatestWakeForThread` using the same `(thread_id, rowid)` index. */
  getLatestWakesForThreads(threadIds: readonly string[]): Map<string, AgentWakeDto> {
    const result = new Map<string, AgentWakeDto>();
    if (threadIds.length === 0) return result;
    const rows = this.db
      .prepare(
        `with latest as (
           select (
             select w.rowid
             from agent_wakes w indexed by idx_agent_wakes_thread_rowid
             where w.thread_id = ids.value
             order by w.rowid desc limit 1
           ) as wake_rowid
           from json_each(?) as ids
         )
         select ${WAKE_COLUMNS}
         from latest
         join agent_wakes on agent_wakes.rowid = latest.wake_rowid`
      )
      .all(JSON.stringify([...new Set(threadIds)])) as RawWake[];
    for (const row of rows) {
      const wake = toWake(row);
      result.set(wake.threadId, wake);
    }
    return result;
  }

  /** All running wakes joined with their thread's scope. Powers
   *  GET /api/agents/active-wakes so clients can rebuild live-activity
   *  state at boot and after SSE reconnects. */
  listRunningWakesWithScope(): ActiveWakeDto[] {
    const rows = this.db
      .prepare(
        `select w.id as wake_id, w.thread_id, t.scope, t.scope_id, w.started_at
       from agent_wakes w
       join agent_threads t on t.id = w.thread_id
       where w.status = 'running'
       order by w.started_at asc`
      )
      .all() as Array<{
        wake_id: string;
        thread_id: string;
        scope: string;
        scope_id: string | null;
        started_at: string;
      }>;
    return rows.map((r) => ({
      threadId: r.thread_id,
      wakeId: r.wake_id,
      scope: r.scope as AgentScope,
      scopeId: r.scope_id,
      startedAt: r.started_at
    }));
  }

  requestWakeCancellation(wakeId: string): void {
    this.db.transaction(() => {
      this.db.prepare(`update agent_wakes set cancel_requested_at = ? where id = ? and status = 'running'`)
        .run(new Date().toISOString(), wakeId);
      const wake = this.getWakeById(wakeId);
      if (wake) discardRecovery(this.db, wake.threadId);
    }).immediate();
  }

  updateWakeStepCount(wakeId: string, stepCount: number): void {
    this.db.prepare(`update agent_wakes set step_count = ? where id = ?`).run(stepCount, wakeId);
  }

  updateWakeTokenUsage(
    wakeId: string,
    inputTokens: number | null,
    maxInputTokens: number | null
  ): void {
    this.db
      .prepare(`update agent_wakes set last_input_tokens = ?, max_input_tokens = ?, last_input_at = ? where id = ?`)
      .run(positiveIntegerOrNull(inputTokens), positiveIntegerOrNull(maxInputTokens), new Date().toISOString(), wakeId);
  }

  finishWake(wakeId: string, status: AgentWakeStatus, errorMessage: string | null = null): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `update agent_wakes set status = ?, finished_at = ?, error_message = ?
       where id = ? and status = 'running'`
      )
      .run(status, now, errorMessage, wakeId);
  }

  getContextUsage(threadId: string, budgetTokens: number): AgentContextUsageDto {
    const budget = normalizeBudgetTokens(budgetTokens);
    const row = this.db
      .prepare(
        `
      select last_input_tokens as inputTokens,
             last_input_at as updatedAt
      from agent_wakes
      where thread_id = ?
        and last_input_tokens is not null
      order by last_input_at desc, started_at desc, rowid desc
      limit 1
    `
      )
      .get(threadId) as { inputTokens: number | null; updatedAt: string | null } | undefined;
    const latestCompressionAt = this.getLatestCompressionSummaryCreatedAt(threadId);
    if (latestCompressionAt !== null && (!row?.updatedAt || latestCompressionAt >= row.updatedAt)) {
      // Nothing has measured the window since it was compacted, so there is no
      // figure: an estimate here ran well above the provider's count for the
      // same messages, and stayed until the next call.
      return {
        inputTokens: null,
        budgetTokens: budget,
        updatedAt: latestCompressionAt
      };
    }
    return {
      inputTokens: positiveIntegerOrNull(row?.inputTokens),
      budgetTokens: budget,
      updatedAt: row?.updatedAt ?? null
    };
  }
}
