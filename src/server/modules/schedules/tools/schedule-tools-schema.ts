import { z } from "zod";

// Fixed wording the model reads: change it deliberately.

const NAME = "Short user-visible name (<=80 chars; service + what is checked).";
const CRON = '5-field cron (min hour dom mon dow, e.g. "0 9 * * *"); ticks <1m apart are skipped.';
const TIMEZONE = 'IANA time zone (e.g. "America/New_York"); defaults to machine zone.';
const CHECK = 'Bash script (<=64 KB) run in an isolated per-schedule scratch cwd. Env: $MANDATE_CHECK_STATE (prior state file), $MANDATE_DUE_AT, $MANDATE_LAST_RUN_AT. Last stdout line must be JSON: {"wake": true|false, "message"?: string, "state"?: object, "items"?: [{"id": string, "title"?: string, "version"?: string}]}. Omit "items" when waking without items ("items": [] suppresses wake). Already-delivered items re-wake only if version changes. Non-zero exit/timeout/bad JSON fails. "state" (<=16 KB) persists only on success — keep dedup state there, not in ad-hoc files.';
const CHECK_TIMEOUT = 'Per-run timeout: "1s" to "10m" (default "60s").';
const BRIEF = "Duty thread instructions (<=4000 chars), shown on every wake.";
const LEVEL = '"investigate" (default: no code changes unless user asks) or "fix_for_review" (fix on branch/PR for review; no deploy). Shared across the duty thread.';
const THREAD = '{"newTitle": "..."} for a new duty thread, or {"threadId": "..."} to attach to an existing one.';

// "" is a model's way of giving no value: it means no level.
const level = z.enum(["investigate", "fix_for_review", ""]);

/** One tool for all schedule operations (`list`, `create`, `update`, `pause`,
 *  `resume`, `run_now`, `delete`). Every field besides `action` is nullable and
 *  optional because models fill fields they do not mean. */
export const schedulesParams = z.object({
  action: z.enum(["list", "create", "update", "pause", "resume", "run_now", "delete"]),
  id: z.string().nullable().optional().describe("Schedule id (update/pause/resume/run_now/delete). With pause/resume, give either id or all: true, not both."),
  all: z.boolean().nullable().optional().describe("With pause/resume: target all schedules (mutually exclusive with id)."),
  paused: z.boolean().nullable().optional().describe("Create only: save paused (requires reason)."),
  reason: z.string().nullable().optional().describe("Short user-visible reason (pause or paused create)."),
  name: z.string().nullable().optional().describe(NAME),
  cron: z.string().nullable().optional().describe(CRON),
  timezone: z.string().nullable().optional().describe(TIMEZONE),
  check: z.string().nullable().optional().describe(CHECK),
  checkTimeout: z.string().nullable().optional().describe(CHECK_TIMEOUT),
  brief: z.string().nullable().optional().describe(BRIEF),
  level: level.nullable().optional().describe(LEVEL),
  thread: z.object({
    newTitle: z.string().nullable().optional(),
    threadId: z.string().nullable().optional()
  }).nullable().optional().describe(`Create only: ${THREAD}`),
  resetState: z.boolean().nullable().optional().describe("Update only: clear saved state so next run is a baseline.")
});
