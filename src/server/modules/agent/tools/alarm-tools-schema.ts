import { z } from "zod";

// One tool with an action (`schedule`, `list`, `cancel`) and one time field
// (`when`). Every field besides `action` is nullable/optional at the object
// level because models fill irrelevant fields with null/blank, while
// superRefine enforces action-specific required fields so invalid calls still
// fail parameter validation (`isError: true`) and trip repeated-failure stops.
export const alarmsParams = z.object({
  action: z.enum(["schedule", "list", "cancel"]),
  when: z.string().nullable().optional().describe(
    "For schedule (required): when to wake. Use a relative duration like '30m', '2h', '1d', or an absolute ISO time with timezone like '2026-05-22T10:30:00+08:00'. Range: 1 second to 30 days from now."
  ),
  note: z.string().max(600).nullable().optional().describe(
    "For schedule (required): why you're scheduling this wake — included in the alarm message so future-you knows what to do."
  ),
  includeFired: z.boolean().nullable().optional().describe(
    "For list: include fired/canceled alarms in addition to pending ones (default false)."
  ),
  alarmId: z.string().nullable().optional().describe(
    "For cancel (required): id of the pending alarm to cancel (from schedule or list)."
  )
}).superRefine((data, ctx) => {
  if (data.action === "schedule") {
    if (!data.when || !data.when.trim()) {
      ctx.addIssue({ code: "custom", path: ["when"], message: "when is required for action 'schedule'" });
    }
    if (!data.note || !data.note.trim()) {
      ctx.addIssue({ code: "custom", path: ["note"], message: "note is required for action 'schedule'" });
    }
  } else if (data.action === "cancel") {
    if (!data.alarmId || !data.alarmId.trim()) {
      ctx.addIssue({ code: "custom", path: ["alarmId"], message: "alarmId is required for action 'cancel'" });
    }
  }
});
