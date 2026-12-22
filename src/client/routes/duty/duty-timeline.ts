import { Cron } from "croner";
import { cronInZone, DUTY_LEVEL_TEXT } from "@/lib/duty";
import { formatCalendarDate, formatClockMinutes } from "@/lib/format";
import type { ManagerThreadDto } from "@shared/api/agents";
import type { DutySummaryDto, DutyWakeEventDto, ScheduleDto, ScheduleRunOutcome } from "@shared/api/schedules";

export type DutyThread = ManagerThreadDto & { duty: DutySummaryDto };

/** Schedules whose repeating cadence is at or below this threshold (minutes)
 *  carry a compact `↻Nm` badge and can be hidden in the timeline via the
 *  header toggle. */
export const FREQUENT_INTERVAL_MAX_MIN = 15;

export interface UpcomingScheduleEvent {
  thread: DutyThread;
  schedule: ScheduleDto;
  dueMs: number;
  intervalMin: number | null;
}

export interface TimelineDayGroup {
  dayKey: string;
  label: string;
  items: UpcomingScheduleEvent[];
}

export interface HourlyDensityBucket {
  hour: number;
  /** Number of distinct active schedules firing during this local hour today. */
  count: number;
  threadIds: Set<string>;
  scheduleIds: Set<string>;
  titles: string[];
}

export type WakeHourCoverage = "complete" | "partial" | "uncovered";

export interface WakeHourlyDensityBucket {
  hour: number;
  /** Epoch ms at the start of this local-hour slot (oldest first, current hour last). */
  startMs: number;
  /** True when this hour slot falls on an earlier local calendar day than `now`. */
  isYesterday: boolean;
  /** Human-readable slot label (e.g. `14:00`, `Yesterday 20:00`, `Yesterday 17:30–18:00`,
   *  or `01:00 (UTC-5)` when a DST fall-back repeats the same local hour). */
  label: string;
  /** Total woken + failed events in this local hour within the rolling last 24h. */
  count: number;
  /** Number of failed checks within this hour bucket. */
  failedCount: number;
  /** Whether the fetched wake slice covers all, part, or none of this hour. */
  coverage: WakeHourCoverage;
  eventIds: Set<number>;
  titles: string[];
}

export interface WakeDayGroup {
  dayKey: string;
  label: string;
  items: DutyWakeEventDto[];
}

export type WakeBadgeTone = "failed" | "reported" | "no_report" | "noted" | "woke";

export interface WakeBadge {
  label: string;
  tone: WakeBadgeTone;
}

export type SparkTone = "live" | "woke" | "fail" | "quiet";
export type CountdownUrgency = "imminent" | "soon" | "later";

const MAX_CRON_CACHE = 128;
const compiledCronCache = new Map<string, Cron | null>();
const intervalCache = new Map<string, number | null>();
const activeHoursCache = new Map<string, ReadonlySet<number>>();

function getCompiledCron(cron: string, timezone: string): Cron | null {
  const key = `${cron.trim()}\0${timezone}`;
  if (compiledCronCache.has(key)) return compiledCronCache.get(key) ?? null;
  let compiled: Cron | null = null;
  try {
    compiled = new Cron(cron.trim(), { timezone, paused: true, mode: "5-part" });
  } catch {
    compiled = null;
  }
  if (compiledCronCache.size >= MAX_CRON_CACHE) {
    const oldest = compiledCronCache.keys().next().value;
    if (oldest !== undefined) compiledCronCache.delete(oldest);
  }
  compiledCronCache.set(key, compiled);
  return compiled;
}

const QUARTER_HOUR_MS = 900_000;
const FIXED_CADENCE_ANCHOR = new Date("2026-01-05T00:00:00.000Z");

/** Strictly-forward cron step: during DST fallback Croner can return a match
 *  earlier than `after` inside the repeated hour, so nudge forward in 15m
 *  increments (safe for half/quarter-hour offset viewer zones too) until the
 *  returned timestamp is strictly past `after`. */
function stepAfter(job: Cron, after: Date): Date | null {
  let probe = after;
  const afterMs = after.getTime();
  for (let tries = 0; tries < 96; tries++) {
    let next: Date | null;
    try {
      next = job.nextRun(probe);
    } catch {
      return null;
    }
    if (!next) return null;
    if (next.getTime() > afterMs) return next;
    probe = new Date(Math.max(probe.getTime(), next.getTime()) + QUARTER_HOUR_MS);
  }
  return null;
}

/** Explicit nominal minute cadence when the cron's minute field is a uniform
 *  step (`*`, `* /N`, or wrap-around `start-end/N` like `3-58/5`), so expressions
 *  like `* /25 * * * *` report 25m consistently rather than flipping to the
 *  shorter 10m hour-boundary gap depending on the clock. */
function explicitMinuteStep(cron: string): number | null {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const minute = parts[0]!;
  if (minute === "*") return 1;
  const every = /^\*\/(\d{1,2})$/.exec(minute);
  if (every) {
    const step = Number(every[1]);
    return step >= 1 && step <= 59 ? step : null;
  }
  const ranged = /^(\d{1,2})-(\d{1,2})\/(\d{1,2})$/.exec(minute);
  if (ranged) {
    const start = Number(ranged[1]);
    const end = Number(ranged[2]);
    const step = Number(ranged[3]);
    if (start >= 0 && end <= 59 && start < end && step >= 1 && step <= 59) {
      const last = start + Math.floor((end - start) / step) * step;
      if (start < step && last + step >= 60) return step;
    }
  }
  return null;
}

/** Stable repeating cadence in minutes for `schedule`, independent of the
 *  current clock or `nextDueAt`. Null when unparseable or one-shot. */
export function scheduleIntervalMinutes(schedule: Pick<ScheduleDto, "cron" | "timezone">): number | null {
  const key = `${schedule.cron.trim()}\0${schedule.timezone}`;
  if (intervalCache.has(key)) return intervalCache.get(key) ?? null;

  const job = getCompiledCron(schedule.cron, schedule.timezone);
  let result: number | null = null;
  if (job) {
    const explicit = explicitMinuteStep(schedule.cron);
    if (explicit !== null) {
      result = explicit;
    } else {
      const gaps: number[] = [];
      let prev = stepAfter(job, FIXED_CADENCE_ANCHOR);
      for (let i = 0; i < 11 && prev; i++) {
        const next = stepAfter(job, prev);
        if (!next) break;
        const gap = Math.round((next.getTime() - prev.getTime()) / 60_000);
        if (gap > 0) gaps.push(gap);
        prev = next;
      }
      if (gaps.length > 0) {
        gaps.sort((a, b) => a - b);
        result = gaps[Math.floor((gaps.length - 1) / 2)]!;
      }
    }
  }

  if (intervalCache.size >= MAX_CRON_CACHE) {
    const oldest = intervalCache.keys().next().value;
    if (oldest !== undefined) intervalCache.delete(oldest);
  }
  intervalCache.set(key, result);
  return result;
}

export function isFrequentInterval(intervalMin: number | null): boolean {
  return intervalMin !== null && intervalMin <= FREQUENT_INTERVAL_MAX_MIN;
}

/** Local hours (0..23) during today's local calendar day in which `schedule`
 *  fires at least once. Steps at most once per active hour by jumping straight
 *  to the end of each matched hour, keeping 1-minute crons O(24), and caches
 *  by (cron, timezone, local day bounds) so routine thread-store updates never
 *  re-evaluate unchanged schedules. */
export function scheduleActiveHoursLocal(schedule: Pick<ScheduleDto, "cron" | "timezone">, nowMs: number): ReadonlySet<number> {
  const base = new Date(nowMs);
  const dayStart = new Date(base.getFullYear(), base.getMonth(), base.getDate(), 0, 0, 0, 0).getTime();
  const dayEnd = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 0, 0, 0, 0).getTime();
  const key = `${schedule.cron.trim()}\0${schedule.timezone}\0${dayStart}\0${dayEnd}`;
  const cached = activeHoursCache.get(key);
  if (cached) return cached;

  const hours = new Set<number>();
  const job = getCompiledCron(schedule.cron, schedule.timezone);
  if (job) {
    let probe = new Date(dayStart - 1);
    for (let steps = 0; steps < 28; steps++) {
      const next = stepAfter(job, probe);
      if (!next) break;
      const ms = next.getTime();
      if (ms >= dayEnd) break;
      if (ms >= dayStart) hours.add(next.getHours());
      // Jump strictly to the final millisecond of `next`'s local hour (DST-safe).
      const endOfHourMs =
        ms +
        (59 - next.getMinutes()) * 60_000 +
        (59 - next.getSeconds()) * 1000 +
        (999 - next.getMilliseconds());
      probe = new Date(Math.max(ms + 1, endOfHourMs));
    }
  }

  if (activeHoursCache.size >= MAX_CRON_CACHE) {
    const oldest = activeHoursCache.keys().next().value;
    if (oldest !== undefined) activeHoursCache.delete(oldest);
  }
  activeHoursCache.set(key, hours);
  return hours;
}

/** 24 local-hour density buckets counting distinct active schedules firing in
 *  each hour today (so a 1-minute poller counts as 1 schedule per hour rather
 *  than drowning out daily or hourly duties). */
export function computeHourlyDensity(threads: readonly DutyThread[], nowMs: number): HourlyDensityBucket[] {
  const buckets: HourlyDensityBucket[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    count: 0,
    threadIds: new Set<string>(),
    scheduleIds: new Set<string>(),
    titles: []
  }));
  for (const thread of threads) {
    if (thread.duty.schedulesOff) continue;
    for (const schedule of thread.duty.schedules) {
      if (schedule.status !== "active") continue;
      const hours = scheduleActiveHoursLocal(schedule, nowMs);
      for (const h of hours) {
        const bucket = buckets[h]!;
        bucket.count += 1;
        bucket.scheduleIds.add(schedule.id);
        if (!bucket.threadIds.has(thread.id)) {
          bucket.threadIds.add(thread.id);
          bucket.titles.push(thread.title);
        }
      }
    }
  }
  return buckets;
}

/** Unified chronological upcoming timeline: one entry per active schedule at
 *  its `nextDueAt`, sorted soonest first. Empty when schedules are off. */
export function buildUpcomingTimeline(threads: readonly DutyThread[]): UpcomingScheduleEvent[] {
  const events: UpcomingScheduleEvent[] = [];
  for (const thread of threads) {
    if (thread.duty.schedulesOff) continue;
    for (const schedule of thread.duty.schedules) {
      if (schedule.status !== "active" || !schedule.nextDueAt) continue;
      const dueMs = Date.parse(schedule.nextDueAt);
      if (!Number.isFinite(dueMs)) continue;
      events.push({
        thread,
        schedule,
        dueMs,
        intervalMin: scheduleIntervalMinutes(schedule)
      });
    }
  }
  return events.sort(
    (a, b) =>
      a.dueMs - b.dueMs ||
      a.thread.createdAt.localeCompare(b.thread.createdAt) ||
      a.thread.id.localeCompare(b.thread.id) ||
      a.schedule.id.localeCompare(b.schedule.id)
  );
}

const SHORT_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** Groups sorted upcoming events by the reader's local calendar day. */
export function groupTimelineByDay(events: readonly UpcomingScheduleEvent[], nowMs: number): TimelineDayGroup[] {
  const nowDate = new Date(nowMs);
  const todayKey = localDayKey(nowDate);
  const tomorrowKey = localDayKey(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() + 1));

  const groups: TimelineDayGroup[] = [];
  for (const ev of events) {
    const dt = new Date(ev.dueMs);
    const dayKey = localDayKey(dt);
    let group = groups[groups.length - 1];
    if (!group || group.dayKey !== dayKey) {
      const dateLabel = formatCalendarDate(ev.dueMs, nowMs);
      const label =
        dayKey === todayKey
          ? `Today · ${dateLabel}`
          : dayKey === tomorrowKey
            ? `Tomorrow · ${dateLabel}`
            : `${SHORT_WEEKDAYS[dt.getDay()]} · ${dateLabel}`;
      group = { dayKey, label, items: [] };
      groups.push(group);
    }
    group.items.push(ev);
  }
  return groups;
}

function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export function formatTimelineClock(dueMs: number): string {
  return formatClockMinutes(dueMs);
}

/** Compact relative countdown ("now", "in 2m", "in 2h 55m", "in 3d"). */
export function formatCountdown(dueMs: number, nowMs: number): string {
  const diffMin = Math.round((dueMs - nowMs) / 60_000);
  if (diffMin < 1) return "now";
  if (diffMin < 60) return `in ${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  const days = Math.floor(hours / 24);
  return `in ${days}d`;
}

export function countdownUrgency(dueMs: number, nowMs: number): CountdownUrgency {
  const diffMin = (dueMs - nowMs) / 60_000;
  if (diffMin <= 15) return "imminent";
  if (diffMin <= 120) return "soon";
  return "later";
}

/** Multi-token case-insensitive search across title, brief, schedule names,
 *  readable cadence, raw cron, and duty level. */
export function dutyMatchesQuery(thread: DutyThread, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const parts = [
    thread.title,
    DUTY_LEVEL_TEXT[thread.duty.level],
    ...thread.duty.schedules.flatMap((s) => [s.name, s.briefLine, s.cronText, cronInZone(s), s.cron])
  ];
  const haystack = parts.join(" ").toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

const CHECK_RUN_OUTCOMES: ReadonlySet<ScheduleRunOutcome> = new Set([
  "quiet",
  "woke",
  "failed",
  "manual_quiet",
  "manual_woke"
]);

function outcomeToSparkTone(outcome: ScheduleRunOutcome): Exclude<SparkTone, "live"> {
  if (outcome === "failed") return "fail";
  if (outcome === "woke" || outcome === "manual_woke") return "woke";
  return "quiet";
}

/** Up to 6 recent run tones (oldest -> newest) for the card rhythm sparkline. */
export function sparklineTones(schedule: Pick<ScheduleDto, "recentOutcomes" | "lastOutcome" | "running">): SparkTone[] {
  const base: SparkTone[] =
    schedule.recentOutcomes && schedule.recentOutcomes.length > 0
      ? schedule.recentOutcomes.slice(-6).map(outcomeToSparkTone)
      : schedule.lastOutcome && CHECK_RUN_OUTCOMES.has(schedule.lastOutcome)
        ? [outcomeToSparkTone(schedule.lastOutcome)]
        : [];
  if (schedule.running) {
    return [...base.slice(-5), "live"];
  }
  return base;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

function formatClockHHMM(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatUtcOffset(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m === 0 ? `UTC${sign}${h}` : `UTC${sign}${h}:${String(m).padStart(2, "0")}`;
}

/** Returns the start of the local clock hour containing `instantMs`, respecting
 *  both whole-hour and sub-hour (e.g. 30-minute) DST offset transitions. */
function localHourStartAt(instantMs: number): number {
  const dt = new Date(instantMs);
  const candidate =
    instantMs - (dt.getMinutes() * 60_000 + dt.getSeconds() * 1_000 + dt.getMilliseconds());
  if (candidate === instantMs || new Date(candidate).getTimezoneOffset() === dt.getTimezoneOffset()) {
    return candidate;
  }
  const targetOffset = dt.getTimezoneOffset();
  let lo = candidate;
  let hi = instantMs;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (new Date(mid).getTimezoneOffset() === targetOffset) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return lo;
}

/** Advances `nowMs` up to `CLOCK_SKEW_TOLERANCE_MS` when an arrived wake event
 *  already crossed the local hour boundary ahead of the periodic clock tick.
 *  Call with the unfiltered wake list so UI filters never roll the chart clock
 *  backward or drop a selected hour bucket. */
export function resolveWakeClockNowMs(events: readonly DutyWakeEventDto[], nowMs: number): number {
  const ceilingMs = nowMs + CLOCK_SKEW_TOLERANCE_MS;
  let effectiveNowMs = nowMs;
  for (const ev of events) {
    const ms = Date.parse(ev.startedAt);
    if (Number.isFinite(ms) && ms > effectiveNowMs && ms <= ceilingMs) {
      effectiveNowMs = ms;
    }
  }
  return effectiveNowMs;
}

/** Chronological clock-aligned hourly buckets spanning the full rolling 24h
 *  window `[nowMs - 24h, nowMs]` (oldest on the left, current local hour on the
 *  far right). Walking backward via local-hour boundaries preserves exact clock
 *  alignment across whole-hour and sub-hour DST transitions, and each bucket
 *  records exact `eventIds` plus coverage state when the server slice is capped. */
export function computeWakeHourlyDensity(
  events: readonly DutyWakeEventDto[],
  nowMs: number,
  windowCoverage?: { complete24h: boolean; coveredSince: string | null; clockResolved?: boolean }
): WakeHourlyDensityBucket[] {
  const effectiveNowMs = windowCoverage?.clockResolved ? nowMs : resolveWakeClockNowMs(events, nowMs);
  const nowDate = new Date(effectiveNowMs);
  const cutoffMs = effectiveNowMs - DAY_MS;
  const todayKey = localDayKey(nowDate);
  const yesterdayKey = localDayKey(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1));
  const coveredSinceMs =
    windowCoverage && !windowCoverage.complete24h && windowCoverage.coveredSince
      ? Date.parse(windowCoverage.coveredSince)
      : NaN;
  const truncated = Number.isFinite(coveredSinceMs) && coveredSinceMs > cutoffMs;

  const currentStartMs = localHourStartAt(effectiveNowMs);
  const rawSlots: Array<{ startMs: number; endMs: number }> = [
    { startMs: currentStartMs, endMs: effectiveNowMs + 1 }
  ];
  let cursorEndMs = currentStartMs;
  while (cursorEndMs > cutoffMs) {
    const startMs = localHourStartAt(cursorEndMs - 1);
    rawSlots.push({ startMs, endMs: cursorEndMs });
    if (startMs >= cursorEndMs) break;
    cursorEndMs = startMs;
  }
  rawSlots.reverse();

  const slotDates = rawSlots.map((slot) => new Date(slot.startMs));
  const slotDayHourCounts = new Map<string, number>();
  for (const dt of slotDates) {
    const key = `${localDayKey(dt)}:${dt.getHours()}:${dt.getMinutes()}`;
    slotDayHourCounts.set(key, (slotDayHourCounts.get(key) ?? 0) + 1);
  }

  const buckets: WakeHourlyDensityBucket[] = rawSlots.map((slot, idx) => {
    const { startMs, endMs } = slot;
    const slotDate = slotDates[idx]!;
    const windowSlotStartMs = Math.max(startMs, cutoffMs);
    const windowStartDate = new Date(windowSlotStartMs);
    const dayKey = localDayKey(windowStartDate);
    const isYesterday = dayKey !== todayKey;
    const dayPrefix =
      dayKey === todayKey
        ? ""
        : dayKey === yesterdayKey
          ? "Yesterday "
          : `${formatCalendarDate(windowSlotStartMs, effectiveNowMs)} `;
    const slotKey = `${localDayKey(slotDate)}:${slotDate.getHours()}:${slotDate.getMinutes()}`;
    const isRepeatedHour = (slotDayHourCounts.get(slotKey) ?? 0) > 1;

    let label: string;
    if (idx === 0 && windowSlotStartMs > startMs) {
      const endDate = new Date(endMs);
      if (windowStartDate.getTimezoneOffset() !== endDate.getTimezoneOffset()) {
        label = `${dayPrefix}${formatClockHHMM(windowStartDate)} (${formatUtcOffset(windowStartDate)})–${formatClockHHMM(endDate)} (${formatUtcOffset(endDate)})`;
      } else {
        const offsetSuffix = isRepeatedHour ? ` (${formatUtcOffset(windowStartDate)})` : "";
        label = `${dayPrefix}${formatClockHHMM(windowStartDate)}–${formatClockHHMM(endDate)}${offsetSuffix}`;
      }
    } else {
      const offsetSuffix = isRepeatedHour ? ` (${formatUtcOffset(slotDate)})` : "";
      label = `${dayPrefix}${formatClockHHMM(slotDate)}${offsetSuffix}`;
    }

    let coverage: WakeHourCoverage = "complete";
    if (truncated) {
      if (endMs <= coveredSinceMs) coverage = "uncovered";
      else if (windowSlotStartMs < coveredSinceMs) coverage = "partial";
    }
    return {
      hour: slotDate.getHours(),
      startMs,
      isYesterday,
      label,
      count: 0,
      failedCount: 0,
      coverage,
      eventIds: new Set<number>(),
      titles: []
    };
  });

  for (const ev of events) {
    const ms = Date.parse(ev.startedAt);
    if (!Number.isFinite(ms) || ms < cutoffMs || ms > effectiveNowMs) continue;
    let lo = 0;
    let hi = rawSlots.length - 1;
    let idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const slot = rawSlots[mid]!;
      if (ms < slot.startMs) {
        hi = mid - 1;
      } else if (ms >= slot.endMs) {
        lo = mid + 1;
      } else {
        idx = mid;
        break;
      }
    }
    if (idx === -1) continue;
    const bucket = buckets[idx]!;
    bucket.count += 1;
    if (ev.outcome === "failed") bucket.failedCount += 1;
    bucket.eventIds.add(ev.id);
    if (!bucket.titles.includes(ev.threadTitle)) {
      bucket.titles.push(ev.threadTitle);
    }
  }
  return buckets;
}

/** Groups newest-first wake events by the reader's local calendar day. */
export function groupWakesByDay(events: readonly DutyWakeEventDto[], nowMs: number): WakeDayGroup[] {
  const nowDate = new Date(nowMs);
  const todayKey = localDayKey(nowDate);
  const yesterdayKey = localDayKey(new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1));

  const groups: WakeDayGroup[] = [];
  for (const ev of events) {
    const ms = Date.parse(ev.startedAt);
    if (!Number.isFinite(ms)) continue;
    const dt = new Date(ms);
    const dayKey = localDayKey(dt);
    let group = groups[groups.length - 1];
    if (!group || group.dayKey !== dayKey) {
      const dateLabel = formatCalendarDate(ms, nowMs);
      const label =
        dayKey === todayKey
          ? `Today · ${dateLabel}`
          : dayKey === yesterdayKey
            ? `Yesterday · ${dateLabel}`
            : `${SHORT_WEEKDAYS[dt.getDay()]} · ${dateLabel}`;
      group = { dayKey, label, items: [] };
      groups.push(group);
    }
    group.items.push(ev);
  }
  return groups;
}

/** Semantic status badge for a past wake event (check failure or correlated
 *  duty report outcome). */
export function wakeBadge(event: Pick<DutyWakeEventDto, "outcome" | "reportOutcome">): WakeBadge {
  if (event.outcome === "failed") return { label: "Failed", tone: "failed" };
  if (event.reportOutcome === "sent" || event.reportOutcome === "told_by_wait") {
    return { label: "Reported", tone: "reported" };
  }
  if (event.reportOutcome === "no_report") return { label: "No report", tone: "no_report" };
  if (event.reportOutcome === "owner_note") return { label: "Noted", tone: "noted" };
  return { label: "Woke", tone: "woke" };
}

/** Compact single-line summary extracted from a check script's trigger output. */
export function wakeSummaryLine(line: string): string {
  for (const raw of line.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** Multi-token case-insensitive search across a wake event's thread title,
 *  schedule name, trigger line, badge label, and manual indicator. */
export function wakeMatchesQuery(event: DutyWakeEventDto, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const badge = wakeBadge(event);
  const haystack = [
    event.threadTitle,
    event.scheduleName,
    event.line,
    badge.label,
    event.outcome === "manual_woke" ? "manual" : ""
  ]
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}
