import { z } from "zod";

export const params = z.object({
  command: z.string().min(1),
  // Read by the chat, not by the handler: the transcript shows this instead of
  // the command, which is often unreadable at a glance. Optional. Its
  // description says what to say, what not to repeat, how long, with examples.
  description: z.string().optional().describe(
    "5-10 word verb-led summary shown in chat instead of the raw command (no flags or file paths; e.g. 'Run composer tests', 'Rebase branch onto main')."
  ),
  cwd: z.string().optional(),
  // The unit is stated where the model reads it: told only "30s", models
  // passed 30, which ran as 30 ms.
  timeout: z.number().int().positive().max(600000).optional().describe(
    "Timeout in milliseconds (default 60000, max 600000)."
  )
});

/** The shell of an agent whose commands can run in the background: workers,
 *  managers and the personal agent. */
export const backgroundParams = params.extend({
  run_in_background: z.boolean().optional().describe(
    "Run in background (returns taskId immediately, wakes on exit; no `&` needed; for non-interactive commands)."
  ),
  timeout: z.number().int().positive().max(600000).optional().describe(
    "Foreground timeout in ms (default 30000, max 600000; auto-backgrounds at timeout, ignored with run_in_background)."
  )
});

/** A shell whose foreground lasts a fixed time: no timeout to set. */
export const fixedForegroundParams = backgroundParams.omit({ timeout: true });
