import { z } from "zod";

const DESCRIPTION_HELP =
  "For send_keys: 5-10 word active-voice summary shown instead of raw keys (e.g. 'Stop the dev server', 'Submit the review request', 'Confirm the prompt'). " +
  "For spawn or set_metadata: pane purpose and whether it is safe to close.";

/** One tool with an action. Every field but the action is optional, and null
 *  counts as not given: a model fills fields it does not mean. Strict so
 *  unknown keys such as `command` are refused. */
export const panesParams = z.object({
  action: z.enum(["list", "status", "read", "spawn", "set_metadata", "send_keys", "kill"]),
  paneId: z.string().nullable().optional().describe(
    "For status, read, set_metadata, send_keys, or kill: target pane id (from list)."
  ),
  lines: z.number().int().positive().max(2000).nullable().optional().describe(
    "For read: number of tail lines to capture (default 200, max 2000)."
  ),
  args: z.array(z.string()).nullable().optional().describe("For send_keys: tmux send-keys args without `-t`/`--target-pane`."),
  cwd: z.string().nullable().optional().describe("For spawn: initial cwd (default worker dir)."),
  direction: z.enum(["right", "down"]).nullable().optional().describe("For spawn: split direction ('right' or 'down')."),
  targetPaneId: z.string().nullable().optional().describe("For spawn: pane id to split beside (default largest)."),
  name: z.string().max(80).nullable().optional().describe("For spawn/set_metadata: short stable pane name (\"\" clears on set_metadata)."),
  description: z.string().max(1000).nullable().optional().describe(DESCRIPTION_HELP)
}).strict();
