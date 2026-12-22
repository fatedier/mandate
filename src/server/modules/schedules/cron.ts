import { Cron } from "croner";

/** A schedule request Mandate will not take, with what is wrong; tools
 *  return its message to the agent. */
export class ScheduleRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScheduleRefusal";
  }
}

function compile(cron: string, timezone: string): Cron {
  try {
    return new Cron(cron.trim(), { timezone, paused: true, mode: "5-part" });
  } catch (err) {
    throw new ScheduleRefusal(`not a 5-field cron expression (minute hour day-of-month month day-of-week): ${message(err)}`);
  }
}

/** The job's first due time strictly after `after`; null when it is never due again. */
function stepAfter(job: Cron, timezone: string, after: Date): Date | null {
  let probe = after;
  // In the hour the clocks repeat, croner can answer with the hour's first
  // pass, already behind `after`; asking again an hour on gets past it (that
  // hour's second pass is skipped, once a year).
  for (let tries = 0; tries < 48; tries++) {
    let next: Date | null;
    try {
      next = job.nextRun(probe);
    } catch (err) {
      throw new ScheduleRefusal(`not a time zone: ${timezone} (${message(err)})`);
    }
    if (!next) break;
    if (next.getTime() > after.getTime()) return next;
    probe = new Date(Math.max(probe.getTime(), next.getTime()) + HOUR_MS);
  }
  return null;
}

/** The first due time strictly after `after`: a standard 5-field cron in an
 *  IANA zone. Parsing and the calendar (DST included) are croner's. */
export function nextDue(cron: string, timezone: string, after: Date): Date {
  const next = stepAfter(compile(cron, timezone), timezone, after);
  if (!next) throw new ScheduleRefusal(`the cron "${cron}" is never due again`);
  return next;
}

/** The due times strictly after `after` and before `beforeMs`, in order, at
 *  most `max` of them: the cron parsed once, stepped as `nextDue` steps. */
export function dueTimesAfter(cron: string, timezone: string, after: Date, beforeMs: number, max: number): number[] {
  const job = compile(cron, timezone);
  const times: number[] = [];
  let probe = after;
  while (times.length < max) {
    const next = stepAfter(job, timezone, probe);
    if (!next || next.getTime() >= beforeMs) break;
    times.push(next.getTime());
    probe = next;
  }
  return times;
}

const HOUR_MS = 3_600_000;

const INT = /^\d{1,2}$/;
const DAY_BY_TOKEN: Record<string, string> = {
  "0": "Sun", "1": "Mon", "2": "Tue", "3": "Wed", "4": "Thu", "5": "Fri", "6": "Sat", "7": "Sun",
  SUN: "Sun", MON: "Mon", TUE: "Tue", WED: "Wed", THU: "Thu", FRI: "Fri", SAT: "Sat"
};

function parseIntIn(field: string, min: number, max: number): number | null {
  if (!INT.test(field)) return null;
  const n = Number(field);
  return n >= min && n <= max ? n : null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const clock = (h: number, m: number) => `${pad2(h)}:${pad2(m)}`;

function isWeekdays(dow: string): boolean {
  const upper = dow.toUpperCase();
  return upper === "1-5" || upper === "MON-FRI";
}

function parseHourRange(field: string): { start: number; end: number; step: number } | null {
  const single = parseIntIn(field, 0, 23);
  if (single !== null) return { start: single, end: single, step: 1 };
  const match = /^(\d{1,2})-(\d{1,2})(?:\/(\d{1,2}))?$/.exec(field);
  if (!match) return null;
  const start = parseIntIn(match[1]!, 0, 23);
  const end = parseIntIn(match[2]!, 0, 23);
  const step = match[3] ? parseIntIn(match[3], 1, 23) : 1;
  if (start === null || end === null || step === null || start > end) return null;
  return { start, end, step };
}

/** The cron in words where it has one of a few common shapes; otherwise
 *  the expression itself. For display only. */
export function describeCron(cron: string): string {
  const trimmed = cron.trim().split(/\s+/);
  const [minute = "", hour = "", dom = "", month = "", dow = ""] = trimmed;
  const raw = `cron ${trimmed.join(" ")}`;
  if (trimmed.length !== 5 || dom !== "*" || month !== "*") return raw;

  const minVal = parseIntIn(minute, 0, 59);
  const hourVal = parseIntIn(hour, 0, 23);
  const weekdays = isWeekdays(dow);
  const everyDay = dow === "*";

  // Fixed time: Daily / Weekdays / single or comma-separated days of week (Mon 09:00, Tue, Fri 05:30).
  if (minVal !== null && hourVal !== null) {
    const time = clock(hourVal, minVal);
    if (everyDay) return `Daily ${time}`;
    if (weekdays) return `Weekdays ${time}`;
    const dayTokens = dow.split(",");
    const days: string[] = [];
    for (const token of dayTokens) {
      const day = DAY_BY_TOKEN[token.toUpperCase()];
      if (!day) return raw;
      if (!days.includes(day)) days.push(day);
    }
    if (days.length > 0) return `${days.join(", ")} ${time}`;
    return raw;
  }

  // Only "*" or weekdays for repeating hourly/minute schedules.
  if (!everyDay && !weekdays) return raw;
  const withPrefix = (body: string) => (weekdays ? `Weekdays, ${body[0]!.toLowerCase()}${body.slice(1)}` : body);

  // Every minute (*), every N minutes (*/N), or offset stepped range (3-58/5).
  let minStep: { start: number; end: number; step: number } | null = null;
  if (minute === "*") {
    minStep = { start: 0, end: 59, step: 1 };
  } else {
    const everyMin = /^\*\/(\d{1,2})$/.exec(minute);
    if (everyMin) {
      const step = parseIntIn(everyMin[1]!, 1, 59);
      if (step === null) return raw;
      minStep = { start: 0, end: 59, step };
    } else {
      const rangedMin = /^(\d{1,2})-(\d{1,2})\/(\d{1,2})$/.exec(minute);
      if (rangedMin) {
        const start = parseIntIn(rangedMin[1]!, 0, 59);
        const end = parseIntIn(rangedMin[2]!, 0, 59);
        const step = parseIntIn(rangedMin[3]!, 1, 59);
        if (start === null || end === null || step === null || start >= end) return raw;
        const last = start + Math.floor((end - start) / step) * step;
        // Only describe as "Every N min" when the range wraps across the hour
        // at the same cadence (e.g. 3-58/5 -> :03,:08,...,:58), not a partial
        // sub-hour window like 10-20/5.
        if (start >= step || last + step < 60) return raw;
        minStep = { start, end, step };
      }
    }
  }
  if (minStep) {
    const lastMin = minStep.start + Math.floor((minStep.end - minStep.start) / minStep.step) * minStep.step;
    if (hour === "*") {
      if (minStep.start === 0 && minStep.end === 59) return withPrefix(`Every ${minStep.step} min`);
      return raw;
    }
    const range = parseHourRange(hour);
    if (range && range.step === 1) {
      return withPrefix(`Every ${minStep.step} min, ${clock(range.start, minStep.start)}–${clock(range.end, lastMin)}`);
    }
    return raw;
  }

  // Fixed minute with hourly / stepped / windowed hours (e.g. 5 9-21/3 * * *).
  if (minVal !== null) {
    if (hour === "*") return withPrefix(minVal === 0 ? "Hourly" : `Hourly at :${pad2(minVal)}`);
    const everyHour = /^\*\/(\d{1,2})$/.exec(hour);
    if (everyHour) {
      const step = parseIntIn(everyHour[1]!, 1, 23);
      if (step === null) return raw;
      if (step === 1) return withPrefix(minVal === 0 ? "Hourly" : `Hourly at :${pad2(minVal)}`);
      if (minVal === 0) return withPrefix(`Every ${step}h`);
      const lastHour = Math.floor(23 / step) * step;
      return withPrefix(`Every ${step}h, ${clock(0, minVal)}–${clock(lastHour, minVal)}`);
    }
    const range = parseHourRange(hour);
    if (range) {
      const lastHour = range.start + Math.floor((range.end - range.start) / range.step) * range.step;
      const head = range.step === 1 ? "Hourly" : `Every ${range.step}h`;
      return withPrefix(`${head}, ${clock(range.start, minVal)}–${clock(lastHour, minVal)}`);
    }
  }

  return raw;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
