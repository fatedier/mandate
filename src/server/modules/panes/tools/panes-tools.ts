import type { z } from "zod";
import { requireWorkerToolContext, type ToolContext, type ToolDefinition } from "../../agent/tool-registry.js";
import { limitToolText } from "../../agent/tool-result-format.js";
import { exceedsInlineToolResultLimits } from "../../agent/tool-output-spool.js";
import type { StoredPaneMonitor, PaneMonitorManager } from "../../agent/pane-monitor-manager.js";
import { projectWork } from "../../projects/project-work.js";
import { errorText } from "../../../../shared/error-text.js";
import { collapseSeenPrefix } from "../pane-read-collapse.js";
import type { PaneReadCursorStore } from "../pane-read-cursor.js";
import { paneInWorker } from "./pane-helpers.js";
import { panesParams } from "./panes-tools-schema.js";

/** The most panes a worker's window holds before spawn refuses: a
 *  worker that opens a pane for every task and closes none fills its window,
 *  and most workers never need more. */
export const MAX_WORKER_PANES = 6;

/** Reads with nothing new before we suggest a pane monitor. 3 leaves the honest
 *  "sent a command, took a look" read alone and only speaks up to a poller. */
const IDLE_NUDGE_AFTER = 3;

const DESCRIPTION = [
  "Inspect and control this worker's Mandate-managed terminal panes. Use this tool instead of raw tmux commands so scope checks and pane tracking stay intact. Actions:",
  "- list: list this worker's panes.",
  "- status: return the analyzer's cached status assessment for one of this worker's panes (`paneId`).",
  "- read: capture the last N lines from one of this worker's panes as one text block (`paneId`, optional `lines`, default 200). Lines you were already shown by your previous read of the same pane are replaced by a one-line marker (identical rerun output collapses the same way).",
  "- spawn: create a new shell terminal pane for this worker (optional `cwd`, `direction`, `targetPaneId`, `name`, `description`). Does not accept a command; to run a command, first create the pane, then call `panes` (`send_keys`) on the returned `paneId`. Use instead of raw tmux split-window/new-window; returns the correct `paneId` for follow-up calls. Use only when the user asks for a new pane or no suitable pane exists. `cwd` defaults to the worker's working dir.",
  "- set_metadata: set or update the short stable `name` (for example Codex, Tests, Dev server, or Scratch) and purpose `description` for an existing pane (`paneId`). Pass `name: \"\"` to clear the name.",
  "- send_keys: run tmux send-keys against an existing user-visible terminal pane (`paneId`, `args`, optional `description`). Mandate adds the scoped target pane (`-t <paneId>`); `args` are passed directly as tmux send-keys arguments, so do not include `-t` or `--target-pane` before a `--` terminator. Examples: `args=[\"codex\", \"Enter\"]`, `args=[\"-l\", \"literal text with spaces\"]`, `args=[\"C-c\"]`. For a complete instruction to codex, claude, aider, or another interactive terminal agent, send the literal text with `args=[\"-l\", \"...\"]` and then submit with a second call `args=[\"Enter\"]`, unless the user explicitly asked only to type without submitting.",
  "- kill: close one of this worker's panes (`paneId`); what runs in it ends with it. Use instead of raw tmux kill-pane so scope checks stay intact."
].join("\n");

/** A trimmed non-empty value, or undefined for blank/null. */
const given = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

/** An exact non-blank id (preserving whitespace so padded ids fail exact scope
 *  matching rather than silently resolving to another pane), or undefined. */
const exactGiven = (value: string | null | undefined): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

interface PaneInfo {
  paneId: string;
  name?: string;
  description?: string;
  command: string;
  commandTruncated?: boolean;
  cwd: string;
  cwdTruncated?: boolean;
  createdAt: string;
}

export type PanesToolResult =
  | string
  | { panes: PaneInfo[] }
  | {
    status?: string;
    summary?: string;
    taskTitle?: string;
    name?: string;
    description?: string;
    summaryTruncated?: boolean;
    taskTitleTruncated?: boolean;
    confidence?: number;
    changedAt?: string;
    error?: string;
  }
  | { paneId?: string; ok?: boolean; error?: string };

export interface PanesToolDeps {
  cursors: PaneReadCursorStore;
  paneMonitorManager?: Pick<PaneMonitorManager, "hasMonitorForPane">;
}

type PanesArgs = z.infer<typeof panesParams>;

export function buildPanesTool(deps: PanesToolDeps): ToolDefinition<PanesArgs, PanesToolResult> {
  return {
    name: "panes",
    description: DESCRIPTION,
    parameters: panesParams,
    handler: async (args, ctx) => {
      switch (args.action) {
        case "list":
          return handleList(ctx);
        case "status":
          return handleStatus(args, ctx);
        case "read":
          return handleRead(args, ctx, deps);
        case "spawn":
          return handleSpawn(args, ctx);
        case "set_metadata":
          return handleSetMetadata(args, ctx);
        case "send_keys":
          return handleSendKeys(args, ctx);
        case "kill":
          return handleKill(args, ctx);
      }
    }
  };
}

async function handleList(ctx: ToolContext): Promise<{ panes: PaneInfo[] }> {
  const workerCtx = requireWorkerToolContext(ctx);
  const panes = await workerCtx.paneRuntime.listPanes(workerCtx.worker.id);
  return {
    panes: panes.map((p) => {
      const command = limitToolText(p.command.join(" "), 240);
      const cwd = limitToolText(p.cwd, 240);
      const metadata = workerCtx.paneMetadata?.get(p.id);
      return {
        paneId: p.id,
        ...(metadata?.name ? { name: metadata.name } : {}),
        ...(metadata?.description ? { description: metadata.description } : {}),
        command: command.text,
        ...(command.truncated ? { commandTruncated: true } : {}),
        cwd: cwd.text,
        ...(cwd.truncated ? { cwdTruncated: true } : {}),
        createdAt: p.spawnedAt
      };
    })
  };
}

async function handleStatus(args: PanesArgs, ctx: ToolContext): Promise<PanesToolResult> {
  const workerCtx = requireWorkerToolContext(ctx);
  const paneId = exactGiven(args.paneId);
  if (!paneId) return { error: "paneId is required for action 'status'" };
  if (!(await paneInWorker(paneId, ctx))) {
    return { error: `pane ${paneId} is not this worker's (scope check failed)` };
  }
  const metadata = workerCtx.paneMetadata?.get(paneId);
  const cached = workerCtx.analyzer?.getCachedAnalysis(paneId);
  if (!cached) {
    return {
      status: "unknown",
      ...(metadata?.name ? { name: metadata.name } : {}),
      ...(metadata?.description ? { description: metadata.description } : {})
    };
  }
  const summary = cached.summary ? limitToolText(cached.summary, 600) : null;
  const taskTitle = cached.taskTitle ? limitToolText(cached.taskTitle, 240) : null;
  return {
    status: cached.status,
    ...(metadata?.name ? { name: metadata.name } : {}),
    ...(metadata?.description ? { description: metadata.description } : {}),
    ...(summary ? { summary: summary.text, ...(summary.truncated ? { summaryTruncated: true } : {}) } : {}),
    ...(taskTitle ? { taskTitle: taskTitle.text, ...(taskTitle.truncated ? { taskTitleTruncated: true } : {}) } : {}),
    confidence: cached.confidence,
    changedAt: cached.changedAt
  };
}

async function handleRead(args: PanesArgs, ctx: ToolContext, deps: PanesToolDeps): Promise<string | { error: string }> {
  const workerCtx = requireWorkerToolContext(ctx);
  const paneId = exactGiven(args.paneId);
  if (!paneId) return { error: "paneId is required for action 'read'" };
  const lines = args.lines ?? 200;
  if (!(await paneInWorker(paneId, ctx))) {
    // A scope-check failure, not a content read: a monitor reminder here
    // would be noise attached to a different problem, so this return is
    // deliberately not routed through withMonitorNote below.
    return { error: `pane ${paneId} is not this worker's (scope check failed)` };
  }

  // Computed once, ahead of the four content returns below, and applied
  // through withMonitorNote so every one of them carries it — hand-editing
  // each return individually reliably misses one.
  //
  // The note is a PREFIX, never a suffix. A result over the inline limit
  // is swapped by the dispatcher for a head preview plus a file path
  // (tool-output-spool.ts). A suffix note would (a) be dropped by that
  // cut whenever the note pushed an already-near-the-limit payload over
  // it, and (b) be invisible below the fold on anything longer than a
  // screenful even when it does survive. A prefix survives both.
  const monitor = deps.paneMonitorManager?.hasMonitorForPane(ctx.threadId, paneId) ?? null;
  const monitorNote = monitor ? alreadyMonitoringNote(monitor, Date.now()) : null;
  const withMonitorNote = (content: string): string =>
    monitorNote ? `${monitorNote}\n${content}` : content;

  const text = await workerCtx.paneRuntime.readScrollback(paneId, { tailLines: lines });
  const all = text.split("\n");
  if (all.length > 0 && all[all.length - 1] === "") all.pop();
  const full = all.join("\n");

  const cursor = deps.cursors.get(ctx.threadId, paneId);
  const collapsed = collapseSeenPrefix(full, cursor?.lines ?? null, { paneId });

  if (!collapsed.hasNew) {
    // Nothing is new, so every line of this capture matched the cursor and
    // is therefore already in the agent's context from an earlier read.
    // Remember all of it however long the capture is — this payload is one
    // short sentence, so it can be neither truncated nor spooled.
    const idleStreak = deps.cursors.remember(ctx.threadId, paneId, full, false);
    if (idleStreak >= IDLE_NUDGE_AFTER) {
      return withMonitorNote(`${collapsed.text}\n${idleNudge(idleStreak)}`);
    }
    return withMonitorNote(collapsed.text);
  }

  // Built once and reused below: this is the exact string the caller gets
  // back, and the size check has to reason about that string, not the
  // bare pane content it's built from — the note's own length counts
  // against the inline limit.
  const finalText = withMonitorNote(collapsed.text);

  if (exceedsInlineToolResultLimits(finalText, { maxBytes: ctx.inlineResultMaxBytes })) {
    // The dispatcher is about to swap this for a short preview plus a file
    // path, so barely any of these lines reach the agent. Claim none of
    // them: forget the pane and let the next read come back whole.
    deps.cursors.forget(ctx.threadId, paneId);
    return finalText;
  }

  // Under the limit the agent is given all of it. Remember the FULL
  // capture, never just `collapsed.text`: the next read has to recognise
  // the lines we hid, not only the tail we printed.
  deps.cursors.remember(ctx.threadId, paneId, full, true);
  return finalText;
}

async function handleSpawn(args: PanesArgs, ctx: ToolContext): Promise<{ paneId?: string; error?: string }> {
  const workerCtx = requireWorkerToolContext(ctx);
  const cwd = exactGiven(args.cwd);
  const direction = args.direction ?? undefined;
  const targetPaneId = exactGiven(args.targetPaneId);
  const name = given(args.name);
  const description = given(args.description);

  if (targetPaneId && !(await paneInWorker(targetPaneId, ctx))) {
    return { error: `target pane ${targetPaneId} is not this worker's (scope check failed)` };
  }
  // In the project's turn: the split may rebuild the worker's window, which
  // a create, archive or restore of a worker may be changing, and the pane
  // count is read before the split adds one.
  return projectWork.run(workerCtx.worker.projectId, async () => {
    try {
      const panes = await workerCtx.paneRuntime.listPanes(workerCtx.worker.id);
      if (panes.length >= MAX_WORKER_PANES) {
        const lines = panes.map((pane) => {
          const label = workerCtx.paneMetadata?.get(pane.id)?.name || pane.command.join(" ") || "(shell)";
          const seen = workerCtx.analyzer?.getCachedAnalysis(pane.id)?.status;
          // A listed pane is live: tmux lists no other kind.
          return `- ${pane.id} ${label}: ${seen && seen !== "unknown" ? seen : "running"}`;
        });
        return {
          error: `This worker already has ${panes.length} panes, the most it keeps. Reuse a pane that is free, ` +
            `or close one whose work is done with panes (action "kill"), then try again.\n${lines.join("\n")}`
        };
      }
      const pane = await workerCtx.paneRuntime.spawnPane({
        workerId: workerCtx.worker.id,
        // Without one, where the worker works when the split runs: its
        // folder may have moved since this turn began.
        ...(cwd ? { cwd } : {}),
        direction,
        targetPaneId
      });
      if (name !== undefined || description !== undefined) {
        workerCtx.paneMetadata?.upsert({
          paneId: pane.id,
          workerId: workerCtx.worker.id,
          sessionName: workerCtx.project.tmuxSessionName,
          windowName: workerCtx.worker.tmuxWindowName,
          name,
          description
        });
      }
      return {
        paneId: pane.id
      };
    } catch (e: unknown) {
      return { error: errorText(e) };
    }
  });
}

async function handleSetMetadata(args: PanesArgs, ctx: ToolContext): Promise<{ ok?: true; paneId?: string; error?: string }> {
  const workerCtx = requireWorkerToolContext(ctx);
  const paneId = exactGiven(args.paneId);
  if (!paneId) return { error: "paneId is required for action 'set_metadata'" };
  if (!(await paneInWorker(paneId, ctx))) {
    return { error: `pane ${paneId} is not this worker's (scope check failed)` };
  }
  if (!workerCtx.paneMetadata) {
    return { error: "pane metadata store is not available" };
  }
  // Preserve explicit empty strings so callers can clear a label, while null
  // or undefined leaves the existing metadata field untouched.
  const metadata = workerCtx.paneMetadata.upsert({
    paneId,
    workerId: workerCtx.worker.id,
    sessionName: workerCtx.project.tmuxSessionName,
    windowName: workerCtx.worker.tmuxWindowName,
    name: args.name ?? undefined,
    description: args.description ?? undefined
  });
  return {
    ok: true,
    paneId: metadata.paneId
  };
}

async function handleSendKeys(args: PanesArgs, ctx: ToolContext): Promise<{ ok?: true; error?: string }> {
  const workerCtx = requireWorkerToolContext(ctx);
  const paneId = exactGiven(args.paneId);
  if (!paneId) return { error: "paneId is required for action 'send_keys'" };
  if (!Array.isArray(args.args) || args.args.length === 0) {
    return { error: "args must be a non-empty array of tmux send-keys arguments for action 'send_keys'" };
  }
  if (!(await paneInWorker(paneId, ctx))) {
    return { error: `pane ${paneId} is not this worker's (scope check failed)` };
  }
  try {
    await workerCtx.paneRuntime.sendKeys(paneId, args.args);
    return { ok: true };
  } catch (e: unknown) {
    return { error: errorText(e) };
  }
}

async function handleKill(args: PanesArgs, ctx: ToolContext): Promise<{ ok?: boolean; error?: string }> {
  const workerCtx = requireWorkerToolContext(ctx);
  const paneId = exactGiven(args.paneId);
  if (!paneId) return { error: "paneId is required for action 'kill'" };
  if (!(await paneInWorker(paneId, ctx))) {
    return { error: `pane ${paneId} is not this worker's (scope check failed)` };
  }
  try {
    await workerCtx.paneRuntime.killPane(paneId);
    return { ok: true };
  } catch (e: unknown) {
    return { error: errorText(e) };
  }
}

/** Said after several reads in a row found nothing new. */
export function idleNudge(idleStreak: number): string {
  return `This pane has not changed across your last ${idleStreak} reads. `
    + "monitor with a pane wakes you once a pane has been quiet for a set duration, "
    + "so register it when you start long-running work in a pane instead of re-reading it.";
}

/**
 * Tells a reader it already holds a pane monitor on this pane: that the
 * monitor exists, when it will fire, and that reading now does not move that
 * up. Deliberately does NOT say "register a monitor" — that is IDLE_NUDGE_AFTER's
 * suggestion above, aimed at an agent that does not yet have one; this note
 * is for an agent that already does, and the two can fire on the same read.
 */
export function alreadyMonitoringNote(monitor: Pick<StoredPaneMonitor, "stableMs" | "createdAtMs">, nowMs: number): string {
  const stableSec = Math.max(1, Math.round(monitor.stableMs / 1000));
  const ageSec = Math.max(0, Math.round((nowMs - monitor.createdAtMs) / 1000));
  return `You already have a monitor on this pane (fires after ${stableSec}s of quiet; `
    + `registered ${ageSec}s ago). It will wake you — re-reading does not make it fire sooner.`;
}
