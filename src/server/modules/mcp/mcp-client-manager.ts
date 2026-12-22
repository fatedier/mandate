import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createProxyFetch } from "../../platform/http/proxy-fetch.js";
import { resolveBunProxyOption } from "../../platform/http/proxy-bridge.js";
import { redactSecrets } from "../../platform/text/text.js";
import { errorText } from "../../../shared/error-text.js";
import {
  MCP_SECRET_REF_RE,
  isPureSecretRefValue,
  isSensitiveMcpKey,
  type McpCachedToolDto,
  type McpConnectionStatus
} from "../../../shared/mcp.js";
import type { SecretStore } from "../secrets/secret-store.js";
import { McpOAuthRequiredError, type McpOAuthManager } from "./mcp-oauth.js";
import type { StoredMcpServer } from "./mcp-store.js";

const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;
const REAPER_INTERVAL_MS = 60_000;
const STDERR_TAIL_MAX_CHARS = 2_000;
const TOOL_DESC_MAX_CHARS = 500;
const MAX_TOOL_PAGES = 50;

interface ActiveConnection {
  client: Client;
  transport: Transport;
  fingerprint: string;
  lastUsedAt: number;
  inFlight: number;
  secretValues: string[];
  stderrTail: string;
  closed: boolean;
  explicitlyInvalidated: boolean;
  pid: number | null;
  closePromise: Promise<void> | null;
}

export interface StdioTransportParams {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}

export interface McpClientManagerDeps {
  secretStore?: Pick<SecretStore, "readValue">;
  oauthManager?: Pick<McpOAuthManager, "createAuthorizedFetch" | "collectSecretValues">;
  idleTimeoutMs?: number;
  /** Optional custom fetch base (tests). */
  fetch?: typeof fetch;
  /** Optional custom stdio transport factory (in-process tests). */
  createStdioTransport?: (params: StdioTransportParams) => Transport;
}

function escapeRe(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactValues(text: string, secretValues: readonly string[]): string {
  let out = redactSecrets(text);
  for (const val of secretValues) {
    if (val.length >= 4) {
      out = out.replace(new RegExp(escapeRe(val), "g"), "[REDACTED]");
    }
  }
  return out;
}

function redactUnknown(value: unknown, secretValues: readonly string[]): unknown {
  if (typeof value === "string") return redactValues(value, secretValues);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, secretValues));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactUnknown(v, secretValues);
    }
    return out;
  }
  return value;
}

function redactContentItem(value: unknown, secretValues: readonly string[], skipBinaryKeys = false): unknown {
  if (typeof value === "string") return redactValues(value, secretValues);
  if (Array.isArray(value)) return value.map((item) => redactContentItem(item, secretValues, false));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const isBinaryBlock = record.type === "image" || record.type === "audio";
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      // Preserve binary base64 payloads on image/audio/resource blobs while
      // redacting every textual/URI/metadata field (including resource_link).
      if ((isBinaryBlock && k === "data") || (skipBinaryKeys && k === "blob")) {
        out[k] = v;
      } else {
        out[k] = redactContentItem(v, secretValues, k === "resource");
      }
    }
    return out;
  }
  return value;
}

function redactCallToolResult(result: CallToolResult, secretValues: readonly string[]): CallToolResult {
  const content = (result.content ?? []).map((item) =>
    redactContentItem(item, secretValues)
  ) as CallToolResult["content"];

  return {
    ...result,
    content,
    ...(result.structuredContent !== undefined
      ? { structuredContent: redactUnknown(result.structuredContent, secretValues) as Record<string, unknown> }
      : {})
  };
}

const AUTH_SCHEME_TOKEN_RE = /^(?:Bearer|Basic|Token|ApiKey|Api-Key)\s+(\S+)$/i;

function recordSecretForRedaction(secretValues: string[], raw: string): void {
  const trimmed = raw.trim();
  if (!trimmed) return;
  if (!secretValues.includes(trimmed)) secretValues.push(trimmed);
  const schemeMatch = AUTH_SCHEME_TOKEN_RE.exec(trimmed);
  if (schemeMatch?.[1] && !secretValues.includes(schemeMatch[1])) {
    secretValues.push(schemeMatch[1]);
  }
}

function resolveKeyValueMap(
  map: Record<string, string> | undefined,
  secretStore: Pick<SecretStore, "readValue"> | undefined
): { resolved: Record<string, string>; secretValues: string[] } {
  const resolved: Record<string, string> = {};
  const secretValues: string[] = [];
  if (!map) return { resolved, secretValues };

  for (const [key, rawValue] of Object.entries(map)) {
    const pureSecretRef = isPureSecretRefValue(rawValue);
    const nextValue = rawValue.replace(MCP_SECRET_REF_RE, (_full, secretName: string) => {
      const secretVal = secretStore?.readValue(secretName);
      if (secretVal === null || secretVal === undefined) {
        throw new Error(`Referenced secret "${secretName}" was not found in Mandate Secrets.`);
      }
      recordSecretForRedaction(secretValues, secretVal);
      return secretVal;
    });
    // Record full resolved value (and any inline non-ref literal segments) whenever
    // a sensitive key carries inline text, including mixed values such as
    // `sessionid=inline; csrf={{secret:csrf}}`.
    if (isSensitiveMcpKey(key) && !pureSecretRef) {
      recordSecretForRedaction(secretValues, nextValue);
      for (const literal of rawValue.replace(MCP_SECRET_REF_RE, "\0").split("\0")) {
        const trimmed = literal.trim();
        if (trimmed.length >= 4) {
          recordSecretForRedaction(secretValues, trimmed);
        }
        for (const piece of trimmed.split(/[;\s,]+/)) {
          if (piece.length >= 6) {
            secretValues.push(piece);
          }
          const eq = piece.indexOf("=");
          if (eq > 0) {
            const rhs = piece.slice(eq + 1).trim();
            if (rhs.length >= 4) secretValues.push(rhs);
          }
        }
      }
    }
    resolved[key] = nextValue;
  }

  return { resolved, secretValues };
}

function connectionFingerprint(server: StoredMcpServer): string {
  return JSON.stringify({
    transport: server.transport,
    command: server.config.command ?? "",
    args: server.config.args ?? [],
    cwd: server.config.cwd ?? "",
    env: server.config.env ?? {},
    url: server.config.url ?? "",
    headers: server.config.headers ?? {},
    proxy: server.config.proxy ?? "",
    auth: server.config.auth ?? { type: "none" }
  });
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || /aborted|canceled|cancelled/i.test(err.message))
  );
}

/** True when a failure is request-local (caller cancellation, per-request
 *  timeout, or a normal JSON-RPC error on a healthy transport) rather than a
 *  broken transport that must be torn down for all pooled callers. */
function isRequestLocalFailure(err: unknown, outerSignal: AbortSignal | undefined, conn: ActiveConnection): boolean {
  if (conn.closed) return false;
  if (outerSignal?.aborted || isAbortError(err)) return true;
  if (/timed out/i.test(errorText(err))) return true;
  if (err instanceof McpError) {
    return err.code !== ErrorCode.ConnectionClosed;
  }
  return false;
}

function withTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  outerSignal?: AbortSignal,
  onLateResolve?: (value: T) => void
): Promise<T> {
  if (outerSignal?.aborted) {
    return Promise.reject(new DOMException("Aborted", "AbortError"));
  }
  const controller = new AbortController();
  let timedOut = false;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      outerSignal?.removeEventListener("abort", onOuterAbort);
    };
    const finishResolve = (value: T) => {
      if (settled) {
        onLateResolve?.(value);
        return;
      }
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`MCP request timed out after ${Math.round(timeoutMs / 1000)}s`);
      controller.abort(err);
      finishReject(err);
    }, timeoutMs);

    const onOuterAbort = () => {
      controller.abort(outerSignal?.reason);
      finishReject(new DOMException("Aborted", "AbortError"));
    };
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

    run(controller.signal).then(
      finishResolve,
      (err) => {
        if (timedOut) {
          finishReject(new Error(`MCP request timed out after ${Math.round(timeoutMs / 1000)}s`));
        } else {
          finishReject(err);
        }
      }
    );
  });
}

interface PendingConnect {
  promise: Promise<ActiveConnection>;
  controller: AbortController;
  waiters: number;
  active: ActiveConnection | null;
}

/**
 * Lazy, pooled MCP client manager for user-configured `stdio` and Streamable HTTP
 * servers. Spawns nothing at startup, reuses active connections, reaps idle ones,
 * resolves `{{secret:name}}` references at connect time, and strips all secret
 * values from errors and tool outputs.
 */
export class McpClientManager {
  private readonly connections = new Map<string, ActiveConnection>();
  private readonly connecting = new Map<string, PendingConnect>();
  private readonly invalidationEpochs = new Map<string, number>();
  private readonly idleTimeoutMs: number;
  private readonly reaper: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(private readonly deps: McpClientManagerDeps = {}) {
    this.idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.reaper = setInterval(() => {
      void this.reapIdle();
    }, REAPER_INTERVAL_MS);
    this.reaper.unref?.();
  }

  statusOf(server: StoredMcpServer): McpConnectionStatus {
    const active = this.connections.get(server.id);
    if (active && !active.closed) return "connected";
    if (server.lastError) return "error";
    return "idle";
  }

  private secretValuesFor(server: StoredMcpServer, conn?: ActiveConnection | null): string[] {
    const out = new Set<string>(conn?.secretValues ?? []);
    for (const val of this.deps.oauthManager?.collectSecretValues(server) ?? []) {
      if (val) out.add(val);
    }
    return [...out];
  }

  async listTools(server: StoredMcpServer, opts: { signal?: AbortSignal; forceFresh?: boolean } = {}): Promise<McpCachedToolDto[]> {
    const startEpoch = this.invalidationEpochs.get(server.id) ?? 0;
    // Only reset an idle connection on forceFresh so a Settings Test / refresh
    // does not abort concurrent tool calls running on the shared pooled client.
    if (opts.forceFresh && !this.connecting.has(server.id)) {
      const active = this.connections.get(server.id);
      if (active && active.inFlight === 0) {
        await this.evictFailedConnection(server.id, active);
      }
    }
    if ((this.invalidationEpochs.get(server.id) ?? 0) !== startEpoch) {
      throw new Error(`MCP server "${server.name}" was modified or removed.`);
    }
    return this.withConnection(server, opts.signal, true, startEpoch, async (conn, signal) => {
      const allTools: McpCachedToolDto[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const response = await conn.client.listTools(
          cursor ? { cursor } : undefined,
          { signal, timeout: server.config.timeoutMs }
        );
        const secrets = this.secretValuesFor(server, conn);
        for (const tool of response.tools ?? []) {
          const safeDesc = redactValues((tool.description ?? "").trim(), secrets).slice(0, TOOL_DESC_MAX_CHARS);
          const safeSchema = tool.inputSchema
            ? (redactUnknown(tool.inputSchema, secrets) as Record<string, unknown>)
            : undefined;
          allTools.push({
            name: tool.name,
            description: safeDesc,
            ...(safeSchema ? { inputSchema: safeSchema } : {})
          });
        }
        const next = response.nextCursor;
        if (!next || seenCursors.has(next)) break;
        seenCursors.add(next);
        cursor = next;
      }
      return allTools;
    });
  }

  async callTool(
    server: StoredMcpServer,
    toolName: string,
    args: Record<string, unknown>,
    opts: { signal?: AbortSignal } = {}
  ): Promise<CallToolResult> {
    const startEpoch = this.invalidationEpochs.get(server.id) ?? 0;
    // Never auto-replay `tools/call`: a tool may have already performed a
    // non-idempotent side effect before failing or dropping the response.
    return this.withConnection(server, opts.signal, false, startEpoch, async (conn, signal) => {
      const res = await conn.client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { signal, timeout: server.config.timeoutMs }
      );
      return redactCallToolResult(res as CallToolResult, this.secretValuesFor(server, conn));
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    clearInterval(this.reaper);
    const ids = new Set([...this.connections.keys(), ...this.connecting.keys()]);
    await Promise.allSettled([...ids].map((id) => this.invalidate(id, { forceKillAfterMs: 300 })));
  }

  async invalidate(serverId: string, opts: { forceKillAfterMs?: number } = {}): Promise<void> {
    this.invalidationEpochs.set(serverId, (this.invalidationEpochs.get(serverId) ?? 0) + 1);
    const inflight = this.connecting.get(serverId);
    this.connecting.delete(serverId);
    const active = this.connections.get(serverId);
    this.connections.delete(serverId);

    const tasks: Array<Promise<void>> = [];
    if (inflight) {
      const pendingActive = inflight.active;
      if (pendingActive) {
        // Start bounded cleanup BEFORE aborting so the child PID is captured
        // and forceKillAfterMs governs the single shared close operation.
        pendingActive.explicitlyInvalidated = true;
        pendingActive.closed = true;
        tasks.push(this.safeClose(pendingActive, opts));
      }
      inflight.controller.abort(new DOMException("Aborted", "AbortError"));
      tasks.push(
        inflight.promise.then(
          (conn) => {
            conn.explicitlyInvalidated = true;
            conn.closed = true;
            return conn === pendingActive ? undefined : this.safeClose(conn, opts);
          },
          () => {
            const lateActive = inflight.active;
            if (lateActive && lateActive !== pendingActive) {
              lateActive.explicitlyInvalidated = true;
              lateActive.closed = true;
              return this.safeClose(lateActive, opts);
            }
          }
        )
      );
    }
    if (active) {
      active.explicitlyInvalidated = true;
      active.closed = true;
      tasks.push(this.safeClose(active, opts));
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  private async withConnection<T>(
    server: StoredMcpServer,
    outerSignal: AbortSignal | undefined,
    retryOnCachedDisconnect: boolean,
    expectedEpoch: number,
    fn: (conn: ActiveConnection, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    if (this.disposed) throw new Error("MCP client manager is disposed.");
    let lastSecretValues: string[] = [];
    const maxAttempts = retryOnCachedDisconnect ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let conn: ActiveConnection | null = null;
      let reusedCached = false;
      try {
        if ((this.invalidationEpochs.get(server.id) ?? 0) !== expectedEpoch) {
          throw new Error(`MCP server "${server.name}" was modified or removed.`);
        }
        const acquired = await withTimeout(
          (signal) => this.getOrConnect(server, signal, expectedEpoch),
          server.config.timeoutMs,
          outerSignal,
          ({ conn: lateConn }) => {
            lateConn.inFlight = Math.max(0, lateConn.inFlight - 1);
          }
        );
        conn = acquired.conn;
        reusedCached = acquired.reusedCached;
        lastSecretValues = conn.secretValues;
        conn.lastUsedAt = Date.now();
        // Note: `conn.inFlight` was already incremented synchronously inside `getOrConnect`
        // so concurrent `forceFresh` / idle-reaper checks cannot tear it down before we run.
        let result: T;
        try {
          result = await withTimeout(
            (signal) => fn(conn!, signal),
            server.config.timeoutMs,
            outerSignal
          );
        } finally {
          conn.inFlight = Math.max(0, conn.inFlight - 1);
        }
        conn.lastUsedAt = Date.now();
        return result;
      } catch (err) {
        const effectiveSecrets = this.secretValuesFor(server, conn);
        const allSecrets = effectiveSecrets.length > 0 ? effectiveSecrets : lastSecretValues;
        const safeStderr = conn?.stderrTail
          ? redactValues(conn.stderrTail, allSecrets).trim().slice(-400)
          : "";
        const stderrNote = safeStderr ? ` (stderr: ${safeStderr})` : "";
        const wasExplicitlyInvalidated = conn?.explicitlyInvalidated === true;
        const requestLocal = conn !== null && isRequestLocalFailure(err, outerSignal, conn);
        if (conn && !requestLocal) {
          await this.evictFailedConnection(server.id, conn);
        }
        const canRetry =
          retryOnCachedDisconnect &&
          attempt === 0 &&
          reusedCached &&
          !wasExplicitlyInvalidated &&
          !requestLocal &&
          !(err instanceof McpOAuthRequiredError) &&
          !isAbortError(err) &&
          !outerSignal?.aborted &&
          !this.disposed &&
          !/timed out/i.test(errorText(err));
        if (canRetry) {
          continue;
        }
        const rawErr = `${errorText(err)}${stderrNote}`;
        const oauthHint =
          server.transport === "http" &&
          server.config.auth?.type !== "oauth" &&
          /\b401\b|Unauthorized/i.test(rawErr)
            ? " (If this server requires OAuth 2.1, edit it and switch Authentication to OAuth 2.1.)"
            : "";
        const cleaned = redactValues(`${rawErr}${oauthHint}`, allSecrets);
        throw new Error(cleaned);
      }
    }
    throw new Error("MCP request failed after retry.");
  }

  private async getOrConnect(
    server: StoredMcpServer,
    signal: AbortSignal,
    expectedEpoch: number
  ): Promise<{ conn: ActiveConnection; reusedCached: boolean }> {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    if ((this.invalidationEpochs.get(server.id) ?? 0) !== expectedEpoch) {
      throw new Error(`MCP server "${server.name}" was modified or removed.`);
    }
    const fp = connectionFingerprint(server);
    const existing = this.connections.get(server.id);
    if (existing && !existing.closed && existing.fingerprint === fp) {
      existing.inFlight += 1;
      return { conn: existing, reusedCached: true };
    }
    if (existing) {
      await this.evictFailedConnection(server.id, existing);
      if ((this.invalidationEpochs.get(server.id) ?? 0) !== expectedEpoch) {
        throw new Error(`MCP server "${server.name}" was modified or removed.`);
      }
    }

    let pending = this.connecting.get(server.id);
    if (!pending) {
      const controller = new AbortController();
      const entry: PendingConnect = {
        promise: null as unknown as Promise<ActiveConnection>,
        controller,
        waiters: 0,
        active: null
      };
      const promise = this.connectFresh(server, fp, controller.signal, (created) => {
        entry.active = created;
      });
      entry.promise = promise;
      pending = entry;
      this.connecting.set(server.id, pending);
      void promise.then(
        (conn) => {
          if (this.connecting.get(server.id) === pending) {
            this.connecting.delete(server.id);
          }
          if (
            this.disposed ||
            controller.signal.aborted ||
            (this.invalidationEpochs.get(server.id) ?? 0) !== expectedEpoch
          ) {
            conn.closed = true;
            void this.safeClose(conn);
          } else {
            this.connections.set(server.id, conn);
          }
        },
        () => {
          if (this.connecting.get(server.id) === pending) {
            this.connecting.delete(server.id);
          }
        }
      );
    }

    const tracked = pending;
    tracked.waiters += 1;
    const onAbort = () => {
      tracked.waiters = Math.max(0, tracked.waiters - 1);
      // Cancel the underlying handshake once no caller is still waiting on it.
      if (tracked.waiters === 0) {
        if (this.connecting.get(server.id) === tracked) {
          this.connecting.delete(server.id);
        }
        tracked.controller.abort(signal.reason ?? new DOMException("Aborted", "AbortError"));
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const conn = await tracked.promise;
      if (signal.aborted || this.disposed) {
        throw new DOMException("Aborted", "AbortError");
      }
      conn.inFlight += 1;
      return { conn, reusedCached: false };
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!signal.aborted) {
        tracked.waiters = Math.max(0, tracked.waiters - 1);
      }
    }
  }

  private async connectFresh(
    server: StoredMcpServer,
    fingerprint: string,
    signal: AbortSignal,
    onTransportCreated?: (active: ActiveConnection) => void
  ): Promise<ActiveConnection> {
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    const client = new Client({ name: "mandate", version: "0.1.0" }, { capabilities: {} });
    let transport: Transport;
    let secretValues: string[] = [];
    const active: ActiveConnection = {
      client,
      transport: null as unknown as Transport,
      fingerprint,
      lastUsedAt: Date.now(),
      inFlight: 0,
      secretValues: [],
      stderrTail: "",
      closed: false,
      explicitlyInvalidated: false,
      pid: null,
      closePromise: null
    };

    if (server.transport === "stdio") {
      const command = server.config.command?.trim();
      if (!command) throw new Error(`MCP server "${server.name}" has no command configured.`);
      const envRes = resolveKeyValueMap(server.config.env, this.deps.secretStore);
      secretValues = envRes.secretValues;
      active.secretValues = secretValues;
      const mergedEnv: Record<string, string> = {
        ...getDefaultEnvironment(),
        ...envRes.resolved
      };
      if (this.deps.createStdioTransport) {
        transport = this.deps.createStdioTransport({
          command,
          args: server.config.args ?? [],
          env: mergedEnv,
          ...(server.config.cwd ? { cwd: server.config.cwd } : {})
        });
      } else {
        const stdio = new StdioClientTransport({
          command,
          args: server.config.args ?? [],
          env: mergedEnv,
          ...(server.config.cwd ? { cwd: server.config.cwd } : {}),
          stderr: "pipe"
        });
        if (stdio.stderr) {
          stdio.stderr.on("data", (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            active.stderrTail = redactValues(active.stderrTail + text, secretValues).slice(-STDERR_TAIL_MAX_CHARS);
          });
        }
        transport = stdio;
      }
    } else {
      const url = server.config.url?.trim();
      if (!url) throw new Error(`MCP server "${server.name}" has no URL configured.`);
      const hdrRes = resolveKeyValueMap(server.config.headers, this.deps.secretStore);
      secretValues = hdrRes.secretValues;
      active.secretValues = secretValues;
      const proxyOpt = server.config.proxy ? await resolveBunProxyOption(server.config.proxy) : undefined;
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      let customFetch = createProxyFetch(proxyOpt, this.deps.fetch);
      if (server.config.auth?.type === "oauth") {
        if (!this.deps.oauthManager) {
          throw new Error(`MCP server "${server.name}" uses OAuth 2.1, but OAuth support is not initialized.`);
        }
        customFetch = this.deps.oauthManager.createAuthorizedFetch(server, customFetch, (usedToken) => {
          recordSecretForRedaction(active.secretValues, usedToken);
        });
      }
      transport = new StreamableHTTPClientTransport(new URL(url), {
        ...(Object.keys(hdrRes.resolved).length > 0 ? { requestInit: { headers: hdrRes.resolved } } : {}),
        fetch: customFetch
      });
    }

    active.transport = transport;
    onTransportCreated?.(active);
    transport.onclose = () => {
      active.closed = true;
      if (this.connections.get(server.id) === active) {
        this.connections.delete(server.id);
      }
    };

    const onAbort = () => {
      active.closed = true;
      void this.safeClose(active);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await client.connect(transport, { signal, timeout: server.config.timeoutMs });
      if (signal.aborted) {
        active.closed = true;
        await this.safeClose(active);
        throw new DOMException("Aborted", "AbortError");
      }
      return active;
    } catch (err) {
      active.closed = true;
      await this.safeClose(active);
      const allSecrets = this.secretValuesFor(server, active);
      const safeStderr = active.stderrTail
        ? redactValues(active.stderrTail, allSecrets).trim().slice(-400)
        : "";
      const stderrNote = safeStderr ? ` (stderr: ${safeStderr})` : "";
      throw new Error(redactValues(`${errorText(err)}${stderrNote}`, allSecrets));
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  private async evictFailedConnection(serverId: string, failedConn: ActiveConnection): Promise<void> {
    if (this.connections.get(serverId) === failedConn) {
      this.connections.delete(serverId);
    }
    if (!failedConn.closed) {
      failedConn.closed = true;
      await this.safeClose(failedConn);
    }
  }

  private async reapIdle(): Promise<void> {
    const cutoff = Date.now() - this.idleTimeoutMs;
    const stale: string[] = [];
    for (const [id, conn] of this.connections.entries()) {
      if (conn.closed || (conn.inFlight === 0 && conn.lastUsedAt < cutoff)) stale.push(id);
    }
    await Promise.allSettled(stale.map((id) => this.invalidate(id)));
  }

  private async safeClose(conn: ActiveConnection, opts: { forceKillAfterMs?: number } = {}): Promise<void> {
    const livePid = (conn.transport as { pid?: number | null } | null)?.pid ?? null;
    if (livePid && !conn.pid) conn.pid = livePid;
    const pid = conn.pid;
    if (!conn.closePromise) {
      conn.closePromise = (async () => {
        if (conn.transport instanceof StreamableHTTPClientTransport && conn.transport.sessionId) {
          await Promise.race([
            conn.transport.terminateSession().catch(() => {}),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 300);
              t.unref?.();
            })
          ]);
        }
        try {
          await conn.client.close();
        } catch {
          try {
            await conn.transport.close();
          } catch {
            // Best-effort cleanup.
          }
        }
      })();
    }

    if (opts.forceKillAfterMs === undefined || !pid) {
      await conn.closePromise;
      return;
    }

    // StdioClientTransport waits 2s on stdin EOF before sending SIGTERM; during
    // server shutdown we bound graceful exit and signal stubborn children early.
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        conn.closePromise,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            try { process.kill(pid, "SIGTERM"); } catch { /* already exited */ }
            setTimeout(() => {
              try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
              resolve();
            }, 250).unref?.();
          }, opts.forceKillAfterMs);
          killTimer.unref?.();
        })
      ]);
    } finally {
      if (killTimer) clearTimeout(killTimer);
    }
  }
}
