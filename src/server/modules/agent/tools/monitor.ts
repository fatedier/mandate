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
  "  Prefer wakeWhen 'succeeds' with the condition written into the command: it exits 0 when CI finished, the PR is approved, there are more than N comments. " +
  "Under 'succeeds' a check that cannot run looks like one still waiting: make sure the first run's output says what you expect. " +
  "A non-zero exit that also writes to stderr counts as a failed run; send stderr to /dev/null if the command writes there normally while you wait. " +
  "Use 'changed' only when you cannot say in advance what you are waiting for, and print only what you wait on — ids, counts, states — never times or durations: " +
  "output that differs between two runs 3s apart is refused. Under 'changed' any non-zero exit is a failed run; append `|| true` if the command can exit non-zero normally.\n";

const DESCRIPTION =
  "Ask Mandate to wake you when something happens, at no cost while you wait, or list/cancel pending monitors on YOUR OWN thread. Actions:\n" +
  "- register: register a monitor with `note` and exactly one source:\n" +
  "  - pane: wakes you when a tmux pane's screen has stayed unchanged for 30s. Use it after starting long-running work in a pane: " +
  "a program at work keeps its screen changing, so this suits long work too.\n" +
  "  - command: Mandate runs `run` every `every` and wakes you once; give a short plain-language `description` for the chat label. Use it to wait on something outside a pane — a PR review, a CI run, a deploy — instead of scheduling wakes to check.\n" +
  COMMAND_GUIDANCE +
  "  Registering a command monitor runs it at once and returns what it read. A monitor fires once and ends; register again to keep waiting. " +
  "Registering the same pane, or the same command in the same directory, again updates it instead of adding another. " +
  "Registering a monitor is an action: then stop and wait — do not re-read a watched pane or re-run the command yourself in the meantime.\n" +
  "- list: list the monitors waiting on YOUR OWN thread, pane and command, each with the `monitorId` `cancel` takes. A monitor leaves this list once it fires or is cancelled.\n" +
  "- cancel: cancel a monitor on YOUR OWN thread by `monitorId`, when what it waits on is no longer worth waiting for.";

const PERSONAL_DESCRIPTION =
  "Ask Mandate to wake you when a command's output changes or it succeeds, at no cost while you wait, or list/cancel pending command monitors on YOUR OWN thread. Actions:\n" +
  "- register: register a command monitor with `command` (including a short plain-language `description`) and `note`. " +
  "Mandate runs `command.run` every `command.every` and wakes you once. Use it to wait on something outside a thread — a PR review, a CI run, a deploy, an external check — instead of keeping a background polling command running or scheduling repeated wakes.\n" +
  COMMAND_GUIDANCE +
  "  Registering a command monitor runs it at once and returns what it read. A monitor fires once and ends; register again to keep waiting. " +
  "Registering the same command in the same directory again updates it instead of adding another. " +
  "Registering a monitor is an action: then stop and wait — do not re-run the command yourself in the meantime.\n" +
  "- list: list the command monitors waiting on YOUR OWN thread, each with the `monitorId` `cancel` takes. A monitor leaves this list once it fires or is cancelled.\n" +
  "- cancel: cancel a monitor on YOUR OWN thread by `monitorId`, when what it waits on is no longer worth waiting for.";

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
  const everyMs = parseDurationMs(cmd.every);
  if (everyMs === null) return { error: "every must be a duration like '5m'" };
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
      return { status: result.status, kind: "command", exitCode: 0, output: result.output, ...notesOf(result), note: "The condition already holds; nothing was registered." };
    }
    return {
      status: result.status, monitorId: result.monitorId, kind: "command", every: formatDurationShort(everyMs), wakeWhen,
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
