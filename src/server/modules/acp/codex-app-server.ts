import { spawn } from "node:child_process";
import type * as acp from "@agentclientprotocol/sdk";
import type {
  AcpQuotaBucketDto,
  CodexModelProviderOptionDto,
  ProviderModelCatalogItem
} from "../../../shared/api/settings.js";
import {
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  DEFAULT_MODEL_INPUTS,
  type AcpProviderConfig,
  type ModelInputType,
  type ReasoningEffort
} from "../../../shared/settings.js";
import { errorText } from "../../../shared/error-text.js";
import { logError } from "../../platform/logger.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import type {
  AcpPermissionRejectionListener,
  AcpPromptResult,
  AcpUpdateListener,
  AcpUsageSummary
} from "./acp-client-manager.js";
import type { AcpQuotaSnapshot } from "./acp-quota.js";
import {
  ACP_PROBE_TIMEOUT_MS as PROBE_TIMEOUT_MS,
  ACP_SESSION_OP_TIMEOUT_MS as SESSION_OP_TIMEOUT_MS,
  drainProcessStderr
} from "./acp-process-utils.js";
import type { SessionToolDefinition, SessionToolResult } from "./mandate-mcp-server.js";
import {
  CODEX_DISABLED_FLAGS,
  CODEX_THREAD_DISABLED_FEATURES,
  CodexJsonRpcConnection,
  effectiveCodexClientName,
  effectiveCodexModelProvider,
  hasCodexConfigOverride,
  initializeCodexAppServer,
  prepareCodexAppServerArgs,
  resolveCodexProfileModelCatalog,
  type CodexArgResolveOptions
} from "./codex-jsonrpc.js";

export {
  CODEX_DISABLED_FLAGS,
  CODEX_THREAD_DISABLED_FEATURES,
  CodexJsonRpcConnection,
  effectiveCodexClientName,
  effectiveCodexModelProvider,
  initializeCodexAppServer,
  prepareCodexAppServerArgs,
  resolveCodexProfileModelCatalog,
  type CodexArgResolveOptions
};

const QUOTA_TIMEOUT_MS = 15_000;
const MAX_MODEL_LIST_PAGES = 5;

/** Prefix applied to Mandate dynamic tools registered with Codex app-server
 *  so no built-in Codex tool (such as `update_plan`) can shadow Mandate tools. */
export const CODEX_DYNAMIC_TOOL_PREFIX = "mandate_";

/** Headroom multiplier applied to Mandate's compaction threshold when sizing
 *  Codex app-server's `model_context_window` (e.g. 500k -> 600k). Codex applies
 *  its ~95% effective-window factor (`600k -> 570k`) and Mandate caps ACP
 *  compaction at 90% of that (`513k`), so Mandate compacts at the configured
 *  threshold first while Codex automatically clamps to each model's
 *  `max_context_window`. */
export const CODEX_CONTEXT_WINDOW_HEADROOM_MULTIPLIER = 1.2;
const CODEX_CONTEXT_WINDOW_MIN_TOKENS = 10_000;

export function codexContextWindowForThreshold(thresholdTokens: number | null | undefined): number | null {
  if (typeof thresholdTokens !== "number" || !Number.isFinite(thresholdTokens) || thresholdTokens <= 0) {
    return null;
  }
  const target = Math.ceil(thresholdTokens * CODEX_CONTEXT_WINDOW_HEADROOM_MULTIPLIER);
  return target >= CODEX_CONTEXT_WINDOW_MIN_TOKENS ? target : null;
}

export interface CodexTokenTotals {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

const ZERO_TOTALS: CodexTokenTotals = {
  inputTokens: 0,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
  totalTokens: 0
};

export type CodexToolInvoker = (
  toolName: string,
  args: unknown
) => Promise<SessionToolResult>;

const MAX_ERROR_DETAIL_CHARS = 600;
const FAIL_FAST_INTERRUPT_GRACE_MS = 2_000;

export type CodexNormalizedError = Error & { status?: number; code?: string };

interface ActiveCodexTurn {
  turnId: string | null;
  turnStartDispatched: boolean;
  cancelRequested: boolean;
  userCancelRequested: boolean;
  interruptSent: boolean;
  onTurnReady?: () => void;
  startTotals: CodexTokenTotals;
  streamedMessageItemIds: Set<string>;
  lastError: CodexNormalizedError | null;
  failFastError: CodexNormalizedError | null;
  failFastTimer: ReturnType<typeof setTimeout> | null;
  resolve: (result: AcpPromptResult) => void;
  reject: (err: unknown) => void;
}

export interface CodexSessionRuntime {
  threadId: string;
  modelProvider: string;
  /** Initial model reported by `thread/start` (whose default effort is `threadDefaultEffort`). */
  initialModel: string | null;
  desiredModel: string | null;
  desiredEffort: ReasoningEffort;
  desiredServiceTier: string;
  /** Default reasoning effort configured in Codex config.toml (`model_reasoning_effort`), if any. */
  configuredEffort: string | null;
  /** Initial reasoning effort reported by Codex `thread/start`. */
  threadDefaultEffort: string | null;
  /** Once any turn sends an explicit `effort`, Codex keeps that override sticky across
   *  subsequent turns until another explicit `effort` replaces it. */
  hasStickyEffort: boolean;
  /** Model used by the previous turn on this warm thread (to re-resolve default effort on switch). */
  lastTurnModel: string | null;
  threadTotals: CodexTokenTotals;
  /** Maps exposed Codex dynamic tool names (`mandate_<name>`) back to Mandate tool names. */
  dynamicToolNames: Map<string, string>;
  invokeTool: CodexToolInvoker | null;
  activeTurn: ActiveCodexTurn | null;
}

export interface CodexAppServerRuntime {
  rpc: CodexJsonRpcConnection;
  sessions: Map<string, CodexSessionRuntime>;
  defaultEffortByModel: Map<string, string>;
  loadedDefaultEffortsForProvider: Set<string>;
  /** Restored cumulative token totals received from `thread/tokenUsage/updated`
   *  before `registerCodexSession` runs (e.g. emitted in the same stdout chunk
   *  as a `thread/resume` or `thread/fork` response). */
  pendingThreadTotals?: Map<string, CodexTokenTotals>;
}

export interface CodexProbeResult {
  models: ProviderModelCatalogItem[];
  supportsImage: boolean;
  agentName: string;
  agentVersion?: string;
  codexProviders?: CodexModelProviderOptionDto[];
}

function parseCodexUserAgentVersion(initResult: Record<string, unknown>): string | undefined {
  const ua = typeof initResult.userAgent === "string" ? initResult.userAgent.trim() : "";
  if (!ua) return undefined;
  const match = /\/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$)/.exec(ua);
  return match?.[1];
}

/** Probes a local `codex app-server` for its configured `model_providers` and
 *  the live model list for `config.modelProvider` (defaulting to `"openai"`). */
export async function probeCodexAppServer(
  config: AcpProviderConfig,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs?: number; homeDir?: string } = {}
): Promise<CodexProbeResult> {
  const command = config.command.trim();
  if (!command) {
    throw new Error("Codex command is not configured");
  }
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const spawnArgs = prepareCodexAppServerArgs(config, "probe", { env, homeDir: opts.homeDir });
  const stderrTail: string[] = [];
  const proc = spawn(command, spawnArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    env
  });
  proc.on("error", () => {});
  drainProcessStderr(proc, stderrTail);
  const rpc = new CodexJsonRpcConnection(proc, stderrTail);

  try {
    const initResult = await initializeCodexAppServer(rpc, timeoutMs, undefined, effectiveCodexClientName(config));
    const agentVersion = parseCodexUserAgentVersion(initResult);

    let codexProviders: CodexModelProviderOptionDto[] | undefined;
    try {
      const listedProviders = await rpc.request<{
        data?: Array<{ id?: unknown; name?: unknown }>;
        defaultProviderId?: unknown;
      }>("modelProvider/list", {}, timeoutMs);
      const defaultId =
        typeof listedProviders?.defaultProviderId === "string"
          ? listedProviders.defaultProviderId.trim()
          : "";
      const items = Array.isArray(listedProviders?.data) ? listedProviders.data : [];
      const parsed: CodexModelProviderOptionDto[] = [];
      for (const item of items) {
        const id = typeof item?.id === "string" ? item.id.trim() : "";
        if (!id) continue;
        const name = typeof item?.name === "string" && item.name.trim() ? item.name.trim() : id;
        parsed.push({ id, name, ...(id === defaultId ? { isDefault: true } : {}) });
      }
      if (parsed.length > 0) {
        parsed.sort((a, b) => {
          if (a.id === ACP_CODEX_DEFAULT_MODEL_PROVIDER) return -1;
          if (b.id === ACP_CODEX_DEFAULT_MODEL_PROVIDER) return 1;
          return a.id.localeCompare(b.id);
        });
        codexProviders = parsed;
      }
    } catch {
      // Older Codex versions may omit modelProvider/list; keep probing models.
    }

    const modelProvider = effectiveCodexModelProvider(config);
    const byId = new Map<string, ProviderModelCatalogItem>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_MODEL_LIST_PAGES; page++) {
      const res: {
        data?: Array<Record<string, unknown>>;
        nextCursor?: unknown;
      } = await rpc.request(
        "model/list",
        {
          modelProvider,
          includeHidden: false,
          ...(cursor ? { cursor } : {})
        },
        timeoutMs
      );
      const data = Array.isArray(res?.data) ? res.data : [];
      for (const raw of data) {
        const id =
          typeof raw?.id === "string" && raw.id.trim()
            ? raw.id.trim()
            : typeof raw?.model === "string" && raw.model.trim()
              ? raw.model.trim()
              : "";
        if (!id || byId.has(id)) continue;
        const modalities = Array.isArray(raw.inputModalities)
          ? raw.inputModalities.filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase())
          : [];
        const hasDeclaredImage = modalities.length > 0 ? modalities.includes("image") : undefined;
        const input: ModelInputType[] =
          modalities.length > 0
            ? Array.from(
                new Set<ModelInputType>([
                  "text",
                  ...(modalities.includes("image") ? (["image"] as const) : [])
                ])
              )
            : [...DEFAULT_MODEL_INPUTS];
        const rawEfforts = Array.isArray(raw.supportedReasoningEfforts)
          ? (raw.supportedReasoningEfforts as Array<Record<string, unknown>>)
          : [];
        const supportsReasoning =
          rawEfforts.length > 0
            ? rawEfforts.some((e) => {
                const eff = typeof e?.reasoningEffort === "string" ? e.reasoningEffort.trim().toLowerCase() : "";
                return eff !== "" && eff !== "none" && eff !== "off";
              })
            : true;
        byId.set(id, {
          id,
          input,
          supportsReasoning,
          declared: {
            ...(hasDeclaredImage !== undefined ? { image: hasDeclaredImage } : {}),
            ...(rawEfforts.length > 0 ? { reasoning: supportsReasoning } : {})
          }
        });
      }
      const next = typeof res?.nextCursor === "string" && res.nextCursor.trim() ? res.nextCursor.trim() : null;
      if (!next) break;
      cursor = next;
    }

    const models = Array.from(byId.values());
    const supportsImage = models.length === 0 || models.some((m) => m.input.includes("image"));
    return {
      models,
      supportsImage,
      agentName: "codex-app-server",
      ...(agentVersion ? { agentVersion } : {}),
      ...(codexProviders ? { codexProviders } : {})
    };
  } catch (err) {
    const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
    throw new Error(`Codex app-server probe failed: ${errorText(err)}${tail}`);
  } finally {
    rpc.close();
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const force = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1000);
    force.unref?.();
  }
}

function formatCodexWindow(minutes: unknown, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isFinite(minutes) || minutes <= 0) return fallback;
  if (minutes === 300) return "5h";
  if (minutes === 10_080) return "weekly";
  if (minutes >= 1440 && minutes % 1440 === 0) return `${Math.round(minutes / 1440)}d`;
  if (minutes >= 60 && minutes % 60 === 0) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes)}m`;
}

function formatPlanGroupName(planType: unknown): string {
  if (typeof planType !== "string" || !planType.trim()) return "Codex";
  const normalized = planType.trim().toLowerCase();
  const labels: Record<string, string> = {
    pro: "Codex Pro",
    plus: "Codex Plus",
    team: "Codex Team",
    enterprise: "Codex Enterprise",
    free: "Codex Free",
    go: "Codex Go",
    edu: "Codex Edu"
  };
  return labels[normalized] ?? "Codex";
}

/** Parses `account/rateLimits/read` response from `codex app-server` into
 *  Mandate's unified `AcpQuotaSnapshot` shape. */
export function parseCodexRateLimits(raw: unknown): AcpQuotaSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Codex rate limits response was empty");
  }
  const obj = raw as Record<string, unknown>;
  const byId =
    obj.rateLimitsByLimitId && typeof obj.rateLimitsByLimitId === "object"
      ? (obj.rateLimitsByLimitId as Record<string, unknown>)
      : null;
  const snapshotRaw =
    (byId?.codex && typeof byId.codex === "object" ? byId.codex : null) ??
    (obj.rateLimits && typeof obj.rateLimits === "object" ? obj.rateLimits : null);
  if (!snapshotRaw || typeof snapshotRaw !== "object") {
    throw new Error("No Codex rate limit snapshot found");
  }
  const snap = snapshotRaw as Record<string, unknown>;
  const buckets: AcpQuotaBucketDto[] = [];

  const pushWindow = (key: "primary" | "secondary", fallbackWindow: string) => {
    const win = snap[key];
    if (!win || typeof win !== "object") return;
    const w = win as Record<string, unknown>;
    if (typeof w.usedPercent !== "number" || !Number.isFinite(w.usedPercent)) return;
    const remainingFraction = Math.min(1, Math.max(0, (100 - w.usedPercent) / 100));
    const windowLabel = formatCodexWindow(w.windowDurationMins, fallbackWindow);
    const resetAt =
      typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt > 0
        ? new Date(w.resetsAt * 1000).toISOString()
        : null;
    buckets.push({
      id: `codex-${key}`,
      name: windowLabel,
      window: windowLabel,
      remainingFraction,
      remainingPercent: Math.round(remainingFraction * 100),
      resetAt
    });
  };

  pushWindow("primary", "5h");
  pushWindow("secondary", "weekly");

  if (buckets.length === 0) {
    throw new Error("Codex rate limits returned no usage windows");
  }

  return {
    groupName: formatPlanGroupName(snap.planType),
    buckets
  };
}

/** Fetches remaining Codex subscription quota via `codex app-server` `account/rateLimits/read`. */
export async function fetchCodexQuota(
  config: AcpProviderConfig,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs?: number; homeDir?: string } = {}
): Promise<AcpQuotaSnapshot> {
  if (config.preset !== "codex") {
    throw new Error("Codex quota lookup is only supported for the codex preset");
  }
  const command = config.command.trim();
  if (!command) {
    throw new Error("Codex command is not configured");
  }
  const timeoutMs = opts.timeoutMs ?? QUOTA_TIMEOUT_MS;
  const spawnArgs = prepareCodexAppServerArgs(config, "probe", { env, homeDir: opts.homeDir });
  const stderrTail: string[] = [];
  const proc = spawn(command, spawnArgs, {
    stdio: ["pipe", "pipe", "pipe"],
    env
  });
  proc.on("error", () => {});
  drainProcessStderr(proc, stderrTail);
  const rpc = new CodexJsonRpcConnection(proc, stderrTail);

  try {
    await initializeCodexAppServer(rpc, timeoutMs, undefined, effectiveCodexClientName(config));
    const raw = await rpc.request<Record<string, unknown>>("account/rateLimits/read", {}, timeoutMs);
    return parseCodexRateLimits(raw);
  } catch (err) {
    const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
    throw new Error(`Codex quota lookup failed: ${errorText(err)}${tail}`);
  } finally {
    rpc.close();
    try {
      proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const force = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1000);
    force.unref?.();
  }
}

export function mapEffortForCodex(effort: ReasoningEffort): string | undefined {
  if (!effort || effort === "provider-default") return undefined;
  return effort;
}

export function mapServiceTierForCodex(serviceTier?: string | null): string | null {
  const trimmed = typeof serviceTier === "string" ? serviceTier.trim() : "";
  if (!trimmed) return "default";
  return trimmed;
}

export function mapPromptBlocksToCodexInput(blocks: readonly acp.ContentBlock[]): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text) {
        input.push({ type: "text", text: block.text, text_elements: [] });
      }
    } else if (block.type === "image") {
      if (block.data && block.mimeType) {
        input.push({ type: "image", url: `data:${block.mimeType};base64,${block.data}` });
      }
    }
  }
  return input;
}

export function formatCodexDynamicToolResult(res: SessionToolResult): {
  contentItems: Array<{ type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string }>;
  success: boolean;
} {
  const contentItems: Array<{ type: "inputText"; text: string } | { type: "inputImage"; imageUrl: string }> = [];
  for (const part of res.content) {
    if (part.type === "text") {
      contentItems.push({ type: "inputText", text: part.text });
    } else if (part.type === "image") {
      contentItems.push({ type: "inputImage", imageUrl: `data:${part.mimeType};base64,${part.data}` });
    }
  }
  if (contentItems.length === 0) {
    contentItems.push({ type: "inputText", text: res.isError ? "Tool execution failed." : "" });
  }
  return { contentItems, success: !res.isError };
}

function parseTokenBreakdown(raw: unknown): CodexTokenTotals | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    inputTokens: num(r.inputTokens),
    cachedInputTokens: num(r.cachedInputTokens),
    cacheWriteInputTokens: num(r.cacheWriteInputTokens),
    outputTokens: num(r.outputTokens),
    reasoningOutputTokens: num(r.reasoningOutputTokens),
    totalTokens: num(r.totalTokens)
  };
}

export function diffCodexTokenUsage(
  after: CodexTokenTotals,
  before: CodexTokenTotals
): AcpUsageSummary | undefined {
  const delta = (a: number, b: number) => Math.max(0, a - b);
  const inputTokens = delta(after.inputTokens, before.inputTokens);
  const cachedReadTokens = delta(after.cachedInputTokens, before.cachedInputTokens);
  const cachedWriteTokens = delta(after.cacheWriteInputTokens, before.cacheWriteInputTokens);
  const outputTokens = delta(after.outputTokens, before.outputTokens);
  const thoughtTokens = delta(after.reasoningOutputTokens, before.reasoningOutputTokens);
  const totalTokens = delta(after.totalTokens, before.totalTokens);
  if (
    inputTokens === 0 &&
    cachedReadTokens === 0 &&
    cachedWriteTokens === 0 &&
    outputTokens === 0 &&
    thoughtTokens === 0 &&
    totalTokens === 0
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    ...(cachedReadTokens > 0 ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens > 0 ? { cachedWriteTokens } : {}),
    ...(thoughtTokens > 0 ? { thoughtTokens } : {}),
    totalTokens: totalTokens || inputTokens + outputTokens
  };
}

const RETRYABLE_4XX_STATUSES = new Set([408, 409, 425, 429]);

function isNonRetryableCodexHttpStatus(status: number | undefined): boolean {
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    !RETRYABLE_4XX_STATUSES.has(status)
  );
}

function clearFailFastTimer(active: ActiveCodexTurn): void {
  if (active.failFastTimer !== null) {
    clearTimeout(active.failFastTimer);
    active.failFastTimer = null;
  }
}

export function getCodexActiveTurnLastError(
  runtime: CodexAppServerRuntime,
  sessionId: string
): CodexNormalizedError | null {
  const active = runtime.sessions.get(sessionId)?.activeTurn;
  return active?.failFastError ?? active?.lastError ?? null;
}

const CODEX_RATE_LIMIT_ERROR_CODES = new Set([
  "rateLimitExceeded",
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded"
]);

const CODEX_UNAVAILABLE_ERROR_CODES = new Set([
  "serverOverloaded",
  "policyCapacityUnavailable",
  "flexUnavailable"
]);

export function normalizeCodexTurnError(rawError: unknown): CodexNormalizedError {
  const obj = rawError && typeof rawError === "object" ? (rawError as Record<string, unknown>) : null;
  const rawMessage = typeof obj?.message === "string" ? obj.message.trim() : "";
  const rawDetailsFull =
    typeof obj?.additionalDetails === "string" ? obj.additionalDetails.trim() : "";
  const rawDetails =
    rawDetailsFull.length > MAX_ERROR_DETAIL_CHARS
      ? `${rawDetailsFull.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
      : rawDetailsFull;
  let message: string;
  if (rawDetails) {
    if (!rawMessage || /^reconnecting\b/i.test(rawMessage)) {
      message = rawDetails;
    } else if (rawMessage.includes(rawDetails)) {
      message = rawMessage;
    } else {
      message = `${rawMessage}: ${rawDetails}`;
    }
  } else {
    message = rawMessage || "Codex turn failed";
  }
  const info = obj?.codexErrorInfo;
  const err = new Error(message) as CodexNormalizedError;

  if (typeof info === "string") {
    err.code = info;
    if (CODEX_RATE_LIMIT_ERROR_CODES.has(info)) err.status = 429;
    else if (info === "unauthorized") err.status = 401;
    else if (CODEX_UNAVAILABLE_ERROR_CODES.has(info)) err.status = 503;
    else if (info === "badRequest") err.status = 400;
    else if (info === "modelNotFound") err.status = 404;
    else if (info === "internalServerError") err.status = 500;
  } else if (info && typeof info === "object") {
    for (const [key, val] of Object.entries(info as Record<string, unknown>)) {
      err.code = key;
      if (val && typeof val === "object") {
        const status = (val as Record<string, unknown>).httpStatusCode;
        if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
          err.status = status;
        }
      }
    }
  }
  return err;
}

/** Wires incoming `codex app-server` notifications and server requests to
 *  Mandate's ACP-compatible session update and permission rejection listeners. */
export function wireCodexAppServerHandlers(
  runtime: CodexAppServerRuntime,
  listeners: Map<string, Set<AcpUpdateListener>>,
  permissionRejectionListeners: Map<string, Set<AcpPermissionRejectionListener>>
): void {
  const emitUpdate = (sessionId: string, update: acp.SessionUpdate) => {
    const set = listeners.get(sessionId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(update);
      } catch (err) {
        logError("codex session update listener failed", err);
      }
    }
  };

  const emitRejection = (sessionId: string, label: string) => {
    const set = permissionRejectionListeners.get(sessionId);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(label);
      } catch (err) {
        logError("codex permission rejection listener failed", err);
      }
    }
  };

  runtime.rpc.setServerRequestHandler((id, method, params) => {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    if (method === "item/tool/call") {
      const toolName = typeof params.tool === "string" ? params.tool : "";
      const session = runtime.sessions.get(threadId);
      if (!session || !session.invokeTool || !toolName) {
        runtime.rpc.respond(id, {
          contentItems: [{ type: "inputText", text: "No active Mandate session for tool call." }],
          success: false
        });
        return;
      }
      const resolvedToolName = session.dynamicToolNames.get(toolName) ?? toolName;
      void session
        .invokeTool(resolvedToolName, params.arguments)
        .then((res) => {
          runtime.rpc.respond(id, formatCodexDynamicToolResult(res));
        })
        .catch((err) => {
          runtime.rpc.respond(id, {
            contentItems: [{ type: "inputText", text: errorText(err) }],
            success: false
          });
        });
      return;
    }

    if (
      method === "item/commandExecution/requestApproval" ||
      method === "execCommandApproval"
    ) {
      if (threadId) emitRejection(threadId, "codex command execution");
      runtime.rpc.respond(id, { decision: "decline" });
      return;
    }

    if (
      method === "item/fileChange/requestApproval" ||
      method === "applyPatchApproval"
    ) {
      if (threadId) emitRejection(threadId, "apply_patch");
      runtime.rpc.respond(id, { decision: "decline" });
      return;
    }

    if (method === "item/permissions/requestApproval") {
      if (threadId) emitRejection(threadId, "codex permissions");
      runtime.rpc.respond(id, { permissions: {}, scope: "turn" });
      return;
    }

    if (method === "item/tool/requestUserInput") {
      if (threadId) emitRejection(threadId, "request_user_input");
      runtime.rpc.respond(id, { answers: {} });
      return;
    }

    if (method === "mcpServer/elicitation/request") {
      if (threadId) emitRejection(threadId, "mcp elicitation");
      runtime.rpc.respond(id, { action: "decline", content: null, _meta: null });
      return;
    }

    runtime.rpc.respondError(id, -32601, `Unsupported Codex server request: ${method}`);
  });

  runtime.rpc.onNotification((method, params) => {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    if (!threadId) return;
    const session = runtime.sessions.get(threadId);
    if (!session) {
      if (method === "thread/tokenUsage/updated") {
        const tokenUsage =
          params.tokenUsage && typeof params.tokenUsage === "object"
            ? (params.tokenUsage as Record<string, unknown>)
            : null;
        const total = tokenUsage ? parseTokenBreakdown(tokenUsage.total) : null;
        if (total) {
          const pending = (runtime.pendingThreadTotals ??= new Map());
          if (!pending.has(threadId) && pending.size >= 64) {
            const oldest = pending.keys().next().value;
            if (oldest !== undefined) pending.delete(oldest);
          }
          pending.set(threadId, total);
        }
      }
      return;
    }

    if (method === "turn/started") {
      const turn = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      const turnId = typeof turn?.id === "string" ? turn.id : null;
      if (turnId && session.activeTurn && !session.activeTurn.turnId) {
        session.activeTurn.turnId = turnId;
        notifyTurnReady(session.activeTurn);
        void sendInterruptIfPending(runtime, threadId, session.activeTurn);
      }
      return;
    }

    if (method === "item/agentMessage/delta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      const itemId = typeof params.itemId === "string" ? params.itemId : "";
      if (delta) {
        if (itemId && session.activeTurn) session.activeTurn.streamedMessageItemIds.add(itemId);
        emitUpdate(threadId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: delta }
        });
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const delta = typeof params.delta === "string" ? params.delta : "";
      if (delta) {
        emitUpdate(threadId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: delta }
        });
      }
      return;
    }

    if (method === "item/completed") {
      const item = params.item && typeof params.item === "object" ? (params.item as Record<string, unknown>) : null;
      if (item?.type === "agentMessage") {
        const itemId = typeof item.id === "string" ? item.id : "";
        const text = typeof item.text === "string" ? item.text : "";
        if (text && (!itemId || !session.activeTurn?.streamedMessageItemIds.has(itemId))) {
          if (itemId && session.activeTurn) session.activeTurn.streamedMessageItemIds.add(itemId);
          emitUpdate(threadId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text }
          });
        }
      } else if (item?.type === "contextCompaction") {
        emitUpdate(threadId, { sessionUpdate: "compaction_update" } as unknown as acp.SessionUpdate);
      }
      return;
    }

    if (method === "thread/compacted") {
      emitUpdate(threadId, { sessionUpdate: "compaction_update" } as unknown as acp.SessionUpdate);
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const tokenUsage =
        params.tokenUsage && typeof params.tokenUsage === "object"
          ? (params.tokenUsage as Record<string, unknown>)
          : null;
      if (!tokenUsage) return;
      const rawTurnId = typeof params.turnId === "string" ? params.turnId.trim() : null;
      const active = session.activeTurn;
      const isRestoredPreTurnBaseline = Boolean(
        active &&
        (!active.turnStartDispatched ||
          !active.turnId ||
          rawTurnId === "" ||
          (rawTurnId !== null && rawTurnId !== active.turnId))
      );
      const total = parseTokenBreakdown(tokenUsage.total);
      if (total) {
        session.threadTotals = total;
        if (isRestoredPreTurnBaseline && active) {
          active.startTotals = { ...total };
        }
      }
      if (isRestoredPreTurnBaseline) return;
      const last = parseTokenBreakdown(tokenUsage.last);
      const contextWindow =
        typeof tokenUsage.modelContextWindow === "number" &&
        Number.isFinite(tokenUsage.modelContextWindow) &&
        tokenUsage.modelContextWindow > 0
          ? tokenUsage.modelContextWindow
          : 0;
      if (last && last.inputTokens > 0) {
        emitUpdate(threadId, {
          sessionUpdate: "usage_update",
          used: last.inputTokens,
          size: contextWindow
        });
      }
      return;
    }

    if (method === "error") {
      const active = session.activeTurn;
      if (!active) return;
      const errorTurnId =
        typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null;
      if (active.turnId && errorTurnId && active.turnId !== errorTurnId) return;
      if (!active.turnId && errorTurnId) {
        active.turnId = errorTurnId;
      }
      const normalized = normalizeCodexTurnError(params.error);
      active.lastError = normalized;

      // Codex app-server treats some deterministic 4xx rejections (e.g. HTTP 422
      // from a gateway) as retryable stream disconnects, stalling for 120s across
      // stream_max_retries. Interrupt and fail fast on non-retryable 4xx so the
      // UI and automatic model fallback receive the real upstream error immediately.
      if (
        params.willRetry === true &&
        isNonRetryableCodexHttpStatus(normalized.status) &&
        !active.userCancelRequested &&
        !active.failFastError
      ) {
        active.failFastError = normalized;
        active.cancelRequested = true;
        void sendInterruptIfPending(runtime, threadId, active);
        active.failFastTimer = setTimeout(() => {
          active.failFastTimer = null;
          if (session.activeTurn !== active) return;
          session.activeTurn = null;
          const usage = diffCodexTokenUsage(session.threadTotals, active.startTotals);
          runtime.sessions.delete(threadId);
          void runtime.rpc
            .request("thread/unsubscribe", { threadId }, 5_000)
            .catch(() => {});
          if (active.userCancelRequested) {
            active.resolve({ stopReason: "cancelled", ...(usage ? { usage } : {}) });
          } else {
            active.reject(attachAcpUsage(normalized, usage));
          }
        }, FAIL_FAST_INTERRUPT_GRACE_MS);
        active.failFastTimer.unref?.();
      }
      return;
    }

    if (method === "turn/completed") {
      const active = session.activeTurn;
      if (!active) return;
      const turn = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      const completedId = typeof turn?.id === "string" ? turn.id : null;
      if (active.turnId && completedId && active.turnId !== completedId) return;
      clearFailFastTimer(active);
      session.activeTurn = null;

      const status = typeof turn?.status === "string" ? turn.status : "completed";
      const usage = diffCodexTokenUsage(session.threadTotals, active.startTotals);
      if (active.failFastError && !active.userCancelRequested) {
        active.reject(attachAcpUsage(active.failFastError, usage));
      } else if (status === "failed") {
        const err =
          turn?.error != null
            ? normalizeCodexTurnError(turn.error)
            : (active.lastError ?? normalizeCodexTurnError(turn?.error));
        active.reject(attachAcpUsage(err, usage));
      } else if (status === "interrupted") {
        active.resolve({ stopReason: "cancelled", ...(usage ? { usage } : {}) });
      } else {
        active.resolve({ stopReason: "end_turn", ...(usage ? { usage } : {}) });
      }
    }
  });

  void runtime.rpc.closed.then(() => {
    runtime.pendingThreadTotals?.clear();
    for (const session of runtime.sessions.values()) {
      if (session.activeTurn) {
        const active = session.activeTurn;
        clearFailFastTimer(active);
        session.activeTurn = null;
        const usage = diffCodexTokenUsage(session.threadTotals, active.startTotals);
        const lastErr = active.failFastError ?? active.lastError;
        const closeErr = lastErr
          ? Object.assign(
              new Error(`${lastErr.message} (Codex app-server closed during turn)`),
              {
                ...(lastErr.status !== undefined ? { status: lastErr.status } : {}),
                ...(lastErr.code !== undefined ? { code: lastErr.code } : {})
              }
            )
          : new Error("Codex app-server closed during turn");
        active.reject(attachAcpUsage(closeErr, usage));
      }
    }
  });
}

function attachAcpUsage(err: Error, usage: AcpUsageSummary | undefined): Error {
  if (usage) {
    (err as Error & { acpUsage?: AcpUsageSummary }).acpUsage = usage;
  }
  return err;
}

async function readInheritedCodexConfig(
  rpc: CodexJsonRpcConnection,
  cwd: string,
  signal?: AbortSignal
): Promise<{
  inheritedMcpServers: string[];
  configuredEffort: string | null;
  configuredContextWindow: number | null;
}> {
  try {
    const res = await rpc.request<{ config?: Record<string, unknown> }>(
      "config/read",
      { includeLayers: false, cwd },
      SESSION_OP_TIMEOUT_MS,
      signal
    );
    const cfg = res?.config && typeof res.config === "object" ? res.config : {};
    const mcpServers =
      cfg.mcp_servers && typeof cfg.mcp_servers === "object" && !Array.isArray(cfg.mcp_servers)
        ? (cfg.mcp_servers as Record<string, unknown>)
        : {};
    const inheritedMcpServers = Object.keys(mcpServers).filter((key) => key.trim().length > 0);
    const configuredEffort =
      typeof cfg.model_reasoning_effort === "string" && cfg.model_reasoning_effort.trim()
        ? cfg.model_reasoning_effort.trim()
        : null;
    const configuredContextWindow =
      typeof cfg.model_context_window === "number" &&
      Number.isFinite(cfg.model_context_window) &&
      cfg.model_context_window > 0
        ? Math.floor(cfg.model_context_window)
        : null;
    return { inheritedMcpServers, configuredEffort, configuredContextWindow };
  } catch (err) {
    if (err instanceof WakeCanceledError || signal?.aborted) throw err;
    const code = (err as { code?: unknown })?.code;
    if (code === -32601) {
      return { inheritedMcpServers: [], configuredEffort: null, configuredContextWindow: null };
    }
    throw err;
  }
}

async function resolveModelDefaultEffort(
  runtime: CodexAppServerRuntime,
  session: CodexSessionRuntime,
  targetModel: string | null = session.desiredModel,
  signal?: AbortSignal
): Promise<string | null> {
  if (session.configuredEffort) return session.configuredEffort;
  const modelKey = targetModel ? `${session.modelProvider}\0${targetModel}` : "";
  if (modelKey && runtime.defaultEffortByModel.has(modelKey)) {
    return runtime.defaultEffortByModel.get(modelKey) ?? null;
  }
  if (!runtime.loadedDefaultEffortsForProvider.has(session.modelProvider)) {
    runtime.loadedDefaultEffortsForProvider.add(session.modelProvider);
    try {
      let cursor: string | null = null;
      for (let page = 0; page < MAX_MODEL_LIST_PAGES; page++) {
        const res: { data?: Array<Record<string, unknown>>; nextCursor?: unknown } =
          await runtime.rpc.request(
            "model/list",
            {
              modelProvider: session.modelProvider,
              includeHidden: true,
              ...(cursor ? { cursor } : {})
            },
            SESSION_OP_TIMEOUT_MS,
            signal
          );
        const data = Array.isArray(res?.data) ? res.data : [];
        for (const raw of data) {
          const id =
            typeof raw?.id === "string" && raw.id.trim()
              ? raw.id.trim()
              : typeof raw?.model === "string" && raw.model.trim()
                ? raw.model.trim()
                : "";
          const defEffort =
            typeof raw?.defaultReasoningEffort === "string" && raw.defaultReasoningEffort.trim()
              ? raw.defaultReasoningEffort.trim()
              : "";
          if (id && defEffort) {
            runtime.defaultEffortByModel.set(`${session.modelProvider}\0${id}`, defEffort);
          }
        }
        const next = typeof res?.nextCursor === "string" && res.nextCursor.trim() ? res.nextCursor.trim() : null;
        if (!next) break;
        cursor = next;
      }
    } catch (err) {
      if (err instanceof WakeCanceledError || signal?.aborted) {
        runtime.loadedDefaultEffortsForProvider.delete(session.modelProvider);
        throw new WakeCanceledError();
      }
      // Fall back to threadDefaultEffort when model/list is unavailable.
    }
  }
  if (modelKey && runtime.defaultEffortByModel.has(modelKey)) {
    return runtime.defaultEffortByModel.get(modelKey) ?? null;
  }
  if (!targetModel || !session.initialModel || targetModel === session.initialModel) {
    return session.threadDefaultEffort;
  }
  return null;
}

/** Returns true when a warm Codex thread has sticky reasoning effort (or
 *  switched models) and the target model's default effort is unknown, meaning
 *  omitting `effort` on `turn/start` would retain the stale override instead of
 *  using the provider default and a fresh `thread/start` is required. */
export async function needsCodexSessionResetForEffort(
  runtime: CodexAppServerRuntime,
  sessionId: string,
  targetModel: string,
  targetEffort: ReasoningEffort | undefined,
  signal?: AbortSignal
): Promise<boolean> {
  const session = runtime.sessions.get(sessionId);
  if (!session) return false;
  if (mapEffortForCodex(targetEffort ?? "provider-default")) {
    return false;
  }
  const modelChanged =
    session.lastTurnModel !== null &&
    Boolean(targetModel) &&
    targetModel !== session.lastTurnModel;
  if (!session.hasStickyEffort && !modelChanged) {
    return false;
  }
  const defaultEffort = await resolveModelDefaultEffort(runtime, session, targetModel || null, signal);
  return defaultEffort === null;
}

interface CodexThreadSetup {
  modelProvider: string;
  configuredEffort: string | null;
  threadConfig: Record<string, unknown>;
  dynamicToolNames: Map<string, string>;
  dynamicTools: Array<{
    type: "function";
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }>;
  initialModel: string | undefined;
}

async function prepareCodexThreadSetup(
  runtime: CodexAppServerRuntime,
  config: AcpProviderConfig,
  input: {
    cwd: string;
    model?: string;
    contextWindowTokens?: number;
    dynamicTools?: SessionToolDefinition[];
  },
  signal?: AbortSignal
): Promise<CodexThreadSetup> {
  const modelProvider = effectiveCodexModelProvider(config);
  const { inheritedMcpServers, configuredEffort, configuredContextWindow } = await readInheritedCodexConfig(
    runtime.rpc,
    input.cwd,
    signal
  );
  const threadConfig: Record<string, unknown> = {
    features: Object.fromEntries(CODEX_THREAD_DISABLED_FEATURES.map((flag) => [flag, false]))
  };
  if (inheritedMcpServers.length > 0) {
    threadConfig.mcp_servers = Object.fromEntries(
      inheritedMcpServers.map((name) => [name, { enabled: false }])
    );
  }
  const requestedContextWindow =
    typeof input.contextWindowTokens === "number" &&
    Number.isFinite(input.contextWindowTokens) &&
    input.contextWindowTokens >= CODEX_CONTEXT_WINDOW_MIN_TOKENS
      ? Math.floor(input.contextWindowTokens)
      : null;
  if (
    requestedContextWindow !== null &&
    configuredContextWindow === null &&
    !hasCodexConfigOverride(config.args, "model_context_window")
  ) {
    threadConfig.model_context_window = requestedContextWindow;
  }
  const dynamicToolNames = new Map<string, string>();
  const dynamicTools = (input.dynamicTools ?? []).map((t) => {
    const exposedName = `${CODEX_DYNAMIC_TOOL_PREFIX}${t.name}`;
    dynamicToolNames.set(exposedName, t.name);
    return {
      type: "function" as const,
      name: exposedName,
      description: t.description,
      inputSchema: t.inputSchema
    };
  });
  const initialModel = input.model?.trim() || undefined;
  return {
    modelProvider,
    configuredEffort,
    threadConfig,
    dynamicToolNames,
    dynamicTools,
    initialModel
  };
}

function registerCodexSession(
  runtime: CodexAppServerRuntime,
  setup: CodexThreadSetup,
  res: { thread?: { id?: unknown }; model?: unknown; reasoningEffort?: unknown } | undefined,
  opts: {
    opLabel: string;
    invokeTool?: CodexToolInvoker;
    fallbackThreadId?: string;
    previousModel?: string | null;
    previousThoughtLevel?: string | null;
  }
): CodexSessionRuntime {
  const returnedId = typeof res?.thread?.id === "string" ? res.thread.id.trim() : "";
  const threadId = returnedId || opts.fallbackThreadId || "";
  if (!threadId) {
    throw new Error(`Codex app-server ${opts.opLabel} returned no thread id`);
  }
  const threadDefaultEffort =
    typeof res?.reasoningEffort === "string" && res.reasoningEffort.trim()
      ? res.reasoningEffort.trim()
      : null;
  const resolvedInitialModel =
    typeof res?.model === "string" && res.model.trim()
      ? res.model.trim()
      : (opts.previousModel ?? setup.initialModel ?? null);
  const hasStickyEffort = Boolean(
    opts.previousThoughtLevel && opts.previousThoughtLevel !== "provider-default"
  );
  const restoredTotals = runtime.pendingThreadTotals?.get(threadId);
  runtime.pendingThreadTotals?.delete(threadId);
  const session: CodexSessionRuntime = {
    threadId,
    modelProvider: setup.modelProvider,
    initialModel: resolvedInitialModel,
    desiredModel: resolvedInitialModel,
    desiredEffort: "provider-default",
    desiredServiceTier: "",
    configuredEffort: setup.configuredEffort,
    threadDefaultEffort,
    hasStickyEffort,
    lastTurnModel: opts.previousModel ?? null,
    threadTotals: restoredTotals ? { ...restoredTotals } : { ...ZERO_TOTALS },
    dynamicToolNames: setup.dynamicToolNames,
    invokeTool: opts.invokeTool ?? null,
    activeTurn: null
  };
  runtime.sessions.set(threadId, session);
  return session;
}

export async function createCodexSession(
  runtime: CodexAppServerRuntime,
  config: AcpProviderConfig,
  input: {
    cwd: string;
    model?: string;
    systemPrompt?: string;
    contextWindowTokens?: number;
    ephemeral?: boolean;
    dynamicTools?: SessionToolDefinition[];
    invokeTool?: CodexToolInvoker;
  },
  signal?: AbortSignal
): Promise<CodexSessionRuntime> {
  const setup = await prepareCodexThreadSetup(runtime, config, input, signal);
  const res = await runtime.rpc.request<{
    thread?: { id?: unknown };
    model?: unknown;
    reasoningEffort?: unknown;
  }>(
    "thread/start",
    {
      ephemeral: input.ephemeral ?? true,
      modelProvider: setup.modelProvider,
      ...(setup.initialModel ? { model: setup.initialModel } : {}),
      cwd: input.cwd,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
      ...(Object.keys(setup.threadConfig).length > 0 ? { config: setup.threadConfig } : {}),
      ...(input.systemPrompt ? { baseInstructions: input.systemPrompt } : {}),
      ...(setup.dynamicTools.length > 0 ? { dynamicTools: setup.dynamicTools } : {})
    },
    SESSION_OP_TIMEOUT_MS,
    signal
  );
  return registerCodexSession(runtime, setup, res, {
    opLabel: "thread/start",
    invokeTool: input.invokeTool
  });
}

export async function resumeCodexSession(
  runtime: CodexAppServerRuntime,
  config: AcpProviderConfig,
  input: {
    threadId: string;
    cwd: string;
    model?: string;
    systemPrompt?: string;
    contextWindowTokens?: number;
    dynamicTools?: SessionToolDefinition[];
    invokeTool?: CodexToolInvoker;
    previousModel?: string | null;
    previousThoughtLevel?: string | null;
  },
  signal?: AbortSignal
): Promise<CodexSessionRuntime> {
  const setup = await prepareCodexThreadSetup(runtime, config, input, signal);
  // Omit `excludeTurns: true`: upstream Codex skips replaying the restored
  // `thread/tokenUsage/updated` notification when `excludeTurns` is true,
  // which would leave `threadTotals` at zero and double-count historical usage.
  const res = await runtime.rpc.request<{
    thread?: { id?: unknown };
    model?: unknown;
    reasoningEffort?: unknown;
  }>(
    "thread/resume",
    {
      threadId: input.threadId,
      modelProvider: setup.modelProvider,
      ...(setup.initialModel ? { model: setup.initialModel } : {}),
      cwd: input.cwd,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
      ...(Object.keys(setup.threadConfig).length > 0 ? { config: setup.threadConfig } : {}),
      ...(input.systemPrompt ? { baseInstructions: input.systemPrompt } : {})
    },
    SESSION_OP_TIMEOUT_MS,
    signal
  );
  return registerCodexSession(runtime, setup, res, {
    opLabel: "thread/resume",
    invokeTool: input.invokeTool,
    fallbackThreadId: input.threadId,
    previousModel: input.previousModel,
    previousThoughtLevel: input.previousThoughtLevel
  });
}

export async function forkCodexSession(
  runtime: CodexAppServerRuntime,
  config: AcpProviderConfig,
  input: {
    sourceThreadId: string;
    cwd: string;
    model?: string;
    systemPrompt?: string;
    contextWindowTokens?: number;
    ephemeral?: boolean;
    dynamicTools?: SessionToolDefinition[];
    invokeTool?: CodexToolInvoker;
    previousModel?: string | null;
    previousThoughtLevel?: string | null;
  },
  signal?: AbortSignal
): Promise<CodexSessionRuntime> {
  const setup = await prepareCodexThreadSetup(runtime, config, input, signal);
  // Omit `excludeTurns: true` so Codex replays the forked thread's restored
  // `thread/tokenUsage/updated` baseline right after the fork response.
  const res = await runtime.rpc.request<{
    thread?: { id?: unknown };
    model?: unknown;
    reasoningEffort?: unknown;
  }>(
    "thread/fork",
    {
      threadId: input.sourceThreadId,
      ephemeral: input.ephemeral ?? false,
      modelProvider: setup.modelProvider,
      ...(setup.initialModel ? { model: setup.initialModel } : {}),
      cwd: input.cwd,
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandbox: "read-only",
      ...(Object.keys(setup.threadConfig).length > 0 ? { config: setup.threadConfig } : {}),
      ...(input.systemPrompt ? { baseInstructions: input.systemPrompt } : {})
    },
    SESSION_OP_TIMEOUT_MS,
    signal
  );
  const session = registerCodexSession(runtime, setup, res, {
    opLabel: "thread/fork",
    invokeTool: input.invokeTool,
    previousModel: input.previousModel,
    previousThoughtLevel: input.previousThoughtLevel
  });
  if (session.threadId === input.sourceThreadId) {
    runtime.sessions.delete(session.threadId);
    throw new Error("Codex app-server thread/fork returned the source thread id");
  }
  return session;
}

const STEER_TIMEOUT_MS = 5_000;

function notifyTurnReady(active: ActiveCodexTurn): void {
  const cb = active.onTurnReady;
  if (!cb) return;
  active.onTurnReady = undefined;
  try {
    cb();
  } catch {
    // Steer callbacks handle their own errors; never disrupt turn lifecycle.
  }
}

function sendInterruptIfPending(
  runtime: CodexAppServerRuntime,
  sessionId: string,
  active: ActiveCodexTurn
): Promise<void> {
  if (!active.cancelRequested || !active.turnId || active.interruptSent) {
    return Promise.resolve();
  }
  active.interruptSent = true;
  return runtime.rpc
    .request("turn/interrupt", { threadId: sessionId, turnId: active.turnId }, 5_000)
    .then(() => undefined)
    .catch(() => undefined);
}

export async function runCodexTurn(
  runtime: CodexAppServerRuntime,
  sessionId: string,
  blocks: readonly acp.ContentBlock[],
  opts?: { onTurnReady?: () => void }
): Promise<AcpPromptResult> {
  const session = runtime.sessions.get(sessionId);
  if (!session) {
    throw new Error(`Unknown Codex app-server session: ${sessionId}`);
  }
  if (session.activeTurn) {
    throw new Error(`Codex app-server session ${sessionId} already has an active turn`);
  }
  const input = mapPromptBlocksToCodexInput(blocks);
  if (input.length === 0) {
    return { stopReason: "end_turn" };
  }

  let resolveTurn!: (result: AcpPromptResult) => void;
  let rejectTurn!: (err: unknown) => void;
  const turnPromise = new Promise<AcpPromptResult>((resolve, reject) => {
    resolveTurn = resolve;
    rejectTurn = reject;
  });
  // Guard against unhandled rejection if rpc.closed rejects turnPromise while
  // runCodexTurn exits early (e.g. pre-turn cancellation or turn/start error).
  turnPromise.catch(() => {});

  const active: ActiveCodexTurn = {
    turnId: null,
    turnStartDispatched: false,
    cancelRequested: false,
    userCancelRequested: false,
    interruptSent: false,
    ...(opts?.onTurnReady ? { onTurnReady: opts.onTurnReady } : {}),
    startTotals: { ...session.threadTotals },
    streamedMessageItemIds: new Set(),
    lastError: null,
    failFastError: null,
    failFastTimer: null,
    resolve: resolveTurn,
    reject: rejectTurn
  };
  // Register activeTurn before any async lookup so early cancelCodexTurn calls
  // arriving during model/list are preserved and prevent sending turn/start.
  session.activeTurn = active;

  try {
    let effortToSend = mapEffortForCodex(session.desiredEffort);
    const modelChanged =
      session.lastTurnModel !== null &&
      session.desiredModel !== null &&
      session.desiredModel !== session.lastTurnModel;
    if (!effortToSend && (session.hasStickyEffort || modelChanged)) {
      const defaultEffort = await resolveModelDefaultEffort(runtime, session);
      if (defaultEffort) {
        effortToSend = defaultEffort;
      }
    }
    if (session.activeTurn !== active) {
      return turnPromise;
    }
    if (active.cancelRequested) {
      session.activeTurn = null;
      return { stopReason: "cancelled" };
    }
    const serviceTier = mapServiceTierForCodex(session.desiredServiceTier);

    // Refresh baseline right before dispatching turn/start so any restored
    // thread/tokenUsage/updated received after registration is excluded.
    active.startTotals = { ...session.threadTotals };
    active.turnStartDispatched = true;
    const startRes = await runtime.rpc.request<{ turn?: { id?: unknown } }>(
      "turn/start",
      {
        threadId: sessionId,
        input,
        ...(session.desiredModel ? { model: session.desiredModel } : {}),
        ...(effortToSend ? { effort: effortToSend } : {}),
        ...(serviceTier !== null ? { serviceTier } : {})
      },
      SESSION_OP_TIMEOUT_MS
    );
    if (effortToSend) {
      session.hasStickyEffort = true;
    }
    if (session.desiredModel) {
      session.lastTurnModel = session.desiredModel;
    }
    const turnId = typeof startRes?.turn?.id === "string" ? startRes.turn.id : null;
    if (turnId && !active.turnId) {
      active.turnId = turnId;
      notifyTurnReady(active);
    }
    void sendInterruptIfPending(runtime, sessionId, active);
  } catch (err) {
    clearFailFastTimer(active);
    if (session.activeTurn === active) {
      session.activeTurn = null;
    }
    throw err;
  }

  return turnPromise;
}

/** Sends a mid-turn `turn/steer` RPC into an active Codex app-server turn.
 *  Returns `{ steered: false }` cleanly if the turn has no active `turnId` yet,
 *  is cancelling, or Codex rejects steering (e.g. turn just completed or
 *  `activeTurnNotSteerable`), leaving queued messages intact for the next turn.
 *  When `opts.onAccepted` is provided, it runs synchronously upon receiving the
 *  JSON-RPC success line before subsequent stdout notifications in the same
 *  chunk (preserving pre-steer vs post-steer assistant output boundaries). */
export async function steerCodexTurn(
  runtime: CodexAppServerRuntime,
  sessionId: string,
  blocks: readonly acp.ContentBlock[],
  opts?: { onAccepted?: () => void }
): Promise<{ steered: boolean; turnId?: string; indeterminate?: boolean }> {
  const session = runtime.sessions.get(sessionId);
  const active = session?.activeTurn;
  if (!active || !active.turnId || active.cancelRequested) {
    return { steered: false };
  }
  const input = mapPromptBlocksToCodexInput(blocks);
  if (input.length === 0) {
    return { steered: false };
  }
  const expectedTurnId = active.turnId;
  let acceptedFired = false;
  const fireAccepted = () => {
    if (acceptedFired) return;
    acceptedFired = true;
    try {
      opts?.onAccepted?.();
    } catch {
      // Steer callbacks handle their own errors; never disrupt RPC resolution.
    }
  };
  try {
    const res = await runtime.rpc.request<{ turnId?: unknown }>(
      "turn/steer",
      {
        threadId: sessionId,
        expectedTurnId,
        input
      },
      STEER_TIMEOUT_MS,
      undefined,
      fireAccepted
    );
    fireAccepted();
    const turnId = typeof res?.turnId === "string" ? res.turnId : expectedTurnId;
    return { steered: true, turnId };
  } catch (err) {
    // An explicit JSON-RPC error response (numeric `code`) proves Codex rejected
    // the steer; timeouts or transport errors leave acceptance indeterminate so
    // the caller must disable further steering on this turn and invalidate.
    const explicitRpcRejection =
      Boolean(err) &&
      typeof err === "object" &&
      typeof (err as { code?: unknown }).code === "number";
    return explicitRpcRejection ? { steered: false } : { steered: false, indeterminate: true };
  }
}

export async function cancelCodexTurn(
  runtime: CodexAppServerRuntime,
  sessionId: string
): Promise<void> {
  const session = runtime.sessions.get(sessionId);
  const active = session?.activeTurn;
  if (!active) return;
  active.cancelRequested = true;
  active.userCancelRequested = true;
  await sendInterruptIfPending(runtime, sessionId, active);
}

/** Releases a local Codex session entry, settles any in-flight turn immediately
 *  (preserving collected token usage), and unloads the remote thread in the
 *  still-running `codex app-server` subprocess so abandoned histories do not
 *  accumulate across compactions, disposals, or effort/tool resets. */
export function releaseCodexSession(
  runtime: CodexAppServerRuntime,
  sessionId: string,
  unsubscribeRemote = true
): void {
  runtime.pendingThreadTotals?.delete(sessionId);
  const session = runtime.sessions.get(sessionId);
  if (!session) return;
  runtime.sessions.delete(sessionId);
  if (session.activeTurn) {
    const active = session.activeTurn;
    clearFailFastTimer(active);
    session.activeTurn = null;
    const usage = diffCodexTokenUsage(session.threadTotals, active.startTotals);
    active.reject(attachAcpUsage(new Error("Codex app-server session released during turn"), usage));
  }
  if (unsubscribeRemote) {
    void runtime.rpc
      .request("thread/unsubscribe", { threadId: sessionId }, 5_000)
      .catch(() => {});
  }
}
