import { z } from "zod";

// One tool with an action (`schedule`, `list`, `cancel`) and one time field
// (`when`). Every field besides `action` is nullable/optional at the object
// level because models fill irrelevant fields with null/blank, while
// superRefine enforces action-specific required fields so invalid calls still
// fail parameter validation (`isError: true`) and trip repeated-failure stops.
export const alarmsParams = z.object({
  action: z.enum(["schedule", "list", "cancel"]),
  when: z.string().nullable().optional().describe(
    "Schedule (required): relative ('30m', '2h', '1d') or ISO time with timezone ('2026-05-22T10:30:00+08:00'); 1s..30d from now."
  ),
  note: z.string().max(600).nullable().optional().describe(
    "Schedule (required, <=600 chars): what to do when woken."
  ),
  includeFired: z.boolean().nullable().optional().describe(
    "List: include fired/canceled alarms (default false)."
  ),
  alarmId: z.string().nullable().optional().describe(
    "Cancel (required): pending alarmId."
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
