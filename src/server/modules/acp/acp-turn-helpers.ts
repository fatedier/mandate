import { createHash } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import {
  endsItsTurn,
  findCurrentTurnStartIndex,
  type AgentMessage,
  type RuntimeSectionBaseline
} from "../agent/agent-store.js";
import { modelImages, type ModelImageFitter } from "../agent/model-images.js";
import { readImageBase64 } from "../agent/message-image-blobs.js";
import {
  isToolImageResultContent,
  messagesHaveToolResultImages,
  messagesHaveUserImages
} from "../../../shared/agent-message-types.js";
import {
  effectiveCompressionThresholdTokens,
  MODEL_CONTEXT_WINDOW_COMPACTION_RATIO,
  SETTINGS_NUMBER_LIMITS
} from "../../../shared/settings.js";
import { formatTextMessageForModel } from "../agent/wake-message-adapter.js";
import {
  readPersistedRuntimeSections,
  renderRuntimeStateBlock,
  SECTIONS_CONTEXT_MODE,
  type PersistedRuntimeSection
} from "../agent/wake-runtime-context.js";
import { formatAgentTime, localTimeZone } from "../../platform/time/agent-time.js";
import type { AcpClientManager, AcpUsageSummary, ManagedAcpProcess } from "./acp-client-manager.js";
import type { AcpPromptResult } from "./acp-protocol.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  type SessionToolDefinition
} from "./mandate-mcp-server.js";
import { DROID_LEGACY_MCP_TOOL_PREFIX, DROID_MCP_TOOL_PREFIX } from "./droid-gate.js";
import { GROK_MCP_TOOL_PREFIX } from "./grok-gate.js";
import { CODEX_DYNAMIC_TOOL_PREFIX, getCodexActiveTurnLastError } from "./codex-app-server.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";

export const ACP_TOOL_ROUTING_ADDENDUM = [
  "",
  "## Mandate ACP Runtime Rules",
  `- You are running inside Mandate. Mandate's tools are provided via the \`${MANDATE_MCP_SERVER_NAME}\` MCP server (exposed as \`${MANDATE_MCP_TOOL_PREFIX}*\`, \`call_mcp_tool\` targeting \`${MANDATE_MCP_SERVER_NAME}\` / \`${MANDATE_MCP_SERVER_NAME}_*\`, \`${DROID_MCP_TOOL_PREFIX}*\`, \`${DROID_LEGACY_MCP_TOOL_PREFIX}*\`, or \`tools.mcp.${MANDATE_MCP_SERVER_NAME}.*\` via ToolSearch/Script/GetDynamicTools/GetMcpTools/search_tool).`,
  "- For EVERY shell command, file read/write/edit, pane/worker/thread action, task, sticky note, calendar, schedule, memory, canvas, secret, web search, subagent, or user question, you MUST use the Mandate MCP tools.",
  `- Specifically, use Mandate's MCP tools such as \`${MANDATE_MCP_TOOL_PREFIX}bash\`, \`${MANDATE_MCP_TOOL_PREFIX}read\`, \`${MANDATE_MCP_TOOL_PREFIX}write\`, and \`${MANDATE_MCP_TOOL_PREFIX}edit\` (or via \`call_mcp_tool\` on the \`${MANDATE_MCP_SERVER_NAME}\` server, or their \`${DROID_MCP_TOOL_PREFIX}*\` / \`${DROID_LEGACY_MCP_TOOL_PREFIX}*\` equivalents) — NEVER built-in CLI tools like \`run_command\`, \`Shell\`, \`read_file\` (except reading Mandate's own Lazy MCP schema JSON files when your CLI uses lazy MCP schemas), \`Read\`, \`write_file\`, \`edit_file\`, \`search_web\`, or built-in subagent tools, which are blocked by Mandate's policy gate and may terminate the turn early.`,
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
      : `- You are running a scoped background task inside Mandate. Use ONLY the provided Mandate MCP tools on the \`${MANDATE_MCP_SERVER_NAME}\` server (${listed}, or via \`call_mcp_tool\` / \`${DROID_MCP_TOOL_PREFIX}*\` / \`${DROID_LEGACY_MCP_TOOL_PREFIX}*\`).`,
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
  const buildTimeoutError = (baseMessage: string): Error => {
    const lastErr = input.managed.codex
      ? getCodexActiveTurnLastError(input.managed.codex, input.sessionId)
      : null;
    if (!lastErr) return new Error(baseMessage);
    const err = new Error(`${baseMessage}; last upstream error: ${lastErr.message}`) as Error & {
      status?: number;
      code?: string;
    };
    if (lastErr.status !== undefined) err.status = lastErr.status;
    if (lastErr.code !== undefined) err.code = lastErr.code;
    return err;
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
      const timeoutErr = buildTimeoutError(input.idleTimeoutMessage);
      input.onStall?.();
      void input.clientManager.cancel(input.managed, input.sessionId);
      input.clientManager.terminateProcess(input.managed, { force: true });
      rejectOnStall?.(timeoutErr);
    }, input.idleTimeoutMs);
  };
  const armTotalTimer = () => {
    if (disposed || !input.totalTimeoutMs || input.totalTimeoutMs <= 0) return;
    clearTotalTimer();
    totalTimer = setTimeout(() => {
      totalTimer = null;
      clearIdleTimer();
      const timeoutErr = buildTimeoutError(
        input.totalTimeoutMessage ?? `ACP prompt exceeded total timeout of ${input.totalTimeoutMs}ms`
      );
      input.onStall?.();
      void input.clientManager.cancel(input.managed, input.sessionId);
      input.clientManager.terminateProcess(input.managed, { force: true });
      rejectOnStall?.(timeoutErr);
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

/** Maximum share of an ACP model's reported context window before Mandate
 *  triggers its own compaction (leaving headroom for multi-step tool turns
 *  and compacting ahead of CLI-side auto-compaction). */
export const ACP_CONTEXT_WINDOW_COMPACTION_RATIO = MODEL_CONTEXT_WINDOW_COMPACTION_RATIO;
/** Minimum sane context window size accepted from ACP `usage_update.size`. */
export const ACP_CONTEXT_WINDOW_MIN_TOKENS = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens.min;
/** Minimum prior peak context size and drop required to classify an unannounced
 *  in-session context drop as CLI-side silent compaction. */
const SILENT_COMPACTION_MIN_PEAK_TOKENS = 60_000;
const SILENT_COMPACTION_MIN_DROP_TOKENS = 40_000;
const SILENT_COMPACTION_MAX_REMAINING_RATIO = 0.7;

export { effectiveCompressionThresholdTokens };

/** Detects an unannounced CLI-side compaction within the same warm ACP session
 *  when the measured context size drops sharply without Mandate compacting. */
export function detectSilentAcpCompaction(
  previousPeakTokens: number | null,
  currentContextTokens: number | null
): boolean {
  if (
    previousPeakTokens === null ||
    currentContextTokens === null ||
    !Number.isFinite(previousPeakTokens) ||
    !Number.isFinite(currentContextTokens)
  ) {
    return false;
  }
  if (previousPeakTokens < SILENT_COMPACTION_MIN_PEAK_TOKENS || currentContextTokens <= 0) {
    return false;
  }
  return (
    currentContextTokens < previousPeakTokens * SILENT_COMPACTION_MAX_REMAINING_RATIO &&
    previousPeakTokens - currentContextTokens >= SILENT_COMPACTION_MIN_DROP_TOKENS
  );
}

/** Metadata fields describing how `input_tokens` relates to single-step context:
 *  writes `contextInputTokens` when measured, or `inputTokensCumulative: true`
 *  when `input_tokens` aggregates multiple model calls without a context signal
 *  so compaction planning does not treat cumulative billing as context size.
 *  Also carries reported ACP window size and external-compaction markers. */
export function acpContextMetadata(
  contextTokens: number | null,
  usage?: AcpUsageSummary,
  opts?: { contextWindowTokens?: number | null; acpCompacted?: boolean }
): {
  contextInputTokens?: number;
  inputTokensCumulative?: true;
  acpContextWindowTokens?: number;
  acpCompacted?: true;
} {
  const extra: { acpContextWindowTokens?: number; acpCompacted?: true } = {};
  if (
    typeof opts?.contextWindowTokens === "number" &&
    Number.isFinite(opts.contextWindowTokens) &&
    opts.contextWindowTokens >= ACP_CONTEXT_WINDOW_MIN_TOKENS
  ) {
    extra.acpContextWindowTokens = Math.floor(opts.contextWindowTokens);
  }
  if (opts?.acpCompacted) {
    extra.acpCompacted = true;
  }
  if (contextTokens !== null) {
    return { contextInputTokens: contextTokens, ...extra };
  }
  if (typeof usage?.modelCalls === "number" && Number.isFinite(usage.modelCalls) && usage.modelCalls > 1) {
    return { inputTokensCumulative: true, ...extra };
  }
  return extra;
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

/** Conservative UTF-8 byte ceiling for a single ACP prompt text block.
 *  Keeps fresh-session handoffs and multi-message catch-ups well below CLI
 *  single-prompt truncation caps (for example `agy`'s 192 KB USER_INPUT cap)
 *  while preserving the latest unaddressed user turn intact. */
export const DEFAULT_ACP_REPLAY_MAX_BYTES = 140_000;
/** Hard ceiling for cold `agy` summary prompts (below `agy`'s 192 KB truncation
 *  cap) so compaction falls back instead of summarizing silently truncated history. */
export const AGY_SUMMARY_PROMPT_MAX_BYTES = 180_000;
/** Default UTF-8 byte budget reserved for an omitted-history digest inside an ACP replay prompt. */
export const ACP_REPLAY_DIGEST_RESERVE_BYTES = 8_000;
/** Minimum available UTF-8 byte budget required before invoking the fast digest model. */
export const ACP_REPLAY_DIGEST_MIN_BYTES = 512;
/** Ephemeral handoff note injected when switching models mid-turn after one or
 *  more MCP tool calls already completed so the receiving model continues from
 *  those persisted results instead of repeating edits or commands. */
export const MID_TURN_CONTINUATION_NOTE =
  "[Fallback handoff] The previous model failed mid-turn. The completed tool calls and results above already ran; continue from their results without repeating them.";

const FULL_TOOL_RESULT_MAX_CHARS = 4_000;
const FULL_TOOL_ARGS_MAX_CHARS = 1_500;
const COMPACT_TOOL_RESULT_MAX_CHARS = 300;
const COMPACT_TOOL_ARGS_MAX_CHARS = 240;
/** Keep the tail of history at full tool-output detail during Stage 1 compaction. */
const RECENT_FULL_TOOL_MESSAGES = 8;

type RuntimeContextClass = "initial" | "full" | "changes" | "sections";

function classifyRuntimeContext(msg: AgentMessage): RuntimeContextClass | null {
  if (msg.source !== "runtime-context" || msg.content.type !== "text") return null;
  const meta = msg.content.metadata;
  const text = msg.content.text;
  if (meta?.runtimeContextKind === "initial" || text.startsWith("[initial_context]")) {
    return "initial";
  }
  if (meta?.runtimeContextMode === SECTIONS_CONTEXT_MODE) {
    return "sections";
  }
  if (meta?.runtimeContextMode === "changes" || text.startsWith("[runtime_context update]")) {
    return "changes";
  }
  return "full";
}

export function isInitialRuntimeContextMessage(msg: AgentMessage): boolean {
  return classifyRuntimeContext(msg) === "initial";
}

export function isFullRuntimeContextMessage(msg: AgentMessage): boolean {
  const kind = classifyRuntimeContext(msg);
  return kind === "initial" || kind === "full";
}

export function isChangesRuntimeContextMessage(msg: AgentMessage): boolean {
  const kind = classifyRuntimeContext(msg);
  return kind === "changes" || kind === "sections";
}

export function isSectionsRuntimeContextMessage(msg: AgentMessage): boolean {
  return classifyRuntimeContext(msg) === "sections";
}

interface SelectedReplayMessage {
  msg: AgentMessage;
  runtimeClass: RuntimeContextClass | null;
  stripInitialStateBody: boolean;
  /** True for a synthetic full `<runtime_state>` entry materialized from a
   *  persisted self-write baseline during cold replay. */
  syntheticOverlay?: boolean;
  /** Merged `<runtime_state>` text replacing raw message text when combining
   *  multiple per-section updates (or a baseline + per-section updates). */
  overrideText?: string;
}

interface SelectedReplayResult {
  items: SelectedReplayMessage[];
  /** Index in `items` of the kept `[initial_context]` message, if any. */
  initialIdx: number;
  /** Index in `items` of the kept full digest (`initial` or `full`) that any
   *  subsequent incremental update is measured against, if any. */
  fullIdx: number;
  /** Index in `items` of the kept incremental (`changes` or `sections`) update, if any. */
  changesIdx: number;
}

function applyBaselineToMerged(
  merged: Map<string, PersistedRuntimeSection>,
  baseline: RuntimeSectionBaseline,
  freshSession: boolean
): void {
  for (const s of baseline.sections) {
    if (s.body === null) {
      if (freshSession) merged.delete(s.key);
      else merged.set(s.key, { key: s.key, heading: s.heading, body: null });
    } else {
      merged.set(s.key, { key: s.key, heading: s.heading, body: s.body });
    }
  }
}

/** Deduplicates superseded `runtime-context` snapshots/deltas in a multi-message
 *  ACP replay: keeps at most the latest `[initial_context]` (stripping its
 *  superseded initial runtime state block when a newer full runtime state exists),
 *  merges per-section `"sections"` updates (and any saved cold-replay
 *  self-write baseline) cleanly into a single `<runtime_state>` block, and
 *  preserves legacy cumulative `[runtime_context update]` handling. */
function selectReplayMessages(
  messages: readonly AgentMessage[],
  freshSession: boolean,
  runtimeSectionBaseline?: RuntimeSectionBaseline | null,
  catchingUpExternalTurn = false,
  runtimeUpdateMissing = false
): SelectedReplayResult {
  let lastInitialIdx = -1;
  let lastFullIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const kind = classifyRuntimeContext(messages[i]!);
    if (kind === "initial") {
      lastInitialIdx = i;
      lastFullIdx = i;
    } else if (kind === "full") {
      lastFullIdx = i;
    }
  }
  // On a warm session (`!freshSession`), earlier turns in the session may still
  // hold sections that were cleared in a `"sections"` update before a later
  // `"compact"` snapshot (which only lists active sections). Track those
  // clears so they are not lost when deduplicating up to `lastFullIdx`.
  const precedingClears = new Map<string, PersistedRuntimeSection>();
  if (!freshSession && lastFullIdx !== -1 && lastFullIdx > lastInitialIdx) {
    const scanStart = lastInitialIdx !== -1 ? lastInitialIdx + 1 : 0;
    for (let i = scanStart; i < lastFullIdx; i++) {
      const kind = classifyRuntimeContext(messages[i]!);
      if (kind !== "sections" && kind !== "full") continue;
      const payload = readPersistedRuntimeSections(messages[i]!);
      if (!payload) continue;
      for (const s of payload) {
        if (s.body === null) precedingClears.set(s.key, s);
        else precedingClears.delete(s.key);
      }
    }
  }

  let lastLegacyChangesIdx = -1;
  const sectionIndices: number[] = [];
  for (let i = lastFullIdx + 1; i < messages.length; i++) {
    const kind = classifyRuntimeContext(messages[i]!);
    if (kind === "changes") {
      lastLegacyChangesIdx = i;
    } else if (kind === "sections") {
      sectionIndices.push(i);
    }
  }

  const hasTrailingSections =
    sectionIndices.length > 0 && sectionIndices[sectionIndices.length - 1]! > lastLegacyChangesIdx;
  const latestRuntimeIdx = hasTrailingSections ? sectionIndices[sectionIndices.length - 1]! : lastFullIdx;
  // Overlay a caller-supplied saved self-write baseline whenever it matches
  // the latest runtime-context message in this batch (covers cold replays AND
  // warm recovery of previously omitted runtime-context snapshots/updates), OR
  // emit it directly as a warm `<runtime_state>` section catch-up when a warm
  // session is resuming after turns executed outside that session (no runtime
  // context message present in `messages`).
  const activeOverlayBaseline =
    runtimeSectionBaseline &&
    runtimeSectionBaseline.sections.length > 0 &&
    latestRuntimeIdx !== -1 &&
    messages[latestRuntimeIdx]!.seq === runtimeSectionBaseline.afterSeq
      ? runtimeSectionBaseline
      : null;
  const warmExternalCatchupBaseline =
    !freshSession &&
    latestRuntimeIdx === -1 &&
    runtimeSectionBaseline &&
    runtimeSectionBaseline.sections.length > 0 &&
    messages.length > 0
      ? runtimeSectionBaseline
      : null;

  // Attempt structured merge of per-section updates (and preceding warm clears
  // or cold-replay self-write baselines).
  let mergedSectionTargetIdx = -1;
  let mergedSectionText: string | undefined;
  let mergedSectionIsFull = false;
  let keepFullIdx = lastFullIdx;
  let keepChangesIdx = hasTrailingSections ? -1 : lastLegacyChangesIdx;
  let stripInitialState = lastInitialIdx !== -1 && lastFullIdx > lastInitialIdx;
  let syntheticColdOverlayText: string | null = null;
  const extraKeepSectionIndices = new Set<number>();

  if (hasTrailingSections) {
    const targetIdx = sectionIndices[sectionIndices.length - 1]!;
    const sectionPayloads = sectionIndices.map((idx) => readPersistedRuntimeSections(messages[idx]!));
    const allHavePayloads = sectionPayloads.every((payload) => payload !== null);

    if (allHavePayloads) {
      const baseSections = lastFullIdx !== -1 ? readPersistedRuntimeSections(messages[lastFullIdx]!) : null;
      if (lastFullIdx !== -1 && baseSections !== null) {
        // Merge baseline + preceding warm clears + all subsequent section updates.
        // On a cold replay (`freshSession`), deleted sections are omitted so no
        // stale history leaks in. On a warm session (`!freshSession`), the
        // session may already hold an earlier version of a cleared section, so
        // keep `body: null` entries to emit explicit `(none)` clear signals.
        const merged = new Map<string, PersistedRuntimeSection>();
        for (const s of baseSections) {
          if (s.body !== null) merged.set(s.key, s);
        }
        for (const [key, cleared] of precedingClears) {
          if (!merged.has(key)) merged.set(key, cleared);
        }
        for (const payload of sectionPayloads) {
          for (const s of payload!) {
            if (s.body === null) {
              if (freshSession) merged.delete(s.key);
              else merged.set(s.key, s);
            } else {
              merged.set(s.key, s);
            }
          }
        }
        if (activeOverlayBaseline) {
          applyBaselineToMerged(merged, activeOverlayBaseline, freshSession);
        }
        mergedSectionTargetIdx = targetIdx;
        mergedSectionText = renderRuntimeStateBlock([...merged.values()]);
        mergedSectionIsFull = true;
        // Baseline state is now fully absorbed into the merged snapshot at targetIdx.
        keepFullIdx = targetIdx;
        if (lastFullIdx === lastInitialIdx) {
          stripInitialState = true;
        }
      } else if (sectionIndices.length > 1 || activeOverlayBaseline || catchingUpExternalTurn || runtimeUpdateMissing) {
        // Warm session without a baseline in this batch (or legacy baseline)
        // with multiple queued section updates, a saved self-write overlay,
        // external-turn catch-up, or omitted-update recovery (whose section
        // update may have absorbed prior self-writes into `runtimeSections`
        // metadata): merge by key from authoritative `runtimeSections`,
        // preserving `(none)` clears.
        const merged = new Map<string, PersistedRuntimeSection>();
        for (const payload of sectionPayloads) {
          for (const s of payload!) {
            merged.set(s.key, s);
          }
        }
        if (activeOverlayBaseline) {
          applyBaselineToMerged(merged, activeOverlayBaseline, freshSession);
        }
        mergedSectionTargetIdx = targetIdx;
        mergedSectionText = renderRuntimeStateBlock([...merged.values()]);
        keepChangesIdx = targetIdx;
      } else {
        // Single warm section update with no baseline in this batch: keep its
        // rendered text verbatim so compact line-level diffs are preserved.
        keepChangesIdx = targetIdx;
      }
    } else {
      // Defensive fallback for synthetic messages without structured metadata:
      // keep every section update verbatim so none are silently dropped.
      for (const idx of sectionIndices) extraKeepSectionIndices.add(idx);
      keepChangesIdx = targetIdx;
    }
  } else if (activeOverlayBaseline && lastFullIdx !== -1) {
    // Cold replay or warm omitted-baseline recovery with a saved self-write
    // baseline sitting on top of the latest full runtime-context message (no
    // trailing `sections` message has absorbed it yet): overlay the saved
    // self-write sections so the session sees the exact current state rather
    // than the stale pre-write snapshot.
    const baseSections = readPersistedRuntimeSections(messages[lastFullIdx]!);
    if (baseSections !== null) {
      const merged = new Map<string, PersistedRuntimeSection>();
      for (const s of baseSections) {
        if (s.body !== null) merged.set(s.key, s);
      }
      for (const [key, cleared] of precedingClears) {
        if (!merged.has(key)) merged.set(key, cleared);
      }
      applyBaselineToMerged(merged, activeOverlayBaseline, freshSession);
      const overlaidText = renderRuntimeStateBlock([...merged.values()]);
      if (lastFullIdx === lastInitialIdx) {
        stripInitialState = true;
        if (overlaidText) {
          syntheticColdOverlayText = overlaidText;
        }
      } else {
        mergedSectionTargetIdx = lastFullIdx;
        mergedSectionText = overlaidText;
        mergedSectionIsFull = true;
      }
    }
  } else if (precedingClears.size > 0 && lastFullIdx !== -1) {
    // Warm session caught up to a compact snapshot preceded by one or more
    // section clears: carry forward any clear whose section is absent from the
    // compact snapshot so the warm session clears stale state.
    const baseSections = readPersistedRuntimeSections(messages[lastFullIdx]!);
    if (baseSections !== null) {
      const merged = new Map<string, PersistedRuntimeSection>();
      for (const s of baseSections) {
        if (s.body !== null) merged.set(s.key, s);
      }
      let addedClear = false;
      for (const [key, cleared] of precedingClears) {
        if (!merged.has(key)) {
          merged.set(key, cleared);
          addedClear = true;
        }
      }
      if (addedClear) {
        mergedSectionTargetIdx = lastFullIdx;
        mergedSectionText = renderRuntimeStateBlock([...merged.values()]);
        mergedSectionIsFull = true;
      }
    }
  }

  const keepRuntimeIndices = new Set<number>();
  if (lastInitialIdx !== -1) keepRuntimeIndices.add(lastInitialIdx);
  if (keepFullIdx !== -1) keepRuntimeIndices.add(keepFullIdx);
  if (keepChangesIdx !== -1) keepRuntimeIndices.add(keepChangesIdx);
  for (const idx of extraKeepSectionIndices) keepRuntimeIndices.add(idx);

  const items: SelectedReplayMessage[] = [];
  let initialIdx = -1;
  let fullIdx = -1;
  let changesIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const rawClass = classifyRuntimeContext(msg);
    if (rawClass !== null && !keepRuntimeIndices.has(i)) continue;
    const isMergedTarget = i === mergedSectionTargetIdx;
    const runtimeClass = isMergedTarget && mergedSectionIsFull ? "full" : rawClass;
    const nextIdx = items.length;
    if (i === lastInitialIdx) initialIdx = nextIdx;
    if (i === keepFullIdx) fullIdx = nextIdx;
    if (i === keepChangesIdx) changesIdx = nextIdx;
    items.push({
      msg,
      runtimeClass,
      stripInitialStateBody: i === lastInitialIdx && stripInitialState,
      ...(isMergedTarget ? { overrideText: mergedSectionText } : {})
    });
  }

  if (syntheticColdOverlayText !== null && lastFullIdx !== -1) {
    // Insert right after the last completed assistant turn (before any pending
    // user input) so the overlaid `<runtime_state>` chronologically follows the
    // self-write tool calls that produced it.
    let insertAt = items.length;
    for (let i = items.length - 1; i >= 0; i--) {
      if (endsItsTurn(items[i]!.msg)) {
        insertAt = i + 1;
        break;
      }
    }
    if (insertAt <= initialIdx) insertAt = initialIdx + 1;
    items.splice(insertAt, 0, {
      msg: messages[lastFullIdx]!,
      runtimeClass: "full",
      stripInitialStateBody: false,
      syntheticOverlay: true,
      overrideText: syntheticColdOverlayText
    });
    if (initialIdx >= insertAt) initialIdx += 1;
    if (changesIdx >= insertAt) changesIdx += 1;
    fullIdx = insertAt;
  } else if (warmExternalCatchupBaseline) {
    const catchupSections: PersistedRuntimeSection[] = warmExternalCatchupBaseline.sections.map((s) => ({
      key: s.key,
      heading: s.heading,
      body: s.body
    }));
    const catchupText = renderRuntimeStateBlock(catchupSections);
    if (catchupText) {
      let insertAt = items.length;
      for (let i = items.length - 1; i >= 0; i--) {
        if (endsItsTurn(items[i]!.msg)) {
          insertAt = i + 1;
          break;
        }
      }
      const anchorMsg = items[Math.max(0, insertAt - 1)]?.msg ?? messages[0]!;
      const syntheticMsg: AgentMessage = {
        ...anchorMsg,
        role: "user",
        source: "runtime-context",
        content: { type: "text", text: catchupText }
      };
      items.splice(insertAt, 0, {
        msg: syntheticMsg,
        runtimeClass: "sections",
        stripInitialStateBody: false,
        syntheticOverlay: true,
        overrideText: catchupText
      });
      if (initialIdx >= insertAt) initialIdx += 1;
      if (fullIdx >= insertAt) fullIdx += 1;
      changesIdx = insertAt;
    }
  }

  return { items, initialIdx, fullIdx, changesIdx };
}

function buildColdOverlayForFullHistory(
  messages: readonly AgentMessage[],
  runtimeSectionBaseline: RuntimeSectionBaseline
): { msg: AgentMessage; text: string } | null {
  let lastFullIdx = -1;
  const sectionIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const kind = classifyRuntimeContext(messages[i]!);
    if (kind === "initial" || kind === "full") {
      lastFullIdx = i;
      sectionIndices.length = 0;
    } else if (kind === "sections") {
      sectionIndices.push(i);
    }
  }
  const latestIdx = sectionIndices.length > 0 ? sectionIndices[sectionIndices.length - 1]! : lastFullIdx;
  if (lastFullIdx === -1 || latestIdx === -1 || messages[latestIdx]!.seq !== runtimeSectionBaseline.afterSeq) {
    return null;
  }
  const baseSections = readPersistedRuntimeSections(messages[lastFullIdx]!);
  if (!baseSections) return null;
  const merged = new Map<string, PersistedRuntimeSection>();
  for (const s of baseSections) {
    if (s.body !== null) merged.set(s.key, s);
  }
  for (const idx of sectionIndices) {
    const payload = readPersistedRuntimeSections(messages[idx]!);
    if (!payload) return null;
    for (const s of payload) {
      if (s.body === null) merged.delete(s.key);
      else merged.set(s.key, s);
    }
  }
  // Full-history prompts retain earlier runtime-context messages verbatim, so
  // preserve explicit `body: null` clears as `(none)` rather than dropping them.
  applyBaselineToMerged(merged, runtimeSectionBaseline, false);
  const text = renderRuntimeStateBlock([...merged.values()]);
  if (!text) return null;
  return { msg: messages[latestIdx]!, text };
}

function initialStateBodySuffix(msg: AgentMessage): string {
  if (msg.content.type !== "text") return "";
  const rawStateBody = msg.content.metadata?.runtimeStateBody;
  if (typeof rawStateBody === "string") {
    const trimmed = rawStateBody.trim();
    if (trimmed) return trimmed;
  }
  const persisted = readPersistedRuntimeSections(msg);
  return persisted ? renderRuntimeStateBlock(persisted).trim() : "";
}

function formatReplayTextMessage(entry: SelectedReplayMessage): string {
  if (entry.overrideText !== undefined) {
    return entry.overrideText.trim();
  }
  let formattedText = formatTextMessageForModel(entry.msg).trim();
  if (!formattedText) return "";
  if (entry.stripInitialStateBody && entry.msg.content.type === "text") {
    const suffix = initialStateBodySuffix(entry.msg);
    if (suffix && formattedText.endsWith(suffix)) {
      formattedText = formattedText.slice(0, formattedText.length - suffix.length).trimEnd();
      // Drop the header-only initial_context if no static capability manifest preceded the state body.
      if (!formattedText.includes("\n\n")) {
        return "";
      }
    }
  }
  return formattedText;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;
  const suffix = "…";
  const suffixBytes = utf8Bytes(suffix);
  const limit = maxBytes - suffixBytes;
  if (limit <= 0) return "";
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let end = mid;
    // Never split a UTF-16 surrogate pair at the cut boundary.
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    if (utf8Bytes(text.slice(0, end)) <= limit) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let end = lo;
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end).trimEnd()}${suffix}`;
}

function joinedUtf8Bytes(parts: readonly string[]): number {
  let total = 0;
  let count = 0;
  for (const part of parts) {
    if (!part) continue;
    if (count > 0) total += 2; // "\n\n"
    total += utf8Bytes(part);
    count += 1;
  }
  return total;
}

/** True when the current unfinished turn (after the latest completed assistant
 *  reply) already contains at least one persisted `tool_result`. */
export function hasCompletedToolCallsInCurrentTurn(messages: readonly AgentMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (msg.role === "system") continue;
    if (endsItsTurn(msg)) return false;
    if (msg.content.type === "tool_result") return true;
  }
  return false;
}

interface RenderedReplayItem {
  text: string;
  images: acp.ContentBlock[];
}

export interface PackMessagesOptions {
  messages: AgentMessage[];
  freshSession: boolean;
  supportsImages: boolean;
  fallbackSystemPrompt?: string;
  imageDataDir: string | null;
  imageFitter?: ModelImageFitter;
  timeZone?: string;
  /** Maximum UTF-8 bytes allowed for the packed text block (default `DEFAULT_ACP_REPLAY_MAX_BYTES`). */
  maxPromptBytes?: number;
  /** UTF-8 bytes reserved for trailing caller-appended text blocks (e.g. summary instructions). */
  reserveBytes?: number;
  /** Attach images from earlier, already-answered turns on fresh sessions (e.g. ephemeral summaries). */
  includeHistoricalImages?: boolean;
  /** Whether Stage 1/2 trimming may compact or omit older messages to fit `maxPromptBytes`.
   *  Set `false` for compaction/summary calls that must see complete history (throws if a
   *  finite `maxPromptBytes` ceiling is exceeded so the caller can fall back cleanly). */
  allowHistoryOmission?: boolean;
  /** True on a warm session whose earlier turn omitted its full runtime-context baseline. */
  runtimeBaselineMissing?: boolean;
  /** True on a warm session whose earlier turn omitted a runtime-context section update. */
  runtimeUpdateMissing?: boolean;
  /** Trigger message ID for the active wake, ensuring an interleaved trigger that
   *  precedes an earlier wake's final reply is still treated as pending input. */
  triggerMessageId?: string | null;
  /** Earliest active message sequence known to be unconsumed (e.g. interleaved
   *  during a previous ACP prompt), treated as pending input even if a prior wake
   *  appended its final reply at a higher sequence. */
  minPendingSeq?: number | null;
  /** Highest sequence consumed by the ACP turn that recorded `minPendingSeq`.
   *  Any later turn boundary (assistant reply or closed compaction summary) at a
   *  higher sequence supersedes `minPendingSeq` so a stale marker never resurrects
   *  canceled pre-summary images across subsequent wakes or recompactions. */
  minPendingSupersededAfterSeq?: number | null;
  /** Active wake ID(s) (current wake plus any recovered ancestor wakes) so
   *  compaction summaries written during this wake are recognized even on
   *  triggerless wakes that drained queued user input in `preStepHook`. */
  activeWakeIds?: readonly string[] | null;
  /** Optional ephemeral trailing note appended after the packed conversation
   *  (e.g. mid-turn fallback continuation guidance). */
  continuationNote?: string | null;
  /** Optional per-turn input reminder (e.g. duty NO_REPORT reminder) appended
   *  only when the packed prompt actually contains conversation content. */
  inputNote?: string | null;
  /** Whether the calling thread has `chat_history` available (default true). */
  hasChatHistory?: boolean;
  /** True on a warm session catching up after one or more turns executed
   *  outside this ACP session (e.g. a native model turn) so absorbed
   *  self-write metadata and saved baselines are materialized in full. */
  catchingUpExternalTurn?: boolean;
  /** Persisted per-thread self-write runtime-context section baseline to
   *  overlay onto cold replays (`freshSession: true`) or warm recovery/catch-up
   *  when no later `runtime-context` message has absorbed those self-writes yet. */
  runtimeSectionBaseline?: RuntimeSectionBaseline | null;
  /** Optional UTF-8 byte budget reserved during Stage 2 history trimming when
   *  older messages are omitted and `summarizeOmittedHistory` is supplied, so
   *  the generated digest fits cleanly without dropping additional recent turns. */
  reserveOmittedDigestBytes?: number;
  /** Optional async callback to summarize conversation history omitted by Stage 2
   *  into a concise digest injected before the verbatim recent suffix. May return
   *  a plain string or `{ text, truncated }` when either the input or provider
   *  response was truncated. */
  summarizeOmittedHistory?: (input: {
    omittedMessages: readonly AgentMessage[];
    omittedText: string;
    maxDigestBytes: number;
  }) => Promise<string | { text: string; truncated?: boolean } | null>;
  /** Skip calling `summarizeOmittedHistory` when `hasEligibleImages` is true
   *  (e.g. caller is about to reject the turn with `AcpImageUnsupportedError`). */
  skipOmittedDigestOnUnsupportedImages?: boolean;
}

export interface PackedAcpPrompt {
  blocks: acp.ContentBlock[];
  /** Number of non-runtime conversation history messages omitted to fit the budget. */
  omittedHistoryCount: number;
  /** True when Stage 2 omitted history messages were replaced with a fast-model
   *  handoff digest instead of the plain omission placeholder. */
  omittedHistoryDigestApplied: boolean;
  /** True when the applied digest read the full omitted range without
   *  truncating its input (so warm compaction can safely ride this session). */
  omittedHistoryDigestComplete: boolean;
  /** True when any unsummarized conversation history, current runtime-context
   *  content, or image-eligible (current-turn or explicitly requested) image
   *  was omitted or compacted (Stage 1 tool compaction, Stage 2
   *  message/runtime omission, or omission of eligible images on a
   *  non-vision model) so subsequent compaction knows this warm session does
   *  not hold the complete active transcript. Superseded runtime-context
   *  deduplication and intentional omission of already-answered historical
   *  images do not mark a session lossy. */
  lossyReplay: boolean;
  /** True when the static `[initial_context]` message in `messages` was omitted
   *  due to budget (independently of whether a newer dynamic snapshot fit). */
  omittedInitialRuntime: boolean;
  /** True when a full `[runtime_context]` / `[initial_context]` digest in `messages`
   *  was omitted due to budget, meaning subsequent cumulative `changes` updates lack
   *  their baseline in this ACP session until a full digest is delivered. */
  omittedFullRuntime: boolean;
  /** True when a cumulative `[runtime_context update]` in `messages` was omitted
   *  due to budget (or dropped because its baseline was missing). */
  omittedChangesRuntime: boolean;
  /** True when `[initial_context]` was delivered in this packed prompt. */
  deliveredInitialRuntime: boolean;
  /** True when a full `[runtime_context]` / `[initial_context]` digest was delivered. */
  deliveredFullRuntime: boolean;
  /** True when a cumulative `[runtime_context update]` was delivered. */
  deliveredChangesRuntime: boolean;
  /** True when at least one image-eligible message in the packed replay carries
   *  a user image attachment or tool-result image (independent of `supportsImages`). */
  hasEligibleImages: boolean;
}

export async function packMessagesToContentBlocks(opts: PackMessagesOptions): Promise<acp.ContentBlock[]> {
  return (await packMessagesToContentBlocksWithMeta(opts)).blocks;
}

export async function packMessagesToContentBlocksWithMeta(opts: PackMessagesOptions): Promise<PackedAcpPrompt> {
  const { messages, freshSession, supportsImages, fallbackSystemPrompt, imageDataDir } = opts;
  const tz = opts.timeZone ?? localTimeZone();
  const includeHistoricalImages = opts.includeHistoricalImages === true;
  const allowHistoryOmission = opts.allowHistoryOmission !== false;
  const continuationNote = opts.continuationNote?.trim() ?? "";
  const inputNote = opts.inputNote?.trim() ?? "";
  const hasChatHistory = opts.hasChatHistory !== false;
  const trailingReserve =
    (continuationNote ? utf8Bytes(continuationNote) + 2 : 0) +
    (inputNote ? utf8Bytes(inputNote) + 2 : 0);
  const maxPromptBytes = opts.maxPromptBytes ?? DEFAULT_ACP_REPLAY_MAX_BYTES;
  const reserveBytes = Math.max(0, opts.reserveBytes ?? 0) + trailingReserve;
  const effectiveMaxBytes = Number.isFinite(maxPromptBytes)
    ? Math.max(1, maxPromptBytes - reserveBytes)
    : Number.POSITIVE_INFINITY;

  const selection = allowHistoryOmission
    ? selectReplayMessages(
        messages,
        freshSession,
        opts.runtimeSectionBaseline,
        opts.catchingUpExternalTurn === true,
        opts.runtimeUpdateMissing === true
      )
    : (() => {
        const items: SelectedReplayMessage[] = messages.map((msg) => {
          const runtimeClass = classifyRuntimeContext(msg);
          // On cold or warm external-turn full-history compaction, expand
          // `sections` messages from authoritative `runtimeSections` so
          // absorbed self-writes (not rendered in compact `text`) are visible.
          let overrideText: string | undefined;
          if ((freshSession || opts.catchingUpExternalTurn) && runtimeClass === "sections") {
            const persisted = readPersistedRuntimeSections(msg);
            if (persisted && persisted.length > 0) {
              overrideText = renderRuntimeStateBlock(persisted);
            }
          }
          return {
            msg,
            runtimeClass,
            stripInitialStateBody: false,
            ...(overrideText !== undefined ? { overrideText } : {})
          };
        });
        if (opts.runtimeSectionBaseline && opts.runtimeSectionBaseline.sections.length > 0 && messages.length > 0) {
          const overlay = buildColdOverlayForFullHistory(messages, opts.runtimeSectionBaseline);
          if (overlay) {
            items.push({
              msg: overlay.msg,
              runtimeClass: "full",
              stripInitialStateBody: false,
              syntheticOverlay: true,
              overrideText: overlay.text
            });
          } else if (!freshSession) {
            // Warm compaction catching up after an external turn when `messages`
            // holds no runtime-context row at `afterSeq`: emit the saved
            // self-written sections explicitly (with `(none)` for clears).
            const catchupText = renderRuntimeStateBlock(
              opts.runtimeSectionBaseline.sections.map((s) => ({ key: s.key, heading: s.heading, body: s.body }))
            );
            if (catchupText) {
              const anchor = messages[messages.length - 1]!;
              items.push({
                msg: {
                  ...anchor,
                  role: "user",
                  source: "runtime-context",
                  content: { type: "text", text: catchupText }
                },
                runtimeClass: "sections",
                stripInitialStateBody: false,
                syntheticOverlay: true,
                overrideText: catchupText
              });
            }
          }
        }
        return { items, initialIdx: -1, fullIdx: -1, changesIdx: -1 };
      })();
  const { items: selected, initialIdx, fullIdx, changesIdx } = selection;
  const currentTurnStartIndex = findCurrentTurnStartIndex(
    selected.map((item) => item.msg),
    opts,
    (msg) => classifyRuntimeContext(msg) !== null
  );
  const isImageEligibleAt = (idx: number): boolean => includeHistoricalImages || idx >= currentTurnStartIndex;
  const shouldAttachImagesAt = (idx: number): boolean => supportsImages && isImageEligibleAt(idx);

  const eligibleImageMessages = selected.filter((_, idx) => isImageEligibleAt(idx)).map((entry) => entry.msg);
  const hasEligibleImages =
    messagesHaveUserImages(eligibleImageMessages) || messagesHaveToolResultImages(eligibleImageMessages);
  const fitted =
    supportsImages && eligibleImageMessages.length > 0
      ? await (opts.imageFitter ?? modelImages).prepare(eligibleImageMessages, { dataDir: imageDataDir })
      : null;

  const headerParts: string[] = [];
  if (fallbackSystemPrompt?.trim()) {
    headerParts.push(`<system_instructions>\n${fallbackSystemPrompt.trim()}\n</system_instructions>`);
  }
  if (freshSession && messages.length > 1) {
    headerParts.push("[Context restored from Mandate conversation history]");
  }

  let omittedEligibleImages = false;

  const renderEntry = (idx: number, compactTools: boolean): RenderedReplayItem => {
    const entry = selected[idx]!;
    const msg = entry.msg;
    const stamp = formatAgentTime(msg.createdAt, tz);
    const prefix = stamp ? `[${stamp}] ` : "";
    const content = msg.content;
    const parts: string[] = [];
    const images: acp.ContentBlock[] = [];
    const toolResultCap = compactTools ? COMPACT_TOOL_RESULT_MAX_CHARS : FULL_TOOL_RESULT_MAX_CHARS;
    const toolArgsCap = compactTools ? COMPACT_TOOL_ARGS_MAX_CHARS : FULL_TOOL_ARGS_MAX_CHARS;
    const attachImages = shouldAttachImagesAt(idx);

    if (content.type === "summary") {
      parts.push(`${prefix}[Conversation summary]\n${content.summary}`);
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
      const formattedText = formatReplayTextMessage(entry);
      if (formattedText) {
        parts.push(`${prefix}${tag}${formattedText}`);
      }
      if (Array.isArray(content.attachments) && content.attachments.length > 0) {
        const imageAttachments = content.attachments.filter((img) => img.type === "image");
        if (imageAttachments.length > 0 && !supportsImages) {
          if (isImageEligibleAt(idx)) omittedEligibleImages = true;
          const labels = imageAttachments.map((img) => img.name?.trim() || img.id).join(", ");
          parts.push(
            `${prefix}[Image attachments omitted because the current model does not support image input: ${labels}]`
          );
        } else if (imageAttachments.length > 0 && !attachImages) {
          const labels = imageAttachments.map((img) => img.name?.trim() || img.id).join(", ");
          parts.push(`${prefix}[Earlier image attachment omitted: ${labels}]`);
        } else {
          for (const img of imageAttachments) {
            const prepared = fitted?.forModel(img, msg.id) ?? null;
            const data = prepared?.data ?? readImageBase64(msg.threadId, img, imageDataDir);
            if (data) {
              images.push({
                type: "image",
                data,
                mimeType: prepared?.mediaType ?? img.mediaType
              });
            } else {
              parts.push(`${prefix}[Image attachment unavailable: ${img.name?.trim() || img.id}]`);
            }
          }
        }
      }
    } else if (content.type === "assistant") {
      const replyParts: string[] = [];
      if (content.text?.trim()) {
        replyParts.push(content.text.trim());
      }
      if (Array.isArray(content.toolCalls) && content.toolCalls.length > 0) {
        for (const tc of content.toolCalls) {
          const argsJson = safeTruncateJson(tc.args, toolArgsCap);
          replyParts.push(`[Tool call: ${tc.toolName}(${argsJson})]`);
        }
      }
      if (replyParts.length > 0) {
        parts.push(`${prefix}[Previous assistant reply]\n${replyParts.join("\n")}`);
      }
    } else if (content.type === "tool_result") {
      if (content.isError) {
        parts.push(
          `${prefix}[Tool error: ${content.toolName}]\n${truncateReplayText(content.error ?? "Tool execution failed.", toolResultCap)}`
        );
      } else if (isToolImageResultContent(content.result)) {
        parts.push(`${prefix}[Tool result: ${content.toolName}]\n${content.result.message}`);
        if (!supportsImages) {
          if (isImageEligibleAt(idx)) omittedEligibleImages = true;
        } else if (!attachImages) {
          parts.push(
            `${prefix}[Earlier tool image omitted: ${content.result.image.displayPath || content.result.image.name}]`
          );
        } else {
          const prepared = fitted?.forModel(content.result.image, msg.id) ?? null;
          const data = prepared?.data ?? readImageBase64(msg.threadId, content.result.image, imageDataDir);
          if (data) {
            images.push({
              type: "image",
              data,
              mimeType: prepared?.mediaType ?? content.result.image.mediaType
            });
          } else {
            parts.push(
              `${prefix}[Image unavailable: ${content.result.image.displayPath || content.result.image.name}]`
            );
          }
        }
      } else {
        const rendered =
          typeof content.result === "string"
            ? truncateReplayText(content.result, toolResultCap)
            : safeTruncateJson(content.result, toolResultCap);
        parts.push(`${prefix}[Tool result: ${content.toolName}]\n${rendered}`);
      }
    }

    return { text: parts.join("\n\n").trim(), images };
  };

  let rendered = selected.map((_, idx) => renderEntry(idx, false));
  const totalBytesOf = (items: readonly RenderedReplayItem[]) =>
    joinedUtf8Bytes([...headerParts, ...items.map((item) => item.text)]);

  if (!allowHistoryOmission) {
    const totalBytes = totalBytesOf(rendered);
    if (totalBytes > effectiveMaxBytes) {
      throw new Error(
        `ACP prompt (${totalBytes} UTF-8 bytes) exceeds single-prompt limit (${effectiveMaxBytes} bytes) without dropping history`
      );
    }
  }

  // Stage 1: compact older tool outputs/call args while keeping recent turns rich.
  let compactedOlderTools = false;
  if (allowHistoryOmission && selected.length > 1 && totalBytesOf(rendered) > effectiveMaxBytes) {
    const compactCutoff = Math.max(0, currentTurnStartIndex - RECENT_FULL_TOOL_MESSAGES);
    const compacted = selected.map((_, idx) => renderEntry(idx, idx < compactCutoff));
    if (compacted.some((item, idx) => item.text !== rendered[idx]!.text)) {
      compactedOlderTools = true;
    }
    rendered = compacted;
  }

  const formatOmissionNotice = (count: number): string =>
    hasChatHistory
      ? `[Earlier conversation history omitted (${count} ${count === 1 ? "message" : "messages"}) to stay within the ACP prompt budget. Use the chat_history tool to inspect earlier messages if needed.]`
      : `[Earlier conversation history omitted (${count} ${count === 1 ? "message" : "messages"}) to stay within the ACP prompt budget.]`;

  // Stage 2: head-trim older history while unconditionally preserving headers +
  // the current unaddressed turn, and prioritizing summary + latest runtime context
  // + newest conversation turns.
  const keptIndices = new Set<number>();
  let omittedHistoryCount = 0;
  let lastOmittedIdx = -1;
  let stage2UsedBytes = 0;
  let reclaimDigestReserve: (() => void) | null = null;

  const dropOrphanChanges = fullIdx === -1 && changesIdx !== -1 && Boolean(opts.runtimeBaselineMissing);
  if (!allowHistoryOmission || selected.length <= 1 || totalBytesOf(rendered) <= effectiveMaxBytes) {
    for (let i = 0; i < selected.length; i++) {
      if (dropOrphanChanges && i === changesIdx) continue;
      keptIndices.add(i);
    }
  } else {
    let usedBytes = joinedUtf8Bytes(headerParts);
    const addBytes = (text: string): number => {
      if (!text) return 0;
      return (usedBytes > 0 ? 2 : 0) + utf8Bytes(text);
    };
    const addGroupBytes = (indices: readonly number[]): number => {
      let extra = 0;
      let virtualUsed = usedBytes;
      for (const idx of indices) {
        if (keptIndices.has(idx)) continue;
        const text = rendered[idx]!.text;
        if (!text) continue;
        const cost = (virtualUsed > 0 ? 2 : 0) + utf8Bytes(text);
        extra += cost;
        virtualUsed += cost;
      }
      return extra;
    };
    const tryAddGroup = (indices: readonly number[], limit: number): boolean => {
      const cost = addGroupBytes(indices);
      if (usedBytes + cost > limit) return false;
      for (const idx of indices) keptIndices.add(idx);
      usedBytes += cost;
      return true;
    };

    // Priority 1: never drop non-runtime conversation messages in the current
    // unaddressed turn. All runtime-context entries are budgeted atomically in
    // Priority 3 so an oversized full baseline or orphaned delta never bypasses
    // the budget or gets sent without its counterpart.
    for (let i = currentTurnStartIndex; i < selected.length; i++) {
      if (selected[i]!.runtimeClass !== null) continue;
      keptIndices.add(i);
      usedBytes += addBytes(rendered[i]!.text);
    }

    // Exact upper-bound UTF-8 byte cost of the omission notice (including its
    // `\n\n` separator) when `omittedCount` history messages are omitted.
    const omissionNoticeCost = (omittedCount: number): number =>
      omittedCount > 0 ? utf8Bytes(formatOmissionNotice(omittedCount)) + 2 : 0;
    const remainingConversationIndices = (): number[] => {
      const indices: number[] = [];
      for (let i = 0; i < currentTurnStartIndex; i++) {
        if (!keptIndices.has(i) && selected[i]!.runtimeClass === null && rendered[i]!.text) {
          indices.push(i);
        }
      }
      return indices;
    };
    const initialHistoryConversation = remainingConversationIndices();
    const allConversationFits =
      usedBytes + addGroupBytes(initialHistoryConversation) <= effectiveMaxBytes;

    // Priority 2: latest conversation summary in history.
    let latestSummaryIdx = -1;
    for (let i = currentTurnStartIndex - 1; i >= 0; i--) {
      if (selected[i]!.msg.content.type === "summary") {
        latestSummaryIdx = i;
        break;
      }
    }
    if (latestSummaryIdx !== -1) {
      const otherHistoryCount = initialHistoryConversation.filter((idx) => idx !== latestSummaryIdx).length;
      const summaryLimit = allConversationFits
        ? effectiveMaxBytes
        : Math.max(0, effectiveMaxBytes - omissionNoticeCost(otherHistoryCount));
      const addedSummary = tryAddGroup([latestSummaryIdx], summaryLimit);
      // If mandatory content already leaves too little room for the omission notice
      // even after dropping the summary, keep the summary instead of losing both.
      if (!addedSummary && !allConversationFits && usedBytes + omissionNoticeCost(otherHistoryCount + 1) > effectiveMaxBytes) {
        tryAddGroup([latestSummaryIdx], effectiveMaxBytes);
      }
    }

    // Priority 3: retain runtime-context updates atomically with their baseline
    // digest so a cumulative `[runtime_context update]` is never sent orphaned.
    const tryAddRuntimeGroup = (indices: readonly number[]): boolean => {
      const rest = remainingConversationIndices();
      const canFitAllWithRuntime =
        usedBytes + addGroupBytes([...indices, ...rest]) <= effectiveMaxBytes;
      const runtimeLimit = canFitAllWithRuntime
        ? effectiveMaxBytes
        : Math.max(0, effectiveMaxBytes - omissionNoticeCost(rest.length));
      return tryAddGroup(indices, runtimeLimit);
    };
    if (fullIdx !== -1) {
      if (changesIdx !== -1) {
        tryAddRuntimeGroup([fullIdx, changesIdx]);
      } else {
        tryAddRuntimeGroup([fullIdx]);
      }
    } else if (changesIdx !== -1 && !freshSession && !opts.runtimeBaselineMissing) {
      // On a warm session whose baseline was sent in an earlier turn, the
      // trailing cumulative update is valid against that session's baseline.
      tryAddRuntimeGroup([changesIdx]);
    }
    // Standalone static capability manifest (`[initial_context]` after stripping
    // its superseded state body), if distinct from the full digest above.
    if (initialIdx !== -1 && initialIdx !== fullIdx) {
      tryAddRuntimeGroup([initialIdx]);
    }

    // Priority 4: walk backward from the newest history turn to the oldest so
    // the model always sees the most recent context leading into the user's ask.
    // Skip runtime-context entries so Priority 4 never pulls in an orphaned delta.
    const baseKeptIndices = new Set(keptIndices);
    const baseUsedBytes = usedBytes;
    const fillRecentHistory = (reserveBytesForDigest: number) => {
      keptIndices.clear();
      for (const idx of baseKeptIndices) keptIndices.add(idx);
      usedBytes = baseUsedBytes;

      const remainingForPriority4 = remainingConversationIndices();
      const remainingConversationFits =
        usedBytes + addGroupBytes(remainingForPriority4) <= effectiveMaxBytes;
      let remainingAfterCurrent = remainingForPriority4.length;
      for (let i = currentTurnStartIndex - 1; i >= 0; i--) {
        if (keptIndices.has(i) || selected[i]!.runtimeClass !== null) continue;
        if (!rendered[i]!.text) {
          keptIndices.add(i);
          continue;
        }
        remainingAfterCurrent -= 1;
        const noticeCost = omissionNoticeCost(remainingAfterCurrent);
        const effectiveReserve =
          remainingAfterCurrent > 0 ? Math.max(noticeCost, reserveBytesForDigest) : 0;
        const itemLimit = remainingConversationFits
          ? effectiveMaxBytes
          : Math.max(0, effectiveMaxBytes - effectiveReserve);
        if (!tryAddGroup([i], itemLimit)) {
          // Once an older message doesn't fit, stop pulling even older conversation
          // messages so the remaining recent suffix stays contiguous.
          break;
        }
      }

      omittedHistoryCount = 0;
      lastOmittedIdx = -1;
      for (let i = 0; i < currentTurnStartIndex; i++) {
        if (!keptIndices.has(i) && selected[i]!.runtimeClass === null && rendered[i]!.text) {
          omittedHistoryCount += 1;
          lastOmittedIdx = i;
        }
      }
      stage2UsedBytes = usedBytes;
    };

    const digestReserveBytes =
      opts.summarizeOmittedHistory &&
      !(opts.skipOmittedDigestOnUnsupportedImages && hasEligibleImages)
        ? Math.max(0, opts.reserveOmittedDigestBytes ?? 0)
        : 0;
    fillRecentHistory(digestReserveBytes);
    reclaimDigestReserve = digestReserveBytes > 0 ? () => fillRecentHistory(0) : null;
  }

  const finalTextParts: string[] = [...headerParts];
  const blocks: acp.ContentBlock[] = [];
  let noticeInserted = false;
  let omissionNotice = "";
  let omittedHistoryDigestApplied = false;
  let omittedHistoryDigestComplete = false;

  if (omittedHistoryCount > 0) {
    const noticeSeparatorBytes = stage2UsedBytes > 0 ? 2 : 0;
    const availableNoticeBytes = Number.isFinite(effectiveMaxBytes)
      ? Math.max(0, effectiveMaxBytes - stage2UsedBytes - noticeSeparatorBytes)
      : Number.POSITIVE_INFINITY;
    const shouldTryDigest =
      Boolean(opts.summarizeOmittedHistory) &&
      !(opts.skipOmittedDigestOnUnsupportedImages && hasEligibleImages);
    if (shouldTryDigest) {
      const digestHeader = hasChatHistory
        ? `[Digest of earlier conversation history (${omittedHistoryCount} ${omittedHistoryCount === 1 ? "message" : "messages"} omitted to stay within the ACP prompt budget; use the chat_history tool to inspect verbatim details if needed)]`
        : `[Digest of earlier conversation history (${omittedHistoryCount} ${omittedHistoryCount === 1 ? "message" : "messages"} omitted to stay within the ACP prompt budget)]`;
      const headerOverhead = utf8Bytes(digestHeader) + 1; // + "\n"
      const maxDigestBytes = Number.isFinite(availableNoticeBytes)
        ? availableNoticeBytes - headerOverhead
        : 8_000;
      if (maxDigestBytes >= ACP_REPLAY_DIGEST_MIN_BYTES) {
        const omittedMessages: AgentMessage[] = [];
        const omittedTexts: string[] = [];
        for (let i = 0; i < currentTurnStartIndex; i++) {
          if (!keptIndices.has(i) && selected[i]!.runtimeClass === null && rendered[i]!.text) {
            omittedMessages.push(selected[i]!.msg);
            omittedTexts.push(rendered[i]!.text);
          }
        }
        let rawDigest: string | { text: string; truncated?: boolean } | null = null;
        try {
          rawDigest = await opts.summarizeOmittedHistory!({
            omittedMessages,
            omittedText: omittedTexts.join("\n\n"),
            maxDigestBytes
          });
        } catch (err) {
          if (err instanceof WakeCanceledError) throw err;
          rawDigest = null;
        }
        const digestText = typeof rawDigest === "string" ? rawDigest : (rawDigest?.text ?? "");
        const digestSourceTruncated =
          typeof rawDigest === "object" && rawDigest !== null && rawDigest.truncated === true;
        const trimmedDigest = digestText.trim();
        if (trimmedDigest) {
          const clampedDigest = truncateToUtf8Bytes(trimmedDigest, maxDigestBytes).trim();
          const digestOutputClamped = clampedDigest !== trimmedDigest;
          if (clampedDigest) {
            const candidateDigestNotice = `${digestHeader}\n${clampedDigest}`;
            if (utf8Bytes(candidateDigestNotice) <= availableNoticeBytes) {
              omissionNotice = candidateDigestNotice;
              omittedHistoryDigestApplied = true;
              omittedHistoryDigestComplete = !digestSourceTruncated && !digestOutputClamped;
            }
          }
        }
      }
    }
    if (!omissionNotice) {
      // No digest was applied: reclaim any reserved digest bytes for verbatim
      // recent history before building the short omission notice.
      reclaimDigestReserve?.();
      if (omittedHistoryCount > 0) {
        const fallbackSeparatorBytes = stage2UsedBytes > 0 ? 2 : 0;
        const fallbackAvailableBytes = Number.isFinite(effectiveMaxBytes)
          ? Math.max(0, effectiveMaxBytes - stage2UsedBytes - fallbackSeparatorBytes)
          : Number.POSITIVE_INFINITY;
        const candidateNotice = formatOmissionNotice(omittedHistoryCount);
        if (utf8Bytes(candidateNotice) <= fallbackAvailableBytes) {
          omissionNotice = candidateNotice;
        }
      }
    }
  }

  for (let i = 0; i < selected.length; i++) {
    if (omissionNotice && !noticeInserted && i > lastOmittedIdx && keptIndices.has(i)) {
      finalTextParts.push(omissionNotice);
      noticeInserted = true;
    }
    if (!keptIndices.has(i)) continue;
    const item = rendered[i]!;
    if (item.text) finalTextParts.push(item.text);
    for (const image of item.images) blocks.push(image);
  }
  if (omissionNotice && !noticeInserted) {
    finalTextParts.push(omissionNotice);
  }
  if (continuationNote) {
    finalTextParts.push(continuationNote);
  }
  if (inputNote && (finalTextParts.length > 0 || blocks.length > 0)) {
    finalTextParts.push(inputNote);
  }

  const joined = finalTextParts.join("\n\n").trim();
  if (joined) {
    blocks.unshift({ type: "text", text: joined });
  }
  const isOmittedRuntime = (idx: number): boolean =>
    idx !== -1 && !keptIndices.has(idx) && rendered[idx]!.text.length > 0;
  const omittedInitialRuntime = isOmittedRuntime(initialIdx);
  const omittedFullRuntime = isOmittedRuntime(fullIdx);
  const omittedChangesRuntime = isOmittedRuntime(changesIdx);
  const omittedRuntimeContext = omittedInitialRuntime || omittedFullRuntime || omittedChangesRuntime;
  return {
    blocks,
    omittedHistoryCount,
    omittedHistoryDigestApplied,
    omittedHistoryDigestComplete,
    lossyReplay:
      omittedHistoryCount > 0 ||
      compactedOlderTools ||
      omittedEligibleImages ||
      omittedRuntimeContext,
    omittedInitialRuntime,
    omittedFullRuntime,
    omittedChangesRuntime,
    deliveredInitialRuntime: initialIdx !== -1 && keptIndices.has(initialIdx),
    deliveredFullRuntime: fullIdx !== -1 && keptIndices.has(fullIdx),
    deliveredChangesRuntime: changesIdx !== -1 && keptIndices.has(changesIdx),
    hasEligibleImages
  };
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

const INLINE_ERROR_BANNER_RE =
  /(?:^|\r?\n)⚠[ \t]+([^\r\n]+)(?:\r?\n(Error ID:[ \t]*\S+))?[ \t]*(?:\r?\n)*$/;
const INLINE_QUOTA_BANNER_RE =
  /^(?:error:\s*)?(?:(?:individual|model|daily|hourly|weekly|monthly|account|api|third[- ]?party)\s+)?(?:quota|usage\s+(?:limit|cap)|rate[- ]?limit)\s+(?:(?:reached|exceeded|exhausted|hit)(?=$|[.!,:;(]|\s+(?:for|on)\b)|resets\s+in\s+\d+[dhms](?=$|[.!,:;(]))|^(?:error:\s*)?(?:you\s+have\s+)?(?:reached|exceeded|exhausted|hit)\s+(?:your\s+|the\s+)?(?:individual\s+|model\s+|third[- ]?party\s+)?(?:quota|usage\s+(?:limit|cap)|rate[- ]?limit)(?=$|[.!,:;(]|\s+(?:for|on)\b)|^(?:error:\s*)?too\s+many\s+requests(?=$|[.!,:;(]\s*(?:$|\(|please\b|try\s+again\b|retry\b|slow\s+down\b|wait\b|you\b)|\s*\()|^(?:error:\s*)?please\s+upgrade\s+your\s+subscription\s+to\s+increase\s+your\s+limits\b/i;
const INLINE_CAPACITY_BANNER_RE =
  /^(?:error:\s*)?(?:our\s+servers\s+are\s+experiencing\s+high\s+traffic|no\s+capacity\s+available\s+for\s+model)\b/i;
const INLINE_CODE_BANNER_RE =
  /^(?:error:\s*)?(?:UNAVAILABLE|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|NOT_FOUND|DEADLINE_EXCEEDED|INTERNAL|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT)\s*\(code\s+(\d{3})\):|\((?:UNAVAILABLE|RESOURCE_EXHAUSTED|FAILED_PRECONDITION|NOT_FOUND|DEADLINE_EXCEEDED|INTERNAL|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT)\s*\(code\s+(\d{3})\):[^)]*\)$/i;

function isInsideOpenCodeFence(prefix: string): boolean {
  let openFence: { char: "`" | "~"; length: number } | null = null;
  for (const line of prefix.split(/\r?\n/)) {
    const match = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!match) continue;
    const marker = match[1]!;
    const rest = match[2] ?? "";
    const char = marker[0] as "`" | "~";
    if (!openFence) {
      if (char === "`" && rest.includes("`")) continue;
      openFence = { char, length: marker.length };
    } else if (char === openFence.char && marker.length >= openFence.length && /^[ \t]*$/.test(rest)) {
      openFence = null;
    }
  }
  return openFence !== null;
}

/** Detects synthetic upstream/quota/capacity error banners that `agy` ACP mode
 *  emits as `agent_message_chunk` text (`\n⚠ ...`) before ending the prompt
 *  with `stopReason: "end_turn"`. Returns a structured Error (with HTTP-equivalent
 *  `status` when known) so Mandate fails the attempt cleanly, clears the
 *  transient streamed banner, pauses the model, and falls back instead of
 *  persisting the warning text as an assistant reply. */
export function detectAcpInlineErrorBanner(
  text: string,
  preset?: string
): (Error & { status?: number; acpInlineError: true }) | null {
  if (preset !== "agy" || !text) return null;
  const match = INLINE_ERROR_BANNER_RE.exec(text);
  if (!match) return null;
  const prefix = text.slice(0, match.index);
  if (isInsideOpenCodeFence(prefix)) return null;

  const headline = (match[1] ?? "").trim();
  const errorIdLine = match[2]?.trim();
  if (!headline) return null;

  const codeMatch = INLINE_CODE_BANNER_RE.exec(headline);
  const isQuota = INLINE_QUOTA_BANNER_RE.test(headline);
  const isCapacity = INLINE_CAPACITY_BANNER_RE.test(headline);
  if (!codeMatch && !isQuota && !isCapacity && !errorIdLine) return null;

  const message = errorIdLine ? `${headline}\n${errorIdLine}` : headline;
  const parsedCode = codeMatch ? Number(codeMatch[1] ?? codeMatch[2]) : null;
  const status =
    parsedCode !== null && Number.isInteger(parsedCode)
      ? parsedCode
      : isQuota
        ? 429
        : isCapacity
          ? 503
          : undefined;

  return Object.assign(new Error(message), {
    ...(status !== undefined ? { status } : {}),
    acpInlineError: true as const
  });
}

/**
 * Converts an ACP v2 `stopReason: "error"` prompt response into a thrown Error
 * (preserving any structured `error.message` / `code` / `status` from the CLI)
 * so main turns, summaries, and background tasks enter Mandate's retry/fallback
 * pipeline instead of treating the turn as completed.
 */
export function createAcpErrorStopReasonError(
  result: AcpPromptResult,
  label: string
): (Error & { acpStopReason: "error"; code?: string | number; status?: number; data?: unknown }) | null {
  if (result.stopReason !== "error") return null;
  const detail = result.error;
  const message = detail?.message?.trim() || `${label} stopped with error`;
  return Object.assign(new Error(message), {
    acpStopReason: "error" as const,
    ...(detail?.code !== undefined ? { code: detail.code } : {}),
    ...(detail?.status !== undefined ? { status: detail.status } : {}),
    ...(detail?.data !== undefined ? { data: detail.data } : {})
  });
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
