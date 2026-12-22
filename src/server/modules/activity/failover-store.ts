import type { Database } from "bun:sqlite";
import type {
  ActivityThreadLinkDto,
  FailoverWindowSummaryDto,
  ModelFailoverEventDto,
  ModelFailoverEventGroup,
  ModelFailoverEventKind,
  ModelPauseKind
} from "../../../shared/api/activity.js";
import { newId } from "../../platform/ids.js";
import type { ModelPauseEvent } from "../llm/model-pauses.js";

export interface RecordFailoverEventInput {
  kind: ModelFailoverEventKind;
  group: ModelFailoverEventGroup;
  modelRef: string;
  modelLabel: string;
  fromRef?: string | null;
  fromLabel?: string | null;
  reason?: string | null;
  detail?: string | null;
  pauseKind?: ModelPauseKind | null;
  durationMs?: number | null;
  sticky?: boolean;
  scopeType?: string | null;
  scopeId?: string | null;
  scopeLabel?: string | null;
  createdAt?: string;
  /** Skip recording when an identical `(kind, modelRef, fromRef, scopeId)` row
   *  was already written within this many milliseconds. */
  dedupeWindowMs?: number;
}

export interface ListFailoverEventsQuery {
  days: number;
  type?: "all" | "switch" | "status";
  modelRef?: string | null;
  limit?: number;
  /** Keyset cursor: return events strictly older than `(before, beforeId)` in
   *  `(created_at desc, id desc)` order. */
  before?: string | null;
  beforeId?: string | null;
  resolveLabel?: (ref: string, fallback: string) => string;
  personalAgentName?: string;
  now?: number;
}

interface FailoverEventRow {
  id: string;
  kind: string;
  event_group: string;
  model_ref: string;
  model_label: string;
  from_ref: string | null;
  from_label: string | null;
  reason: string;
  detail: string | null;
  pause_kind: string | null;
  duration_ms: number | null;
  sticky: number;
  scope_type: string | null;
  scope_id: string | null;
  scope_label: string | null;
  created_at: string;
  thread_id: string | null;
  thread_scope: string | null;
  thread_title: string | null;
  worker_id: string | null;
  worker_name: string | null;
  worker_owner: string | null;
  subagent_task_title: string | null;
  parent_thread_id: string | null;
  parent_thread_scope: string | null;
  parent_thread_title: string | null;
  parent_worker_id: string | null;
  parent_worker_name: string | null;
  parent_worker_owner: string | null;
}

const MAX_REASON_CHARS = 200;
const MAX_DETAIL_CHARS = 200;
const MAX_SUBAGENT_TASK_TITLE_CHARS = 60;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
/** Suppress duplicate quota-guard `paused` rows across service restarts while
 *  the model's latest persisted status event is still the same quota pause. */
const QUOTA_GUARD_PAUSE_DEDUPE_WINDOW_MS = 24 * 60 * 60_000;

function compactText(raw: string | null | undefined, max: number): string {
  if (!raw) return "";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function normalizeQuotaGuardReason(reason: string): string {
  return reason.replace(/\b\d+(?:\.\d+)?%/g, "%");
}

function formatDurationMinutes(durationMs: number): string {
  const mins = Math.max(1, Math.round(durationMs / 60_000));
  return `${mins}m cooldown`;
}

export function resolveThreadLink(row: {
  thread_id: string | null;
  thread_scope: string | null;
  worker_id: string | null;
  worker_owner: string | null;
  parent_thread_id?: string | null;
  parent_thread_scope?: string | null;
  parent_worker_id?: string | null;
  parent_worker_owner?: string | null;
}): ActivityThreadLinkDto | null {
  if (!row.thread_id || !row.thread_scope) return null;
  if (row.thread_scope === "personal") return { to: "agent" };
  if (row.thread_scope === "manager") return { to: "thread", threadId: row.thread_id };
  if (row.thread_scope === "worker" && row.worker_id && row.worker_owner) {
    return { to: "worker", threadId: row.worker_owner, workerId: row.worker_id };
  }
  if (
    row.thread_scope === "subagent" &&
    row.parent_thread_id &&
    row.parent_thread_scope &&
    row.parent_thread_scope !== "subagent"
  ) {
    return resolveThreadLink({
      thread_id: row.parent_thread_id,
      thread_scope: row.parent_thread_scope,
      worker_id: row.parent_worker_id ?? null,
      worker_owner: row.parent_worker_owner ?? null
    });
  }
  return null;
}

export function resolveThreadLabel(
  row: {
    thread_scope: string | null;
    thread_title: string | null;
    worker_name: string | null;
    subagent_task_title?: string | null;
    parent_thread_scope?: string | null;
    parent_thread_title?: string | null;
    parent_worker_name?: string | null;
  },
  fallback: string | null,
  personalAgentName?: string
): string | null {
  if (row.thread_scope === "personal") return personalAgentName?.trim() || "Personal agent";
  if (row.thread_scope === "manager") return row.thread_title?.trim() || fallback || "Untitled thread";
  if (row.thread_scope === "worker") return row.worker_name?.trim() || row.thread_title?.trim() || fallback || "Worker";
  if (row.thread_scope === "side_chat") return row.thread_title?.trim() || fallback || "Side chat";
  if (row.thread_scope === "subagent") {
    const parentLabel =
      row.parent_thread_scope && row.parent_thread_scope !== "subagent"
        ? resolveThreadLabel(
            {
              thread_scope: row.parent_thread_scope,
              thread_title: row.parent_thread_title ?? null,
              worker_name: row.parent_worker_name ?? null
            },
            null,
            personalAgentName
          )
        : null;
    const taskTitle = compactText(row.subagent_task_title, MAX_SUBAGENT_TASK_TITLE_CHARS);
    const subagentPart = taskTitle ? `Subagent (${taskTitle})` : "Subagent";
    if (parentLabel) return `${parentLabel} · ${subagentPart}`;
    if (taskTitle) return subagentPart;
    return fallback || "Subagent";
  }
  return fallback;
}

/** Persistent store for model automatic switch and pause/recovery lifecycle events. */
export class FailoverEventStore {
  constructor(private readonly db: Database) {}

  record(input: RecordFailoverEventInput): string | null {
    const createdAt = input.createdAt ?? new Date().toISOString();
    const fromRef = input.fromRef ?? null;
    const scopeId = input.scopeId ?? null;
    const compactedReason = compactText(input.reason, MAX_REASON_CHARS);
    if (input.dedupeWindowMs && input.dedupeWindowMs > 0) {
      const nowMs = Date.parse(createdAt);
      if (Number.isFinite(nowMs)) {
        const cutoff = new Date(nowMs - input.dedupeWindowMs).toISOString();
        if (input.group === "switch" && scopeId !== null) {
          // Only suppress uninterrupted repeats for this thread; an intervening
          // `return` or different switch starts a fresh episode.
          const latest = this.db
            .prepare(
              `select kind, model_ref, from_ref, reason, created_at
                 from model_failover_events
                where event_group = 'switch'
                  and scope_id = ?
                  and created_at >= ?
                order by created_at desc, rowid desc
                limit 1`
            )
            .get(scopeId, cutoff) as
            | { kind: string; model_ref: string; from_ref: string | null; reason: string; created_at: string }
            | undefined;
          if (
            latest &&
            latest.kind === input.kind &&
            latest.model_ref === input.modelRef &&
            (latest.from_ref ?? null) === fromRef &&
            latest.reason === compactedReason
          ) {
            return null;
          }
        } else {
          const existing = this.db
            .prepare(
              `select id from model_failover_events
                where kind = ?
                  and model_ref = ?
                  and coalesce(from_ref, '') = coalesce(?, '')
                  and coalesce(scope_id, '') = coalesce(?, '')
                  and created_at >= ?
                limit 1`
            )
            .get(input.kind, input.modelRef, fromRef, scopeId, cutoff) as { id: string } | undefined;
          if (existing) return null;
        }
      }
    }

    const id = newId("mfe");
    this.db
      .prepare(
        `insert into model_failover_events
           (id, kind, event_group, model_ref, model_label, from_ref, from_label,
            reason, detail, pause_kind, duration_ms, sticky,
            scope_type, scope_id, scope_label, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.kind,
        input.group,
        input.modelRef,
        input.modelLabel,
        fromRef,
        input.fromLabel ?? null,
        compactedReason,
        compactText(input.detail, MAX_DETAIL_CHARS) || null,
        input.pauseKind ?? null,
        input.durationMs ?? null,
        input.sticky ? 1 : 0,
        input.scopeType ?? null,
        scopeId,
        input.scopeLabel ?? null,
        createdAt
      );
    return id;
  }

  recordPauseEvent(
    event: ModelPauseEvent,
    labelFor: (ref: string) => string
  ): string | null {
    const modelLabel = labelFor(event.ref);
    const detailParts: string[] = [];
    if (event.durationMs !== null) detailParts.push(formatDurationMinutes(event.durationMs));
    if (event.type === "paused" || event.type === "extended") {
      if (event.kind === "quota") detailParts.push("quota");
      if (event.source === "failures") detailParts.push("consecutive failures");
      else if (event.source === "check_failed") detailParts.push("doubled after failed recovery check");
      else if (event.source === "quota_guard") detailParts.push("quota threshold");
    } else if (event.type === "recovered") {
      if (event.source === "quota_probe") detailParts.push("quota probe unlocked early");
      else if (event.source === "quota_guard") detailParts.push("quota threshold cleared");
      else if (event.source === "check_passed") detailParts.push("recovery check passed");
    } else if (event.type === "resumed") {
      if (event.source === "manual") detailParts.push("manual");
      else if (event.source === "thread_switch") detailParts.push("manual thread selection");
      else if (event.source === "settings_saved") detailParts.push("settings saved");
    }
    const reason = event.reason?.trim() || defaultPauseEventReason(event);
    const compactedReason = compactText(reason, MAX_REASON_CHARS);
    if (event.type === "paused" && event.source === "quota_guard") {
      const cutoff = new Date(Date.now() - QUOTA_GUARD_PAUSE_DEDUPE_WINDOW_MS).toISOString();
      const latestStatus = this.db
        .prepare(
          `select kind, pause_kind, reason
             from model_failover_events
            where model_ref = ?
              and event_group = 'status'
              and created_at >= ?
            order by created_at desc, rowid desc
            limit 1`
        )
        .get(event.ref, cutoff) as
        | { kind: string; pause_kind: string | null; reason: string }
        | undefined;
      if (
        latestStatus &&
        latestStatus.kind === "paused" &&
        latestStatus.pause_kind === "quota" &&
        normalizeQuotaGuardReason(latestStatus.reason) === normalizeQuotaGuardReason(compactedReason)
      ) {
        return null;
      }
    }
    return this.record({
      kind: event.type,
      group: "status",
      modelRef: event.ref,
      modelLabel,
      reason,
      detail: detailParts.length > 0 ? detailParts.join(" · ") : null,
      pauseKind: event.type === "paused" || event.type === "extended" ? event.kind : null,
      durationMs: event.durationMs
    });
  }

  list(query: ListFailoverEventsQuery): {
    events: ModelFailoverEventDto[];
    eventModels: Array<{ ref: string; label: string }>;
    totalEvents: number;
    hasMore: boolean;
    summary: FailoverWindowSummaryDto;
  } {
    const now = query.now ?? Date.now();
    const since = new Date(now - Math.max(1, query.days) * 86_400_000).toISOString();
    const limit = Math.max(1, Math.min(MAX_LIMIT, query.limit ?? DEFAULT_LIMIT));
    const resolveLabel = query.resolveLabel ?? ((_ref: string, fallback: string) => fallback);

    const modelRows = this.db
      .prepare(
        `select model_ref as ref, model_label as label, max(created_at) as last_at
           from (
             select model_ref, model_label, created_at from model_failover_events where created_at >= ?
             union all
             select from_ref as model_ref, coalesce(from_label, from_ref) as model_label, created_at
               from model_failover_events where created_at >= ? and from_ref is not null
           )
          group by model_ref
          order by last_at desc`
      )
      .all(since, since) as Array<{ ref: string; label: string }>;

    const eventModels = modelRows.map((row) => ({
      ref: row.ref,
      label: resolveLabel(row.ref, row.label)
    }));

    const baseClauses = ["e.created_at >= ?"];
    const baseParams: Array<string | number> = [since];
    if (query.type === "switch" || query.type === "status") {
      baseClauses.push("e.event_group = ?");
      baseParams.push(query.type);
    }
    if (query.modelRef) {
      baseClauses.push("(e.model_ref = ? or e.from_ref = ?)");
      baseParams.push(query.modelRef, query.modelRef);
    }

    const totalRow = this.db
      .prepare(`select count(*) as total from model_failover_events e where ${baseClauses.join(" and ")}`)
      .get(...baseParams) as { total: number } | null;
    const totalEvents = totalRow?.total ?? 0;

    const pageClauses = [...baseClauses];
    const pageParams: Array<string | number> = [...baseParams];
    const before = query.before?.trim() || null;
    const beforeId = query.beforeId?.trim() || null;
    if (before && beforeId) {
      pageClauses.push("(e.created_at < ? or (e.created_at = ? and e.id < ?))");
      pageParams.push(before, before, beforeId);
    } else if (before) {
      pageClauses.push("e.created_at < ?");
      pageParams.push(before);
    }
    pageParams.push(limit + 1);

    const rows = this.db
      .prepare(
        `select e.id, e.kind, e.event_group, e.model_ref, e.model_label, e.from_ref, e.from_label,
                e.reason, e.detail, e.pause_kind, e.duration_ms, e.sticky,
                e.scope_type, e.scope_id, e.scope_label, e.created_at,
                t.id as thread_id, t.scope as thread_scope, t.title as thread_title,
                wk.id as worker_id, wk.name as worker_name, wk.owner_thread_id as worker_owner,
                bt.title as subagent_task_title,
                pt.id as parent_thread_id, pt.scope as parent_thread_scope, pt.title as parent_thread_title,
                pwk.id as parent_worker_id, pwk.name as parent_worker_name, pwk.owner_thread_id as parent_worker_owner
           from model_failover_events e
           left join agent_threads t on t.id = e.scope_id and e.scope_type = 'agent_thread'
           left join workers wk on t.scope = 'worker' and wk.id = t.scope_id
           left join background_tasks bt on t.scope = 'subagent' and bt.child_thread_id = t.id
           left join agent_threads pt on pt.id = bt.parent_thread_id
           left join workers pwk on pt.scope = 'worker' and pwk.id = pt.scope_id
          where ${pageClauses.join(" and ")}
          order by e.created_at desc, e.id desc
          limit ?`
      )
      .all(...pageParams) as FailoverEventRow[];

    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();

    const events: ModelFailoverEventDto[] = rows.map((row) => ({
      id: row.id,
      kind: row.kind as ModelFailoverEventKind,
      group: row.event_group as ModelFailoverEventGroup,
      createdAt: row.created_at,
      modelRef: row.model_ref,
      modelLabel: resolveLabel(row.model_ref, row.model_label),
      fromRef: row.from_ref,
      fromLabel: row.from_ref ? resolveLabel(row.from_ref, row.from_label ?? row.from_ref) : null,
      reason: row.reason,
      detail: row.detail,
      pauseKind: (row.pause_kind as ModelPauseKind | null) ?? null,
      durationMs: row.duration_ms,
      sticky: row.sticky === 1,
      scopeId: row.scope_id,
      scopeLabel: resolveThreadLabel(row, row.scope_label, query.personalAgentName),
      link: resolveThreadLink(row)
    }));

    const summaryCounts = this.db
      .prepare(
        `select sum(case when kind = 'switch' then 1 else 0 end) as switches,
                sum(case when kind in ('paused', 'extended') then 1 else 0 end) as pauses
           from model_failover_events
          where created_at >= ?`
      )
      .get(since) as { switches: number | null; pauses: number | null } | null;

    const topPaused = this.db
      .prepare(
        `select model_ref as ref, model_label as label, count(*) as count, max(created_at) as last_at
           from model_failover_events
          where created_at >= ? and kind in ('paused', 'extended')
          group by model_ref
          order by count desc, last_at desc
          limit 1`
      )
      .get(since) as { ref: string; label: string; count: number } | undefined;

    const summary: FailoverWindowSummaryDto = {
      switches: summaryCounts?.switches ?? 0,
      pauses: summaryCounts?.pauses ?? 0,
      mostPaused: topPaused
        ? {
            ref: topPaused.ref,
            label: resolveLabel(topPaused.ref, topPaused.label),
            count: topPaused.count
          }
        : null
    };

    return { events, eventModels, totalEvents, hasMore, summary };
  }

  pruneOlderThan(cutoffIso: string): number {
    return this.db
      .prepare("delete from model_failover_events where created_at < ?")
      .run(cutoffIso).changes;
  }
}

function defaultPauseEventReason(event: ModelPauseEvent): string {
  switch (event.type) {
    case "paused":
      return event.kind === "quota" ? "quota or rate limit" : "provider failures";
    case "extended":
      return "recovery check failed";
    case "recovered":
      return event.source === "quota_probe" ? "quota restored" : "recovery check succeeded";
    case "resumed":
      return event.source === "settings_saved" ? "settings updated" : "manually resumed";
  }
}
