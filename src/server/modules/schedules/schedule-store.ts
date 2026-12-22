import type { Database } from "bun:sqlite";
import { newId } from "../../platform/ids.js";
import type {
  DutyLevel,
  DutyReportOutcome,
  DutyWakeEventDto,
  DutyWakeOutcome,
  DutyWakesResponse,
  ScheduleRunOutcome,
  ScheduleStatus
} from "../../../shared/api/schedules.js";

/** Maximum gap after a woken check's delivery within which a duty thread report
 *  is attributed to that wake round. */
const WAKE_REPORT_WINDOW_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const REPORT_PRIORITY: Record<DutyReportOutcome, number> = {
  sent: 4,
  told_by_wait: 3,
  no_report: 2,
  owner_note: 1
};

function pickHigherReport(current: DutyReportOutcome | null, candidate: DutyReportOutcome): DutyReportOutcome {
  if (!current) return candidate;
  return REPORT_PRIORITY[candidate] > REPORT_PRIORITY[current] ? candidate : current;
}
const REPORT_LOOKUP_SLICE = 500;
/** What counts as a check of the schedule's: not a first run, not a skipped due time. */
const CHECKS_THAT_RAN: ReadonlySet<ScheduleRunOutcome> = new Set(["quiet", "woke", "failed", "manual_quiet", "manual_woke"]);

export interface ScheduleRow {
  id: string;
  threadId: string;
  name: string;
  cron: string;
  timezone: string;
  checkScript: string;
  checkTimeoutMs: number;
  brief: string;
  status: ScheduleStatus;
  pausedReason: string | null;
  nextDueAt: string | null;
  lastRunAt: string | null;
  lastOutcome: ScheduleRunOutcome | null;
  consecutiveFailures: number;
  checkStateJson: string;
  seenItemsJson: string;
  /** The outbox: a wake written with its run's state, not yet delivered. */
  pendingWakeJson: string | null;
  /** The message a busy thread's pending wake was already appended as. */
  pendingMessageId: string | null;
  /** Kept for the check (JSON): a check update gave that has not run yet. */
  pendingCheckJson: string | null;
  /** The due time of a check in flight: run again after a restart cuts it off. */
  runningDueAt: string | null;
  /** Its next run is a first run, whose findings are the starting point (a
   *  new schedule's, or the next after a reset): since when. Kept until that
   *  run ends, so a restart that cuts it off runs it again. */
  firstRunPendingSince: string | null;
  /** Checks that ran, by schedule or asked for now: kept apart from the
   *  run rows, which go after a week. */
  checksRun: number;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

export type NewSchedule = Pick<ScheduleRow, "threadId" | "name" | "cron" | "timezone" | "checkScript" | "checkTimeoutMs" | "brief" | "status" | "nextDueAt">
  & Partial<Pick<ScheduleRow, "checkStateJson" | "seenItemsJson" | "pausedReason" | "firstRunPendingSince">>;

type Writable = Omit<ScheduleRow, "id" | "threadId" | "checksRun" | "createdAt" | "updatedAt" | "revision">;

export interface NewScheduleRun {
  scheduleId: string;
  threadId: string;
  dueAt: string;
  startedAt: string;
  finishedAt: string;
  outcome: ScheduleRunOutcome;
  exitCode: number | null;
  durationMs: number;
  line: string;
  missed: number;
  triggerMessageId?: string | null;
  wakeId?: string | null;
}

export interface ScheduleRunRow extends NewScheduleRun {
  id: number;
}

export interface DutyThreadRow {
  threadId: string;
  level: DutyLevel;
  notesDir: string;
  lastToldSeq: number;
  createdAt: string;
}

/** Runs kept per schedule beyond the last week; the oldest go as new ones come. */
export const SCHEDULE_RUNS_KEPT = 200;
/** Every run of the last week is kept: the week's counts read them all. */
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const COLUMN: Record<keyof Writable, string> = {
  name: "name",
  cron: "cron",
  timezone: "timezone",
  checkScript: "check_script",
  checkTimeoutMs: "check_timeout_ms",
  brief: "brief",
  status: "status",
  pausedReason: "paused_reason",
  nextDueAt: "next_due_at",
  lastRunAt: "last_run_at",
  lastOutcome: "last_outcome",
  consecutiveFailures: "consecutive_failures",
  checkStateJson: "check_state_json",
  seenItemsJson: "seen_items_json",
  pendingWakeJson: "pending_wake_json",
  pendingMessageId: "pending_message_id",
  pendingCheckJson: "pending_check_json",
  runningDueAt: "running_due_at",
  firstRunPendingSince: "first_run_pending_since"
};

interface Raw {
  id: string; thread_id: string; name: string; cron: string; timezone: string; check_script: string;
  check_timeout_ms: number; brief: string; status: string; paused_reason: string | null;
  next_due_at: string | null; last_run_at: string | null; last_outcome: string | null; consecutive_failures: number;
  check_state_json: string; seen_items_json: string; pending_wake_json: string | null;
  pending_message_id: string | null; pending_check_json: string | null; running_due_at: string | null; first_run_pending_since: string | null;
  checks_run: number; created_at: string; updated_at: string; revision: number;
}

function rowOf(raw: Raw): ScheduleRow {
  return {
    id: raw.id,
    threadId: raw.thread_id,
    name: raw.name,
    cron: raw.cron,
    timezone: raw.timezone,
    checkScript: raw.check_script,
    checkTimeoutMs: raw.check_timeout_ms,
    brief: raw.brief,
    status: raw.status as ScheduleStatus,
    pausedReason: raw.paused_reason,
    nextDueAt: raw.next_due_at,
    lastRunAt: raw.last_run_at,
    lastOutcome: raw.last_outcome as ScheduleRunOutcome | null,
    consecutiveFailures: raw.consecutive_failures,
    checkStateJson: raw.check_state_json,
    seenItemsJson: raw.seen_items_json,
    pendingWakeJson: raw.pending_wake_json,
    pendingMessageId: raw.pending_message_id,
    pendingCheckJson: raw.pending_check_json,
    runningDueAt: raw.running_due_at,
    firstRunPendingSince: raw.first_run_pending_since,
    checksRun: raw.checks_run,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    revision: raw.revision
  };
}

/** The schedules tables. Times are ISO strings the caller passes in: the
 *  store reads no clock. */
export class ScheduleStore {
  constructor(private readonly db: Database) {}

  insert(input: NewSchedule, at: string): ScheduleRow {
    const id = newId("sch");
    this.db.prepare(
      `insert into agent_schedules (id, thread_id, name, cron, timezone, check_script, check_timeout_ms, brief, status,
         paused_reason, next_due_at, check_state_json, seen_items_json, first_run_pending_since, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id, input.threadId, input.name, input.cron, input.timezone, input.checkScript, input.checkTimeoutMs, input.brief,
      input.status, input.pausedReason ?? null, input.nextDueAt, input.checkStateJson ?? "{}", input.seenItemsJson ?? "[]",
      input.firstRunPendingSince ?? null, at, at
    );
    return this.get(id)!;
  }

  get(id: string): ScheduleRow | null {
    const raw = this.db.prepare("select * from agent_schedules where id = ?").get(id) as Raw | null;
    return raw ? rowOf(raw) : null;
  }

  all(): ScheduleRow[] {
    return (this.db.prepare("select * from agent_schedules order by created_at, id").all() as Raw[]).map(rowOf);
  }

  byThread(threadId: string): ScheduleRow[] {
    return (this.db.prepare("select * from agent_schedules where thread_id = ? order by created_at, id").all(threadId) as Raw[]).map(rowOf);
  }

  /** Active schedules due at or before `nowIso`, the longest overdue first. */
  due(nowIso: string): ScheduleRow[] {
    return (this.db.prepare(
      "select * from agent_schedules where status = 'active' and next_due_at is not null and next_due_at <= ? order by next_due_at, id"
    ).all(nowIso) as Raw[]).map(rowOf);
  }

  /** Writes `patch` and bumps the revision; false when the row is gone or,
   *  with `expectRevision`, was changed since it was read. */
  update(id: string, patch: Partial<Writable>, opts: { at: string; expectRevision?: number }): boolean {
    const keys = Object.keys(patch) as Array<keyof Writable>;
    const sets = [...keys.map((key) => `${COLUMN[key]} = ?`), "updated_at = ?", "revision = revision + 1"];
    const values = [...keys.map((key) => patch[key] ?? null), opts.at];
    const where = opts.expectRevision === undefined ? "id = ?" : "id = ? and revision = ?";
    const args = opts.expectRevision === undefined ? [id] : [id, opts.expectRevision];
    return this.db.prepare(`update agent_schedules set ${sets.join(", ")} where ${where}`).run(...values, ...args).changes > 0;
  }

  /** Runs `fn` in one immediate transaction. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate();
  }

  /** The schedule and its runs. */
  delete(id: string): void {
    this.db.transaction(() => {
      this.db.prepare("delete from agent_schedule_runs where schedule_id = ?").run(id);
      this.db.prepare("delete from agent_schedules where id = ?").run(id);
    }).immediate();
  }

  recordRun(run: NewScheduleRun): number {
    return this.db.transaction(() => {
      const inserted = this.db.prepare(
        `insert into agent_schedule_runs (
           schedule_id, thread_id, due_at, started_at, finished_at, outcome,
           exit_code, duration_ms, line, missed, trigger_message_id, wake_id
         )
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        run.scheduleId, run.threadId, run.dueAt, run.startedAt, run.finishedAt, run.outcome,
        run.exitCode, run.durationMs, run.line, run.missed, run.triggerMessageId ?? null, run.wakeId ?? null
      );
      if (CHECKS_THAT_RAN.has(run.outcome)) this.db.prepare("update agent_schedules set checks_run = checks_run + 1 where id = ?").run(run.scheduleId);
      const weekAgo = new Date(Date.parse(run.startedAt) - WEEK_MS).toISOString();
      this.db.prepare(
        `delete from agent_schedule_runs where schedule_id = ? and started_at < ? and id not in
           (select id from agent_schedule_runs where schedule_id = ? order by id desc limit ?)`
      ).run(run.scheduleId, weekAgo, run.scheduleId, SCHEDULE_RUNS_KEPT);
      return Number(inserted.lastInsertRowid);
    }).immediate();
  }

  /** Recovers unlinked woken run ids for legacy pre-upgrade outbox entries that
   *  were persisted before `PendingEntry.runIds` existed. */
  findUnlinkedWakeRunIds(scheduleId: string, sinceStartedAt: string): number[] {
    const rows = this.db.prepare(
      `select id from agent_schedule_runs
        where schedule_id = ?
          and outcome in ('woke', 'manual_woke')
          and trigger_message_id is null
          and wake_id is null
          and started_at >= ?
        order by id asc`
    ).all(scheduleId, sinceStartedAt) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }

  /** Associates recorded wake runs with the delivered trigger message and/or
   *  agent wake turn once the outbox delivers them to the duty thread. */
  linkWakeDelivery(runIds: readonly number[], delivery: { triggerMessageId?: string | null; wakeId?: string | null }): void {
    if (runIds.length === 0) return;
    const stmt = this.db.prepare(
      `update agent_schedule_runs
          set trigger_message_id = coalesce(?, trigger_message_id),
              wake_id = coalesce(?, wake_id)
        where id = ?`
    );
    this.db.transaction(() => {
      for (const id of runIds) {
        stmt.run(delivery.triggerMessageId ?? null, delivery.wakeId ?? null, id);
      }
    }).immediate();
  }

  /** Recovers unlinked woken run ids for a pre-upgrade `pendingMessageId` whose
   *  trigger message was appended before `trigger_message_id` existed. */
  findLegacyPendingMessageRunIds(scheduleId: string, triggerMessageId: string): number[] {
    const msg = this.db.prepare(
      "select thread_id, seq, created_at from agent_messages where id = ?"
    ).get(triggerMessageId) as { thread_id: string; seq: number; created_at: string } | null;
    if (!msg) return [];
    const prevMsg = this.db.prepare(
      `select created_at from agent_messages
        where thread_id = ?
          and role = 'user'
          and source = 'schedule'
          and seq < ?
          and coalesce(json_extract(content, '$.metadata.dutyEmptyReply'), 0) != 1
          and instr(content, ?) > 0
        order by seq desc
        limit 1`
    ).get(msg.thread_id, msg.seq, `(id ${scheduleId})`) as { created_at: string } | null;
    const prevLinked = this.db.prepare(
      `select max(started_at) as at from agent_schedule_runs
        where schedule_id = ?
          and (trigger_message_id is not null or wake_id is not null)
          and started_at <= ?`
    ).get(scheduleId, msg.created_at) as { at: string | null } | null;
    const lowerCandidates = [prevMsg?.created_at, prevLinked?.at].filter((v): v is string => Boolean(v));
    const afterAt = lowerCandidates.length > 0 ? lowerCandidates.sort().at(-1)! : null;
    const rows = afterAt
      ? (this.db.prepare(
          `select id from agent_schedule_runs
            where schedule_id = ?
              and outcome in ('woke', 'manual_woke')
              and trigger_message_id is null
              and wake_id is null
              and started_at > ?
              and started_at <= ?
            order by id asc`
        ).all(scheduleId, afterAt, msg.created_at) as Array<{ id: number }>)
      : (this.db.prepare(
          `select id from agent_schedule_runs
            where schedule_id = ?
              and outcome in ('woke', 'manual_woke')
              and trigger_message_id is null
              and wake_id is null
              and started_at <= ?
            order by id asc`
        ).all(scheduleId, msg.created_at) as Array<{ id: number }>);
    return rows.map((r) => r.id);
  }

  /** Attaches a wake id to runs whose trigger message was appended earlier
   *  while the thread was busy and retried later. Returns rows updated. */
  linkWakeByTriggerMessage(triggerMessageId: string, wakeId: string): number {
    return this.db.prepare(
      "update agent_schedule_runs set wake_id = ? where trigger_message_id = ?"
    ).run(wakeId, triggerMessageId).changes;
  }

  /** The newest runs first. */
  runs(scheduleId: string, limit: number): ScheduleRunRow[] {
    const rows = this.db.prepare(
      "select * from agent_schedule_runs where schedule_id = ? order by id desc limit ?"
    ).all(scheduleId, limit) as Array<{
      id: number; schedule_id: string; thread_id: string; due_at: string; started_at: string; finished_at: string;
      outcome: string; exit_code: number | null; duration_ms: number; line: string; missed: number;
    }>;
    return rows.map((r) => ({
      id: r.id, scheduleId: r.schedule_id, threadId: r.thread_id, dueAt: r.due_at, startedAt: r.started_at,
      finishedAt: r.finished_at, outcome: r.outcome as ScheduleRunOutcome, exitCode: r.exit_code,
      durationMs: r.duration_ms, line: r.line, missed: r.missed
    }));
  }

  /** Recent woken and failed runs across all active (unarchived) duty threads,
   *  newest first, each annotated with the outcome of the duty thread's report
   *  for its delivered wake round, plus whether the returned slice covers the
   *  complete rolling last-24h window. */
  recentWakes(limit = 100, nowMs = Date.now()): DutyWakesResponse {
    if (limit <= 0) return { events: [], complete24h: true, coveredSince: null };
    const rows = this.db.prepare(
      `select r.id, r.schedule_id, s.name as schedule_name, r.thread_id,
              coalesce(nullif(trim(t.title), ''), s.name) as thread_title,
              r.started_at, r.finished_at, r.outcome, r.duration_ms, r.line, r.missed,
              r.trigger_message_id, r.wake_id
         from agent_schedule_runs r
         join agent_schedules s on s.id = r.schedule_id
         join agent_threads t on t.id = r.thread_id
        where t.archived_at is null
          and r.outcome in ('woke', 'manual_woke', 'failed')
        order by r.started_at desc, r.id desc
        limit ?`
    ).all(limit + 1) as Array<{
      id: number;
      schedule_id: string;
      schedule_name: string;
      thread_id: string;
      thread_title: string;
      started_at: string;
      finished_at: string;
      outcome: string;
      duration_ms: number;
      line: string;
      missed: number;
      trigger_message_id: string | null;
      wake_id: string | null;
    }>;

    let complete24h = true;
    if (rows.length > limit) {
      const extra = rows.pop()!;
      const extraMs = Date.parse(extra.started_at);
      if (Number.isFinite(extraMs) && extraMs >= nowMs - DAY_MS) {
        complete24h = false;
      }
    }
    const coveredSince = complete24h ? null : (rows[rows.length - 1]?.started_at ?? null);
    if (rows.length === 0) return { events: [], complete24h, coveredSince };

    const wokenRows = rows.filter((r) => r.outcome === "woke" || r.outcome === "manual_woke");
    const reportByRunId = this.attributeWakeReports(wokenRows);

    const events: DutyWakeEventDto[] = rows.map((r) => ({
      id: r.id,
      scheduleId: r.schedule_id,
      scheduleName: r.schedule_name,
      threadId: r.thread_id,
      threadTitle: r.thread_title,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      outcome: r.outcome as DutyWakeOutcome,
      durationMs: r.duration_ms,
      line: r.line,
      missed: r.missed,
      reportOutcome: reportByRunId.get(r.id) ?? null
    }));
    return { events, complete24h, coveredSince };
  }

  /** Attributes duty reports to woken schedule runs using delivered wake/trigger
   *  links (`wake_id` and trigger message `seq`), keeping queued outbox runs
   *  unattributed until delivered, with a time-window fallback only for legacy
   *  pre-migration rows that predate delivery linking. */
  private attributeWakeReports(
    wokenRows: ReadonlyArray<{
      id: number;
      schedule_id: string;
      thread_id: string;
      started_at: string;
      finished_at: string;
      trigger_message_id: string | null;
      wake_id: string | null;
    }>
  ): Map<number, DutyReportOutcome> {
    const reportByRunId = new Map<number, DutyReportOutcome>();
    if (wokenRows.length === 0) return reportByRunId;

    const byThread = new Map<string, typeof wokenRows[number][]>();
    for (const r of wokenRows) {
      const list = byThread.get(r.thread_id);
      if (list) list.push(r);
      else byThread.set(r.thread_id, [r]);
    }

    const pendingStmt = this.db.prepare(
      "select id, pending_wake_json from agent_schedules where thread_id = ? and pending_wake_json is not null"
    );
    const reportStmt = this.db.prepare(
      `select dr.message_id, dr.outcome, dr.at, dr.message_seq, m.wake_id
         from agent_duty_reports dr
         left join agent_messages m on m.id = dr.message_id
        where dr.thread_id = ? and dr.at >= ?
        order by coalesce(dr.message_seq, 0) asc, dr.at asc`
    );
    const msgStmt = this.db.prepare("select id, seq, created_at from agent_messages where id = ?");
    const boundarySeqStmt = this.db.prepare(
      `select seq from agent_messages
        where thread_id = ?
          and role = 'user'
          and (
            (source = 'schedule' and coalesce(json_extract(content, '$.metadata.dutyEmptyReply'), 0) != 1)
            or (source in ('user', 'voice') and json_extract(content, '$.relay') is null)
          )
          and seq >= ?
        order by seq asc`
    );
    const boundaryAtStmt = this.db.prepare(
      `select created_at from agent_messages
        where thread_id = ?
          and role = 'user'
          and source in ('user', 'voice')
          and json_extract(content, '$.relay') is null
          and created_at >= ?
        order by created_at asc`
    );

    for (const [threadId, threadRows] of byThread) {
      // Runs still sitting in pending_wake_json have not been delivered to the
      // thread yet and must never claim an earlier turn's report. Legacy outbox
      // entries written before `runIds` existed are matched by (schedule_id, ranAt).
      const pendingRunIds = new Set<number>();
      const legacyPendingSinceBySchedule = new Map<string, string>();
      for (const sRow of pendingStmt.all(threadId) as Array<{ id: string; pending_wake_json: string }>) {
        try {
          const parsed = JSON.parse(sRow.pending_wake_json) as unknown;
          if (!Array.isArray(parsed)) continue;
          for (const entry of parsed) {
            const rec = entry as { runIds?: unknown; ranAt?: unknown; legacySinceRanAt?: unknown };
            if (Array.isArray(rec?.runIds) && rec.runIds.length > 0) {
              for (const rid of rec.runIds) if (typeof rid === "number") pendingRunIds.add(rid);
            } else if (typeof rec?.ranAt === "string" && rec.ranAt) {
              const prev = legacyPendingSinceBySchedule.get(sRow.id);
              if (!prev || rec.ranAt < prev) legacyPendingSinceBySchedule.set(sRow.id, rec.ranAt);
            }
            if (typeof rec?.legacySinceRanAt === "string" && rec.legacySinceRanAt) {
              const prev = legacyPendingSinceBySchedule.get(sRow.id);
              if (!prev || rec.legacySinceRanAt < prev) legacyPendingSinceBySchedule.set(sRow.id, rec.legacySinceRanAt);
            }
          }
        } catch {
          // Ignore malformed JSON; treat as no pending ids.
        }
      }

      const linked: typeof threadRows = [];
      const legacy: typeof threadRows = [];
      let earliestIso: string | null = null;
      for (const r of threadRows) {
        if (pendingRunIds.has(r.id)) continue;
        const legacyPendingSince = legacyPendingSinceBySchedule.get(r.schedule_id);
        if (!r.trigger_message_id && !r.wake_id && legacyPendingSince && r.started_at >= legacyPendingSince) continue;
        const startIso = r.started_at || r.finished_at;
        if (earliestIso === null || startIso < earliestIso) earliestIso = startIso;
        if (r.trigger_message_id || r.wake_id) linked.push(r);
        else legacy.push(r);
      }
      if (earliestIso === null) continue;

      const reports = reportStmt.all(threadId, earliestIso) as Array<{
        message_id: string;
        outcome: string;
        at: string;
        message_seq: number | null;
        wake_id: string | null;
      }>;
      if (reports.length === 0) continue;

      const claimed = new Set<string>();
      const linkedTriggerTimes: number[] = [];

      if (linked.length > 0) {
        // Coalesced runs that rendered into the same trigger message form one
        // delivery group and share that delivered turn's report outcome.
        interface DeliveryGroup {
          runIds: number[];
          wakeId: string | null;
          triggerSeq: number | null;
          triggerAtMs: number;
        }
        const groupsByKey = new Map<string, DeliveryGroup>();
        for (const r of linked) {
          const key = r.trigger_message_id ? `msg:${r.trigger_message_id}` : `wake:${r.wake_id}`;
          const existing = groupsByKey.get(key);
          if (existing) {
            existing.runIds.push(r.id);
            if (!existing.wakeId && r.wake_id) existing.wakeId = r.wake_id;
            continue;
          }
          const msg = r.trigger_message_id
            ? (msgStmt.get(r.trigger_message_id) as { id: string; seq: number; created_at: string } | null)
            : null;
          const atMs = Date.parse(msg?.created_at ?? (r.finished_at || r.started_at));
          groupsByKey.set(key, {
            runIds: [r.id],
            wakeId: r.wake_id,
            triggerSeq: msg?.seq ?? null,
            triggerAtMs: Number.isFinite(atMs) ? atMs : 0
          });
        }

        const groups = [...groupsByKey.values()].sort(
          (a, b) =>
            (a.triggerSeq ?? Number.POSITIVE_INFINITY) - (b.triggerSeq ?? Number.POSITIVE_INFINITY) ||
            a.triggerAtMs - b.triggerAtMs
        );
        const linkedWakeIds = new Set(groups.map((g) => g.wakeId).filter((w): w is string => Boolean(w)));
        for (const g of groups) {
          if (g.triggerAtMs > 0) linkedTriggerTimes.push(g.triggerAtMs);
        }

        // Pass 1: exact wake_id match (highest precision).
        const groupOutcome = new Map<DeliveryGroup, DutyReportOutcome>();
        for (const group of groups) {
          if (!group.wakeId) continue;
          let best: DutyReportOutcome | null = null;
          for (const rep of reports) {
            if (rep.wake_id !== group.wakeId) continue;
            best = pickHigherReport(best, rep.outcome as DutyReportOutcome);
            claimed.add(rep.message_id);
          }
          if (best) groupOutcome.set(group, best);
        }

        // Pass 2: trigger message seq window for multi-turn duty rounds
        // (e.g. worker follow-up or empty-reply retry before recordReport),
        // stopping at the next independent schedule or user/voice request.
        const minSeq = groups.reduce(
          (min, g) => (g.triggerSeq !== null && g.triggerSeq < min ? g.triggerSeq : min),
          Number.POSITIVE_INFINITY
        );
        const boundarySeqs = Number.isFinite(minSeq)
          ? (boundarySeqStmt.all(threadId, minSeq) as Array<{ seq: number }>).map((s) => s.seq)
          : [];
        for (const group of groups) {
          if (group.triggerSeq === null) continue;
          const nextBoundarySeq = boundarySeqs.find((seq) => seq > group.triggerSeq!) ?? Number.POSITIVE_INFINITY;
          const upperTimeMs = group.triggerAtMs > 0 ? group.triggerAtMs + WAKE_REPORT_WINDOW_MS : Number.POSITIVE_INFINITY;
          let best: DutyReportOutcome | null = groupOutcome.get(group) ?? null;
          for (const rep of reports) {
            if (claimed.has(rep.message_id)) continue;
            if (rep.wake_id && linkedWakeIds.has(rep.wake_id)) continue;
            if (rep.message_seq === null || rep.message_seq <= group.triggerSeq || rep.message_seq >= nextBoundarySeq) continue;
            const repMs = Date.parse(rep.at);
            if (Number.isFinite(repMs) && repMs > upperTimeMs) continue;
            best = pickHigherReport(best, rep.outcome as DutyReportOutcome);
            claimed.add(rep.message_id);
          }
          if (best) groupOutcome.set(group, best);
        }

        for (const [group, outcome] of groupOutcome) {
          for (const rid of group.runIds) reportByRunId.set(rid, outcome);
        }
      }

      // Legacy fallback: pre-migration rows without delivery links, matched
      // only against unclaimed reports inside their finish-time window.
      if (legacy.length > 0) {
        const legacyWakes = legacy
          .map((r) => ({ id: r.id, atMs: Date.parse(r.finished_at || r.started_at) }))
          .filter((w) => Number.isFinite(w.atMs))
          .sort((a, b) => a.atMs - b.atMs || a.id - b.id);
        const independentUserTimes = (boundaryAtStmt.all(threadId, earliestIso) as Array<{ created_at: string }>)
          .map((row) => Date.parse(row.created_at))
          .filter(Number.isFinite);
        const boundaryTimes = [...linkedTriggerTimes, ...independentUserTimes].sort((a, b) => a - b);
        const unclaimedReports = reports.filter((r) => !claimed.has(r.message_id));
        let rIdx = 0;
        for (let i = 0; i < legacyWakes.length; i++) {
          const wake = legacyWakes[i]!;
          const nextLegacy = legacyWakes[i + 1];
          const nextBoundaryAt = boundaryTimes.find((t) => t > wake.atMs) ?? Number.POSITIVE_INFINITY;
          const upperMs = Math.min(
            wake.atMs + WAKE_REPORT_WINDOW_MS,
            nextLegacy ? nextLegacy.atMs : Number.POSITIVE_INFINITY,
            nextBoundaryAt
          );
          while (rIdx < unclaimedReports.length && Date.parse(unclaimedReports[rIdx]!.at) < wake.atMs) rIdx++;
          let best: DutyReportOutcome | null = null;
          let scan = rIdx;
          while (scan < unclaimedReports.length) {
            const repMs = Date.parse(unclaimedReports[scan]!.at);
            if (Number.isNaN(repMs)) { scan++; continue; }
            if (repMs >= upperMs) break;
            best = pickHigherReport(best, unclaimedReports[scan]!.outcome as DutyReportOutcome);
            scan++;
          }
          rIdx = scan;
          if (best) reportByRunId.set(wake.id, best);
        }
      }
    }

    return reportByRunId;
  }

  /** Up to `limit` most recent check outcomes per schedule, in chronological
   *  order (oldest first), excluding test and skipped rows. Uses the
   *  (schedule_id, id) index backwards with LIMIT so high-frequency schedules
   *  with a full week of runs stop after scanning only the newest rows. */
  recentOutcomesFor(scheduleIds: readonly string[], limit = 6): Map<string, ScheduleRunOutcome[]> {
    const out = new Map<string, ScheduleRunOutcome[]>();
    if (scheduleIds.length === 0 || limit <= 0) return out;
    const stmt = this.db.prepare(
      `select outcome from agent_schedule_runs
       where schedule_id = ?
         and outcome in ('quiet', 'woke', 'failed', 'manual_quiet', 'manual_woke')
       order by id desc
       limit ?`
    );
    for (const id of scheduleIds) {
      if (out.has(id)) continue;
      const rows = stmt.all(id, limit) as Array<{ outcome: string }>;
      if (rows.length > 0) {
        out.set(id, rows.reverse().map((r) => r.outcome as ScheduleRunOutcome));
      }
    }
    return out;
  }

  /** Runs and wakes of a schedule since `sinceIso`. */
  runCountsSince(scheduleId: string, sinceIso: string): { runs: number; wakes: number } {
    const row = this.db.prepare(
      `select count(*) as runs, sum(case when outcome in ('woke', 'manual_woke') then 1 else 0 end) as wakes
       from agent_schedule_runs where schedule_id = ? and started_at >= ?`
    ).get(scheduleId, sinceIso) as { runs: number; wakes: number | null };
    return { runs: row.runs, wakes: row.wakes ?? 0 };
  }

  /** Seq of the thread's newest reply reported to the personal agent; null when none. */
  reportedSeq(threadId: string): number | null {
    const row = this.db.prepare(
      `select max(message_seq) as seq from agent_duty_reports indexed by idx_agent_duty_reports_sent_seq
        where thread_id = ? and outcome = 'sent'`
    ).get(threadId) as { seq: number | null } | null;
    return row?.seq ?? null;
  }

  sidebarAddedAt(threadId: string): string | null {
    const row = this.db.prepare("select added_at from agent_duty_sidebar where thread_id = ?").get(threadId) as { added_at: string } | null;
    return row?.added_at ?? null;
  }

  /** Puts a thread in the sidebar; one already there keeps its place. */
  addToSidebar(threadId: string, at: string): void {
    this.db.prepare("insert or ignore into agent_duty_sidebar (thread_id, added_at) values (?, ?)").run(threadId, at);
  }

  removeFromSidebar(threadId: string): boolean {
    return this.db.prepare("delete from agent_duty_sidebar where thread_id = ?").run(threadId).changes > 0;
  }

  /** A manager thread is a duty thread while it has a schedule, paused or not. */
  isDutyThread(threadId: string): boolean {
    return this.db.prepare("select 1 from agent_schedules where thread_id = ? limit 1").get(threadId) !== null;
  }

  dutyThread(threadId: string): DutyThreadRow | null {
    const raw = this.db.prepare("select * from agent_duty_threads where thread_id = ?").get(threadId) as
      | { thread_id: string; level: string; notes_dir: string; last_told_seq: number; created_at: string }
      | null;
    return raw
      ? { threadId: raw.thread_id, level: raw.level as DutyLevel, notesDir: raw.notes_dir, lastToldSeq: raw.last_told_seq, createdAt: raw.created_at }
      : null;
  }

  /** The duty thread's row, made the first time; an existing row keeps its level. */
  ensureDutyThread(threadId: string, level: DutyLevel, notesDir: string, at: string): DutyThreadRow {
    this.db.prepare(
      "insert or ignore into agent_duty_threads (thread_id, level, notes_dir, created_at) values (?, ?, ?, ?)"
    ).run(threadId, level, notesDir, at);
    return this.dutyThread(threadId)!;
  }

  setLevel(threadId: string, level: DutyLevel): void {
    this.db.prepare("update agent_duty_threads set level = ? where thread_id = ?").run(level, threadId);
  }

  setLastToldSeq(threadId: string, seq: number): void {
    this.db.prepare("update agent_duty_threads set last_told_seq = ? where thread_id = ?").run(seq, threadId);
  }

  recordReport(messageId: string, threadId: string, outcome: DutyReportOutcome, at: string): void {
    this.db.prepare(
      `insert or replace into agent_duty_reports (message_id, thread_id, outcome, at, message_seq)
       values (?, ?, ?, ?, (select seq from agent_messages where id = ?))`
    ).run(messageId, threadId, outcome, at, messageId);
  }

  reportsFor(messageIds: readonly string[]): Map<string, DutyReportOutcome> {
    const found = new Map<string, DutyReportOutcome>();
    // A read of a thread from its start can be long: asked in slices, well
    // under SQLite's limit on bound values.
    for (let i = 0; i < messageIds.length; i += REPORT_LOOKUP_SLICE) {
      const slice = messageIds.slice(i, i + REPORT_LOOKUP_SLICE);
      const rows = this.db.prepare(
        `select message_id, outcome from agent_duty_reports where message_id in (${slice.map(() => "?").join(", ")})`
      ).all(...slice) as Array<{ message_id: string; outcome: string }>;
      const bySlice = new Map(rows.map((r) => [r.message_id, r.outcome as DutyReportOutcome]));
      for (const id of slice) {
        const outcome = bySlice.get(id);
        if (outcome) found.set(id, outcome);
      }
    }
    return found;
  }
}
