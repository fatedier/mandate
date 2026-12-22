import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ACP_CODEX_DEFAULT_CLIENT_NAME,
  ACP_CODEX_DEFAULT_MODEL_PROVIDER,
  isValidCodexClientName,
  type AcpProviderConfig
} from "../../../shared/settings.js";
import { errorText } from "../../../shared/error-text.js";
import { logError } from "../../platform/logger.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import { ACP_INIT_TIMEOUT_MS as INIT_TIMEOUT_MS } from "./acp-process-utils.js";

/** Built-in Codex CLI flags passed via `--disable` for Mandate sessions so
 *  core shell, file, browser, memory, goal, and subagent tools stay disabled
 *  at process startup. Keep only flags recognized across supported Codex CLI
 *  releases (`--disable` rejects unknown flags at startup); newer 0.179+ and
 *  retired feature flags are additionally disabled via `thread/start.config.features`. */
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
  "apps",
  "goals"
] as const;

/** Feature flags disabled per-thread via `thread/start|resume|fork` `config.features`
 *  (which safely ignores flags unknown to older or newer Codex versions). Includes
 *  all `CODEX_DISABLED_FLAGS` plus Codex 0.179+ built-in host/plugin/hook/guardian
 *  features so every operation routes solely through Mandate's dynamic tools. */
export const CODEX_THREAD_DISABLED_FEATURES = [
  ...CODEX_DISABLED_FLAGS,
  "skill_search",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "in_app_chat",
  "in_app_dictation",
  "in_app_local_automation",
  "in_app_voice",
  "multi_agent_v2",
  "external_agent_memory_import",
  "hooks",
  "plugins",
  "tool_suggest",
  "skill_mcp_dependency_install",
  "code_mode_host",
  "guardian_approval",
  "tool_call_mcp_elicitation"
] as const;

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

export function hasCodexConfigOverride(args: readonly string[], key: string): boolean {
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

export function effectiveCodexClientName(config: Pick<AcpProviderConfig, "clientName">): string {
  const name = config.clientName?.trim();
  return name && isValidCodexClientName(name) ? name : ACP_CODEX_DEFAULT_CLIENT_NAME;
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
    signal?: AbortSignal,
    onResolve?: (value: T) => void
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
        resolve: (value) => done(() => {
          onResolve?.(value as T);
          resolve(value as T);
        }),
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
  signal?: AbortSignal,
  clientName?: string
): Promise<Record<string, unknown>> {
  const trimmedClientName = clientName?.trim();
  const resolvedName = trimmedClientName && isValidCodexClientName(trimmedClientName)
    ? trimmedClientName
    : ACP_CODEX_DEFAULT_CLIENT_NAME;
  const result = await rpc.request<Record<string, unknown>>(
    "initialize",
    {
      clientInfo: { name: resolvedName, version: "0.1.0" },
      capabilities: { experimentalApi: true }
    },
    timeoutMs,
    signal
  );
  rpc.notify("initialized");
  return result ?? {};
}
