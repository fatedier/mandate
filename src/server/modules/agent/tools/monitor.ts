import { z } from "zod";
import type { AgentScope } from "../agent-store.js";
import type { ToolContext, ToolDefinition } from "../tool-registry.js";
import type { WorkersStore } from "../../workers/workers-store.js";
import type { ProjectsStore } from "../../projects/projects-store.js";
import { PANE_MONITOR_LIMITS, type PaneMonitorManager } from "../pane-monitor-manager.js";
import { COMMAND_MONITOR_LIMITS, CommandMonitorRefusal, type CommandMonitorManager } from "../command-monitor-manager.js";
import { formatDurationShort, parseDurationMs } from "../../../../shared/duration-short.js";
import { assertReadInScope } from "../tool-scope.js";
import { resolvePaneWindowKey } from "./pane-monitor-target.js";
import { managerMonitorParams, managerPane, params, personalMonitorParams, workerMonitorParams } from "./monitor-schema.js";

type MonitorParams = z.infer<ReturnType<typeof params>> & { pane?: z.infer<typeof managerPane> | null };

const COMMAND_GUIDANCE =
  "  Prefer `wakeWhen: \"succeeds\"` (exit 0 on any terminal state, including crashes/failures). " +
  "Keep stderr visible so real errors auto-stop after 5 failures (redirect `2>/dev/null` only for known harmless noise). " +
  "Print a short live status on stdout so the first probe verifies the query. " +
  "Use `\"changed\"` only for unknown future changes and print stable fields only (no times/durations — output changing within 3s is refused; add `|| true` if non-zero is normal).\n";

const DESCRIPTION =
  "Zero-cost background monitors on YOUR OWN thread. Actions:\n" +
  "- `register`: `note` + exactly one of `pane` (wakes after 30s unchanged screen) or `command` (runs immediately, then every `1m`..`6h`, for CI/PRs/deploys).\n" +
  COMMAND_GUIDANCE +
  "  One-shot: re-registering same pane updates `timeout` only; same command+cwd updates in place (including `note`) when `every`/`timeout`/`wakeWhen` change, else returns `already_registered` (cancel + re-register to change only `note`). Stop and wait after registering.\n" +
  "- `list` / `cancel`: list pending monitors or cancel by `monitorId`.";

const PERSONAL_DESCRIPTION =
  "Zero-cost background command monitors on YOUR OWN thread. Actions:\n" +
  "- `register`: `command` (runs immediately, then every `1m`..`6h`, for CI/PRs/deploys) + `note`.\n" +
  COMMAND_GUIDANCE +
  "  One-shot: re-registering same command+cwd updates in place (including `note`) when `every`/`timeout`/`wakeWhen` change, else returns `already_registered` (cancel + re-register to change only `note`). Stop and wait after registering.\n" +
  "- `list` / `cancel`: list pending monitors or cancel by `monitorId`.";

const given = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

const exactGiven = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

export function buildMonitorTools(deps: {
  scope: AgentScope;
  paneMonitorManager?: PaneMonitorManager;
  commandMonitorManager?: CommandMonitorManager;
  projectsStore?: ProjectsStore;
  workersStore?: WorkersStore;
}): ToolDefinition[] {
  const isPersonal = deps.scope === "personal";
  const monitor: ToolDefinition<MonitorParams, unknown> = {
    name: "monitor",
    description: isPersonal ? PERSONAL_DESCRIPTION : DESCRIPTION,
    parameters: (isPersonal ? personalMonitorParams : deps.scope === "worker" ? workerMonitorParams : managerMonitorParams) as z.ZodType<MonitorParams>,
    handler: async (args, ctx) => {
      switch (args.action) {
        case "list":
          return {
            monitors: [
              ...(isPersonal ? [] : (deps.paneMonitorManager?.list(ctx.threadId) ?? []).map((w) => ({
                monitorId: w.id, kind: "pane", paneId: w.paneId, windowKey: w.windowKey, unchangedFor: formatDurationShort(w.stableMs),
                note: w.note, createdAt: new Date(w.createdAtMs).toISOString(), timeoutAt: new Date(w.timeoutAtMs).toISOString()
              }))),
              ...(deps.commandMonitorManager?.list(ctx.threadId) ?? []).map((m) => ({
                monitorId: m.id, kind: "command", command: m.command, cwd: m.cwd, every: formatDurationShort(m.everyMs), wakeWhen: m.wakeWhen,
                description: m.description, note: m.note, createdAt: m.createdAt, timeoutAt: m.timeoutAt, nextRunAt: m.nextRunAt,
                lastRunAt: m.lastRunAt, consecutiveFailures: m.consecutiveFailures
              }))
            ]
          };
        case "cancel": {
          const monitorId = exactGiven(args.monitorId);
          if (!monitorId) return { error: "monitorId is required for action 'cancel'" };
          const found = (isPersonal ? undefined : deps.paneMonitorManager?.cancel(monitorId, ctx.threadId)?.id)
            ?? deps.commandMonitorManager?.cancel(monitorId, ctx.threadId)?.id;
          return found ? { ok: true, monitorId: found } : { error: `monitor not found: ${monitorId}` };
        }
        case "register":
          return handleRegister(args, ctx, deps, isPersonal);
      }
    }
  };
  return [monitor];
}

async function handleRegister(
  args: MonitorParams,
  ctx: ToolContext,
  deps: {
    scope: AgentScope;
    paneMonitorManager?: PaneMonitorManager;
    commandMonitorManager?: CommandMonitorManager;
    projectsStore?: ProjectsStore;
    workersStore?: WorkersStore;
  },
  isPersonal: boolean
): Promise<unknown> {
  if (isPersonal) {
    if (args.pane) return { error: "pane monitors are not available here" };
    if (!args.command) return { error: "monitor requires command" };
  } else if (Boolean(args.pane) === Boolean(args.command)) {
    return { error: "monitor takes exactly one of pane or command" };
  }
  const note = exactGiven(args.note);
  if (!note) return { error: "note is required for action 'register'" };
  const timeout = given(args.timeout);

  if (args.pane) {
    if (!deps.paneMonitorManager) return { error: "pane monitors are not available here" };
    const timeoutMs = timeout ? parseDurationMs(timeout) : PANE_MONITOR_LIMITS.defaultTimeoutMs;
    if (timeoutMs === null || timeoutMs < 1000) return { error: "timeout must be a duration like '30m'" };
    if (timeoutMs > PANE_MONITOR_LIMITS.maxTimeoutMs) return { error: "a pane monitor's timeout is at most 2h" };
    const result = deps.paneMonitorManager.register({
      ownerThreadId: ctx.threadId,
      windowKey: resolvePaneWindowKey(ctx, args.pane, deps),
      paneId: args.pane.paneId,
      timeoutMs,
      note
    });
    return { status: result.status, monitorId: result.monitorId, kind: "pane", unchangedFor: formatDurationShort(result.stableMs), timeoutAt: result.timeoutAt };
  }
  const cmd = args.command!;
  if (!deps.commandMonitorManager) return { error: "command monitors are not available here" };
  const description = given(cmd.description);
  if (!description) throw new Error("command.description is required for action 'register'");
  let everyMs = parseDurationMs(cmd.every);
  if (everyMs === null) return { error: "every must be a duration like '5m'" };
  // Out-of-range intervals are run at the nearest bound, not refused: models
  // often ask for seconds-level polling, which the 1m floor exists to stop.
  const L = COMMAND_MONITOR_LIMITS;
  const requestedEveryMs = everyMs;
  everyMs = Math.min(Math.max(everyMs, L.minEveryMs), L.maxEveryMs);
  const everyAdjusted = everyMs !== requestedEveryMs
    ? { everyAdjusted: `every ${cmd.every.trim()} is outside ${formatDurationShort(L.minEveryMs)}..${formatDurationShort(L.maxEveryMs)}; runs every ${formatDurationShort(everyMs)}` }
    : {};
  const timeoutMs = timeout ? parseDurationMs(timeout) : COMMAND_MONITOR_LIMITS.defaultTimeoutMs;
  if (timeoutMs === null) return { error: "timeout must be a duration like '24h'" };
  const wakeWhen = cmd.wakeWhen ?? "changed";
  try {
    const result = await deps.commandMonitorManager.register({
      ownerThreadId: ctx.threadId,
      command: cmd.run,
      cwd: defaultCwd(ctx),
      everyMs,
      wakeWhen,
      timeoutMs,
      note,
      description
    });
    if (result.status === "already_satisfied") {
      return { status: result.status, kind: "command", exitCode: 0, output: result.output, ...notesOf(result), ...everyAdjusted, note: "The condition already holds; nothing was registered." };
    }
    return {
      status: result.status, monitorId: result.monitorId, kind: "command", every: formatDurationShort(everyMs), ...everyAdjusted, wakeWhen,
      timeoutAt: result.timeoutAt, nextRunAt: result.nextRunAt, exitCode: result.exitCode, output: result.output, ...notesOf(result)
    };
  } catch (err) {
    if (err instanceof CommandMonitorRefusal) return { error: err.message, output: err.output };
    throw err;
  }
}

/** Where bash runs by default: the worker's checkout, or the manager's directory. */
function defaultCwd(ctx: ToolContext): string {
  const dir = ctx.scope.kind === "worker"
    ? (ctx.scope.worker?.workingDir ?? ctx.scope.project.workingDir)
    : ctx.scope.managerDir;
  return assertReadInScope(dir || process.cwd(), ctx.scope);
}

/** What the first run wrote to stderr, and the warning that goes with it,
 *  when there is any: next to the output, which is stdout only. */
function notesOf(result: { stderr?: string; warning?: string }): { stderr?: string; warning?: string } {
  return {
    ...(result.stderr ? { stderr: result.stderr } : {}),
    ...(result.warning ? { warning: result.warning } : {})
  };
}
