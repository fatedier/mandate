import { statSync } from "node:fs";
import { z } from "zod";
import { TOOL_CALL_STOPPED, type ToolContext, type ToolDefinition } from "../tool-registry.js";
import { assertReadInScope } from "../tool-scope.js";
import {
  nodeShellCommandRunner,
  type ShellCommandRunner,
  type ShellProcess
} from "../../../platform/process/shell-command-runner.js";
import { tailOfOutput } from "../../../platform/process/output-tail.js";
import { fitOutputSoFar } from "../tool-output-spool.js";
import type { ResourceOwner } from "../../../platform/fs/resources.js";
import type { BackgroundCommandService } from "../../../runtime/background-commands.js";
import type { BackgroundTaskDto } from "../../../../shared/api-contracts.js";
import { backgroundCommandTitle, COMMAND_LIMITS, CommandLimitReached, commandMovedMessage, commandMoveRefusedMessage, commandStartedMessage } from "../../../../shared/command-messages.js";
import { fixedForegroundParams, backgroundParams, params } from "./bash-schema.js";

type BashArgs = z.infer<typeof backgroundParams>;

/** How long a command may run when its call names no timeout (non-background scopes). */
const BASH_DEFAULT_TIMEOUT_MS = 60_000;
/** Default foreground timeout before auto-backgrounding for Manager and Worker. */
const BASH_BACKGROUND_DEFAULT_TIMEOUT_MS = 30_000;

/** A command that only waits is killed at its timeout, never moved. */
const WAITS_ONLY = /^\s*sleep\b/;

/** A transcript; or, for a command in the background, its task. */
type BashResult =
  | string
  | { taskId: string; status: "running"; outputPath: string | null; message: string }
  | { taskId: string; status: "running"; outputPath: string | null; movedAfterMs: number; outputSoFar: string; message: string }
  | { status: "stopped"; movedAfterMs: number; outputSoFar: string; message: string };

export type BashToolScope = "worker" | "manager" | "personal" | "subagent" | "side_chat" | "dream";

interface BashToolDeps {
  runner?: ShellCommandRunner;
  /** Background commands. Without them (a subagent, the dream): no
   *  run_in_background, and the timeout kills. */
  commands?: Pick<BackgroundCommandService, "start" | "adopt"> | null;
  /** With commands: how long a command runs in the foreground before it
   *  moves to the background, set here rather than by the call (the personal agent:
   *  while its command runs in the foreground, the user cannot reach it). */
  foregroundMs?: number;
  /** Which agent scope receives this tool; tailors default cwd and panes guidance. */
  scope?: BashToolScope;
  /** Override whether `rg` is available on PATH (defaults to a one-time `Bun.which("rg")` check). */
  hasRipgrep?: boolean;
}

let detectedRipgrep: boolean | undefined;
function isRipgrepAvailable(): boolean {
  if (detectedRipgrep === undefined) detectedRipgrep = Boolean(Bun.which("rg"));
  return detectedRipgrep;
}

const RIPGREP_HINT =
  " Prefer `rg` over recursive `grep` when searching directories (faster, skips binaries and FIFOs).";

/** What the bash tool keeps of each stream while a command runs: its first and
 *  last 512KB. A command printing
 *  without end (`yes`, a huge log) no longer grows the server's memory; larger
 *  results still go to a file the agent can read (tool-output-spool.ts). */
const BASH_OUTPUT_MAX_BYTES = 1024 * 1024;

function cwdHintFor(scope: BashToolScope): string {
  if (scope === "worker") return "cwd defaults to the project working directory.";
  if (scope === "subagent") return "cwd defaults to your parent's working directory.";
  return "cwd defaults to your working directory.";
}

function buildBashDescription(scope: BashToolScope, foregroundMs: number | null, hasCommands: boolean): string {
  const lead =
    "Run any shell command in the user's login shell environment (same PATH and env as their terminal). " +
    "Returns a text transcript with stdout, stderr, and exit code. ";
  const usage = scope === "worker"
    ? (hasCommands
        ? "This is the default way to run project commands, long ones included; use panes only for interactive programs and for processes the user should watch or that keep running (dev servers, watchers). "
        : "This is the default way to run project commands; use panes only for interactive CLIs and long-running processes. ")
    : "";
  const cwdHint = `${cwdHintFor(scope)} `;
  const timing = foregroundMs !== null
    ? `Commands still running after ${Math.round(foregroundMs / 1000)} s move to the background (30 min cap; \`sleep\` is killed). Use \`run_in_background: true\` for longer runs (no timeout).`
    : hasCommands
      ? "Commands still running at `timeout` (default 30 s) move to the background (30 min cap; `sleep` is killed); use `run_in_background: true` for no timeout."
      : "`timeout` is in ms (default 60000, max 600000).";
  const workerPaneRule = scope === "worker"
    ? " Do not use bash to manage Mandate pane lifecycle via raw tmux; use `panes` (`spawn`, `send_keys`, `read`, `kill`) instead."
    : "";
  return `${lead}${usage}${cwdHint}${timing}${workerPaneRule}`;
}

/** Where a command's output file goes: the project's resources for a
 *  project's agent, else the global ones (as the tool-output spool decides). */
function ownerOf(ctx: ToolContext): ResourceOwner {
  return ctx.project ? { kind: "project", projectId: ctx.project.id } : { kind: "global" };
}

export function createBashTool(deps: BashToolDeps = {}): ToolDefinition<BashArgs, BashResult> {
  const runner = deps.runner ?? nodeShellCommandRunner;
  const commands = deps.commands ?? null;
  const foregroundMs = commands ? deps.foregroundMs ?? null : null;
  const scope: BashToolScope = deps.scope ?? "worker";
  const hasRipgrep = deps.hasRipgrep ?? isRipgrepAvailable();
  const baseDescription = buildBashDescription(scope, foregroundMs, Boolean(commands));
  return {
    name: "bash",
    description: hasRipgrep ? `${baseDescription}${RIPGREP_HINT}` : baseDescription,
    parameters: foregroundMs !== null ? fixedForegroundParams : commands ? backgroundParams : params,
    handler: async ({ command, description, cwd, timeout, run_in_background }, ctx) => {
      const requestedCwd =
        cwd ??
        (ctx.scope?.kind === "worker"
          ? (ctx.scope.worker?.workingDir ?? ctx.scope.project.workingDir)
          : (ctx.scope?.managerDir ?? process.cwd()));
      let effectiveCwd: string;
      try {
        effectiveCwd = assertReadInScope(requestedCwd, ctx.scope);
      } catch (err) {
        return formatBashResult({ stdout: "", stderr: (err as Error).message, exitCode: -1 });
      }
      // Pre-flight: ensure cwd is an actual directory before spawning. Node's
      // child_process emits a confusingly-worded ENOENT here that names the
      // executable when really the missing path is the cwd.
      try {
        const st = statSync(effectiveCwd);
        if (!st.isDirectory()) {
          return formatBashResult({ stdout: "", stderr: `cwd is not a directory: ${effectiveCwd}`, exitCode: -1 });
        }
      } catch {
        return formatBashResult({ stdout: "", stderr: `cwd does not exist: ${effectiveCwd}`, exitCode: -1 });
      }
      const title = backgroundCommandTitle(command, description);
      if (commands && run_in_background) {
        const task = await commands.start({ parentThreadId: ctx.threadId, command, title, cwd: effectiveCwd, owner: ownerOf(ctx) });
        return { taskId: task.id, status: "running", outputPath: task.outputPath, message: commandStartedMessage(task.id, task.outputPath ?? "") };
      }
      const timeoutMs = foregroundMs ?? timeout ?? (commands ? BASH_BACKGROUND_DEFAULT_TIMEOUT_MS : BASH_DEFAULT_TIMEOUT_MS);
      // Moved at its timeout: the service takes it over (refused, it kills it).
      let moving: { task: Promise<BackgroundTaskDto>; soFar: Buffer } | null = null;
      const receive = commands && !WAITS_ONLY.test(command)
        ? (process: ShellProcess, soFar: Buffer) => {
            // Its clock runs from its start: the timeout before the move.
            const startedAt = new Date(Date.now() - timeoutMs).toISOString();
            const task = commands.adopt({ parentThreadId: ctx.threadId, command, title, owner: ownerOf(ctx), process, soFar, startedAt });
            // Read below, once the call has resolved; never left unhandled.
            task.catch(() => {});
            moving = { task, soFar };
          }
        : undefined;
      const result = await runner.run(command, {
        maxOutputBytes: BASH_OUTPUT_MAX_BYTES,
        keepTail: true,
        cwd: effectiveCwd,
        timeoutMs,
        // The turn's stop kills the command and what it started.
        signal: ctx.signal,
        ...(receive ? { detachAtTimeout: receive } : {})
      });
      if (result.stopped) throw new Error(TOOL_CALL_STOPPED);
      const handedOver = moving as { task: Promise<BackgroundTaskDto>; soFar: Buffer } | null;
      if (result.detached && handedOver) {
        // Refused, the command is killed. At the limit its agent is told so,
        // with its output so far; any other refusal is the call's error.
        let task: BackgroundTaskDto;
        try {
          task = await handedOver.task;
        } catch (err) {
          if (!(err instanceof CommandLimitReached)) throw err;
          return fitOutputSoFar(
            {
              status: "stopped" as const,
              movedAfterMs: timeoutMs,
              outputSoFar: tailOfOutput(handedOver.soFar, COMMAND_LIMITS).text,
              message: commandMoveRefusedMessage(timeoutMs, err.limit)
            },
            { maxBytes: ctx.inlineResultMaxBytes }
          );
        }
        return fitOutputSoFar(
          {
            taskId: task.id,
            status: "running" as const,
            outputPath: task.outputPath,
            movedAfterMs: timeoutMs,
            outputSoFar: tailOfOutput(handedOver.soFar, COMMAND_LIMITS).text,
            message: commandMovedMessage(task.id, task.outputPath ?? "", timeoutMs)
          },
          { maxBytes: ctx.inlineResultMaxBytes }
        );
      }
      return formatBashResult(result);
    }
  };
}

export { fitOutputSoFar };

/** trimEnd, not `/\s+$/g`: that backtracks quadratically on a long run of
 *  whitespace that does not end the output (256KB of spaces before an "x"
 *  took about 22s). Both strip the same characters. */
export function formatBashResult(result: { stdout: string; stderr: string; exitCode: number }): string {
  const parts: string[] = [];
  if (result.stdout) {
    parts.push(`stdout:\n${result.stdout.trimEnd()}`);
  }
  if (result.stderr) {
    parts.push(`stderr:\n${result.stderr.trimEnd()}`);
  }
  parts.push(`exitCode: ${result.exitCode}`);
  return parts.join("\n");
}
