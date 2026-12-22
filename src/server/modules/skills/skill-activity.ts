import type { Database } from "bun:sqlite";
import type { LearnedSkillIdleLifecycleDto } from "../../../shared/api/skills.js";
import type { LearnedSkillWhere } from "./learned-skill-store.js";

const DAY_MS = 86_400_000;

/** After this many days with neither use nor edit, an available skill enters
 *  Skill tidy's idle-review pool (provided its scope has been active). */
export const UNUSED_TIDY_DAYS = 30;
/** Minimum distinct active calendar days in the skill's scope since its last
 *  activity before it enters the 30-day tidy idle-review pool. */
export const UNUSED_TIDY_MIN_ACTIVE_DAYS = 5;
/** Minimum distinct active calendar days in the skill's scope since its last
 *  activity before the 60-day automatic archive rule archives it. */
export const UNUSED_ARCHIVE_MIN_ACTIVE_DAYS = 10;

export type SkillActiveDaysSince = (where: LearnedSkillWhere, sinceIso: string, untilIso?: string) => number;

/** Latest timestamp of either a skill use or an edit/creation. */
export function lastSkillActivityAt(skill: { lastUsedAt: string | null; updatedAt: string }): string {
  return skill.lastUsedAt && skill.lastUsedAt > skill.updatedAt ? skill.lastUsedAt : skill.updatedAt;
}

const USER_SCOPE_KEY = "user";
const scopeKeyOf = (where: LearnedSkillWhere): string =>
  where.scope === "project" ? `project:${where.projectId}` : USER_SCOPE_KEY;

const WAKE_ACTIVITY_TRIGGER = "skill_scope_activity_wake_insert";
const USE_ACTIVITY_TRIGGER = "skill_scope_activity_use_insert";

function scopeActivityTriggerBody(atExpr: string, threadIdExpr: string): string {
  return `
    update skill_scope_activity_days
    set min_at = case when ${atExpr} < min_at then ${atExpr} else min_at end,
        max_at = case when ${atExpr} > max_at then ${atExpr} else max_at end
    where scope_key = '${USER_SCOPE_KEY}' and day = substr(${atExpr}, 1, 10);
    insert into skill_scope_activity_days (scope_key, day, min_at, max_at)
    select '${USER_SCOPE_KEY}', substr(${atExpr}, 1, 10), ${atExpr}, ${atExpr}
    where not exists (
      select 1 from skill_scope_activity_days
      where scope_key = '${USER_SCOPE_KEY}' and day = substr(${atExpr}, 1, 10)
    );
    update skill_scope_activity_days
    set min_at = case when ${atExpr} < min_at then ${atExpr} else min_at end,
        max_at = case when ${atExpr} > max_at then ${atExpr} else max_at end
    where scope_key in (
      select 'project:' || wk.project_id
      from agent_threads t
      join workers wk on wk.id = t.scope_id
      where t.id = ${threadIdExpr} and t.scope = 'worker' and wk.project_id is not null
    ) and day = substr(${atExpr}, 1, 10);
    insert into skill_scope_activity_days (scope_key, day, min_at, max_at)
    select 'project:' || wk.project_id, substr(${atExpr}, 1, 10), ${atExpr}, ${atExpr}
    from agent_threads t
    join workers wk on wk.id = t.scope_id
    where t.id = ${threadIdExpr} and t.scope = 'worker' and wk.project_id is not null
      and not exists (
        select 1 from skill_scope_activity_days d
        where d.scope_key = 'project:' || wk.project_id and d.day = substr(${atExpr}, 1, 10)
      );
  `;
}

/** Ensures the durable per-scope active-day rollup table and its insert
 *  triggers exist, backfilling existing wake and skill-use history once when
 *  the triggers are first installed.
 *
 *  Design invariants:
 *  - Activity days are persisted independently of deletable conversation rows
 *    (`agent_wakes`, `workers`, `agent_threads`), so archiving and deleting
 *    completed threads never erases a scope's activity history.
 *  - Project activity is attributed strictly by the thread/worker that ran at
 *    the time of the wake or skill use — never via a skill's mutable current
 *    `project_id`, so moving a used global/other-project skill into a dormant
 *    project cannot falsely age that dormant project's skills.
 *  - Triggers use conflict-free `update` + `insert ... where not exists` so
 *    outer `or ignore` / `or replace` clauses cannot suppress or break them. */
export function ensureSkillScopeActivityTracking(db: Database): void {
  db.exec(`
    create table if not exists skill_scope_activity_days (
      scope_key text not null,
      day       text not null,
      min_at    text not null,
      max_at    text not null,
      primary key (scope_key, day)
    ) without rowid;
  `);

  const requiredTables = db.prepare(
    `select count(*) as n from sqlite_master
     where type = 'table' and name in ('agent_wakes', 'agent_threads', 'workers', 'learned_skill_uses')`
  ).get() as { n: number };
  if (requiredTables.n < 4) return;

  const existingTriggers = db.prepare(
    `select count(*) as n from sqlite_master
     where type = 'trigger' and name in (?, ?)`
  ).get(WAKE_ACTIVITY_TRIGGER, USE_ACTIVITY_TRIGGER) as { n: number };
  if (existingTriggers.n === 2) return;

  db.transaction(() => {
    const count = db.prepare(
      `select count(*) as n from sqlite_master
       where type = 'trigger' and name in (?, ?)`
    ).get(WAKE_ACTIVITY_TRIGGER, USE_ACTIVITY_TRIGGER) as { n: number };
    if (count.n === 2) return;

    db.exec(`
      insert into skill_scope_activity_days (scope_key, day, min_at, max_at)
      select scope_key, day, min(at), max(at)
      from (
        select '${USER_SCOPE_KEY}' as scope_key, substr(started_at, 1, 10) as day, started_at as at
        from agent_wakes
        where length(started_at) >= 10
        union all
        select 'project:' || wk.project_id, substr(w.started_at, 1, 10), w.started_at
        from agent_wakes w
        join agent_threads t on t.id = w.thread_id and t.scope = 'worker'
        join workers wk on wk.id = t.scope_id
        where wk.project_id is not null and length(w.started_at) >= 10
        union all
        select '${USER_SCOPE_KEY}', substr(at, 1, 10), at
        from learned_skill_uses
        where length(at) >= 10
        union all
        select 'project:' || wk.project_id, substr(u.at, 1, 10), u.at
        from learned_skill_uses u
        join agent_threads t on t.id = u.thread_id and t.scope = 'worker'
        join workers wk on wk.id = t.scope_id
        where wk.project_id is not null and length(u.at) >= 10
      )
      group by scope_key, day
      on conflict (scope_key, day) do update set
        min_at = case when excluded.min_at < skill_scope_activity_days.min_at then excluded.min_at else skill_scope_activity_days.min_at end,
        max_at = case when excluded.max_at > skill_scope_activity_days.max_at then excluded.max_at else skill_scope_activity_days.max_at end;

      create trigger if not exists ${WAKE_ACTIVITY_TRIGGER}
      after insert on agent_wakes
      when length(new.started_at) >= 10
      begin${scopeActivityTriggerBody("new.started_at", "new.thread_id")}end;

      create trigger if not exists ${USE_ACTIVITY_TRIGGER}
      after insert on learned_skill_uses
      when length(new.at) >= 10
      begin${scopeActivityTriggerBody("new.at", "new.thread_id")}end;
    `);
  }).immediate();
}

/** Counts distinct UTC calendar days on which a skill's scope had real agent
 *  activity (wakes or skill uses) strictly after `sinceIso` (and up to
 *  `untilIso` when given), reading from the durable `skill_scope_activity_days`
 *  rollup maintained by insert triggers. */
export function createSkillScopeActivityCounter(db: Database): {
  activeDaysSince: SkillActiveDaysSince;
} {
  ensureSkillScopeActivityTracking(db);

  const sinceStmt = db.prepare(
    `select count(*) as n
     from skill_scope_activity_days
     where scope_key = ?
       and day >= ?
       and (day > ? or max_at > ?)`
  );
  const rangeStmt = db.prepare(
    `select count(*) as n
     from skill_scope_activity_days
     where scope_key = ?
       and day >= ?
       and day <= ?
       and (day > ? or max_at > ?)
       and (day < ? or min_at <= ?)`
  );

  // Exact sub-day lookup when sinceIso and untilIso fall on the same UTC day,
  // checking live rows first and falling back to preserved day bounds when
  // the originating thread has already been deleted.
  const sameDayUserScopeStmt = db.prepare(
    `select exists(
       select 1 from agent_wakes where started_at > ? and started_at <= ?
       union all
       select 1 from learned_skill_uses where at > ? and at <= ?
     ) as hit`
  );
  const sameDayProjectStmt = db.prepare(
    `select exists(
       select 1
       from workers wk
       join agent_threads t on t.scope = 'worker' and t.scope_id = wk.id
       join agent_wakes w on w.thread_id = t.id
       where wk.project_id = ? and w.started_at > ? and w.started_at <= ?
       union all
       select 1
       from workers wk
       join agent_threads t on t.scope = 'worker' and t.scope_id = wk.id
       join learned_skill_uses u on u.thread_id = t.id
       where wk.project_id = ? and u.at > ? and u.at <= ?
     ) as hit`
  );
  const sameDaySummaryStmt = db.prepare(
    `select exists(
       select 1 from skill_scope_activity_days
       where scope_key = ? and day = ?
         and ((min_at > ? and min_at <= ?) or (max_at > ? and max_at <= ?))
     ) as hit`
  );

  return {
    activeDaysSince(where: LearnedSkillWhere, sinceIso: string, untilIso?: string): number {
      if (untilIso !== undefined && untilIso <= sinceIso) return 0;
      const scopeKey = scopeKeyOf(where);
      const sinceDay = sinceIso.slice(0, 10);
      if (untilIso === undefined) {
        const row = sinceStmt.get(scopeKey, sinceDay, sinceDay, sinceIso) as { n: number } | null;
        return row?.n ?? 0;
      }

      const untilDay = untilIso.slice(0, 10);
      if (sinceDay === untilDay) {
        const liveHit =
          where.scope === "project"
            ? (sameDayProjectStmt.get(
                where.projectId, sinceIso, untilIso,
                where.projectId, sinceIso, untilIso
              ) as { hit: number } | null)?.hit
            : (sameDayUserScopeStmt.get(sinceIso, untilIso, sinceIso, untilIso) as { hit: number } | null)?.hit;
        if (liveHit) return 1;
        const summaryHit = sameDaySummaryStmt.get(
          scopeKey, sinceDay, sinceIso, untilIso, sinceIso, untilIso
        ) as { hit: number } | null;
        return summaryHit?.hit ? 1 : 0;
      }

      const row = rangeStmt.get(
        scopeKey, sinceDay, untilDay, sinceDay, sinceIso, untilDay, untilIso
      ) as { n: number } | null;
      return row?.n ?? 0;
    }
  };
}

/** Evaluates an available skill's two-tier idle lifecycle (30d tidy review,
 *  60d auto-archive fallback, paused while its scope is dormant). */
export function evaluateSkillIdleLifecycle(input: {
  status: "available" | "archived";
  where: LearnedSkillWhere;
  lastUsedAt: string | null;
  updatedAt: string;
  now: Date;
  archiveDays: number;
  activeDaysSince?: SkillActiveDaysSince;
}): LearnedSkillIdleLifecycleDto | undefined {
  if (input.status !== "available") return undefined;
  const lastAt = lastSkillActivityAt(input);
  const lastMs = Date.parse(lastAt);
  const idleDays = Number.isFinite(lastMs) ? Math.max(0, Math.floor((input.now.getTime() - lastMs) / DAY_MS)) : 0;

  if (idleDays < UNUSED_TIDY_DAYS) {
    return {
      state: "active",
      idleDays,
      daysUntilArchive: Math.max(1, input.archiveDays - idleDays),
      scopeActiveDays: 0
    };
  }

  const scopeActiveDays = input.activeDaysSince ? input.activeDaysSince(input.where, lastAt) : UNUSED_ARCHIVE_MIN_ACTIVE_DAYS;
  if (scopeActiveDays < UNUSED_TIDY_MIN_ACTIVE_DAYS) {
    return {
      state: "dormant_paused",
      idleDays,
      daysUntilArchive: null,
      scopeActiveDays
    };
  }

  const remainingDays = Math.max(0, input.archiveDays - idleDays);
  const daysUntilArchive =
    remainingDays > 0
      ? remainingDays
      : scopeActiveDays >= UNUSED_ARCHIVE_MIN_ACTIVE_DAYS
        ? 0
        : null;

  return {
    state: "tidy_review",
    idleDays,
    daysUntilArchive,
    scopeActiveDays
  };
}
