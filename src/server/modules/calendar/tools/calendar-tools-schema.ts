import { z } from "zod";

// Fixed wording the model reads: change it deliberately.

/** One tool with an action. Every field but the action is optional, and a
 *  blank counts as not given, `until` too (an end goes by adding the entry
 *  again): a model fills the fields it does not mean. */
export const calendarParams = z.object({
  action: z.enum(["add", "update", "remove", "read"]),
  id: z.string().nullable().optional().describe("Entry id (update/remove/read one)."),
  title: z.string().nullable().optional().describe("Short user-visible title (<=120 chars) in their language."),
  note: z.string().nullable().optional().describe("Self-contained instruction (<=2000 chars) delivered to you when due."),
  at: z.string().nullable().optional().describe("Once: relative ('30m','2h','3d') or ISO with TZ ('2026-05-22T10:30:00+08:00'); 1m..1y ahead."),
  repeat: z.string().nullable().optional().describe('Repeat: 5-field cron (e.g. "0 9 * * 1"); at most hourly.'),
  timezone: z.string().nullable().optional().describe('IANA zone for repeat (e.g. "America/New_York"; default machine zone).'),
  until: z.string().nullable().optional().describe("Optional repeat end day (YYYY-MM-DD). Cannot be cleared via update (remove and re-add instead)."),
  paused: z.boolean().nullable().optional().describe("Update repeat: true pauses, false resumes."),
  skip: z.string().nullable().optional().describe("Update repeat: skip one day (YYYY-MM-DD)."),
  from: z.string().nullable().optional().describe("Read range start (YYYY-MM-DD, default today)."),
  to: z.string().nullable().optional().describe("Read range end (YYYY-MM-DD, <=92d after from, default +7d).")
});
