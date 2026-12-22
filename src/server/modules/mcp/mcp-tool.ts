import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { z } from "zod";
import type { ToolImageResultContent } from "../../../shared/agent-message-types.js";
import { CommandLimitReached } from "../../../shared/command-messages.js";
import { errorText } from "../../../shared/error-text.js";
import type { McpScope } from "../../../shared/mcp.js";
import { toolOutputDir, type ResourceOwner } from "../../platform/fs/resources.js";
import type { ShellProcess, ShellProcessExit } from "../../platform/process/shell-command-runner.js";
import type { BackgroundCommandService } from "../../runtime/background-commands.js";
import { TOOL_CALL_STOPPED, type ToolContext, type ToolDefinition } from "../agent/tool-registry.js";
import { MAX_IMAGE_BYTES, scaleDownImage } from "../agent/model-images.js";
import { detectImageMediaType } from "../agent/tools/read-image.js";
import { mcpToolParams } from "./mcp-tool-schema.js";
import type { McpService, McpToolExecutionOutput } from "./mcp-service.js";

/** Foreground wait before auto-backgrounding an MCP `call` on Manager / Worker threads. */
export const DEFAULT_MCP_FOREGROUND_MS = 30_000;
/** Foreground wait before auto-backgrounding an MCP `call` on the Personal thread. */
export const PERSONAL_MCP_FOREGROUND_MS = 15_000;

const BASE_DESCRIPTION = [
  "Call external user-configured MCP servers. Actions:",
  "- `list_servers`: list enabled MCP servers available in your scope.",
  "- `list_tools`: inspect a server's enabled tools and JSON input schemas (`server`, optional `query`, optional `refresh`). Call this before calling an unfamiliar tool.",
  "- `call`: invoke a tool on an MCP server (`server`, `tool`, optional `arguments`)."
].join("\n");

function buildDescription(foregroundMs: number | null): string {
  if (foregroundMs === null) return BASE_DESCRIPTION;
  return `${BASE_DESCRIPTION}\nCalls still running after ${Math.round(foregroundMs / 1000)} s move to the background; you will be woken when done (\`list_tasks\` / \`stop_task\` inspect or cancel them).`;
}

function ownerOf(ctx: ToolContext): ResourceOwner {
  return ctx.project ? { kind: "project", projectId: ctx.project.id } : { kind: "global" };
}

function mcpMovedMessage(serverName: string, toolName: string, taskId: string, outputPath: string, movedAfterMs: number): string {
  return `MCP call \`${serverName}/${toolName}\` is still running after ${Math.round(movedAfterMs / 1000)} s, so it moved to the background as ${taskId}; its output will be written to ${outputPath}. You will be woken when it finishes. Until then you know nothing of how it went: do not report, assume or predict it, and do not wait for it with sleep. Carry on with other work or reply to the user; use list_tasks to inspect or stop_task to cancel it.`;
}

function mcpMoveRefusedMessage(serverName: string, toolName: string, movedAfterMs: number, limit: number): string {
  return `MCP call \`${serverName}/${toolName}\` was still running after ${Math.round(movedAfterMs / 1000)} s and could not move to the background: ${limit} background tasks of this conversation are already running. It was cancelled. Stop one (stop_task) or wait for one to finish, then try again.`;
}

function saveBackgroundImages(
  images: ReadonlyArray<{ mimeType: string; data: string }>,
  outputDir: string,
  savedPaths: string[]
): string {
  if (images.length === 0) return "";
  const lines: string[] = [];
  let dirReady = false;
  for (const img of images) {
    try {
      const rawBytes = Buffer.from(img.data, "base64");
      const detected = detectImageMediaType(rawBytes.subarray(0, 16));
      const mediaType = detected ?? img.mimeType;
      const subtype = mediaType.split("/")[1]?.split("+")[0]?.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
      const ext = subtype === "jpeg" ? "jpg" : subtype;
      if (!dirReady) {
        fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
        dirReady = true;
      }
      const filePath = path.join(outputDir, `mcp-img-${randomUUID().slice(0, 12)}.${ext}`);
      fs.writeFileSync(filePath, rawBytes, { mode: 0o600 });
      savedPaths.push(filePath);
      lines.push(`- ${filePath} (${mediaType}, ${rawBytes.length} bytes)`);
    } catch {
      lines.push(`- (failed to save ${img.mimeType} image)`);
    }
  }
  return `\nSaved image(s) (use \`read\` to view):\n${lines.join("\n")}`;
}

/** Adapts an in-flight MCP `callForScope` promise into a `ShellProcess` so
 *  `BackgroundCommandService.adopt` can track, stream output to disk, cancel,
 *  and wake the parent thread using the existing background-task lifecycle. */
function createMcpShellProcessAdapter(
  callPromise: Promise<McpToolExecutionOutput>,
  controller: AbortController,
  outputDir: string
): { process: ShellProcess; cleanupSavedImages: () => void } {
  const listeners = new Set<(chunk: Buffer) => void>();
  const buffered: Buffer[] = [];
  const savedPaths: string[] = [];
  let killed = false;
  let exitSettled = false;
  let settleExit!: (exit: ShellProcessExit) => void;
  const exited = new Promise<ShellProcessExit>((resolve) => {
    settleExit = resolve;
  });

  const finishExit = (exit: ShellProcessExit) => {
    if (exitSettled) return;
    exitSettled = true;
    settleExit(exit);
  };

  const emit = (text: string) => {
    const buf = Buffer.from(text.endsWith("\n") ? text : `${text}\n`, "utf8");
    if (listeners.size === 0) {
      buffered.push(buf);
      return;
    }
    for (const listener of listeners) listener(buf);
  };

  void callPromise.then(
    (out) => {
      if (killed || exitSettled) return;
      const imageSection = saveBackgroundImages(out.images, outputDir, savedPaths);
      const payload = `${out.text}${imageSection}`;
      if (payload.trim()) emit(payload);
      finishExit({ code: out.isError ? 1 : 0, signal: null });
    },
    (err: unknown) => {
      if (killed || exitSettled) return;
      const msg = errorText(err);
      if (msg.trim()) emit(msg);
      finishExit({ code: 1, signal: null });
    }
  );

  return {
    process: {
      pid: null,
      onOutput(listener) {
        listeners.add(listener);
        if (buffered.length > 0) {
          for (const chunk of buffered.splice(0)) listener(chunk);
        }
      },
      exited,
      kill() {
        if (killed) return;
        killed = true;
        controller.abort();
        finishExit({ code: null, signal: "SIGTERM" });
      }
    },
    cleanupSavedImages() {
      for (const filePath of savedPaths.splice(0)) {
        try { fs.unlinkSync(filePath); } catch { /* ignore */ }
      }
    }
  };
}

async function formatForegroundCallOutput(
  out: McpToolExecutionOutput,
  serverName: string,
  toolName: string,
  ctx: ToolContext,
  supportsToolResultImagesForThread?: (threadId: string) => boolean
): Promise<string | ToolImageResultContent> {
  if (out.isError) {
    throw new Error(out.text);
  }

  if (
    out.images.length > 0 &&
    supportsToolResultImagesForThread?.(ctx.threadId)
  ) {
    const first = out.images[0]!;
    const rawBytes = Buffer.from(first.data, "base64");
    // Only emit view_image_result for raster image formats supported by
    // Mandate's image-serving route and vision model adapters (PNG/JPEG/GIF/WebP).
    const detectedMediaType = detectImageMediaType(rawBytes.subarray(0, 16));
    let kept: { data: string; mediaType: string; sizeBytes: number } | null = detectedMediaType
      ? {
          data: first.data,
          mediaType: detectedMediaType,
          sizeBytes: rawBytes.length
        }
      : null;
    if (kept && rawBytes.length > MAX_IMAGE_BYTES) {
      try {
        const smaller = await scaleDownImage(new Uint8Array(rawBytes), kept.mediaType);
        if (smaller === "too-many-pixels" || smaller === "still-too-big") {
          kept = null;
        } else {
          kept = { ...smaller, sizeBytes: Buffer.from(smaller.data, "base64").length };
        }
      } catch {
        kept = null;
      }
    }
    if (kept) {
      const ext = kept.mediaType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
      const result: ToolImageResultContent = {
        type: "view_image_result",
        message: out.text,
        image: {
          type: "image",
          id: `mcp-img-${randomUUID().slice(0, 12)}`,
          name: `${serverName}-${toolName}.${ext}`,
          displayPath: `mcp://${serverName}/${toolName}`,
          mediaType: kept.mediaType,
          data: kept.data,
          sizeBytes: kept.sizeBytes
        }
      };
      return result;
    }
  }

  return out.text;
}

export interface McpToolDeps {
  service: Pick<McpService, "hasEnabledForScope" | "listForScope" | "listToolsForScope" | "callForScope">;
  scope: McpScope;
  supportsToolResultImagesForThread?: (threadId: string) => boolean;
  /** Background task adoption for long-running `call` actions (absent on subagents). */
  commands?: Pick<BackgroundCommandService, "adopt"> | null;
  /** How long `call` waits in the foreground before moving to the background. */
  foregroundMs?: number;
  /** Optional per-thread gate (e.g. keep side chats foreground-only). */
  canBackground?: (threadId: string) => boolean;
}

export function buildMcpTool(deps: McpToolDeps): ToolDefinition<z.infer<typeof mcpToolParams>, unknown> {
  const configuredForegroundMs =
    deps.commands && deps.foregroundMs !== undefined && deps.foregroundMs > 0
      ? deps.foregroundMs
      : null;

  return {
    name: "mcp",
    description: buildDescription(configuredForegroundMs),
    parameters: mcpToolParams,
    available: () => deps.service.hasEnabledForScope(deps.scope),
    handler: async (args, ctx: ToolContext) => {
      if (args.action === "list_servers") {
        return { servers: deps.service.listForScope(deps.scope) };
      }

      const serverName = typeof args.server === "string" ? args.server.trim() : "";
      if (args.action === "list_tools") {
        return deps.service.listToolsForScope(deps.scope, serverName, {
          ...(typeof args.query === "string" && args.query.trim() ? { query: args.query.trim() } : {}),
          ...(args.refresh === true ? { refresh: true } : {}),
          signal: ctx.signal
        });
      }

      const toolName = typeof args.tool === "string" ? args.tool.trim() : "";
      const toolArgs = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
        ? args.arguments
        : {};

      const bgMs =
        configuredForegroundMs !== null && (deps.canBackground?.(ctx.threadId) ?? true)
          ? configuredForegroundMs
          : null;

      if (bgMs === null || !deps.commands) {
        const out = await deps.service.callForScope(deps.scope, serverName, toolName, toolArgs, {
          signal: ctx.signal
        });
        return formatForegroundCallOutput(out, serverName, toolName, ctx, deps.supportsToolResultImagesForThread);
      }

      if (ctx.signal?.aborted) {
        throw new Error(TOOL_CALL_STOPPED);
      }

      const startedAt = new Date().toISOString();
      const callController = new AbortController();
      const callPromise = deps.service.callForScope(deps.scope, serverName, toolName, toolArgs, {
        signal: callController.signal
      });
      // Prevent unhandled rejections if the call fails after timeout/abort handling moves on.
      callPromise.catch(() => {});

      type RaceOutcome =
        | { kind: "resolved"; out: McpToolExecutionOutput }
        | { kind: "rejected"; error: unknown }
        | { kind: "timeout" }
        | { kind: "aborted" };

      const raceResult = await new Promise<RaceOutcome>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const finish = (outcome: RaceOutcome) => {
          if (settled) return;
          settled = true;
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          ctx.signal?.removeEventListener("abort", onForegroundAbort);
          resolve(outcome);
        };
        const onForegroundAbort = () => {
          callController.abort();
          finish({ kind: "aborted" });
        };
        if (ctx.signal?.aborted) {
          onForegroundAbort();
          return;
        }
        ctx.signal?.addEventListener("abort", onForegroundAbort, { once: true });
        timer = setTimeout(() => {
          if (ctx.signal?.aborted) {
            onForegroundAbort();
            return;
          }
          finish({ kind: "timeout" });
        }, bgMs);
        timer.unref?.();

        callPromise.then(
          (out) => finish({ kind: "resolved", out }),
          (error: unknown) => finish({ kind: "rejected", error })
        );
      });

      if (raceResult.kind === "aborted") {
        throw new Error(TOOL_CALL_STOPPED);
      }
      if (raceResult.kind === "resolved") {
        return formatForegroundCallOutput(
          raceResult.out,
          serverName,
          toolName,
          ctx,
          deps.supportsToolResultImagesForThread
        );
      }
      if (raceResult.kind === "rejected") {
        if (ctx.signal?.aborted) throw new Error(TOOL_CALL_STOPPED);
        throw raceResult.error;
      }

      const owner = ownerOf(ctx);
      const outputDir = toolOutputDir({ owner, threadId: ctx.threadId });
      const adapter = createMcpShellProcessAdapter(callPromise, callController, outputDir);
      try {
        const task = await deps.commands.adopt({
          parentThreadId: ctx.threadId,
          command: `mcp call ${serverName}/${toolName}`,
          title: `MCP: ${serverName}/${toolName}`,
          owner,
          process: adapter.process,
          soFar: Buffer.alloc(0),
          startedAt
        });
        return {
          taskId: task.id,
          status: "running" as const,
          outputPath: task.outputPath,
          movedAfterMs: bgMs,
          message: mcpMovedMessage(serverName, toolName, task.id, task.outputPath ?? "", bgMs)
        };
      } catch (err) {
        adapter.process.kill();
        adapter.cleanupSavedImages();
        if (err instanceof CommandLimitReached) {
          return {
            status: "stopped" as const,
            movedAfterMs: bgMs,
            message: mcpMoveRefusedMessage(serverName, toolName, bgMs, err.limit)
          };
        }
        throw err;
      }
    }
  };
}
