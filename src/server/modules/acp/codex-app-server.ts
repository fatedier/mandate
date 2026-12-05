import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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
import type { SessionToolDefinition, SessionToolResult } from "./mandate-mcp-server.js";

const MAX_STDERR_LINES = 30;
const PROBE_TIMEOUT_MS = 25_000;
const QUOTA_TIMEOUT_MS = 15_000;
const INIT_TIMEOUT_MS = 25_000;
const SESSION_OP_TIMEOUT_MS = 30_000;
const MAX_MODEL_LIST_PAGES = 5;

/** Prefix applied to Mandate dynamic tools registered with Codex app-server
 *  so no built-in Codex tool (such as `update_plan`) can shadow Mandate tools. */
export const CODEX_DYNAMIC_TOOL_PREFIX = "mandate_";

/** Built-in Codex CLI flags disabled for Mandate sessions so every shell,
 *  file, search, browser, memory, skill, goal, and subagent operation routes
 *  solely through Mandate's dynamic tools and policy gates. */
export const CODEX_DISABLED_FLAGS = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "image_generation",
  "sleep_tool",
  "browser_use",
  "in_app_browser",
  "computer_use",
  "multi_agent",
  "memories",
  "skill_search",
  "apps",
  "goals"
] as const;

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

interface ActiveCodexTurn {
  turnId: string | null;
  cancelRequested: boolean;
  interruptSent: boolean;
  startTotals: CodexTokenTotals;
  streamedMessageItemIds: Set<string>;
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
}

export interface CodexArgResolveOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

function expandTildePath(rawPath: string, homeDir: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

function parseTomlStringValue(rawRhs: string): string | null {
  const trimmed = rawRhs.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const trailing = trimmed.slice(i + 1).trim();
        if (trailing && !trailing.startsWith("#")) return null;
        try {
          const decoded = JSON.parse(trimmed.slice(0, i + 1));
          return typeof decoded === "string" ? decoded : null;
        } catch {
          return null;
        }
      }
    }
    return null;
  }
  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    if (end < 0) return null;
    const trailing = trimmed.slice(end + 1).trim();
    if (trailing && !trailing.startsWith("#")) return null;
    return trimmed.slice(1, end);
  }
  return null;
}

/** Extracts top-level `model_provider` and `model_catalog_json` from a Codex
 *  profile TOML file (`<CODEX_HOME>/<profile>.config.toml`). Only scans top-level
 *  keys before the first `[table]` header. */
function parseCodexProfileHeader(content: string): {
  modelProvider: string | null;
  modelCatalogJson: string | null;
} {
  let modelProvider: string | null = null;
  let modelCatalogJson: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) break;
    const match = /^(model_provider|model_catalog_json)\s*=\s*(.+)$/.exec(line);
    if (!match) continue;
    const value = parseTomlStringValue(match[2]!);
    if (!value) continue;
    if (match[1] === "model_provider") modelProvider = value.trim();
    else if (match[1] === "model_catalog_json") modelCatalogJson = value.trim();
  }
  return { modelProvider, modelCatalogJson };
}

function hasCodexConfigOverride(args: readonly string[], key: string): boolean {
  const prefixRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if ((arg === "-c" || arg === "--config") && i + 1 < args.length) {
      if (prefixRe.test(args[i + 1]!)) return true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=") && prefixRe.test(arg.slice("--config=".length))) {
      return true;
    }
    if (arg.startsWith("-c") && arg.length > 2 && prefixRe.test(arg.slice(2))) {
      return true;
    }
  }
  return false;
}

/** Resolves a custom Codex provider's `model_catalog_json` from Codex's per-profile
 *  config files (`<CODEX_HOME>/<provider>.config.toml`, falling back to any unique
 *  `<CODEX_HOME>/*.config.toml` declaring the same `model_provider`).
 *
 *  `codex app-server` does not support `--profile`, so passing only `model_catalog_json`
 *  via `-c` lets each provider see its custom catalog without inheriting unrelated
 *  profile settings (such as `sandbox_mode`, `memories`, or `mcp_servers`). */
export function resolveCodexProfileModelCatalog(
  modelProvider: string,
  opts: CodexArgResolveOptions = {}
): string | null {
  const mp = modelProvider.trim();
  if (!mp || mp === ACP_CODEX_DEFAULT_MODEL_PROVIDER) return null;
  if (mp.includes("/") || mp.includes("\\") || mp.includes("..")) return null;

  const homeDir = opts.homeDir || os.homedir();
  const envCodexHome = opts.env?.CODEX_HOME?.trim();
  const codexHome = envCodexHome
    ? path.resolve(expandTildePath(envCodexHome, homeDir))
    : path.join(homeDir, ".codex");

  const readCatalogFromProfile = (filePath: string, requireProviderMatch: boolean): string | null => {
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
    const { modelProvider: declaredProvider, modelCatalogJson } = parseCodexProfileHeader(content);
    if (!modelCatalogJson) return null;
    if (declaredProvider) {
      if (declaredProvider !== mp) return null;
    } else if (requireProviderMatch) {
      return null;
    }
    const expanded = expandTildePath(modelCatalogJson, homeDir);
    const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(codexHome, expanded);
    try {
      if (!fs.statSync(resolved).isFile()) return null;
    } catch {
      return null;
    }
    return resolved;
  };

  const exactFile = `${mp}.config.toml`;
  const direct = readCatalogFromProfile(path.join(codexHome, exactFile), false);
  if (direct) return direct;

  let entries: string[];
  try {
    entries = fs.readdirSync(codexHome).sort();
  } catch {
    return null;
  }
  const matches = new Set<string>();
  for (const name of entries) {
    if (!name.endsWith(".config.toml") || name === exactFile) continue;
    const found = readCatalogFromProfile(path.join(codexHome, name), true);
    if (found) matches.add(found);
    if (matches.size > 1) return null;
  }
  return matches.size === 1 ? Array.from(matches)[0]! : null;
}

/** Builds the launch argument list for `codex app-server`.
 *  - `"probe"` / `"quota"` uses the user's configured args (defaulting to
 *    `["app-server", "--listen", "stdio://"]`), automatically injecting
 *    `-c model_catalog_json=...` when a custom provider's profile TOML defines one
 *    and the user has not explicitly overridden `model_catalog_json`.
 *  - `"session"` additionally appends Mandate's built-in tool lockdown flags.
 *    Inherited `mcp_servers` from `~/.codex/config.toml` and repo layers are
 *    explicitly disabled per-key via `config/read` + `thread/start.config`. */
export function prepareCodexAppServerArgs(
  config: AcpProviderConfig,
  mode: "probe" | "session",
  opts: CodexArgResolveOptions = {}
): string[] {
  const base = config.args.length > 0 ? [...config.args] : ["app-server", "--listen", "stdio://"];
  if (!hasCodexConfigOverride(base, "model_catalog_json")) {
    const catalogPath = resolveCodexProfileModelCatalog(effectiveCodexModelProvider(config), opts);
    if (catalogPath) {
      base.push("-c", `model_catalog_json=${JSON.stringify(catalogPath)}`);
    }
  }
  if (mode === "probe") {
    return base;
  }
  for (const flag of CODEX_DISABLED_FLAGS) {
    base.push("--disable", flag);
  }
  base.push("-c", 'web_search="disabled"');
  base.push("-c", "tools.update_plan.enabled=false");
  return base;
}

export function effectiveCodexModelProvider(config: Pick<AcpProviderConfig, "modelProvider">): string {
  const mp = config.modelProvider?.trim();
  return mp || ACP_CODEX_DEFAULT_MODEL_PROVIDER;
}

/** Minimal JSON-RPC 2.0 NDJSON transport over a spawned `codex app-server` child process. */
export class CodexJsonRpcConnection {
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (err: Error) => void }
  >();
  private notificationListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
  private serverRequestHandler:
    | ((id: string | number, method: string, params: Record<string, unknown>) => Promise<void> | void)
    | null = null;
  private isClosed = false;
  private resolveClosed!: () => void;
  readonly closed: Promise<void>;
  readonly stderrTail: string[];

  constructor(
    private readonly proc: ChildProcess,
    stderrTail?: string[]
  ) {
    this.stderrTail = stderrTail ?? [];
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
    const stdout = proc.stdout;
    if (!stdout || !proc.stdin) {
      throw new Error("Codex app-server subprocess must be spawned with piped stdin and stdout");
    }
    let buf = "";
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        this.handleLine(line);
      }
    });
    stdout.on("end", () => {
      if (buf.trim()) this.handleLine(buf);
      this.markClosed("Codex app-server stdout closed");
    });
    stdout.on("error", (err) => {
      this.markClosed(`Codex app-server stdout error: ${errorText(err)}`);
    });
    proc.stdin.on("error", () => {});
    proc.once("exit", (code, signal) => {
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
      this.markClosed(`Codex app-server exited (${detail})`);
    });
    proc.once("error", (err) => {
      this.markClosed(`Codex app-server process error: ${errorText(err)}`);
    });
  }

  private handleLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    const hasId = typeof msg.id === "number" || typeof msg.id === "string";
    const method = typeof msg.method === "string" ? msg.method : null;

    if (hasId && !method) {
      const id = typeof msg.id === "number" ? msg.id : Number(msg.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        const err = new Error(
          typeof errObj.message === "string" && errObj.message.trim()
            ? errObj.message.trim()
            : "Codex app-server RPC error"
        ) as Error & { code?: unknown; data?: unknown };
        if (errObj.code !== undefined) err.code = errObj.code;
        if (errObj.data !== undefined) err.data = errObj.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    const params =
      msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
        ? (msg.params as Record<string, unknown>)
        : {};

    if (hasId && method) {
      const handler = this.serverRequestHandler;
      if (handler) {
        Promise.resolve(handler(msg.id as string | number, method, params)).catch((err) => {
          logError("codex app-server request handler failed", err);
          this.respondError(msg.id as string | number, -32603, errorText(err));
        });
      } else {
        this.respondError(msg.id as string | number, -32601, `Unhandled server request: ${method}`);
      }
      return;
    }

    if (method) {
      for (const listener of this.notificationListeners) {
        try {
          listener(method, params);
        } catch (err) {
          logError("codex app-server notification listener failed", err);
        }
      }
    }
  }

  private markClosed(reason: string): void {
    if (this.isClosed) return;
    this.isClosed = true;
    const tail = this.stderrTail.length > 0 ? ` (${this.stderrTail.slice(-3).join(" | ")})` : "";
    const err = new Error(`${reason}${tail}`);
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
    this.resolveClosed();
  }

  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  setServerRequestHandler(
    handler: (id: string | number, method: string, params: Record<string, unknown>) => Promise<void> | void
  ): void {
    this.serverRequestHandler = handler;
  }

  request<T = Record<string, unknown>>(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new WakeCanceledError());
    }
    if (this.isClosed || !this.proc.stdin || this.proc.stdin.destroyed) {
      return Promise.reject(new Error(`Codex app-server connection is closed (${method})`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
        fn();
      };
      const onAbort = () => done(() => reject(new WakeCanceledError()));
      const timer = setTimeout(
        () => done(() => reject(new Error(`Codex app-server ${method} timed out after ${timeoutMs}ms`))),
        timeoutMs
      );
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => done(() => resolve(value as T)),
        reject: (err) => done(() => reject(err))
      });
      try {
        this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        done(() => reject(err instanceof Error ? err : new Error(errorText(err))));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.isClosed || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      const payload =
        params !== undefined
          ? { jsonrpc: "2.0", method, params }
          : { jsonrpc: "2.0", method };
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // ignore writes to a closing pipe
    }
  }

  respond(id: string | number, result: unknown): void {
    if (this.isClosed || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
    } catch {
      // ignore writes to a closing pipe
    }
  }

  respondError(id: string | number, code: number, message: string): void {
    if (this.isClosed || !this.proc.stdin || this.proc.stdin.destroyed) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
    } catch {
      // ignore writes to a closing pipe
    }
  }

  close(): void {
    this.markClosed("Codex app-server connection closed");
    try {
      this.proc.stdin?.end();
    } catch {
      // ignore
    }
  }
}

export async function initializeCodexAppServer(
  rpc: CodexJsonRpcConnection,
  timeoutMs = INIT_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const result = await rpc.request<Record<string, unknown>>(
    "initialize",
    {
      clientInfo: { name: "mandate", version: "0.1.0" },
      capabilities: { experimentalApi: true }
    },
    timeoutMs,
    signal
  );
  rpc.notify("initialized");
  return result ?? {};
}

function drainProcessStderr(proc: ChildProcess, tail: string[]): void {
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

export interface CodexProbeResult {
  models: ProviderModelCatalogItem[];
  supportsImage: boolean;
  agentName: string;
  codexProviders?: CodexModelProviderOptionDto[];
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
    await initializeCodexAppServer(rpc, timeoutMs);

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
    await initializeCodexAppServer(rpc, timeoutMs);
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

export function normalizeCodexTurnError(rawError: unknown): Error {
  const obj = rawError && typeof rawError === "object" ? (rawError as Record<string, unknown>) : null;
  const message =
    typeof obj?.message === "string" && obj.message.trim()
      ? obj.message.trim()
      : "Codex turn failed";
  const info = obj?.codexErrorInfo;
  const err = new Error(message) as Error & { status?: number; code?: string };

  if (typeof info === "string") {
    err.code = info;
    if (info === "rateLimitExceeded" || info === "usageLimitExceeded") err.status = 429;
    else if (info === "unauthorized") err.status = 401;
    else if (info === "serverOverloaded" || info === "policyCapacityUnavailable") err.status = 503;
    else if (info === "badRequest") err.status = 400;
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

    runtime.rpc.respondError(id, -32601, `Unsupported Codex server request: ${method}`);
  });

  runtime.rpc.onNotification((method, params) => {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    if (!threadId) return;
    const session = runtime.sessions.get(threadId);
    if (!session) return;

    if (method === "turn/started") {
      const turn = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      const turnId = typeof turn?.id === "string" ? turn.id : null;
      if (turnId && session.activeTurn && !session.activeTurn.turnId) {
        session.activeTurn.turnId = turnId;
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
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const tokenUsage =
        params.tokenUsage && typeof params.tokenUsage === "object"
          ? (params.tokenUsage as Record<string, unknown>)
          : null;
      if (!tokenUsage) return;
      const total = parseTokenBreakdown(tokenUsage.total);
      if (total) session.threadTotals = total;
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

    if (method === "turn/completed") {
      const active = session.activeTurn;
      if (!active) return;
      const turn = params.turn && typeof params.turn === "object" ? (params.turn as Record<string, unknown>) : null;
      const completedId = typeof turn?.id === "string" ? turn.id : null;
      if (active.turnId && completedId && active.turnId !== completedId) return;
      session.activeTurn = null;

      const status = typeof turn?.status === "string" ? turn.status : "completed";
      const usage = diffCodexTokenUsage(session.threadTotals, active.startTotals);
      if (status === "failed") {
        active.reject(attachAcpUsage(normalizeCodexTurnError(turn?.error), usage));
      } else if (status === "interrupted") {
        active.resolve({ stopReason: "cancelled", ...(usage ? { usage } : {}) });
      } else {
        active.resolve({ stopReason: "end_turn", ...(usage ? { usage } : {}) });
      }
    }
  });

  void runtime.rpc.closed.then(() => {
    for (const session of runtime.sessions.values()) {
      if (session.activeTurn) {
        const active = session.activeTurn;
        session.activeTurn = null;
        const usage = diffCodexTokenUsage(session.threadTotals, active.startTotals);
        active.reject(attachAcpUsage(new Error("Codex app-server closed during turn"), usage));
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
): Promise<{ inheritedMcpServers: string[]; configuredEffort: string | null }> {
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
    return { inheritedMcpServers, configuredEffort };
  } catch (err) {
    if (err instanceof WakeCanceledError || signal?.aborted) throw err;
    const code = (err as { code?: unknown })?.code;
    if (code === -32601) {
      return { inheritedMcpServers: [], configuredEffort: null };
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

export async function createCodexSession(
  runtime: CodexAppServerRuntime,
  config: AcpProviderConfig,
  input: {
    cwd: string;
    model?: string;
    systemPrompt?: string;
    dynamicTools?: SessionToolDefinition[];
    invokeTool?: CodexToolInvoker;
  },
  signal?: AbortSignal
): Promise<CodexSessionRuntime> {
  const modelProvider = effectiveCodexModelProvider(config);
  const { inheritedMcpServers, configuredEffort } = await readInheritedCodexConfig(
    runtime.rpc,
    input.cwd,
    signal
  );
  const disabledMcpServers =
    inheritedMcpServers.length > 0
      ? Object.fromEntries(inheritedMcpServers.map((name) => [name, { enabled: false }]))
      : null;
  const dynamicToolNames = new Map<string, string>();
  const dynamicTools = (input.dynamicTools ?? []).map((t) => {
    const exposedName = `${CODEX_DYNAMIC_TOOL_PREFIX}${t.name}`;
    dynamicToolNames.set(exposedName, t.name);
    return {
      type: "function",
      name: exposedName,
      description: t.description,
      inputSchema: t.inputSchema
    };
  });
  const initialModel = input.model?.trim() || undefined;
  const res = await runtime.rpc.request<{
    thread?: { id?: unknown };
    model?: unknown;
    reasoningEffort?: unknown;
  }>(
    "thread/start",
    {
      ephemeral: true,
      modelProvider,
      ...(initialModel ? { model: initialModel } : {}),
      cwd: input.cwd,
      approvalPolicy: "untrusted",
      sandbox: "read-only",
      ...(disabledMcpServers ? { config: { mcp_servers: disabledMcpServers } } : {}),
      ...(input.systemPrompt ? { baseInstructions: input.systemPrompt } : {}),
      ...(dynamicTools.length > 0 ? { dynamicTools } : {})
    },
    SESSION_OP_TIMEOUT_MS,
    signal
  );
  const threadId = typeof res?.thread?.id === "string" ? res.thread.id.trim() : "";
  if (!threadId) {
    throw new Error("Codex app-server thread/start returned no thread id");
  }
  const threadDefaultEffort =
    typeof res?.reasoningEffort === "string" && res.reasoningEffort.trim()
      ? res.reasoningEffort.trim()
      : null;
  const resolvedInitialModel =
    typeof res?.model === "string" && res.model.trim() ? res.model.trim() : (initialModel ?? null);
  const session: CodexSessionRuntime = {
    threadId,
    modelProvider,
    initialModel: resolvedInitialModel,
    desiredModel: resolvedInitialModel,
    desiredEffort: "provider-default",
    desiredServiceTier: "",
    configuredEffort,
    threadDefaultEffort,
    hasStickyEffort: false,
    lastTurnModel: null,
    threadTotals: { ...ZERO_TOTALS },
    dynamicToolNames,
    invokeTool: input.invokeTool ?? null,
    activeTurn: null
  };
  runtime.sessions.set(threadId, session);
  return session;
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
  blocks: readonly acp.ContentBlock[]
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
    cancelRequested: false,
    interruptSent: false,
    startTotals: { ...session.threadTotals },
    streamedMessageItemIds: new Set(),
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
    }
    void sendInterruptIfPending(runtime, sessionId, active);
  } catch (err) {
    if (session.activeTurn === active) {
      session.activeTurn = null;
    }
    throw err;
  }

  return turnPromise;
}

export async function cancelCodexTurn(
  runtime: CodexAppServerRuntime,
  sessionId: string
): Promise<void> {
  const session = runtime.sessions.get(sessionId);
  const active = session?.activeTurn;
  if (!active) return;
  active.cancelRequested = true;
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
  const session = runtime.sessions.get(sessionId);
  if (!session) return;
  runtime.sessions.delete(sessionId);
  if (session.activeTurn) {
    const active = session.activeTurn;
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
