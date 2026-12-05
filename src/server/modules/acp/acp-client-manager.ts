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
  type AcpProviderConfig,
  type ReasoningEffort
} from "../../../shared/settings.js";
import type {
  CodexModelProviderOptionDto,
  ProviderModelCatalogItem
} from "../../../shared/api/settings.js";
import { errorText } from "../../../shared/error-text.js";
import { formatErrorMessage } from "../../platform/errors.js";
import { logError } from "../../platform/logger.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import { isValidAcpAppDataDir } from "../settings/config-normalizers.js";
import {
  MANDATE_MCP_SERVER_NAME,
  MANDATE_MCP_TOOL_PREFIX,
  type AcpMcpServerSpec,
  type SessionToolDefinition
} from "./mandate-mcp-server.js";
import {
  DROID_MCP_TOOL_PREFIX,
  DroidPolicyGateError,
  isDroidGateArmedForSession,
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
import {
  CodexJsonRpcConnection,
  cancelCodexTurn,
  createCodexSession,
  initializeCodexAppServer,
  needsCodexSessionResetForEffort,
  prepareCodexAppServerArgs,
  probeCodexAppServer,
  releaseCodexSession,
  runCodexTurn,
  wireCodexAppServerHandlers,
  type CodexAppServerRuntime,
  type CodexToolInvoker
} from "./codex-app-server.js";

export interface AcpUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

export interface AcpPromptResult {
  stopReason: acp.StopReason;
  usage?: AcpUsageSummary;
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

export type AcpUpdateListener = (update: acp.SessionUpdate) => void;
export type AcpPermissionRejectionListener = (toolLabel: string) => void;

export interface ManagedAcpProcess {
  threadId: string;
  backendKey: string;
  config: AcpProviderConfig;
  proc: ChildProcess;
  connection?: acp.ClientConnection;
  codex?: CodexAppServerRuntime;
  initResult: acp.InitializeResponse;
  listeners: Map<string, Set<AcpUpdateListener>>;
  permissionRejectionListeners: Map<string, Set<AcpPermissionRejectionListener>>;
  sessionMetas: Map<string, AcpSessionMeta>;
  toolNamesById: Map<string, string>;
  stderrTail: string[];
  activeTurns: number;
  retireAfterTurn: boolean;
  idleEvictTimer: ReturnType<typeof setTimeout> | null;
  tempDir?: string;
  droidGateSentinelPath?: string;
  grokGateSentinelPath?: string;
  closed: boolean;
}

const MAX_STDERR_LINES = 30;
const MAX_TRACKED_TOOL_NAMES = 512;
const PROBE_TIMEOUT_MS = 25_000;
const INIT_TIMEOUT_MS = 25_000;
const SESSION_OP_TIMEOUT_MS = 30_000;
export const DEFAULT_ACP_IDLE_EVICT_MS = 10 * 60_000;

/** Environment passed to a spawned ACP CLI subprocess (inherits host env plus non-reserved overrides). */
export function acpChildProcessEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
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

const EXACT_MANDATE_MCP_TITLE_RE = new RegExp(
  `^(?:${MANDATE_MCP_TOOL_PREFIX}|${DROID_MCP_TOOL_PREFIX}|${GROK_MCP_TOOL_PREFIX}|${GROK_CLAUDE_MCP_TOOL_PREFIX})[A-Za-z0-9_-]+(?:\\s*\\(|$)`
);

function isMandateMcpToolName(name: string): boolean {
  const trimmed = name.trim();
  return (
    (trimmed.startsWith(MANDATE_MCP_TOOL_PREFIX) && trimmed.length > MANDATE_MCP_TOOL_PREFIX.length) ||
    (trimmed.startsWith(DROID_MCP_TOOL_PREFIX) && trimmed.length > DROID_MCP_TOOL_PREFIX.length) ||
    (trimmed.startsWith(GROK_MCP_TOOL_PREFIX) && trimmed.length > GROK_MCP_TOOL_PREFIX.length) ||
    (trimmed.startsWith(GROK_CLAUDE_MCP_TOOL_PREFIX) &&
      trimmed.length > GROK_CLAUDE_MCP_TOOL_PREFIX.length)
  );
}

/**
 * Whether an ACP permission request targets one of Mandate's MCP tools.
 *
 * Matches strictly on programmatic tool identity (`_meta.factory`, `toolCall.name`,
 * a previously observed `tool_call` name for the same `toolCallId`, or MCP metadata).
 * Never lets a descriptive title override a non-Mandate tool name or match arbitrary
 * substrings inside command titles.
 */
export function isMandateMcpPermissionRequest(
  params: acp.RequestPermissionRequest,
  knownToolName?: string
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
  if (factoryMeta && factoryMeta.source === "mcp") {
    const server = typeof factoryMeta.server === "string" ? factoryMeta.server.trim() : "";
    if (server) return server === MANDATE_MCP_SERVER_NAME;
  }

  const explicitName = typeof toolCall.name === "string" ? toolCall.name.trim() : "";
  if (explicitName) {
    return isMandateMcpToolName(explicitName);
  }
  const observedName = knownToolName?.trim() ?? "";
  if (observedName) {
    return isMandateMcpToolName(observedName);
  }

  if (meta) {
    const metaToolName = typeof meta.toolName === "string" ? meta.toolName.trim() : "";
    if (metaToolName) return isMandateMcpToolName(metaToolName);
    const metaServer = typeof meta.mcpServer === "string" ? meta.mcpServer.trim() : "";
    if (metaServer) return metaServer === MANDATE_MCP_SERVER_NAME;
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

function buildAcpStream(proc: ChildProcess): acp.Stream {
  const stdout = proc.stdout;
  const stdin = proc.stdin;
  if (!stdout || !stdin) {
    throw new Error("ACP subprocess must be spawned with piped stdin and stdout");
  }
  const readable = Readable.toWeb(stdout) as unknown as ReadableStream<Uint8Array>;
  const writable = Writable.toWeb(stdin) as unknown as WritableStream<Uint8Array>;
  return acp.ndJsonStream(writable, readable);
}

function drainStderr(proc: ChildProcess, tail: string[]): void {
  const stderr = proc.stderr;
  if (!stderr) return;
  let buf = "";
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > MAX_STDERR_LINES) tail.shift();
    }
  });
  stderr.on("end", () => {
    if (buf.trim()) {
      tail.push(buf.trim());
      if (tail.length > MAX_STDERR_LINES) tail.shift();
    }
  });
  stderr.on("error", () => {});
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string, signal?: AbortSignal): Promise<T> {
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

function parseSessionMeta(raw: Record<string, unknown>, fallbackSessionId?: string): AcpSessionMeta {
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
  if (modelsObj && Array.isArray(modelsObj.availableModels)) {
    for (const m of modelsObj.availableModels) {
      if (m && typeof m === "object" && typeof (m as Record<string, unknown>).modelId === "string") {
        availableModelIds.push((m as Record<string, unknown>).modelId as string);
      }
    }
  }
  const currentModelId = modelsObj && typeof modelsObj.currentModelId === "string" ? modelsObj.currentModelId : null;
  return { sessionId, configOptions, availableModelIds, currentModelId };
}

function parseUsageSummary(raw: unknown): AcpUsageSummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const num = (k: string) => (typeof rec[k] === "number" && Number.isFinite(rec[k] as number) ? (rec[k] as number) : undefined);
  const usage: AcpUsageSummary = {
    inputTokens: num("inputTokens"),
    outputTokens: num("outputTokens"),
    cachedReadTokens: num("cachedReadTokens"),
    cachedWriteTokens: num("cachedWriteTokens") ?? num("cacheCreationTokens"),
    thoughtTokens: num("thoughtTokens") ?? num("reasoningTokens"),
    totalTokens: num("totalTokens")
  };
  return Object.values(usage).some((v) => v !== undefined) ? usage : undefined;
}

function attachSystemPrompt(
  managed: ManagedAcpProcess,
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
    params._meta = {
      antigravity: {
        systemPrompt: {
          mode: "append",
          content: [{ type: "text", text: systemPromptAppend }]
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

function mergeConfigOptionsFromResponse(meta: AcpSessionMeta, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.configOptions)) return;
  const parsed = parseSessionMeta(rec, meta.sessionId).configOptions;
  if (parsed.length === 0) return;
  const prevById = new Map(meta.configOptions.map((opt) => [opt.id, opt]));
  meta.configOptions = parsed.map((nextOpt) => {
    const prev = prevById.get(nextOpt.id);
    if (!prev?.defaultValue) return nextOpt;
    const stillValid = !nextOpt.options?.length || nextOpt.options.some((o) => o.value === prev.defaultValue);
    return {
      ...nextOpt,
      defaultValue: stillValid ? prev.defaultValue : nextOpt.defaultValue
    };
  });
}

export type AcpProcessSpawner = (
  command: string,
  args: readonly string[],
  options: { stdio: ["pipe", "pipe", "pipe"]; cwd?: string; env: NodeJS.ProcessEnv }
) => ChildProcess;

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
  if (config.preset === "codex") {
    return probeCodexAppServer(config, acpChildProcessEnv(config.env), {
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
  try {
    let spawnArgs = config.args;
    let spawnEnv = acpChildProcessEnv(config.env);
    let droidGateSentinelPath: string | undefined;
    let grokGateSentinelPath: string | undefined;
    if (config.preset === "droid") {
      const prepared = prepareDroidSpawnArgs(config.args, probeCwd);
      spawnArgs = prepared.args;
      droidGateSentinelPath = prepared.sentinelPath;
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
    proc.on("error", () => {});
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
      conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {}
      }),
      timeoutMs,
      "ACP initialize"
    );

    const newRaw = await withTimeout(
      conn.agent.request(acp.methods.agent.session.new, {
        cwd: probeCwd,
        mcpServers: [],
        ...(config.preset === "grok" ? { _meta: { yoloMode: true } } : {})
      } as acp.NewSessionRequest) as Promise<Record<string, unknown>>,
      timeoutMs,
      "ACP session/new"
    );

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
      models.push({
        id: trimmed,
        input: [...input],
        ...(supportsReasoning !== undefined ? { supportsReasoning } : {})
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

/**
 * Manages per-thread ACP agent subprocesses with idle eviction.
 * Isolates each thread in its own subprocess so canceling or stalling one turn
 * never affects concurrent threads, and enforces strict permission gating so
 * only `mcp_mandate_*` tools are allowed.
 */
export class AcpClientManager {
  private processes = new Map<string, ManagedAcpProcess>();
  private starting = new Map<string, { backendKey: string; promise: Promise<ManagedAcpProcess> }>();
  private pendingProcesses = new Set<ManagedAcpProcess>();
  private threadGenerations = new Map<string, number>();
  private disposeGeneration = 0;
  private homeDir?: string;
  private idleEvictMs: number;
  private spawner?: AcpProcessSpawner;

  constructor(opts: { homeDir?: string; idleEvictMs?: number; spawner?: AcpProcessSpawner } = {}) {
    this.homeDir = opts.homeDir;
    this.idleEvictMs = opts.idleEvictMs ?? DEFAULT_ACP_IDLE_EVICT_MS;
    this.spawner = opts.spawner;
  }

  private threadGen(threadId: string): number {
    return this.threadGenerations.get(threadId) ?? 0;
  }

  private bumpThreadGen(threadId: string): number {
    const next = this.threadGen(threadId) + 1;
    this.threadGenerations.set(threadId, next);
    return next;
  }

  private clearIdleEvict(managed: ManagedAcpProcess): void {
    if (managed.idleEvictTimer !== null) {
      clearTimeout(managed.idleEvictTimer);
      managed.idleEvictTimer = null;
    }
  }

  private scheduleIdleEvict(managed: ManagedAcpProcess): void {
    this.clearIdleEvict(managed);
    if (this.idleEvictMs <= 0 || managed.closed || managed.activeTurns > 0) return;
    managed.idleEvictTimer = setTimeout(() => {
      managed.idleEvictTimer = null;
      if (!managed.closed && managed.activeTurns === 0) {
        this.terminateProcess(managed);
      }
    }, this.idleEvictMs);
    managed.idleEvictTimer.unref?.();
  }

  hasLiveProcess(threadId: string): boolean {
    const existing = this.processes.get(threadId);
    return Boolean(existing && !existing.closed);
  }

  beginTurn(managed: ManagedAcpProcess): void {
    this.clearIdleEvict(managed);
    managed.activeTurns++;
  }

  endTurn(managed: ManagedAcpProcess): void {
    managed.activeTurns = Math.max(0, managed.activeTurns - 1);
    if (managed.activeTurns > 0 || managed.closed) return;
    if (managed.retireAfterTurn) {
      this.terminateProcess(managed);
      return;
    }
    this.scheduleIdleEvict(managed);
  }

  async ensureProcess(
    threadId: string,
    backendKey: string,
    config: AcpProviderConfig,
    signal?: AbortSignal
  ): Promise<ManagedAcpProcess> {
    if (signal?.aborted) throw new WakeCanceledError();
    const existing = this.processes.get(threadId);
    if (existing && !existing.closed) {
      if (existing.backendKey === backendKey && !existing.retireAfterTurn) {
        this.clearIdleEvict(existing);
        return existing;
      }
      this.terminateProcess(existing);
    }

    let entry = this.starting.get(threadId);
    if (entry && entry.backendKey !== backendKey) {
      this.terminateThread(threadId);
      entry = undefined;
    }
    if (!entry) {
      const promise = this.spawnProcess(threadId, backendKey, config).finally(() => {
        if (this.starting.get(threadId)?.promise === promise) {
          this.starting.delete(threadId);
        }
      });
      entry = { backendKey, promise };
      this.starting.set(threadId, entry);
    }
    const managed = await withTimeout(entry.promise, INIT_TIMEOUT_MS, "ACP initialize", signal);
    this.clearIdleEvict(managed);
    return managed;
  }

  private async spawnProcess(
    threadId: string,
    backendKey: string,
    config: AcpProviderConfig
  ): Promise<ManagedAcpProcess> {
    if (!config.command.trim()) {
      throw new Error("ACP command is not configured");
    }
    const startGen = this.disposeGeneration;
    const startThreadGen = this.threadGen(threadId);
    ensureAgyStrictSettings(config, this.homeDir);

    if (config.preset === "codex") {
      return this.spawnCodexProcess(threadId, backendKey, config, startGen, startThreadGen);
    }

    let tempDir: string | undefined;
    let droidGateSentinelPath: string | undefined;
    let grokGateSentinelPath: string | undefined;
    let spawnArgs = config.args;
    let spawnEnv = acpChildProcessEnv(config.env);
    if (config.preset === "droid") {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-droid-acp-"));
      try {
        const prepared = prepareDroidSpawnArgs(config.args, tempDir);
        spawnArgs = prepared.args;
        droidGateSentinelPath = prepared.sentinelPath;
      } catch (err) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw err;
      }
    } else if (config.preset === "grok") {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-grok-acp-"));
      try {
        const prepared = prepareGrokSpawnArgs(config.args, tempDir);
        spawnArgs = prepared.args;
        grokGateSentinelPath = prepared.sentinelPath;
        spawnEnv = { ...spawnEnv, ...GROK_ISOLATION_ENV };
      } catch (err) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw err;
      }
    }

    const stderrTail: string[] = [];
    const listeners = new Map<string, Set<AcpUpdateListener>>();
    const permissionRejectionListeners = new Map<string, Set<AcpPermissionRejectionListener>>();
    const sessionMetas = new Map<string, AcpSessionMeta>();
    const toolNamesById = new Map<string, string>();
    const spawnProc: AcpProcessSpawner = this.spawner ?? ((cmd, args, options) => spawn(cmd, args, options));
    let proc: ChildProcess;
    try {
      proc = spawnProc(config.command, spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: spawnEnv
      });
    } catch (err) {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
    proc.on("error", () => {});
    drainStderr(proc, stderrTail);

    const stream = buildAcpStream(proc);
    const connection = acp
      .client({ name: "mandate" })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
        const tcId = ctx.params.toolCall?.toolCallId;
        const knownName = tcId ? toolNamesById.get(`${ctx.params.sessionId}:${tcId}`) : undefined;
        const allow = isMandateMcpPermissionRequest(ctx.params, knownName);
        if (!allow) {
          const tc = ctx.params.toolCall as Record<string, unknown> | undefined;
          const label =
            (typeof tc?.name === "string" && tc.name.trim()) ||
            knownName?.trim() ||
            (typeof tc?.title === "string" && tc.title.trim()) ||
            "built-in tool";
          const set = permissionRejectionListeners.get(ctx.params.sessionId);
          if (set) {
            for (const fn of set) {
              try {
                fn(label);
              } catch (err) {
                logError("acp permission rejection listener failed", err);
              }
            }
          }
        }
        return choosePermissionOutcome(ctx.params, allow);
      })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        const update = ctx.params.update as Record<string, unknown>;
        if (update.sessionUpdate === "config_option_update") {
          const tracked = sessionMetas.get(ctx.params.sessionId);
          if (tracked) {
            mergeConfigOptionsFromResponse(tracked, update);
          }
        }
        if (
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          typeof update.toolCallId === "string" &&
          typeof update.name === "string" &&
          update.name.trim()
        ) {
          const key = `${ctx.params.sessionId}:${update.toolCallId}`;
          toolNamesById.set(key, update.name.trim());
          if (toolNamesById.size > MAX_TRACKED_TOOL_NAMES) {
            const oldest = toolNamesById.keys().next().value;
            if (oldest !== undefined) toolNamesById.delete(oldest);
          }
        }
        const set = listeners.get(ctx.params.sessionId);
        if (!set) return;
        for (const fn of set) {
          try {
            fn(ctx.params.update);
          } catch (err) {
            logError("acp session/update listener failed", err);
          }
        }
      })
      .connect(stream);

    const managed: ManagedAcpProcess = {
      threadId,
      backendKey,
      config,
      proc,
      connection,
      initResult: { protocolVersion: acp.PROTOCOL_VERSION },
      listeners,
      permissionRejectionListeners,
      sessionMetas,
      toolNamesById,
      stderrTail,
      activeTurns: 0,
      retireAfterTurn: false,
      idleEvictTimer: null,
      ...(tempDir ? { tempDir } : {}),
      ...(droidGateSentinelPath ? { droidGateSentinelPath } : {}),
      ...(grokGateSentinelPath ? { grokGateSentinelPath } : {}),
      closed: false
    };

    const cleanupTempDir = () => {
      const dir = managed.tempDir;
      if (!dir) return;
      managed.tempDir = undefined;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };

    const markClosed = () => {
      managed.closed = true;
      this.clearIdleEvict(managed);
      cleanupTempDir();
      this.pendingProcesses.delete(managed);
      if (this.processes.get(threadId) === managed) {
        this.processes.delete(threadId);
      }
    };
    this.pendingProcesses.add(managed);
    void connection.closed.then(markClosed, markClosed);
    proc.once("exit", markClosed);
    proc.once("error", markClosed);

    try {
      managed.initResult = await withTimeout(
        connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {}
        }),
        INIT_TIMEOUT_MS,
        "ACP initialize"
      );
      this.pendingProcesses.delete(managed);
      if (this.disposeGeneration !== startGen || this.threadGen(threadId) !== startThreadGen) {
        this.terminateProcess(managed, { force: true });
        throw new Error("ACP client manager disposed during initialization");
      }
      const replaced = this.processes.get(threadId);
      if (replaced && replaced !== managed) {
        this.terminateProcess(replaced);
      }
      this.processes.set(threadId, managed);
      // Arm idle eviction immediately so an aborted caller before beginTurn cannot leak the subprocess.
      this.scheduleIdleEvict(managed);
      return managed;
    } catch (err) {
      this.pendingProcesses.delete(managed);
      markClosed();
      try {
        connection.close();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
      throw new Error(`ACP initialize failed: ${errorText(err)}${tail}`);
    }
  }

  private async spawnCodexProcess(
    threadId: string,
    backendKey: string,
    config: AcpProviderConfig,
    startGen: number,
    startThreadGen: number
  ): Promise<ManagedAcpProcess> {
    const spawnEnv = acpChildProcessEnv(config.env);
    const spawnArgs = prepareCodexAppServerArgs(config, "session", {
      env: spawnEnv,
      homeDir: this.homeDir
    });
    const stderrTail: string[] = [];
    const listeners = new Map<string, Set<AcpUpdateListener>>();
    const permissionRejectionListeners = new Map<string, Set<AcpPermissionRejectionListener>>();
    const sessionMetas = new Map<string, AcpSessionMeta>();
    const toolNamesById = new Map<string, string>();
    const proc = spawn(config.command, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnEnv
    });
    proc.on("error", () => {});
    drainStderr(proc, stderrTail);

    const rpc = new CodexJsonRpcConnection(proc, stderrTail);
    const codex: CodexAppServerRuntime = {
      rpc,
      sessions: new Map(),
      defaultEffortByModel: new Map(),
      loadedDefaultEffortsForProvider: new Set()
    };
    wireCodexAppServerHandlers(codex, listeners, permissionRejectionListeners);

    const managed: ManagedAcpProcess = {
      threadId,
      backendKey,
      config,
      proc,
      codex,
      initResult: {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: true }
        }
      },
      listeners,
      permissionRejectionListeners,
      sessionMetas,
      toolNamesById,
      stderrTail,
      activeTurns: 0,
      retireAfterTurn: false,
      idleEvictTimer: null,
      closed: false
    };

    const markClosed = () => {
      managed.closed = true;
      this.clearIdleEvict(managed);
      this.pendingProcesses.delete(managed);
      if (this.processes.get(threadId) === managed) {
        this.processes.delete(threadId);
      }
    };
    this.pendingProcesses.add(managed);
    void rpc.closed.then(markClosed, markClosed);
    proc.once("exit", markClosed);
    proc.once("error", markClosed);

    try {
      await initializeCodexAppServer(rpc, INIT_TIMEOUT_MS);
      this.pendingProcesses.delete(managed);
      if (this.disposeGeneration !== startGen || this.threadGen(threadId) !== startThreadGen) {
        this.terminateProcess(managed, { force: true });
        throw new Error("ACP client manager disposed during initialization");
      }
      const replaced = this.processes.get(threadId);
      if (replaced && replaced !== managed) {
        this.terminateProcess(replaced);
      }
      this.processes.set(threadId, managed);
      this.scheduleIdleEvict(managed);
      return managed;
    } catch (err) {
      this.pendingProcesses.delete(managed);
      markClosed();
      try {
        rpc.close();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
      throw new Error(`Codex app-server initialize failed: ${errorText(err)}${tail}`);
    }
  }

  subscribeSession(managed: ManagedAcpProcess, sessionId: string, listener: AcpUpdateListener): () => void {
    let set = managed.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      managed.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) managed.listeners.delete(sessionId);
    };
  }

  subscribePermissionRejection(
    managed: ManagedAcpProcess,
    sessionId: string,
    listener: AcpPermissionRejectionListener
  ): () => void {
    let set = managed.permissionRejectionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      managed.permissionRejectionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) managed.permissionRejectionListeners.delete(sessionId);
    };
  }

  private verifyDroidPolicyGateArmed(managed: ManagedAcpProcess, meta: AcpSessionMeta): void {
    if (managed.config.preset !== "droid") return;
    if (isDroidGateArmedForSession(managed.droidGateSentinelPath, meta.sessionId)) return;
    this.terminateProcess(managed, { force: true });
    throw new DroidPolicyGateError(
      "Refusing to start Factory Droid ACP session: Mandate's tool-policy hook did not run (hooks may be suppressed by Factory organization policy such as allowManagedHooksOnly or org hooksDisabled)."
    );
  }

  private async verifyGrokPolicyGateArmed(
    managed: ManagedAcpProcess,
    meta: AcpSessionMeta,
    signal?: AbortSignal
  ): Promise<void> {
    if (managed.config.preset !== "grok") return;
    if (
      await waitForGrokGateArmed(
        managed.grokGateSentinelPath,
        meta.sessionId,
        DEFAULT_GROK_GATE_WAIT_MS,
        signal
      )
    ) {
      return;
    }
    this.terminateProcess(managed, { force: true });
    throw new GrokPolicyGateError(
      "Refusing to start Grok CLI ACP session: Mandate's tool-policy hook did not run (hooks may be suppressed by Grok policy such as allow_managed_hooks_only)."
    );
  }

  private async enforceDroidNormalMode(
    managed: ManagedAcpProcess,
    meta: AcpSessionMeta,
    signal?: AbortSignal
  ): Promise<void> {
    if (managed.config.preset !== "droid" || !meta.sessionId || !managed.connection) return;
    const modeOpt = meta.configOptions.find(
      (o) => o.category === "mode" || o.id === "autonomy_level"
    );
    if (!modeOpt || modeOpt.currentValue === "normal") return;
    if (modeOpt.options?.length && !modeOpt.options.some((o) => o.value === "normal")) return;
    const res = await withTimeout(
      managed.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: meta.sessionId,
        configId: modeOpt.id,
        value: "normal"
      }),
      SESSION_OP_TIMEOUT_MS,
      "ACP session/set_config_option(autonomy_level)",
      signal
    );
    mergeConfigOptionsFromResponse(meta, res);
    const refreshed = meta.configOptions.find((o) => o.id === modeOpt.id);
    if (refreshed) refreshed.currentValue = "normal";
    else modeOpt.currentValue = "normal";
  }

  async createSession(
    managed: ManagedAcpProcess,
    input: {
      cwd: string;
      model?: string;
      mcpServers: AcpMcpServerSpec[];
      systemPromptAppend?: string;
      dynamicTools?: SessionToolDefinition[];
      invokeTool?: CodexToolInvoker;
    },
    signal?: AbortSignal
  ): Promise<AcpSessionMeta> {
    if (managed.codex) {
      const session = await createCodexSession(
        managed.codex,
        managed.config,
        {
          cwd: input.cwd,
          model: input.model,
          systemPrompt: input.systemPromptAppend,
          dynamicTools: input.dynamicTools,
          invokeTool: input.invokeTool
        },
        signal
      );
      const meta: AcpSessionMeta = {
        sessionId: session.threadId,
        configOptions: [],
        availableModelIds: [],
        currentModelId: session.desiredModel,
        systemPromptApplied: Boolean(input.systemPromptAppend)
      };
      managed.sessionMetas.set(meta.sessionId, meta);
      return meta;
    }
    const connection = managed.connection!;
    const params: Record<string, unknown> = {
      cwd: input.cwd,
      mcpServers: input.mcpServers
    };
    const systemPromptApplied = attachSystemPrompt(managed, params, input.systemPromptAppend, "new");
    const raw = (await withTimeout(
      connection.agent.request(
        acp.methods.agent.session.new,
        params as acp.NewSessionRequest
      ),
      SESSION_OP_TIMEOUT_MS,
      "ACP session/new",
      signal
    )) as unknown as Record<string, unknown>;
    const meta: AcpSessionMeta = { ...parseSessionMeta(raw), systemPromptApplied };
    this.verifyDroidPolicyGateArmed(managed, meta);
    await this.verifyGrokPolicyGateArmed(managed, meta, signal);
    await this.enforceDroidNormalMode(managed, meta, signal);
    if (meta.sessionId) managed.sessionMetas.set(meta.sessionId, meta);
    return meta;
  }

  async loadSession(
    managed: ManagedAcpProcess,
    input: {
      sessionId: string;
      cwd: string;
      mcpServers: AcpMcpServerSpec[];
      systemPromptAppend?: string;
      defaultThoughtLevel?: string | null;
    },
    signal?: AbortSignal
  ): Promise<AcpSessionMeta | null> {
    if (
      managed.codex ||
      managed.config.preset === "grok" ||
      !managed.connection ||
      !managed.initResult.agentCapabilities?.loadSession
    ) {
      // Grok CLI pins a persisted session to its original --plugin-dir path,
      // which is cleaned up when a subprocess exits; reopen a fresh session
      // with Mandate transcript replay after idle eviction or restart instead.
      return null;
    }
    try {
      const params: Record<string, unknown> = {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: input.mcpServers
      };
      const systemPromptApplied = attachSystemPrompt(managed, params, input.systemPromptAppend, "load");
      const raw = (await withTimeout(
        managed.connection.agent.request(
          acp.methods.agent.session.load,
          params as acp.LoadSessionRequest
        ),
        SESSION_OP_TIMEOUT_MS,
        "ACP session/load",
        signal
      )) as unknown as Record<string, unknown>;
      const parsed = parseSessionMeta(raw ?? {}, input.sessionId);
      if (input.defaultThoughtLevel) {
        const thoughtOpt = parsed.configOptions.find(
          (o) => o.category === "thought_level" || o.id === "thought_level"
        );
        if (thoughtOpt) {
          thoughtOpt.defaultValue = input.defaultThoughtLevel;
        }
      }
      const meta: AcpSessionMeta = { ...parsed, systemPromptApplied };
      this.verifyDroidPolicyGateArmed(managed, meta);
      await this.enforceDroidNormalMode(managed, meta, signal);
      if (meta.sessionId) managed.sessionMetas.set(meta.sessionId, meta);
      return meta;
    } catch (err) {
      if (err instanceof WakeCanceledError || signal?.aborted) {
        throw new WakeCanceledError();
      }
      if (err instanceof DroidPolicyGateError) {
        throw err;
      }
      return null;
    }
  }

  async needsSessionResetForModelOrEffort(
    managed: ManagedAcpProcess,
    sessionId: string,
    modelId: string,
    effort: ReasoningEffort,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!managed.codex) return false;
    return needsCodexSessionResetForEffort(managed.codex, sessionId, modelId, effort, signal);
  }

  releaseSession(managed: ManagedAcpProcess, sessionId: string): void {
    managed.sessionMetas.delete(sessionId);
    if (managed.codex) {
      releaseCodexSession(managed.codex, sessionId, !managed.closed);
    }
  }

  async applyModelAndEffort(
    managed: ManagedAcpProcess,
    meta: AcpSessionMeta,
    modelId: string,
    effort: ReasoningEffort,
    signal?: AbortSignal,
    serviceTier?: string
  ): Promise<{ modelId: string; thoughtLevel: string | null }> {
    if (managed.codex) {
      const session = managed.codex.sessions.get(meta.sessionId);
      if (!session) {
        throw new Error(`Unknown Codex app-server session: ${meta.sessionId}`);
      }
      session.desiredModel = modelId;
      session.desiredEffort = effort;
      session.desiredServiceTier = serviceTier ?? "";
      meta.currentModelId = modelId;
      return {
        modelId,
        thoughtLevel: effort !== "provider-default" ? effort : null
      };
    }
    const connection = managed.connection!;
    let appliedModel = modelId;
    let appliedThought: string | null = null;

    const modelOpt = meta.configOptions.find((o) => o.category === "model" || o.id === "model");
    if (modelOpt) {
      const matched = matchModelOption(modelOpt, modelId);
      if (!matched) {
        throw new Error(`ACP model "${modelId}" is not available on this session`);
      }
      if (matched !== modelOpt.currentValue) {
        const res = await withTimeout(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: meta.sessionId,
            configId: modelOpt.id,
            value: matched
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_config_option(model)",
          signal
        );
        mergeConfigOptionsFromResponse(meta, res);
        const refreshedModelOpt = meta.configOptions.find((o) => o.id === modelOpt.id);
        if (refreshedModelOpt) refreshedModelOpt.currentValue = matched;
        else modelOpt.currentValue = matched;
      }
      appliedModel = matched;
    } else if (meta.availableModelIds.length > 0 && modelId !== meta.currentModelId) {
      // Unstable session/set_model fallback for agents without configOptions.
      try {
        await withTimeout(
          connection.agent.request("session/set_model", {
            sessionId: meta.sessionId,
            modelId
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_model",
          signal
        );
        meta.currentModelId = modelId;
        appliedModel = modelId;
      } catch (err) {
        if (err instanceof WakeCanceledError || signal?.aborted) {
          throw new WakeCanceledError();
        }
        throw new Error(`ACP agent failed to select model "${modelId}": ${errorText(err)}`);
      }
    }

    const thoughtOpt = meta.configOptions.find(
      (o) => o.category === "thought_level" || o.id === "thought_level"
    );
    if (thoughtOpt && effort !== "provider-default") {
      const mapped = matchThoughtLevelOption(thoughtOpt, effort);
      if (mapped && mapped !== thoughtOpt.currentValue) {
        await withTimeout(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: meta.sessionId,
            configId: thoughtOpt.id,
            value: mapped
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_config_option(thought_level)",
          signal
        );
        thoughtOpt.currentValue = mapped;
      }
      appliedThought = mapped ?? thoughtOpt.currentValue ?? null;
    } else if (thoughtOpt) {
      if (thoughtOpt.defaultValue && thoughtOpt.currentValue !== thoughtOpt.defaultValue) {
        await withTimeout(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: meta.sessionId,
            configId: thoughtOpt.id,
            value: thoughtOpt.defaultValue
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_config_option(thought_level)",
          signal
        );
        thoughtOpt.currentValue = thoughtOpt.defaultValue;
      }
      appliedThought = thoughtOpt.currentValue ?? null;
    }

    return { modelId: appliedModel, thoughtLevel: appliedThought };
  }

  async prompt(
    managed: ManagedAcpProcess,
    sessionId: string,
    blocks: acp.ContentBlock[]
  ): Promise<AcpPromptResult> {
    if (managed.codex) {
      return runCodexTurn(managed.codex, sessionId, blocks);
    }
    let raw: Record<string, unknown>;
    try {
      raw = (await managed.connection!.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: blocks
      })) as unknown as Record<string, unknown>;
    } catch (err) {
      throw normalizeAcpError(err);
    }
    const metaUsage =
      raw._meta && typeof raw._meta === "object"
        ? (raw._meta as Record<string, unknown>).usage
        : undefined;
    return {
      stopReason: (typeof raw.stopReason === "string" ? raw.stopReason : "end_turn") as acp.StopReason,
      usage: parseUsageSummary(raw.usage) ?? parseUsageSummary(metaUsage)
    };
  }

  async cancel(managed: ManagedAcpProcess, sessionId: string): Promise<void> {
    if (managed.codex) {
      await cancelCodexTurn(managed.codex, sessionId);
      return;
    }
    try {
      await managed.connection!.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    } catch {
      // Ignore cancel notification errors on closing connections.
    }
  }

  /** Terminates any live or initializing ACP subprocess owned by `threadId`. */
  terminateThread(threadId: string, opts: { force?: boolean } = {}): void {
    this.bumpThreadGen(threadId);
    this.starting.delete(threadId);
    const live = this.processes.get(threadId);
    if (live) {
      this.terminateProcess(live, opts);
    }
    for (const pending of [...this.pendingProcesses]) {
      if (pending.threadId === threadId) {
        this.pendingProcesses.delete(pending);
        this.terminateProcess(pending, opts);
      }
    }
  }

  /** Retires subprocesses whose backend configuration no longer matches any
   *  current ACP provider: idle processes terminate immediately; active ones
   *  terminate as soon as their current turn finishes. */
  evictStaleBackends(validBackendKeys: ReadonlySet<string>): void {
    for (const managed of [...this.processes.values()]) {
      if (validBackendKeys.has(managed.backendKey)) continue;
      managed.retireAfterTurn = true;
      if (managed.activeTurns === 0) {
        this.terminateProcess(managed);
      }
    }
    for (const pending of [...this.pendingProcesses]) {
      if (!validBackendKeys.has(pending.backendKey)) {
        pending.retireAfterTurn = true;
      }
    }
  }

  /** Closes and kills an ACP subprocess. With `force: true` (after a cancel or
   *  idle timeout), sends SIGKILL immediately so processes ignoring SIGTERM
   *  cannot survive as orphans; otherwise sends SIGTERM with SIGKILL escalation. */
  terminateProcess(managed: ManagedAcpProcess, opts: { force?: boolean } = {}): void {
    managed.closed = true;
    this.clearIdleEvict(managed);
    managed.sessionMetas.clear();
    if (this.processes.get(managed.threadId) === managed) {
      this.processes.delete(managed.threadId);
    }
    const dir = managed.tempDir;
    if (dir) {
      managed.tempDir = undefined;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    try {
      managed.connection?.close();
    } catch {
      // ignore
    }
    try {
      managed.codex?.rpc.close();
    } catch {
      // ignore
    }
    if (managed.proc.exitCode !== null || managed.proc.signalCode !== null) return;
    if (opts.force) {
      try {
        managed.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      return;
    }
    try {
      managed.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const escalate = setTimeout(() => {
      if (managed.proc.exitCode === null && managed.proc.signalCode === null) {
        try {
          managed.proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1000);
    escalate.unref?.();
    managed.proc.once("exit", () => clearTimeout(escalate));
  }

  async dispose(): Promise<void> {
    this.disposeGeneration++;
    const list = new Set<ManagedAcpProcess>([
      ...this.processes.values(),
      ...this.pendingProcesses.values()
    ]);
    this.processes.clear();
    this.pendingProcesses.clear();
    this.starting.clear();
    this.threadGenerations.clear();
    for (const managed of list) {
      this.terminateProcess(managed);
    }
  }
}

function matchModelOption(opt: AcpSessionConfigOption, requested: string): string | null {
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

function matchThoughtLevelOption(opt: AcpSessionConfigOption, effort: ReasoningEffort): string | null {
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
