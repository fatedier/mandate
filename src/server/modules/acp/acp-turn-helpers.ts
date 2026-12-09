import { createHash } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentMessage } from "../agent/agent-store.js";
import { modelImages, type ModelImageFitter } from "../agent/model-images.js";
import { readImageBase64 } from "../agent/message-image-blobs.js";
import { isToolImageResultContent } from "../../../shared/agent-message-types.js";
import { formatTextMessageForModel } from "../agent/wake-message-adapter.js";
import { formatAgentTime, localTimeZone } from "../../platform/time/agent-time.js";
import type { AcpClientManager, AcpUsageSummary, ManagedAcpProcess } from "./acp-client-manager.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  type SessionToolDefinition
} from "./mandate-mcp-server.js";
import { DROID_MCP_TOOL_PREFIX } from "./droid-gate.js";
import { GROK_MCP_TOOL_PREFIX } from "./grok-gate.js";
import { CODEX_DYNAMIC_TOOL_PREFIX } from "./codex-app-server.js";

export const ACP_TOOL_ROUTING_ADDENDUM = [
  "",
  "## Mandate ACP Runtime Rules",
  `- You are running inside Mandate. Mandate's tools are provided via the \`${MANDATE_MCP_SERVER_NAME}\` MCP server (exposed as \`${MANDATE_MCP_TOOL_PREFIX}*\`, \`call_mcp_tool\` targeting \`${MANDATE_MCP_SERVER_NAME}\` / \`${MANDATE_MCP_SERVER_NAME}_*\`, \`${DROID_MCP_TOOL_PREFIX}*\`, \`${GROK_MCP_TOOL_PREFIX}*\`, or \`tools.mcp.${MANDATE_MCP_SERVER_NAME}.*\` via ToolSearch/Script/GetDynamicTools/GetMcpTools/search_tool).`,
  "- For EVERY shell command, file read/write/edit, pane/worker/thread action, task, sticky note, calendar, schedule, memory, canvas, secret, web search, subagent, or user question, you MUST use the Mandate MCP tools.",
  `- Specifically, use Mandate's MCP tools such as \`${MANDATE_MCP_TOOL_PREFIX}bash\`, \`${MANDATE_MCP_TOOL_PREFIX}read\`, \`${MANDATE_MCP_TOOL_PREFIX}write\`, and \`${MANDATE_MCP_TOOL_PREFIX}edit\` (or via \`call_mcp_tool\` on the \`${MANDATE_MCP_SERVER_NAME}\` server, or their \`${DROID_MCP_TOOL_PREFIX}*\` / \`${GROK_MCP_TOOL_PREFIX}*\` equivalents) — NEVER built-in CLI tools like \`run_command\`, \`Shell\`, \`read_file\` (except reading Mandate's own Lazy MCP schema JSON files when your CLI uses lazy MCP schemas), \`Read\`, \`write_file\`, \`edit_file\`, \`search_web\`, or built-in subagent tools, which are blocked by Mandate's policy gate and may terminate the turn early.`,
  `- If the CLI truncates a large tool output and mentions a local \`output.txt\` path, you MUST inspect it with Mandate's \`${MANDATE_MCP_TOOL_PREFIX}read\` / \`${GROK_MCP_TOOL_PREFIX}read\` / \`read\` MCP tool (never a built-in \`read_file\` or \`Read\` tool).`,
  "- Follow the Mandate system prompt instructions above for your role, tool boundaries, and communication rules strictly."
].join("\n");

export const CODEX_TOOL_ROUTING_ADDENDUM = [
  "",
  "## Mandate Runtime Rules",
  `- You are running inside Mandate via Codex app-server. Every Mandate tool is exposed as a \`${CODEX_DYNAMIC_TOOL_PREFIX}*\` function tool (\`${CODEX_DYNAMIC_TOOL_PREFIX}bash\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}read\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}write\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}edit\`, \`${CODEX_DYNAMIC_TOOL_PREFIX}update_plan\`, etc.).`,
  `- For EVERY shell command, file read/write/edit, plan update, pane/worker/thread action, task, sticky note, calendar, schedule, memory, canvas, secret, web search, subagent, or user question, you MUST use Mandate's \`${CODEX_DYNAMIC_TOOL_PREFIX}*\` function tools.`,
  "- NEVER call Codex built-in tools such as `apply_patch`, `update_plan`, or `request_user_input`, or request direct shell/file execution outside Mandate's provided tools; they are blocked by Mandate's policy gate.",
  "- Follow the Mandate system prompt instructions above for your role, tool boundaries, and communication rules strictly."
].join("\n");

export const COMPACTION_TOOLS_DISABLED_MESSAGE =
  "Tools are disabled during context compaction. Output ONLY the plain-text compaction summary.";

export const COMPACTION_ACP_SUFFIX =
  "\n\nImportant: Output ONLY the plain-text compaction summary. Do NOT call any tools.";

export const SIDE_CHAT_SUMMARY_TOOLS_DISABLED_MESSAGE =
  "Tools are disabled while summarizing this side chat. Output ONLY the plain-text summary.";

export const SIDE_CHAT_SUMMARY_ACP_SUFFIX =
  "\n\nImportant: Output ONLY the plain-text hand-off summary. Do NOT call any tools.";

/** Runtime rules appended to ephemeral ACP background tasks, tailored to the
 *  exact tools registered for the run (or forbidding all tools when none are registered). */
export function buildAcpTaskRoutingAddendum(opts: {
  isCodex: boolean;
  toolNames: readonly string[];
}): string {
  if (opts.toolNames.length === 0) {
    return [
      "",
      "## Mandate ACP Runtime Rules",
      "- You are running a standalone text-only task inside Mandate.",
      "- Do NOT call any tools, run shell commands, or read/write files — built-in CLI tools are blocked.",
      "- Reply directly with the exact requested output only."
    ].join("\n");
  }
  const prefix = opts.isCodex ? CODEX_DYNAMIC_TOOL_PREFIX : MANDATE_MCP_TOOL_PREFIX;
  const listed = opts.toolNames.map((name) => `\`${prefix}${name}\``).join(", ");
  return [
    "",
    "## Mandate ACP Runtime Rules",
    opts.isCodex
      ? `- You are running a scoped background task inside Mandate via Codex app-server. Use ONLY the provided Mandate function tools (${listed}).`
      : `- You are running a scoped background task inside Mandate. Use ONLY the provided Mandate MCP tools on the \`${MANDATE_MCP_SERVER_NAME}\` server (${listed}, or via \`call_mcp_tool\` / \`${DROID_MCP_TOOL_PREFIX}*\` / \`${GROK_MCP_TOOL_PREFIX}*\`).`,
    "- NEVER call built-in CLI tools (such as `run_command`, `Shell`, `read_file`, `Read`, `write_file`, `edit_file`, `apply_patch`, or `search_web`); they are blocked by Mandate's policy gate.",
    "- Follow the system instructions above strictly."
  ].join("\n");
}

/** Coordinates idle timeout, optional total timeout, and forced-kill cancel
 *  grace for a single ACP `session/prompt` execution. */
export function createAcpPromptWatchdog(input: {
  clientManager: Pick<AcpClientManager, "cancel" | "terminateProcess">;
  managed: ManagedAcpProcess;
  sessionId: string;
  signal: AbortSignal;
  cancelGraceMs: number;
  idleTimeoutMs: number;
  idleTimeoutMessage: string;
  canArmIdle?: () => boolean;
  totalTimeoutMs?: number;
  totalTimeoutMessage?: string;
  /** Invoked when idle or total timeout fires, before rejecting stallPromise. */
  onStall?: () => void;
}) {
  let disposed = false;
  let cancelTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  let rejectOnStall: ((err: Error) => void) | null = null;
  const stallPromise = new Promise<never>((_, reject) => {
    rejectOnStall = reject;
  });
  stallPromise.catch(() => {});

  const clearIdleTimer = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  const clearTotalTimer = () => {
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
  };
  const resetIdleTimer = () => {
    clearIdleTimer();
    if (
      disposed ||
      cancelTimer !== null ||
      input.signal.aborted ||
      input.idleTimeoutMs <= 0 ||
      (input.canArmIdle && !input.canArmIdle())
    ) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      clearTotalTimer();
      input.onStall?.();
      void input.clientManager.cancel(input.managed, input.sessionId);
      input.clientManager.terminateProcess(input.managed, { force: true });
      rejectOnStall?.(new Error(input.idleTimeoutMessage));
    }, input.idleTimeoutMs);
  };
  const armTotalTimer = () => {
    if (disposed || !input.totalTimeoutMs || input.totalTimeoutMs <= 0) return;
    clearTotalTimer();
    totalTimer = setTimeout(() => {
      totalTimer = null;
      clearIdleTimer();
      input.onStall?.();
      void input.clientManager.cancel(input.managed, input.sessionId);
      input.clientManager.terminateProcess(input.managed, { force: true });
      rejectOnStall?.(
        new Error(input.totalTimeoutMessage ?? `ACP prompt exceeded total timeout of ${input.totalTimeoutMs}ms`)
      );
    }, input.totalTimeoutMs);
  };
  const armCancelGrace = (errorFactory: () => Error) => {
    clearIdleTimer();
    clearTotalTimer();
    if (disposed) return;
    void input.clientManager.cancel(input.managed, input.sessionId);
    if (cancelTimer !== null) return;
    cancelTimer = setTimeout(() => {
      cancelTimer = null;
      input.onStall?.();
      input.clientManager.terminateProcess(input.managed, { force: true });
      rejectOnStall?.(errorFactory());
    }, input.cancelGraceMs);
  };
  const dispose = () => {
    disposed = true;
    clearIdleTimer();
    clearTotalTimer();
    if (cancelTimer !== null) {
      clearTimeout(cancelTimer);
      cancelTimer = null;
    }
  };

  return {
    stallPromise,
    clearIdleTimer,
    resetIdleTimer,
    armTotalTimer,
    armCancelGrace,
    dispose
  };
}

/** Resolves the measured single-step context window token count for an ACP prompt:
 *  1. Streaming `usage_update` (`used`), when emitted by the CLI (`agy`, `codex`, `droid`).
 *  2. Prompt result `contextTokens` (e.g. Grok's `_meta.totalTokens`, the final step's context size).
 *  3. Fallback from normalized `usage.inputTokens` ONLY when usage is not known to aggregate
 *     multiple model calls (`modelCalls > 1`). When a CLI aggregates multiple calls without a
 *     measured context signal, returns `null` so compression falls back to its transcript
 *     estimate rather than a cumulative total or a potentially underestimating average. */
export function resolveAcpContextTokens(input: {
  streamedContextTokens: number | null;
  promptContextTokens?: number;
  usage?: AcpUsageSummary;
}): number | null {
  if (
    input.streamedContextTokens !== null &&
    Number.isFinite(input.streamedContextTokens) &&
    input.streamedContextTokens > 0
  ) {
    return Math.round(input.streamedContextTokens);
  }
  if (
    typeof input.promptContextTokens === "number" &&
    Number.isFinite(input.promptContextTokens) &&
    input.promptContextTokens > 0
  ) {
    return Math.round(input.promptContextTokens);
  }
  const calls = input.usage?.modelCalls;
  if (typeof calls === "number" && Number.isFinite(calls) && calls > 1) {
    return null;
  }
  const rawIn = input.usage?.inputTokens;
  if (typeof rawIn === "number" && Number.isFinite(rawIn) && rawIn > 0) {
    return Math.round(rawIn);
  }
  return null;
}

/** Metadata fields describing how `input_tokens` relates to single-step context:
 *  writes `contextInputTokens` when measured, or `inputTokensCumulative: true`
 *  when `input_tokens` aggregates multiple model calls without a context signal
 *  so compaction planning does not treat cumulative billing as context size. */
export function acpContextMetadata(
  contextTokens: number | null,
  usage?: AcpUsageSummary
): { contextInputTokens?: number; inputTokensCumulative?: true } {
  if (contextTokens !== null) {
    return { contextInputTokens: contextTokens };
  }
  if (typeof usage?.modelCalls === "number" && Number.isFinite(usage.modelCalls) && usage.modelCalls > 1) {
    return { inputTokensCumulative: true };
  }
  return {};
}

export function formatRecordedAcpUsage(
  normalizedUsage: AcpUsageSummary | undefined,
  contextTokens: number | null
) {
  const recordedInputTokens = normalizedUsage?.inputTokens ?? contextTokens ?? undefined;
  if (!normalizedUsage && recordedInputTokens === undefined) return undefined;
  return {
    inputTokens: recordedInputTokens,
    outputTokens: normalizedUsage?.outputTokens,
    totalTokens: normalizedUsage?.totalTokens,
    inputTokenDetails: normalizedUsage
      ? {
          cacheReadTokens: normalizedUsage.cachedReadTokens,
          cacheWriteTokens: normalizedUsage.cachedWriteTokens
        }
      : undefined,
    outputTokenDetails: normalizedUsage
      ? {
          reasoningTokens: normalizedUsage.thoughtTokens
        }
      : undefined
  };
}

export function extractErrorAcpUsage(err: unknown): AcpUsageSummary | undefined {
  if (!err || typeof err !== "object") return undefined;
  const raw = (err as { acpUsage?: unknown }).acpUsage;
  if (!raw || typeof raw !== "object") return undefined;
  return normalizeAcpUsage(raw as AcpUsageSummary);
}

export function computeDynamicToolsDigest(tools: readonly SessionToolDefinition[]): string {
  const hash = createHash("sha256");
  const normalized = tools.map((t) => [t.name, t.description, t.inputSchema] as const);
  hash.update(JSON.stringify(normalized));
  return hash.digest("hex");
}

export async function packMessagesToContentBlocks(opts: {
  messages: AgentMessage[];
  freshSession: boolean;
  supportsImages: boolean;
  fallbackSystemPrompt?: string;
  imageDataDir: string | null;
  imageFitter?: ModelImageFitter;
  timeZone?: string;
}): Promise<acp.ContentBlock[]> {
  const { messages, freshSession, supportsImages, fallbackSystemPrompt, imageDataDir } = opts;
  const fitted = supportsImages
    ? await (opts.imageFitter ?? modelImages).prepare(messages, { dataDir: imageDataDir })
    : null;
  const tz = opts.timeZone ?? localTimeZone();
  const blocks: acp.ContentBlock[] = [];
  const textParts: string[] = [];

  if (fallbackSystemPrompt?.trim()) {
    textParts.push(`<system_instructions>\n${fallbackSystemPrompt.trim()}\n</system_instructions>`);
  }

  if (freshSession && messages.length > 1) {
    textParts.push("[Context restored from Mandate conversation history]");
  }

  for (const msg of messages) {
    const stamp = formatAgentTime(msg.createdAt, tz);
    const prefix = stamp ? `[${stamp}] ` : "";
    const content = msg.content;
    if (content.type === "summary") {
      textParts.push(`${prefix}[Conversation summary]\n${content.summary}`);
    } else if (content.type === "text") {
      const tag =
        msg.source === "runtime-context"
          ? ""
          : msg.source === "voice" || content.voiceHandoff || content.voiceCall
            ? "[Voice] "
            : content.sideChat
              ? "[Side chat] "
              : msg.source !== "user"
                ? `[${msg.source}] `
                : "";
      const formattedText = formatTextMessageForModel(msg).trim();
      if (formattedText) {
        textParts.push(`${prefix}${tag}${formattedText}`);
      }
      if (Array.isArray(content.attachments) && content.attachments.length > 0) {
        const imageAttachments = content.attachments.filter((img) => img.type === "image");
        if (imageAttachments.length > 0 && !supportsImages) {
          const labels = imageAttachments.map((img) => img.name?.trim() || img.id).join(", ");
          textParts.push(
            `${prefix}[Image attachments omitted because the current model does not support image input: ${labels}]`
          );
        } else {
          for (const img of imageAttachments) {
            const prepared = fitted?.forModel(img, msg.id) ?? null;
            const data = prepared?.data ?? readImageBase64(msg.threadId, img, imageDataDir);
            if (data) {
              blocks.push({
                type: "image",
                data,
                mimeType: prepared?.mediaType ?? img.mediaType
              });
            } else {
              textParts.push(`${prefix}[Image attachment unavailable: ${img.name?.trim() || img.id}]`);
            }
          }
        }
      }
    } else if (content.type === "assistant") {
      const parts: string[] = [];
      if (content.text?.trim()) {
        parts.push(content.text.trim());
      }
      if (Array.isArray(content.toolCalls) && content.toolCalls.length > 0) {
        for (const tc of content.toolCalls) {
          const argsJson = safeTruncateJson(tc.args, 1500);
          parts.push(`[Tool call: ${tc.toolName}(${argsJson})]`);
        }
      }
      if (parts.length > 0) {
        textParts.push(`${prefix}[Previous assistant reply]\n${parts.join("\n")}`);
      }
    } else if (content.type === "tool_result") {
      if (content.isError) {
        textParts.push(`${prefix}[Tool error: ${content.toolName}]\n${truncateReplayText(content.error ?? "Tool execution failed.", 4000)}`);
      } else if (isToolImageResultContent(content.result)) {
        textParts.push(`${prefix}[Tool result: ${content.toolName}]\n${content.result.message}`);
        if (supportsImages) {
          const prepared = fitted?.forModel(content.result.image, msg.id) ?? null;
          const data = prepared?.data ?? readImageBase64(msg.threadId, content.result.image, imageDataDir);
          if (data) {
            blocks.push({
              type: "image",
              data,
              mimeType: prepared?.mediaType ?? content.result.image.mediaType
            });
          } else {
            textParts.push(`${prefix}[Image unavailable: ${content.result.image.displayPath || content.result.image.name}]`);
          }
        }
      } else {
        const rendered = typeof content.result === "string"
          ? truncateReplayText(content.result, 4000)
          : safeTruncateJson(content.result, 4000);
        textParts.push(`${prefix}[Tool result: ${content.toolName}]\n${rendered}`);
      }
    }
  }

  const joined = textParts.join("\n\n").trim();
  if (joined) {
    blocks.unshift({ type: "text", text: joined });
  }
  return blocks;
}

/**
 * Normalizes an ACP prompt's usage summary to Mandate's `llm_calls` contract:
 * `inputTokens` is TOTAL input (including `cachedReadTokens` and `cachedWriteTokens`),
 * and `outputTokens` is TOTAL output (including `thoughtTokens`).
 *
 * Some ACP backends report non-cached fresh input in `inputTokens` (so
 * `inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens === totalTokens`),
 * whereas others report inclusive totals. Reconciling against `totalTokens` and
 * the subset invariants keeps cache hit rates accurate in [0%, 100%].
 */
export function normalizeAcpUsage(usage: AcpUsageSummary): AcpUsageSummary {
  const rawIn = usage.inputTokens;
  const rawOut = usage.outputTokens;
  const cacheIn = (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
  const thought = usage.thoughtTokens ?? 0;

  let inputTokens = rawIn;
  let outputTokens = rawOut;

  if (rawIn !== undefined && rawOut !== undefined && usage.totalTokens !== undefined) {
    const candidates: Array<{ input: number; output: number; valid: boolean }> = [
      { input: rawIn, output: rawOut, valid: cacheIn <= rawIn && thought <= rawOut },
      { input: rawIn + cacheIn, output: rawOut, valid: thought <= rawOut },
      { input: rawIn, output: rawOut + thought, valid: cacheIn <= rawIn },
      { input: rawIn + cacheIn, output: rawOut + thought, valid: true }
    ];
    let best = candidates.find((c) => c.valid)!;
    let bestDiff = Math.abs(best.input + best.output - usage.totalTokens);
    for (const cand of candidates) {
      if (!cand.valid) continue;
      const diff = Math.abs(cand.input + cand.output - usage.totalTokens);
      if (diff < bestDiff) {
        best = cand;
        bestDiff = diff;
      }
    }
    inputTokens = best.input;
    outputTokens = best.output;
  } else {
    if (rawIn !== undefined && cacheIn > rawIn) {
      inputTokens = rawIn + cacheIn;
    }
    if (rawOut !== undefined && thought > rawOut) {
      outputTokens = rawOut + thought;
    }
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens:
      usage.totalTokens ??
      (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined),
    cachedReadTokens: usage.cachedReadTokens,
    cachedWriteTokens: usage.cachedWriteTokens,
    thoughtTokens: usage.thoughtTokens,
    ...(usage.modelCalls !== undefined ? { modelCalls: usage.modelCalls } : {})
  };
}

function truncateReplayText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function safeTruncateJson(value: unknown, maxChars: number): string {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return "";
    return truncateReplayText(serialized, maxChars);
  } catch {
    return "[unserializable]";
  }
}

/** Stable digest of every non-system active message already consumed by an ACP
 *  session (seq <= lastSyncedSeq), so deleting any consumed message immediately
 *  invalidates the external session. */
export function computeConsumedTranscriptDigest(
  activeMessages: readonly AgentMessage[],
  lastSyncedSeq: number
): string {
  const hash = createHash("sha256");
  for (const msg of activeMessages) {
    if (msg.role === "system") continue;
    if (msg.seq <= lastSyncedSeq) {
      hash.update(String(msg.seq));
      hash.update(":");
      hash.update(msg.id);
      hash.update("\n");
    }
  }
  return hash.digest("hex").slice(0, 24);
}
