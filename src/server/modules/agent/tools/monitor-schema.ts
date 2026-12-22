import { z } from "zod";

// How long the screen must stay unchanged is Mandate's (30s), not the agent's:
// agents set it to how long the work would take, however it was worded, and
// no other agent tool lets the model choose its quiet window. A call's
// unchangedFor is dropped.
export const workerPane = z.object({
  paneId: z.string().min(1).describe("Tmux pane id (e.g. %175, from panes list).")
});

export const managerPane = workerPane.extend({
  workerId: z.string().min(1).describe("Worker id (from workers list/status).")
});

export const command = z.object({
  run: z.string().min(1).describe("Shell command run in cwd."),
  every: z.string().min(1).describe("Interval 1m..6h (e.g. '1m', '5m', '1h'); a value outside runs at the nearest bound."),
  wakeWhen: z.enum(["changed", "succeeds"]).nullable().optional().describe("'changed' (default) or 'succeeds' (exit 0)."),
  // Required for command monitors: the chat shows it in place of the command,
  // and the wake message names it.
  description: z.string().trim().min(1).describe(
    "5-10 word user-facing label (e.g. \"CI checks on PR 123\")."
  )
});

/** One tool with an action (`register`, `list`, `cancel`). Every field but the
 *  action is nullable/optional because models fill fields they do not mean. */
export const params = (pane: typeof workerPane | typeof managerPane) => z.object({
  action: z.enum(["register", "list", "cancel"]),
  pane: pane.nullable().optional().describe("Register: tmux pane target ({ paneId } or { workerId, paneId } for managers)."),
  command: command.nullable().optional().describe("Register: command monitor target."),
  timeout: z.string().nullable().optional().describe("Register: timeout (pane default 30m/max 2h; command default 24h/max 7d, >= every)."),
  note: z.string().max(600).nullable().optional().describe("Register (required, <=600 chars): why you wait and what to do when woken."),
  monitorId: z.string().nullable().optional().describe("Cancel (required): monitorId from register/list.")
});

/** The monitor tool's input as each kind of agent is offered it: a worker
 *  names its own panes; a manager may name a worker's; the personal agent has
 *  no panes and watches commands only. */
export const workerMonitorParams = params(workerPane);
export const managerMonitorParams = params(managerPane);
export const personalMonitorParams = z.object({
  action: z.enum(["register", "list", "cancel"]),
  command: command.nullable().optional().describe("Register (required): command monitor target."),
  timeout: z.string().nullable().optional().describe("Register: timeout (default 24h, max 7d, >= every)."),
  note: z.string().max(600).nullable().optional().describe("Register (required, <=600 chars): why you wait and what to do when woken."),
  monitorId: z.string().nullable().optional().describe("Cancel (required): monitorId from register/list.")
});
