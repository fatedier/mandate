import { z } from "zod";

const DESCRIPTION_HELP =
  "For send_keys: what these keys do, in active voice and plain words. The user reads this in place of the " +
  "keys, so do not repeat them or the text typed; say what it is for. Keep it brief, 5-10 words: " +
  "[\"C-c\"] -> \"Stop the dev server\"; [\"-l\", \"bun run dev --port 4180\"] -> " +
  "\"Type the command to start the dev server\"; [\"Enter\"] after it -> \"Start the dev server\"; " +
  "[\"-l\", \"Review the uncommitted changes\"] to an agent -> \"Type a review request for Codex\"; " +
  "[\"Enter\"] after it -> \"Submit the review request\"; " +
  "[\"y\", \"Enter\"] -> \"Confirm the prompt\". " +
  "For spawn or set_metadata: the pane's intended purpose and whether it is safe to close.";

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
  args: z.array(z.string()).nullable().optional().describe(
    "For send_keys: non-empty array of tmux send-keys arguments. Mandate adds `-t <paneId>`, so do not include `-t` or `--target-pane` before `--`."
  ),
  cwd: z.string().nullable().optional().describe(
    "For spawn: initial working directory; defaults to the worker's working dir."
  ),
  direction: z.enum(["right", "down"]).nullable().optional().describe(
    "For spawn: split direction ('right' or 'down'). If omitted, Mandate chooses a sensible direction."
  ),
  targetPaneId: z.string().nullable().optional().describe(
    "For spawn: existing pane id to split beside. If omitted, Mandate splits the largest pane."
  ),
  name: z.string().max(80).nullable().optional().describe(
    "For spawn or set_metadata: short stable pane name such as Codex, Tests, Dev server, or Scratch. In set_metadata, an empty string clears the name."
  ),
  description: z.string().max(1000).nullable().optional().describe(DESCRIPTION_HELP)
}).strict();
