import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import {
  isAllowedAcpModelId,
  isValidAcpEnvKey,
  isValidAcpEnvValue,
  SETTINGS_NUMBER_LIMITS,
  type AcpProviderConfig,
  type ReasoningEffort
} from "../../../shared/settings.js";
import type {
  CodexModelProviderOptionDto,
  ProviderModelCatalogItem
} from "../../../shared/api/settings.js";
import { errorText } from "../../../shared/error-text.js";
import { formatErrorMessage } from "../../platform/errors.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import {
  ACP_PROBE_TIMEOUT_MS as PROBE_TIMEOUT_MS,
  drainProcessStderr as drainStderr
} from "./acp-process-utils.js";
import { isValidAcpAppDataDir } from "../../config/normalizers.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  type AcpHttpMcpServerSpec,
  type AcpMcpServerSpec,
  type AcpStdioMcpServerSpec
} from "./mandate-mcp-server.js";
import {
  DROID_ISOLATION_ENV,
  DROID_LEGACY_MCP_TOOL_PREFIX,
  DROID_MCP_TOOL_PREFIX,
  DroidPolicyGateError,
  isDroidGateArmedForSession,
  isDroidMandateMcpToolName,
  prepareDroidSpawnArgs
} from "./droid-gate.js";
import {
  DEFAULT_GROK_GATE_WAIT_MS,
  GROK_CLAUDE_MCP_TOOL_PREFIX,
  GROK_ISOLATION_ENV,
  GROK_MCP_TOOL_PREFIX,
  GrokPolicyGateError,
  prepareGrokSpawnArgs,
  waitForGrokGateArmed
} from "./grok-gate.js";
import { probeCodexAppServer } from "./codex-app-server.js";

export interface AcpUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
  /** Number of underlying model calls aggregated into this prompt's usage,
   *  when reported by the ACP CLI (e.g. Grok's `_meta.usage.modelCalls`). */
  modelCalls?: number;
}

export interface AcpPromptErrorDetail {
  message?: string;
  code?: string | number;
  status?: number;
  data?: unknown;
}

export interface AcpPromptResult {
  stopReason: acp.StopReason | "error";
  usage?: AcpUsageSummary;
  /** Single-step context window size at the end of the prompt when the CLI
   *  reports it in the prompt result (e.g. Grok's `_meta.totalTokens`) instead
   *  of streaming `usage_update` notifications. */
  contextTokens?: number;
  /** Optional ACP v2 error detail attached when `stopReason === "error"`. */
  error?: AcpPromptErrorDetail;
}

export interface AcpSessionConfigOption {
  id: string;
  category?: string | null;
  currentValue?: string;
  /** Initial value reported when the session opened (used to restore provider-default). */
  defaultValue?: string;
  options?: Array<{ value: string; name?: string; supportsReasoning?: boolean }>;
}

export interface AcpSessionMeta {
  sessionId: string;
  configOptions: AcpSessionConfigOption[];
  availableModelIds: string[];
  /** Optional per-model context window sizes advertised in `models.availableModels[*]._meta.totalContextTokens` (e.g. Grok 2.0). */
  modelContextWindows?: Record<string, number>;
  currentModelId: string | null;
  /** Whether the session accepted Mandate's system prompt via ACP session/new. */
  systemPromptApplied?: boolean;
}

export interface AcpProbeResult {
  models: ProviderModelCatalogItem[];
  supportsImage: boolean;
  agentName?: string;
  agentVersion?: string;
  codexProviders?: CodexModelProviderOptionDto[];
}

export type AcpProcessSpawner = (
  command: string,
  args: readonly string[],
  options: { stdio: ["pipe", "pipe", "pipe"]; cwd?: string; env: NodeJS.ProcessEnv }
) => ChildProcess;

/**
 * Default environment overrides applied to `agy` ACP subprocesses so
 * Antigravity's CLI-side auto-compaction (server default 512k on 1M
 * models) does not preempt Mandate's own compaction (capped at 90% of
 * the model's context window), while retaining a 5% mid-turn overflow
 * safety buffer.
 *
 * Applied above inherited `process.env` (so personal shell TUI overrides
 * cannot prematurely compact Mandate ACP threads) and below explicit
 * provider `config.env` overrides.
 */
export const AGY_ACP_ENV: Readonly<Record<string, string>> = {
  AGY_CLI_AUTO_COMPACT_OVERRIDE: "95%"
};

/** Environment passed to a spawned ACP CLI subprocess (inherits host env, optional preset defaults, then non-reserved provider overrides). */
export function acpChildProcessEnv(
  extra?: Record<string, string>,
  defaults?: Readonly<Record<string, string>>
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...defaults };
  if (extra) {
    for (const [rawKey, value] of Object.entries(extra)) {
      const key = rawKey.trim();
      if (isValidAcpEnvKey(key) && isValidAcpEnvValue(value)) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Ensures the isolated `~/.gemini/<appDataDir>/settings.json` for the `agy`
 * preset enforces `toolPermission: "strict"` so every built-in CLI tool call
 * routes through `session/request_permission` and can be denied by Mandate.
 *
 * Never touches `~/.gemini/antigravity-cli` (the user's personal CLI dir).
 */
export function ensureAgyStrictSettings(config: AcpProviderConfig, homeDir?: string): void {
  if (config.preset !== "agy") return;
  const dirName = config.appDataDir?.trim() ?? "";
  if (!dirName || !isValidAcpAppDataDir(dirName)) {
    throw new Error(
      `Refusing to launch Antigravity ACP without an isolated appDataDir (got "${dirName || "(empty)"}")`
    );
  }
  const effectiveHome = homeDir ?? os.homedir();
  const targetDir = path.join(effectiveHome, ".gemini", dirName);
  const settingsFile = path.join(targetDir, "settings.json");
  fs.mkdirSync(targetDir, { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    const raw = fs.readFileSync(settingsFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable settings file: create fresh strict settings.
  }
  if (existing.toolPermission !== "strict") {
    existing.toolPermission = "strict";
    fs.writeFileSync(settingsFile, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  }
}

/**
 * Returns the isolated `<geminiDir>/<appDataDir>` profile directory for `agy`
 * providers (containing `settings.json`, `mcp/`, and `conversations/`), or
 * undefined for non-agy providers or invalid `appDataDir` values.
 */
export function resolveAgyProfileRoot(config: AcpProviderConfig, homeDir?: string): string | undefined {
  if (config.preset !== "agy") return undefined;
  const dirName = config.appDataDir?.trim() ?? "";
  if (!dirName || !isValidAcpAppDataDir(dirName)) return undefined;
  let geminiDir = path.join(homeDir ?? os.homedir(), ".gemini");
  for (let i = 0; i < config.args.length; i++) {
    const arg = config.args[i] ?? "";
    const eq = arg.match(/^--gemini[-_]dir=(.+)$/);
    const val = eq
      ? eq[1]
      : arg === "--gemini-dir" || arg === "--gemini_dir"
        ? config.args[i + 1]
        : undefined;
    if (val && path.isAbsolute(val)) {
      geminiDir = val;
      break;
    }
  }
  return path.join(geminiDir, dirName);
}

/**
 * Returns the isolated `<geminiDir>/<appDataDir>/mcp` directory where `agy`
 * stores per-session Lazy MCP tool schema files, or undefined for non-agy
 * providers or invalid `appDataDir` values.
 */
export function resolveAgyMcpSchemaRoot(config: AcpProviderConfig, homeDir?: string): string | undefined {
  const root = resolveAgyProfileRoot(config, homeDir);
  return root ? path.join(root, "mcp") : undefined;
}

const MANDATE_MCP_SERVER_NAME_RE = new RegExp(`^${MANDATE_MCP_SERVER_NAME}(?:_[0-9a-f]{8})?$`);
const MANDATE_MCP_HASHED_TOOL_RE = new RegExp(`^mcp_${MANDATE_MCP_SERVER_NAME}_[0-9a-f]{8}_[A-Za-z0-9_-]+$`);
const SAFE_MCP_TOOL_NAME_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_MCP_SCHEMA_FILE_RE = /^[A-Za-z0-9_-]+\.json$/;

const EXACT_MANDATE_MCP_TITLE_RE = new RegExp(
  `^(?:${MANDATE_MCP_TOOL_PREFIX}|${DROID_LEGACY_MCP_TOOL_PREFIX}|${DROID_MCP_TOOL_PREFIX}|${GROK_MCP_TOOL_PREFIX}|${GROK_CLAUDE_MCP_TOOL_PREFIX})[A-Za-z0-9][A-Za-z0-9_-]*(?:\\s*\\(|$)`
);

function isMandateMcpServerName(server: string): boolean {
  return MANDATE_MCP_SERVER_NAME_RE.test(server);
}

function isMandateMcpToolName(name: string): boolean {
  const trimmed = name.trim();
  return (
    (trimmed.startsWith(MANDATE_MCP_TOOL_PREFIX) && trimmed.length > MANDATE_MCP_TOOL_PREFIX.length) ||
    MANDATE_MCP_HASHED_TOOL_RE.test(trimmed) ||
    isDroidMandateMcpToolName(trimmed) ||
    (trimmed.startsWith(GROK_MCP_TOOL_PREFIX) &&
      trimmed.length > GROK_MCP_TOOL_PREFIX.length &&
      !trimmed.startsWith("_", GROK_MCP_TOOL_PREFIX.length)) ||
    (trimmed.startsWith(GROK_CLAUDE_MCP_TOOL_PREFIX) &&
      trimmed.length > GROK_CLAUDE_MCP_TOOL_PREFIX.length)
  );
}

function readExclusiveStringField(
  obj: Record<string, unknown>,
  primaryKey: string,
  secondaryKey: string,
  trim = true
): string | null {
  const hasPrimary = primaryKey in obj && obj[primaryKey] !== undefined;
  const hasSecondary = secondaryKey in obj && obj[secondaryKey] !== undefined;
  if (hasPrimary && typeof obj[primaryKey] !== "string") return null;
  if (hasSecondary && typeof obj[secondaryKey] !== "string") return null;
  const rawPrimary = hasPrimary ? (obj[primaryKey] as string) : "";
  const rawSecondary = hasSecondary ? (obj[secondaryKey] as string) : "";
  const primary = trim ? rawPrimary.trim() : rawPrimary;
  const secondary = trim ? rawSecondary.trim() : rawSecondary;
  if (hasPrimary && hasSecondary && primary !== secondary) return null;
  return primary || secondary || null;
}

function isMandateCallMcpToolInput(rawInput: unknown): boolean {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  const input = rawInput as Record<string, unknown>;
  const server = readExclusiveStringField(input, "ServerName", "serverName");
  const tool = readExclusiveStringField(input, "ToolName", "toolName");
  return Boolean(server && tool && isMandateMcpServerName(server) && SAFE_MCP_TOOL_NAME_RE.test(tool));
}

function hasDotSegment(p: string): boolean {
  return p.split(/[\\/]/).some((seg) => seg === "." || seg === "..");
}

function resolveCanonicalPath(targetPath: string, requireRegularLeafIfExists: boolean): string | null {
  if (
    !targetPath ||
    !path.isAbsolute(targetPath) ||
    targetPath.includes("\0") ||
    hasDotSegment(targetPath) ||
    targetPath.endsWith("/") ||
    targetPath.endsWith("\\")
  ) {
    return null;
  }
  const suffix: string[] = [];
  let cursor = targetPath;
  while (true) {
    try {
      const stat = fs.lstatSync(cursor);
      if (suffix.length === 0) {
        if (stat.isSymbolicLink()) return null;
        if (requireRegularLeafIfExists && !stat.isFile()) return null;
      }
      const real = fs.realpathSync(cursor);
      return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") return null;
      const parent = path.dirname(cursor);
      if (parent === cursor) return targetPath;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isPathInsideAgyMandateSchemaRoot(candidatePath: string, rootReal: string): boolean {
  const targetReal = resolveCanonicalPath(candidatePath, true);
  if (!targetReal) return false;
  // Also reject a symlinked Mandate server directory directly beneath rootReal.
  try {
    if (fs.lstatSync(path.dirname(candidatePath)).isSymbolicLink()) return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return false;
  }
  const rel = path.relative(rootReal, targetReal);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts.length === 2 && MANDATE_MCP_SERVER_NAME_RE.test(parts[0]!) && SAFE_MCP_SCHEMA_FILE_RE.test(parts[1]!);
}

function isAgyMandateMcpSchemaRead(toolCall: Record<string, unknown>, schemaRoot: string): boolean {
  const rawInput = toolCall.rawInput;
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) return false;
  // Preserve exact pathname bytes (never trim whitespace, which could point to a different file).
  const rawPath = readExclusiveStringField(rawInput as Record<string, unknown>, "Path", "path", false);
  if (!rawPath) return false;
  const rootReal = resolveCanonicalPath(schemaRoot, false);
  if (!rootReal) return false;

  const pathsToCheck = [rawPath];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (!loc || typeof loc !== "object" || Array.isArray(loc)) return false;
      const locPath = (loc as Record<string, unknown>).path;
      if (typeof locPath !== "string" || !locPath) return false;
      pathsToCheck.push(locPath);
    }
  }
  return pathsToCheck.every((p) => isPathInsideAgyMandateSchemaRoot(p, rootReal));
}

export interface MandateMcpPermissionOptions {
  /** Isolated `<geminiDir>/<appDataDir>/mcp` directory for `agy` Lazy MCP schema reads. */
  agyMcpSchemaRoot?: string;
}

/**
 * Whether an ACP permission request targets one of Mandate's MCP tools.
 *
 * Matches strictly on programmatic tool identity (`_meta.factory`, `toolCall.name`,
 * a previously observed `tool_call` name for the same `toolCallId`, `call_mcp_tool`
 * targeting `mandate` / `mandate_<8hex>`, `agy` Lazy MCP schema `read_file` inside
 * the isolated `agyMcpSchemaRoot`, or MCP metadata). Never lets a descriptive title
 * override a non-Mandate tool name or match arbitrary substrings inside command titles.
 */
export function isMandateMcpPermissionRequest(
  params: acp.RequestPermissionRequest,
  knownToolName?: string,
  options?: MandateMcpPermissionOptions
): boolean {
  const toolCall = params.toolCall as Record<string, unknown> | undefined;
  if (!toolCall) return false;

  const meta =
    toolCall._meta && typeof toolCall._meta === "object"
      ? (toolCall._meta as Record<string, unknown>)
      : null;
  const factoryMeta =
    meta?.factory && typeof meta.factory === "object"
      ? (meta.factory as Record<string, unknown>)
      : null;
  if (
    factoryMeta &&
    (factoryMeta.source === "mcp" || factoryMeta.source === undefined)
  ) {
    const server = typeof factoryMeta.server === "string" ? factoryMeta.server.trim() : "";
    if (server) return isMandateMcpServerName(server);
  }

  const explicitName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  const observedName = knownToolName?.trim() ?? "";
  const effectiveName = explicitName || observedName;
  if (effectiveName) {
    if (isMandateMcpToolName(effectiveName)) return true;
    if (effectiveName === "call_mcp_tool") {
      return isMandateCallMcpToolInput(toolCall.rawInput);
    }
    if (effectiveName === "read_file" && options?.agyMcpSchemaRoot) {
      return isAgyMandateMcpSchemaRead(toolCall, options.agyMcpSchemaRoot);
    }
    return false;
  }

  if (meta) {
    const metaToolName = typeof meta.toolName === "string" ? meta.toolName.trim() : "";
    if (metaToolName) return isMandateMcpToolName(metaToolName);
    const metaServer = typeof meta.mcpServer === "string" ? meta.mcpServer.trim() : "";
    if (metaServer) return isMandateMcpServerName(metaServer);
  }

  const toolCallId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId.trim() : "";
  if (isMandateMcpToolName(toolCallId)) {
    return true;
  }

  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  return EXACT_MANDATE_MCP_TITLE_RE.test(title);
}

/** Selects the allow or reject permission outcome for a request. */
export function choosePermissionOutcome(
  params: acp.RequestPermissionRequest,
  allow: boolean
): acp.RequestPermissionResponse {
  const options = params.options ?? [];
  if (allow) {
    const picked =
      options.find((o) => o.kind === "allow_once") ??
      options.find((o) => o.kind === "allow_always") ??
      options[0];
    if (picked) {
      return { outcome: { outcome: "selected", optionId: picked.optionId } };
    }
    return { outcome: { outcome: "cancelled" } };
  }
  const rejected =
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => o.kind === "reject_always");
  if (rejected) {
    return { outcome: { outcome: "selected", optionId: rejected.optionId } };
  }
  return { outcome: { outcome: "cancelled" } };
}

export function buildAcpStream(proc: ChildProcess): acp.Stream {
  const stdout = proc.stdout;
  const stdin = proc.stdin;
  if (!stdout || !stdin) {
    throw new Error("ACP subprocess must be spawned with piped stdin and stdout");
  }
  const readable = Readable.toWeb(stdout) as unknown as ReadableStream<Uint8Array>;
  const writable = Writable.toWeb(stdin) as unknown as WritableStream<Uint8Array>;
  return acp.ndJsonStream(writable, readable);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new WakeCanceledError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new WakeCanceledError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

function parseOptionSupportsReasoning(rawOpt: Record<string, unknown>): boolean | undefined {
  const meta =
    rawOpt._meta && typeof rawOpt._meta === "object"
      ? (rawOpt._meta as Record<string, unknown>)
      : null;
  const factory =
    meta?.factory && typeof meta.factory === "object"
      ? (meta.factory as Record<string, unknown>)
      : null;
  if (!factory || !Array.isArray(factory.supportedReasoningEfforts)) return undefined;
  const efforts = factory.supportedReasoningEfforts
    .filter((e): e is string => typeof e === "string")
    .map((e) => e.trim().toLowerCase());
  if (efforts.length === 0) return undefined;
  return efforts.some((e) => e !== "none" && e !== "off");
}

function parseAcpContextWindowTokens(value: unknown): number | undefined {
  const limits = SETTINGS_NUMBER_LIMITS.models.contextWindowTokens;
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= limits.min &&
    value <= limits.max
    ? value
    : undefined;
}

export function parseSessionMeta(raw: Record<string, unknown>, fallbackSessionId?: string): AcpSessionMeta {
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : (fallbackSessionId ?? "");
  const configOptions: AcpSessionConfigOption[] = [];
  if (Array.isArray(raw.configOptions)) {
    for (const item of raw.configOptions) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.id !== "string") continue;
      const flatOptions: Array<{ value: string; name?: string; supportsReasoning?: boolean }> = [];
      if (Array.isArray(rec.options)) {
        for (const opt of rec.options) {
          if (!opt || typeof opt !== "object") continue;
          const o = opt as Record<string, unknown>;
          if (typeof o.value === "string") {
            const supportsReasoning = parseOptionSupportsReasoning(o);
            flatOptions.push({
              value: o.value,
              ...(typeof o.name === "string" ? { name: o.name } : {}),
              ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
            });
          } else if (Array.isArray(o.options)) {
            for (const nested of o.options) {
              if (nested && typeof nested === "object" && typeof (nested as Record<string, unknown>).value === "string") {
                const n = nested as Record<string, unknown>;
                const supportsReasoning = parseOptionSupportsReasoning(n);
                flatOptions.push({
                  value: n.value as string,
                  ...(typeof n.name === "string" ? { name: n.name } : {}),
                  ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
                });
              }
            }
          }
        }
      }
      const currentValue = typeof rec.currentValue === "string" ? rec.currentValue : undefined;
      configOptions.push({
        id: rec.id,
        category: typeof rec.category === "string" ? rec.category : null,
        currentValue,
        defaultValue: currentValue,
        options: flatOptions
      });
    }
  }
  const modelsObj = raw.models && typeof raw.models === "object" ? (raw.models as Record<string, unknown>) : null;
  const availableModelIds: string[] = [];
  const modelContextWindows: Record<string, number> = {};
  if (modelsObj && Array.isArray(modelsObj.availableModels)) {
    for (const m of modelsObj.availableModels) {
      if (!m || typeof m !== "object") continue;
      const rec = m as Record<string, unknown>;
      if (typeof rec.modelId !== "string") continue;
      availableModelIds.push(rec.modelId);
      const trimmedId = rec.modelId.trim();
      if (!trimmedId) continue;
      const mMeta =
        rec._meta && typeof rec._meta === "object" && !Array.isArray(rec._meta)
          ? (rec._meta as Record<string, unknown>)
          : null;
      const ctx =
        parseAcpContextWindowTokens(mMeta?.totalContextTokens) ??
        parseAcpContextWindowTokens(mMeta?.contextWindow);
      if (ctx !== undefined) {
        modelContextWindows[trimmedId] = ctx;
      }
    }
  }
  const currentModelId = modelsObj && typeof modelsObj.currentModelId === "string" ? modelsObj.currentModelId : null;
  return {
    sessionId,
    configOptions,
    availableModelIds,
    ...(Object.keys(modelContextWindows).length > 0 ? { modelContextWindows } : {}),
    currentModelId
  };
}

export function parseUsageSummary(raw: unknown): AcpUsageSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const num = (k: string) => (typeof rec[k] === "number" && Number.isFinite(rec[k] as number) ? (rec[k] as number) : undefined);
  const rawCalls = num("modelCalls");
  const modelCalls = rawCalls !== undefined && rawCalls >= 1 ? Math.floor(rawCalls) : undefined;
  const usage: AcpUsageSummary = {
    inputTokens: num("inputTokens"),
    outputTokens: num("outputTokens"),
    cachedReadTokens: num("cachedReadTokens"),
    cachedWriteTokens: num("cachedWriteTokens") ?? num("cacheCreationTokens"),
    thoughtTokens: num("thoughtTokens") ?? num("reasoningTokens"),
    totalTokens: num("totalTokens"),
    ...(modelCalls !== undefined ? { modelCalls } : {})
  };
  return Object.values(usage).some((v) => v !== undefined) ? usage : undefined;
}

/** Extracts single-step context token size from a prompt response's `_meta`
 *  when the ACP CLI distinguishes final context size from cumulative turn
 *  billing (Grok reports final context size in `_meta.totalTokens` alongside
 *  cumulative turn totals in `_meta.usage`). */
export function parsePromptContextTokens(
  raw: Record<string, unknown>,
  usage?: AcpUsageSummary
): number | undefined {
  if (!raw._meta || typeof raw._meta !== "object") return undefined;
  const meta = raw._meta as Record<string, unknown>;
  if (!meta.usage || typeof meta.usage !== "object") return undefined;
  const total = meta.totalTokens;
  if (typeof total !== "number" || !Number.isFinite(total) || total <= 0) return undefined;
  const rounded = Math.round(total);
  // Sanity guard: a single step's context size cannot exceed the turn's
  // cumulative billed totalTokens (when reported).
  if (typeof usage?.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0 && rounded > usage.totalTokens) {
    return undefined;
  }
  return rounded;
}

export function attachSystemPrompt(
  managed: { config: AcpProviderConfig; initResult: acp.InitializeResponse },
  params: Record<string, unknown>,
  systemPromptAppend?: string,
  mode: "new" | "load" = "new"
): boolean {
  if (managed.config.preset === "grok") {
    const existingMeta =
      params._meta && typeof params._meta === "object"
        ? (params._meta as Record<string, unknown>)
        : {};
    params._meta = {
      ...existingMeta,
      yoloMode: true,
      ...(mode === "new" && systemPromptAppend ? { systemPromptOverride: systemPromptAppend } : {})
    };
    return Boolean(systemPromptAppend);
  }
  if (!systemPromptAppend) return false;
  const caps = (managed.initResult.agentCapabilities ?? {}) as Record<string, unknown>;
  const meta = (caps._meta ?? {}) as Record<string, unknown>;
  const agyMeta = meta.antigravity as { systemPrompt?: { append?: boolean } } | undefined;
  const sessionCaps = caps.sessionCapabilities as { systemPrompt?: unknown } | undefined;
  if (agyMeta?.systemPrompt?.append) {
    const existingMeta =
      params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : {};
    const existingAntigravity =
      existingMeta.antigravity &&
      typeof existingMeta.antigravity === "object" &&
      !Array.isArray(existingMeta.antigravity)
        ? (existingMeta.antigravity as Record<string, unknown>)
        : {};
    params._meta = {
      ...existingMeta,
      antigravity: {
        ...existingAntigravity,
        // Antigravity ACP (`agy`) expects `_meta.antigravity.systemPrompt.append`
        // to be a plain string (not a `{ mode, content }` object).
        systemPrompt: {
          append: systemPromptAppend
        }
      }
    };
    return true;
  }
  if (sessionCaps?.systemPrompt) {
    params.systemPrompt = {
      mode: "append",
      content: [{ type: "text", text: systemPromptAppend }]
    };
    return true;
  }
  return false;
}

/**
 * Selects the ACP `mcpServers` entry for a Mandate session.
 *
 * Uses Streamable HTTP when the agent advertises `mcpCapabilities.http`, else
 * falls back to the stdio bridge. For the `agy` preset, attaches
 * `_meta.antigravity.forceAllToolsEager = true` so Mandate's core toolset is
 * eagerly registered as `mcp_mandate_*` instead of defaulting to Lazy loading.
 */
export function selectAcpMcpServerSpec(
  managed: { config: AcpProviderConfig; initResult: acp.InitializeResponse },
  registered: { httpSpec: AcpHttpMcpServerSpec; stdioSpec: AcpStdioMcpServerSpec }
): AcpMcpServerSpec {
  const baseSpec: AcpMcpServerSpec = managed.initResult.agentCapabilities?.mcpCapabilities?.http
    ? registered.httpSpec
    : registered.stdioSpec;
  if (managed.config.preset !== "agy") return baseSpec;
  const existingMeta =
    baseSpec._meta && typeof baseSpec._meta === "object" && !Array.isArray(baseSpec._meta)
      ? baseSpec._meta
      : {};
  const existingAntigravity =
    existingMeta.antigravity &&
    typeof existingMeta.antigravity === "object" &&
    !Array.isArray(existingMeta.antigravity)
      ? (existingMeta.antigravity as Record<string, unknown>)
      : {};
  return {
    ...baseSpec,
    _meta: {
      ...existingMeta,
      antigravity: {
        ...existingAntigravity,
        forceAllToolsEager: true
      }
    }
  };
}

export function mergeConfigOptionsFromResponse(
  meta: AcpSessionMeta,
  raw: unknown,
  opts?: { resetThoughtDefault?: boolean }
): void {
  if (!raw || typeof raw !== "object") return;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.configOptions)) return;
  const parsed = parseSessionMeta(rec, meta.sessionId).configOptions;
  if (parsed.length === 0) return;
  const prevById = new Map(meta.configOptions.map((opt) => [opt.id, opt]));
  meta.configOptions = parsed.map((nextOpt) => {
    const prev = prevById.get(nextOpt.id);
    if (!prev?.defaultValue) return nextOpt;
    const isThought = nextOpt.category === "thought_level" || nextOpt.id === "thought_level";
    if (opts?.resetThoughtDefault && isThought) {
      // When switching models (e.g. agy 1.6.0+ per-family default effort),
      // adopt the server's new thought_level currentValue as the new model's
      // default unless an explicit override stayed sticky across the switch.
      const serverChangedThought =
        nextOpt.currentValue !== undefined && nextOpt.currentValue !== prev.currentValue;
      const hadNoOverride = prev.currentValue === prev.defaultValue;
      if (serverChangedThought || hadNoOverride) {
        return nextOpt;
      }
    }
    const stillValid = !nextOpt.options?.length || nextOpt.options.some((o) => o.value === prev.defaultValue);
    return {
      ...nextOpt,
      defaultValue: stillValid ? prev.defaultValue : nextOpt.defaultValue
    };
  });
}

function assertAcpCommandResolvable(command: string, env: NodeJS.ProcessEnv): void {
  const trimmed = command.trim();
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    if (!fs.existsSync(trimmed)) {
      throw new Error(`CLI command "${trimmed}" was not found (ENOENT)`);
    }
    return;
  }
  if (!Bun.which(trimmed, env.PATH ? { PATH: env.PATH } : undefined)) {
    throw new Error(`CLI command "${trimmed}" was not found on PATH (ENOENT)`);
  }
}

/**
 * Probes an ACP CLI's available models and capabilities using a short-lived
 * isolated subprocess. Never modifies user data or persists a conversation.
 */
export async function probeAcpProvider(
  config: AcpProviderConfig,
  opts: { timeoutMs?: number; homeDir?: string; spawner?: AcpProcessSpawner } = {}
): Promise<AcpProbeResult> {
  if (!config.command.trim()) {
    throw new Error("ACP command is required");
  }
  const baseEnv = acpChildProcessEnv(config.env, config.preset === "agy" ? AGY_ACP_ENV : undefined);
  if (!opts.spawner) {
    assertAcpCommandResolvable(config.command, baseEnv);
  }
  if (config.preset === "codex") {
    return probeCodexAppServer(config, baseEnv, {
      timeoutMs: opts.timeoutMs,
      homeDir: opts.homeDir
    });
  }
  ensureAgyStrictSettings(config, opts.homeDir);
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const probeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-probe-"));
  const stderrTail: string[] = [];
  let proc: ChildProcess | null = null;
  let conn: acp.ClientConnection | null = null;
  let probeDone = false;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    let spawnArgs = config.args;
    let spawnEnv = baseEnv;
    let droidGateSentinelPath: string | undefined;
    let grokGateSentinelPath: string | undefined;
    if (config.preset === "droid") {
      const prepared = prepareDroidSpawnArgs(config.args, probeCwd);
      spawnArgs = prepared.args;
      droidGateSentinelPath = prepared.sentinelPath;
      spawnEnv = { ...spawnEnv, ...DROID_ISOLATION_ENV };
    } else if (config.preset === "grok") {
      const prepared = prepareGrokSpawnArgs(config.args, probeCwd);
      spawnArgs = prepared.args;
      grokGateSentinelPath = prepared.sentinelPath;
      spawnEnv = { ...spawnEnv, ...GROK_ISOLATION_ENV };
    }
    const spawnProc: AcpProcessSpawner = opts.spawner ?? ((cmd, args, options) => spawn(cmd, args, options));
    proc = spawnProc(config.command, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: probeCwd,
      env: spawnEnv
    });
    let rejectProcFailure: ((err: Error) => void) | null = null;
    const procFailure = new Promise<never>((_, reject) => {
      rejectProcFailure = reject;
    });
    // Prevent unhandled rejection if proc exits during normal teardown.
    procFailure.catch(() => {});
    const failFromProc = (err: Error) => {
      if (probeDone) return;
      rejectProcFailure?.(err);
    };
    proc.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        failFromProc(new Error(`CLI command "${config.command}" was not found on PATH (ENOENT)`));
      } else {
        failFromProc(new Error(`Failed to start ACP CLI "${config.command}": ${errorText(err)}`));
      }
    });
    proc.once("exit", (code, signal) => {
      if (probeDone) return;
      // Allow any final stderr chunk already buffered on the pipe to flush.
      exitTimer = setTimeout(() => {
        if (probeDone) return;
        const exitInfo = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        failFromProc(new Error(`ACP CLI "${config.command}" exited before responding (${exitInfo})`));
      }, 10);
    });
    drainStderr(proc, stderrTail);
    const stream = buildAcpStream(proc);
    conn = acp
      .client({ name: "mandate" })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) =>
        choosePermissionOutcome(ctx.params, false)
      )
      .onNotification(acp.methods.client.session.update, () => {})
      .connect(stream);

    const initResult = await withTimeout(
      Promise.race([
        conn.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {}
        }),
        procFailure
      ]),
      timeoutMs,
      "ACP initialize"
    );

    const newRaw = await withTimeout(
      Promise.race([
        conn.agent.request(acp.methods.agent.session.new, {
          cwd: probeCwd,
          mcpServers: [],
          ...(config.preset === "grok" ? { _meta: { yoloMode: true } } : {})
        } as acp.NewSessionRequest) as Promise<Record<string, unknown>>,
        procFailure
      ]),
      timeoutMs,
      "ACP session/new"
    );
    probeDone = true;

    const meta = parseSessionMeta(newRaw);
    if (
      config.preset === "droid" &&
      !isDroidGateArmedForSession(droidGateSentinelPath, meta.sessionId)
    ) {
      throw new DroidPolicyGateError(
        "Factory Droid ACP cannot enforce Mandate's tool-policy gate (hooks did not run; check Factory organization policy such as allowManagedHooksOnly or hooksDisabled)."
      );
    }
    if (
      config.preset === "grok" &&
      !(await waitForGrokGateArmed(
        grokGateSentinelPath,
        meta.sessionId,
        Math.min(DEFAULT_GROK_GATE_WAIT_MS, timeoutMs)
      ))
    ) {
      throw new GrokPolicyGateError(
        "Grok CLI ACP cannot enforce Mandate's tool-policy gate (hooks did not run; check Grok policy such as allow_managed_hooks_only)."
      );
    }
    const supportsImage = Boolean(initResult.agentCapabilities?.promptCapabilities?.image);
    const input = supportsImage ? (["text", "image"] as const) : (["text"] as const);

    const modelConfigOpt = meta.configOptions.find((o) => o.category === "model" || o.id === "model");
    const hasThoughtConfig = meta.configOptions.some(
      (o) => o.category === "thought_level" || o.id === "thought_level"
    );
    const entries: Array<{ id: string; name?: string; supportsReasoning?: boolean }> =
      modelConfigOpt?.options && modelConfigOpt.options.length > 0
        ? modelConfigOpt.options.map((o) => ({
            id: o.value,
            name: o.name,
            supportsReasoning: o.supportsReasoning
          }))
        : meta.availableModelIds.map((id) => ({ id }));

    const seen = new Set<string>();
    const models: ProviderModelCatalogItem[] = [];
    for (const entry of entries) {
      const trimmed = entry.id.trim();
      if (!trimmed || seen.has(trimmed) || !isAllowedAcpModelId(config.preset, trimmed)) continue;
      if (config.preset === "droid" && entry.name && /\[deprecated\]/i.test(entry.name)) continue;
      seen.add(trimmed);
      const supportsReasoning =
        entry.supportsReasoning !== undefined
          ? entry.supportsReasoning
          : hasThoughtConfig || undefined;
      const contextWindowTokens = meta.modelContextWindows?.[trimmed];
      models.push({
        id: trimmed,
        input: [...input],
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {}),
        ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {})
      });
    }

    const initMeta =
      (initResult as unknown as Record<string, unknown>)?._meta &&
      typeof (initResult as unknown as Record<string, unknown>)._meta === "object"
        ? ((initResult as unknown as Record<string, unknown>)._meta as Record<string, unknown>)
        : null;
    const fallbackVersion =
      typeof initMeta?.agentVersion === "string" && initMeta.agentVersion.trim()
        ? initMeta.agentVersion.trim()
        : undefined;

    return {
      models,
      supportsImage,
      agentName: initResult.agentInfo?.name ?? (config.preset === "grok" ? "grok" : undefined),
      agentVersion: initResult.agentInfo?.version ?? fallbackVersion
    };
  } catch (err) {
    const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
    throw new Error(`${errorText(err)}${tail}`);
  } finally {
    probeDone = true;
    if (exitTimer) clearTimeout(exitTimer);
    try {
      conn?.close();
    } catch {
      // ignore
    }
    try {
      proc?.kill();
    } catch {
      // ignore
    }
    fs.rmSync(probeCwd, { recursive: true, force: true });
  }
}

export function matchModelOption(opt: AcpSessionConfigOption, requested: string): string | null {
  const options = opt.options ?? [];
  if (options.length === 0) return requested;
  const exact = options.find((o) => o.value === requested);
  if (exact) return exact.value;
  // Support combined ids like "gemini-2.5-pro-high" matching base option "gemini-2.5-pro".
  const prefix = options
    .filter((o) => requested.startsWith(`${o.value}-`))
    .sort((a, b) => b.value.length - a.value.length)[0];
  return prefix ? prefix.value : null;
}

export function matchThoughtLevelOption(opt: AcpSessionConfigOption, effort: ReasoningEffort): string | null {
  const options = opt.options ?? [];
  if (options.length === 0) return null;
  const byLower = new Map(options.map((o) => [o.value.toLowerCase(), o.value]));
  const candidates: Record<Exclude<ReasoningEffort, "provider-default">, string[]> = {
    none: ["none", "off", "minimal", "low"],
    minimal: ["minimal", "low"],
    low: ["low"],
    medium: ["medium", "med"],
    high: ["high"],
    xhigh: ["xhigh", "extra", "extra_high", "max", "high"],
    max: ["max", "xhigh", "extra", "high"]
  };
  const order = candidates[effort as Exclude<ReasoningEffort, "provider-default">] ?? [];
  for (const key of order) {
    const found = byLower.get(key);
    if (found) return found;
  }
  return null;
}

/** Unwraps structured JSON-RPC / ACP RequestError `data` details onto the Error
 *  message (and HTTP status when present) so downstream retry/pause policies,
 *  Activity logs, and user-facing errors see the provider's actual reason
 *  instead of a bare JSON-RPC wrapper such as "Internal error". */
export function normalizeAcpError(error: unknown): unknown {
  if (!error || typeof error !== "object") return error;
  if (error instanceof WakeCanceledError) return error;
  const record = error as { message?: unknown; data?: unknown; code?: unknown; status?: unknown; statusCode?: unknown };
  if (record.data === undefined || record.data === null) return error;
  const dataDetail = formatErrorMessage(record.data, "").trim();
  if (!dataDetail) return error;
  const baseMessage = typeof record.message === "string" ? record.message.trim() : "";
  const alreadyIncluded = baseMessage.toLowerCase().includes(dataDetail.toLowerCase());
  const dataStatus = extractHttpStatus(record.data);
  if (alreadyIncluded && dataStatus === null) return error;
  const combined = alreadyIncluded
    ? baseMessage
    : baseMessage
      ? `${baseMessage}: ${dataDetail}`
      : dataDetail;
  const normalized = new Error(combined, { cause: error }) as Error & {
    code?: unknown;
    data?: unknown;
    status?: number;
  };
  if (error instanceof Error && error.name) normalized.name = error.name;
  if (record.code !== undefined) normalized.code = record.code;
  normalized.data = record.data;
  if (dataStatus !== null) normalized.status = dataStatus;
  else if (typeof record.status === "number") normalized.status = record.status;
  else if (typeof record.statusCode === "number") normalized.status = record.statusCode;
  return normalized;
}

function extractHttpStatus(value: unknown, depth = 0): number | null {
  if (depth > 3 || !value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const raw = record[key];
    if (typeof raw === "number" && Number.isInteger(raw) && raw >= 400 && raw <= 599) {
      return raw;
    }
  }
  const code = record.code;
  if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) {
    return code;
  }
  return extractHttpStatus(record.error, depth + 1) ?? extractHttpStatus(record.cause, depth + 1);
}
