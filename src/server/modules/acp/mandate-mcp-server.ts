import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolCallSpec, ToolCallReview, ToolDispatcher } from "../agent/wake-loop.js";
import type { AgentScope as AgentToolScope } from "../agent/tool-scope.js";
import type { RegisteredToolDefinition } from "../agent/tool-registry.js";
import {
  MCP_INLINE_TOOL_RESULT_MAX_BYTES,
  MCP_PREVIEW_MAX_BYTES,
  exceedsInlineToolResultLimits,
  maybeSpoolToolResult
} from "../agent/tool-output-spool.js";
import { fitImageForModel } from "../agent/model-images.js";
import { extractPureErrorObject, repeatNudgeText, repeatStopText, type RepeatFailureTracker } from "../agent/repeat-failures.js";
import type { PersonalLookupNudgeTracker } from "../agent/personal-lookup-nudge.js";
import type { AgentScope } from "../../../shared/api/agents.js";
import { sanitizeToolJsonSchema } from "../agent/tool-set.js";
import { errorText } from "../../../shared/error-text.js";

/** Prefix added by ACP servers (e.g. agy: `mcp_<serverName>_<toolName>`). */
export const MANDATE_MCP_SERVER_NAME = "mandate";
export const MANDATE_MCP_TOOL_PREFIX = `mcp_${MANDATE_MCP_SERVER_NAME}_`;

export interface AcpMcpToolExecutionEvent {
  call: ToolCallSpec;
  outcome: { isError: true; error: string | undefined } | { result: unknown };
}

export interface SessionToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, object>;
    required?: string[];
    [key: string]: unknown;
  };
}

export type SessionToolResultContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type SessionToolResult = {
  isError: boolean;
  content: SessionToolResultContent[];
};

export interface AcpMcpTurnBinding {
  wakeId: string;
  threadScope?: AgentScope | null;
  signal?: AbortSignal;
  toolReview?: ToolCallReview;
  repeatFailures?: RepeatFailureTracker;
  /** Optional personal-chat exploratory tool-call nudge tracker scoped to this wake. */
  lookupNudge?: PersonalLookupNudgeTracker;
  onRepeatStop?: (reason: string) => void;
  onToolStart?: () => void;
  onToolEnd?: () => void;
  /** Called immediately before dispatching (or recording a held) tool call so
   *  the call is persisted in SQLite before any side effect begins. */
  onToolBeforeDispatch?: (call: ToolCallSpec) => void;
  onToolExecuted?: (event: AcpMcpToolExecutionEvent) => void;
}

interface ScopedSessionEntry {
  threadId: string;
  getDefinitions: () => RegisteredToolDefinition[];
  getDispatcher: () => ToolDispatcher;
  getToolScope: () => AgentToolScope;
  /** When false, return full tool results inline instead of spooling large outputs to disk. */
  spoolResults: boolean;
  /** UTF-8 byte cap for inline MCP/ACP tool results on this session (varies by ACP preset). */
  inlineResultMaxBytes: number;
  turn: AcpMcpTurnBinding | null;
  inflightCalls: Set<Promise<unknown>>;
  /** Set once unregistered: rejects new MCP requests immediately while keeping
   *  `inflightCalls` trackable until `drainTurn()` finishes. */
  unregistered: boolean;
}

export interface AcpStdioMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
  _meta?: Record<string, unknown>;
}

export interface AcpHttpMcpServerSpec {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
  _meta?: Record<string, unknown>;
}

export type AcpMcpServerSpec = AcpStdioMcpServerSpec | AcpHttpMcpServerSpec;

/**
 * Loopback-only Streamable HTTP MCP server exposing a thread's Mandate
 * `ToolRegistry` and `ToolDispatcher` behind per-session bearer tokens.
 *
 * Binds lazily to 127.0.0.1:0 so it never shares the main HTTP listener,
 * never exposes tools over LAN, and works identically in tests, dev, and
 * compiled binaries.
 */
export class MandateMcpServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private sessions = new Map<string, ScopedSessionEntry>();
  private callSeq = 0;

  ensureStarted(): string {
    if (this.server) return `http://127.0.0.1:${this.server.port}/mcp`;
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.handleRequest(request)
    });
    return `http://127.0.0.1:${this.server.port}/mcp`;
  }

  registerSession(input: {
    threadId: string;
    getDefinitions: () => RegisteredToolDefinition[];
    getDispatcher: () => ToolDispatcher;
    getToolScope: () => AgentToolScope;
    spoolResults?: boolean;
    inlineResultMaxBytes?: number;
  }): { token: string; url: string; stdioSpec: AcpStdioMcpServerSpec; httpSpec: AcpHttpMcpServerSpec } {
    const url = this.ensureStarted();
    const token = randomBytes(32).toString("hex");
    this.sessions.set(token, {
      ...input,
      spoolResults: input.spoolResults !== false,
      inlineResultMaxBytes: input.inlineResultMaxBytes ?? MCP_INLINE_TOOL_RESULT_MAX_BYTES,
      turn: null,
      inflightCalls: new Set(),
      unregistered: false
    });
    return {
      token,
      url,
      stdioSpec: buildMcpBridgeStdioSpec(url, token),
      httpSpec: {
        type: "http",
        name: MANDATE_MCP_SERVER_NAME,
        url,
        headers: [{ name: "Authorization", value: `Bearer ${token}` }]
      }
    };
  }

  bindTurn(token: string, binding: AcpMcpTurnBinding | null): void {
    const entry = this.sessions.get(token);
    if (entry && (!entry.unregistered || binding === null)) {
      entry.turn = binding;
    }
  }

  /** Waits for all in-flight local Mandate tool calls on `token` to settle
   *  (including their transcript appends) before releasing the wake lock. */
  async drainTurn(token: string): Promise<void> {
    const entry = this.sessions.get(token);
    if (!entry) return;
    while (entry.inflightCalls.size > 0) {
      await Promise.allSettled([...entry.inflightCalls]);
    }
    if (entry.unregistered && this.sessions.get(token) === entry) {
      this.sessions.delete(token);
    }
  }

  unregisterSession(token: string): void {
    const entry = this.sessions.get(token);
    if (!entry) return;
    entry.unregistered = true;
    entry.turn = null;
    if (entry.inflightCalls.size === 0) {
      this.sessions.delete(token);
    }
  }

  /** Returns the JSON-Schema tool definitions registered for a session token
   *  (used by in-process dynamic-tool transports such as Codex app-server). */
  listSessionTools(token: string): SessionToolDefinition[] {
    const entry = this.sessions.get(token);
    if (!entry || entry.unregistered) return [];
    return toSessionToolDefinitions(entry.getDefinitions());
  }

  /** Invokes a Mandate tool directly on behalf of a registered session token,
   *  sharing the exact review gate, SQLite persistence, spooling, and repeat-failure
   *  pipeline as HTTP MCP calls. */
  async invokeSessionTool(
    token: string,
    toolName: string,
    rawArgs: unknown
  ): Promise<SessionToolResult> {
    const entry = this.sessions.get(token);
    if (!entry || entry.unregistered) {
      return {
        isError: true,
        content: [{ type: "text", text: "No active Mandate session." }]
      };
    }
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    return this.executeSessionTool(token, entry, toolName, args);
  }

  private async executeSessionTool(
    token: string,
    entry: ScopedSessionEntry,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<SessionToolResult> {
    const toolCallId = `acp_mcp_${Date.now()}_${++this.callSeq}`;
    const call: ToolCallSpec = { toolCallId, toolName, args };
    const turn = entry.turn;

    if (entry.unregistered || !turn) {
      return {
        isError: true,
        content: [{ type: "text", text: "No active Mandate turn." }]
      };
    }

    if (turn.signal?.aborted) {
      return {
        isError: true,
        content: [{ type: "text", text: "Stopped by user." }]
      };
    }

    turn.onToolStart?.();
    const work = (async (): Promise<SessionToolResult> => {
      try {
        // Run Mandate's ToolReviewGate before executing any tool call.
        if (turn.toolReview) {
          const held = await turn.toolReview.reviewStep(
            entry.threadId,
            turn.wakeId,
            [call],
            turn.signal
          );
          const heldText = held.get(toolCallId);
          if (heldText !== undefined) {
            turn.onToolBeforeDispatch?.(call);
            turn.onToolExecuted?.({ call, outcome: { isError: true, error: heldText } });
            return {
              isError: true,
              content: [{ type: "text", text: heldText }]
            };
          }
          // Recheck cancellation after awaiting tool review so Stop prevents
          // dispatching any tool call that has not started yet.
          if (turn.signal?.aborted) {
            return {
              isError: true,
              content: [{ type: "text", text: "Stopped by user." }]
            };
          }
        }

        // Persist the assistant/tool-call entry before dispatching so crash
        // recovery knows this operation may have started side effects.
        turn.onToolBeforeDispatch?.(call);

        const dispatcher = entry.getDispatcher();
        const dispatched = await dispatcher.dispatch(call, {
          threadId: entry.threadId,
          wakeId: turn.wakeId,
          scope: entry.getToolScope(),
          signal: turn.signal,
          spoolResults: entry.spoolResults,
          ...(entry.spoolResults
            ? {
                inlineResultMaxBytes: entry.inlineResultMaxBytes,
                inlinePreviewMaxBytes: MCP_PREVIEW_MAX_BYTES
              }
            : {})
        });

        // Apply Mandate's shared repeated-tool-failure tracker (nudge at 3, stop at 5),
        // covering both thrown errors and single-key `{ error: string }` refusals.
        const softError = !dispatched.isError ? extractPureErrorObject(dispatched.result) : null;
        const failed = Boolean(dispatched.isError || softError);
        const rawFailureText = dispatched.isError
          ? (dispatched.error ?? "Tool execution failed.")
          : (softError?.error ?? "Tool execution failed.");
        let errorMessage = rawFailureText;
        let effectiveResult: unknown = dispatched.result;
        if (turn.repeatFailures) {
          turn.repeatFailures.beginStep(entry.threadId);
          const verdict = turn.repeatFailures.record(entry.threadId, {
            toolName: call.toolName,
            args: call.args,
            isError: failed,
            ...(failed ? { error: rawFailureText } : {})
          });
          if (failed) {
            const note = verdict.stop
              ? repeatStopText(verdict.count)
              : verdict.nudge
                ? repeatNudgeText(turn.threadScope)
                : null;
            if (note) {
              if (dispatched.isError) errorMessage = `${note}\n\n${errorMessage}`;
              else if (softError) effectiveResult = { error: `${note}\n\n${softError.error}` };
            }
            if (verdict.stop) {
              turn.onRepeatStop?.(
                `${call.toolName} failed ${verdict.count} times in a row: ${rawFailureText}`
              );
            }
          }
        }

        let outcome: { isError: true; error: string } | { result: unknown };
        if (dispatched.isError) {
          const spooledError =
            entry.spoolResults &&
            exceedsInlineToolResultLimits(errorMessage, { maxBytes: entry.inlineResultMaxBytes })
              ? String(
                  maybeSpoolToolResult({
                    result: errorMessage,
                    toolName: call.toolName,
                    toolCallId: call.toolCallId,
                    threadId: entry.threadId,
                    wakeId: turn.wakeId,
                    owner: { kind: "global" },
                    maxBytes: entry.inlineResultMaxBytes,
                    previewMaxBytes: MCP_PREVIEW_MAX_BYTES
                  })
                )
              : errorMessage;
          outcome = { isError: true as const, error: spooledError };
        } else {
          const spooledResult = entry.spoolResults
            ? maybeSpoolToolResult({
                result: effectiveResult,
                toolName: call.toolName,
                toolCallId: call.toolCallId,
                threadId: entry.threadId,
                wakeId: turn.wakeId,
                owner: { kind: "global" },
                maxBytes: entry.inlineResultMaxBytes,
                previewMaxBytes: MCP_PREVIEW_MAX_BYTES
              })
            : effectiveResult;
          outcome = { result: spooledResult };
        }
        turn.onToolExecuted?.({ call, outcome });

        const lookupNote = turn.lookupNudge?.record(call) ?? null;
        return await formatMcpToolResult(outcome, lookupNote);
      } finally {
        turn.onToolEnd?.();
      }
    })();
    entry.inflightCalls.add(work);
    try {
      return await work;
    } finally {
      entry.inflightCalls.delete(work);
      if (entry.unregistered && entry.inflightCalls.size === 0 && this.sessions.get(token) === entry) {
        this.sessions.delete(token);
      }
    }
  }

  async dispose(): Promise<void> {
    this.sessions.clear();
    if (this.server) {
      await this.server.stop?.(true);
      this.server = null;
    }
  }

  private authenticate(request: Request): { token: string; entry: ScopedSessionEntry } | null {
    const header = request.headers.get("authorization") ?? "";
    const prefix = "Bearer ";
    if (!header.startsWith(prefix)) return null;
    const candidate = Buffer.from(header.slice(prefix.length).trim(), "utf8");
    if (candidate.length === 0) return null;
    for (const [token, entry] of this.sessions.entries()) {
      if (entry.unregistered) continue;
      const expected = Buffer.from(token, "utf8");
      if (expected.length === candidate.length && timingSafeEqual(expected, candidate)) {
        return { token, entry };
      }
    }
    return null;
  }

  async handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const auth = this.authenticate(request);
    if (!auth) {
      return new Response("Unauthorized", { status: 401 });
    }
    const { token, entry } = auth;

    const mcpServer = new Server(
      { name: "mandate-mcp", version: "0.1.0" },
      { capabilities: { tools: {} } }
    );

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
      const defs = entry.getDefinitions();
      return {
        tools: defs.map((def) => ({
          name: def.name,
          description: def.description,
          inputSchema: zodToolInputSchema(def.parameters)
        }))
      };
    });

    mcpServer.setRequestHandler(CallToolRequestSchema, async (req) => {
      const args =
        req.params.arguments && typeof req.params.arguments === "object" && !Array.isArray(req.params.arguments)
          ? (req.params.arguments as Record<string, unknown>)
          : {};
      return this.executeSessionTool(token, entry, req.params.name, args);
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true
    });
    await mcpServer.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await mcpServer.close().catch(() => {});
    }
  }
}

function zodToolInputSchema(schema: z.ZodType<unknown>): {
  type: "object";
  properties?: Record<string, object>;
  required?: string[];
  [key: string]: unknown;
} {
  try {
    const raw = z.toJSONSchema(schema, { unrepresentable: "any" }) as Record<string, unknown>;
    delete raw.$schema;
    sanitizeToolJsonSchema(raw);
    if (raw.type === "object") {
      return raw as { type: "object"; properties?: Record<string, object>; required?: string[] };
    }
    return { type: "object", properties: {} };
  } catch {
    return { type: "object", properties: {} };
  }
}

/** Converts Mandate tool definitions into JSON-Schema descriptors used by
 *  in-process dynamic-tool transports (e.g. Codex app-server). */
export function toSessionToolDefinitions(
  defs: readonly RegisteredToolDefinition[]
): SessionToolDefinition[] {
  return defs.map((def) => ({
    name: def.name,
    description: def.description,
    inputSchema: zodToolInputSchema(def.parameters)
  }));
}

async function formatMcpToolResult(
  outcome: { isError: true; error: string | undefined } | { result: unknown },
  extraNote?: string | null
) {
  if ("isError" in outcome) {
    const base = outcome.error ?? "Tool execution failed.";
    return {
      isError: true,
      content: [{ type: "text" as const, text: extraNote ? `${base}\n\n${extraNote}` : base }]
    };
  }
  const result = outcome.result;
  if (isImageToolResult(result)) {
    const fitted = (await fitImageForModel(result.image)) ?? result.image;
    const messageText = result.message
      ? extraNote ? `${result.message}\n\n${extraNote}` : result.message
      : extraNote ?? null;
    return {
      isError: false,
      content: [
        ...(messageText ? [{ type: "text" as const, text: messageText }] : []),
        { type: "image" as const, data: fitted.data, mimeType: fitted.mediaType }
      ]
    };
  }
  let text: string;
  if (typeof result === "string") {
    text = result;
  } else {
    try {
      text = JSON.stringify(result) ?? "null";
    } catch (err) {
      text = errorText(err);
    }
  }
  return {
    isError: false,
    content: [{ type: "text" as const, text: extraNote ? `${text}\n\n${extraNote}` : text }]
  };
}

function isImageToolResult(
  value: unknown
): value is { type: "view_image_result"; image: { mediaType: string; data: string }; message?: string } {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  const img = r.image && typeof r.image === "object" ? (r.image as Record<string, unknown>) : null;
  return r.type === "view_image_result" && Boolean(img && typeof img.mediaType === "string" && typeof img.data === "string");
}

/**
 * Builds the stdio MCP server descriptor that launches Mandate's built-in
 * `mcp-bridge` subcommand in both compiled binaries and Bun dev/test runs.
 */
export function buildMcpBridgeStdioSpec(url: string, token: string): AcpStdioMcpServerSpec {
  const isCompiledBinary = Boolean(process.argv[1]?.startsWith("/$bunfs/"));
  if (isCompiledBinary) {
    return {
      name: MANDATE_MCP_SERVER_NAME,
      command: process.execPath,
      args: ["mcp-bridge", "--url", url],
      env: [{ name: "MANDATE_MCP_TOKEN", value: token }]
    };
  }
  const serverEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server.ts");
  return {
    name: MANDATE_MCP_SERVER_NAME,
    command: process.execPath,
    args: [serverEntry, "mcp-bridge", "--url", url],
    env: [{ name: "MANDATE_MCP_TOKEN", value: token }]
  };
}
