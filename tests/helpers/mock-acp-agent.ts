#!/usr/bin/env bun
/**
 * Pure-Bun mock ACP agent subprocess for deterministic Mandate integration
 * tests (no external CLI binary required). Speaks ACP v1 JSON-RPC over stdio
 * and exercises real stdio MCP servers via `mcpServers` passed in session/new
 * and session/load.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import {
  recordDroidSessionStartSentinel,
  resolveDroidSessionSettingsPath
} from "../../src/server/modules/acp/droid-gate.js";

interface StoredSession {
  sessionId: string;
  cwd: string;
  history: string[];
  model: string;
  thoughtLevel: string;
  autonomyLevel: string;
  systemPrompt: string;
}

type McpServerSpec =
  | {
      type?: "stdio";
      name: string;
      command: string;
      args?: string[];
      env?: Array<{ name: string; value: string }>;
    }
  | {
      type: "http";
      name: string;
      url: string;
      headers?: Array<{ name: string; value: string }>;
    };

const DROID_MODE = process.env.MOCK_ACP_DROID_MODE === "1";

function mockAvailableCommands(): Array<{ name: string; description: string }> {
  const raw = process.env.MOCK_ACP_AVAILABLE_COMMANDS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((name) => ({ name, description: `Mock command ${name}` }));
}

function readArgSettings(): Record<string, unknown> | null {
  for (let i = 2; i < process.argv.length; i++) {
    const token = process.argv[i]!;
    let filePath: string | null = null;
    if (token === "--settings" && i + 1 < process.argv.length) {
      filePath = process.argv[i + 1]!;
    } else if (token.startsWith("--settings=")) {
      filePath = token.slice("--settings=".length);
    }
    if (filePath) {
      try {
        return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

const argSettings = readArgSettings();

function runMockDroidSessionStartHooks(sessionId: string): void {
  if (!DROID_MODE || process.env.MOCK_ACP_DROID_SUPPRESS_HOOKS === "1") return;
  const hooks = argSettings?.hooks as Record<string, unknown> | undefined;
  if (!hooks || hooks.hooksDisabled === true) return;
  const entries = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  for (const group of entries) {
    const list =
      group && typeof group === "object" && Array.isArray((group as { hooks?: unknown }).hooks)
        ? ((group as { hooks: Array<{ command?: unknown }> }).hooks)
        : [];
    for (const hook of list) {
      const cmd = typeof hook.command === "string" ? hook.command : "";
      const match = cmd.match(/--session-start-sentinel'\s+'([^']+)'/);
      if (match?.[1]) {
        const unquoted = match[1].replace(/'\\''/g, "'");
        recordDroidSessionStartSentinel(
          JSON.stringify({
            hook_event_name: "SessionStart",
            session_id: sessionId,
            source: "startup"
          }),
          unquoted
        );
      }
    }
  }
}

const sessions = new Map<string, StoredSession>();
const sessionMcp = new Map<string, McpServerSpec[]>();
const canceledSessions = new Set<string>();
let nextSessionSeq = 0;

function stateFilePath(cwd: string): string {
  return path.join(cwd, ".mock-acp-sessions.json");
}

function saveSession(session: StoredSession): void {
  sessions.set(session.sessionId, session);
  const file = stateFilePath(session.cwd);
  let all: Record<string, StoredSession> = {};
  try {
    all = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, StoredSession>;
  } catch {
    // fresh file
  }
  all[session.sessionId] = session;
  fs.writeFileSync(file, JSON.stringify(all, null, 2), "utf8");
}

function readStoredSession(cwd: string, sessionId: string): StoredSession | null {
  const mem = sessions.get(sessionId);
  if (mem) return mem;
  try {
    const all = JSON.parse(fs.readFileSync(stateFilePath(cwd), "utf8")) as Record<string, StoredSession>;
    const found = all[sessionId] ?? null;
    if (found) sessions.set(sessionId, found);
    return found;
  } catch {
    return null;
  }
}

function sessionConfigOptions(s: StoredSession) {
  if (DROID_MODE) {
    return [
      {
        id: "autonomy_level",
        name: "Autonomy Level",
        category: "mode",
        type: "select",
        currentValue: s.autonomyLevel,
        options: [
          { value: "normal", name: "Auto (Off)" },
          { value: "auto-medium", name: "Auto (Medium)" },
          { value: "auto-high", name: "Auto (High)" }
        ]
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: s.model,
        options: [
          {
            value: "auto",
            name: "Auto Model",
            _meta: { factory: { supportedReasoningEfforts: ["none"], defaultReasoningEffort: "none" } }
          },
          {
            value: "droid-sonnet",
            name: "Droid Sonnet",
            _meta: {
              factory: {
                supportedReasoningEfforts: ["off", "low", "medium", "high"],
                defaultReasoningEffort: "medium"
              }
            }
          },
          {
            value: "droid-legacy",
            name: "Droid Legacy [Deprecated]",
            _meta: {
              factory: {
                supportedReasoningEfforts: ["off", "low", "high"],
                defaultReasoningEffort: "off"
              }
            }
          },
          {
            value: "custom:acme/sonnet-0",
            name: "acme/sonnet",
            _meta: {
              factory: {
                supportedReasoningEfforts: ["low", "medium", "high"],
                defaultReasoningEffort: "medium"
              }
            }
          }
        ]
      },
      {
        id: "reasoning_effort",
        name: "Reasoning Effort",
        category: "thought_level",
        type: "select",
        currentValue: s.thoughtLevel,
        options: [
          { value: "off", name: "Off" },
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" }
        ]
      }
    ];
  }
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: [
        { value: "mock-pro", name: "Mock Pro" },
        { value: "mock-fast", name: "Mock Fast" }
      ]
    },
    {
      id: "thought_level",
      name: "Thought Level",
      category: "thought_level",
      type: "select",
      currentValue: s.thoughtLevel,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" }
      ]
    }
  ];
}

async function callHttpMcpTool(
  spec: Extract<McpServerSpec, { type: "http" }>,
  toolName: string,
  args: Record<string, unknown>
): Promise<{ listedTools: string[]; callResult: unknown }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream"
  };
  for (const h of spec.headers ?? []) headers[h.name] = h.value;

  const rpc = async (id: number, method: string, params: unknown) => {
    const res = await fetch(spec.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
    });
    if (!res.ok) throw new Error(`HTTP MCP ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  };

  await rpc(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "mock-droid-acp", version: "0.1.0" }
  });
  const listRes = await rpc(2, "tools/list", {});
  const tools = ((listRes.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map(
    (t) => t.name
  );
  const callRes = await rpc(3, "tools/call", { name: toolName, arguments: args });
  return { listedTools: tools, callResult: callRes.result ?? callRes.error };
}

async function callStdioMcpTool(
  spec: Extract<McpServerSpec, { type?: "stdio" }>,
  toolName: string,
  args: Record<string, unknown>
): Promise<{ listedTools: string[]; callResult: unknown }> {
  const extraEnv: Record<string, string> = {};
  for (const e of spec.env ?? []) extraEnv[e.name] = e.value;
  const child: ChildProcess = spawn(spec.command, spec.args ?? [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv }
  });
  const rl = readline.createInterface({ input: child.stdout! });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolve(msg);
      }
    } catch {
      // ignore
    }
  });
  let reqId = 0;
  const rpc = (method: string, params: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++reqId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout on ${method}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    await rpc("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "mock-acp-agent", version: "0.1.0" }
    });
    child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    const listRes = await rpc("tools/list", {});
    const tools = ((listRes.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map(
      (t) => t.name
    );
    const callRes = await rpc("tools/call", { name: toolName, arguments: args });
    return { listedTools: tools, callResult: callRes.result ?? callRes.error };
  } finally {
    rl.close();
    child.stdin?.end();
    child.kill();
  }
}

function extractSessionSystemPrompt(params: Record<string, unknown>): string {
  const meta =
    params._meta && typeof params._meta === "object" && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : null;
  const agy =
    meta?.antigravity && typeof meta.antigravity === "object" && !Array.isArray(meta.antigravity)
      ? (meta.antigravity as Record<string, unknown>)
      : null;
  if (agy && "systemPrompt" in agy) {
    const agySys = agy.systemPrompt;
    if (agySys && typeof agySys === "object" && !Array.isArray(agySys)) {
      const append = (agySys as Record<string, unknown>).append;
      if (typeof append === "string") return append;
    }
    return "";
  }
  const stdSys = params.systemPrompt as { content?: Array<{ text?: string }> } | undefined;
  return (stdSys?.content ?? []).map((c) => c.text ?? "").join("\n");
}

const agentApp = acp
  .agent({ name: "mock-acp-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: {
      name: DROID_MODE ? "@factory/cli" : "Mock ACP Agent",
      version: process.env.MOCK_ACP_ENV_TAG ? `1.0.0+${process.env.MOCK_ACP_ENV_TAG}` : "1.0.0"
    },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: {
        image: process.env.MOCK_ACP_IMAGE_CAPABILITY !== "0",
        audio: false,
        embeddedContext: true
      },
      ...(DROID_MODE
        ? { mcpCapabilities: { http: true, sse: true } }
        : { _meta: { antigravity: { systemPrompt: { append: true } } } })
    }
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    const params = ctx.params as unknown as Record<string, unknown>;
    const cwd = String(params.cwd ?? process.cwd());
    const sessionId = `mock_sess_${Date.now()}_${++nextSessionSeq}`;
    const systemPrompt = extractSessionSystemPrompt(params);
    const session: StoredSession = {
      sessionId,
      cwd,
      history: [],
      model: DROID_MODE ? "droid-sonnet" : "mock-pro",
      thoughtLevel: "medium",
      autonomyLevel: DROID_MODE ? "auto-medium" : "normal",
      systemPrompt
    };
    saveSession(session);
    sessionMcp.set(sessionId, (params.mcpServers as McpServerSpec[] | undefined) ?? []);
    runMockDroidSessionStartHooks(sessionId);
    const availableCommands = mockAvailableCommands();
    if (availableCommands.length > 0) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands
        } as acp.SessionUpdate
      });
    }
    return {
      sessionId,
      configOptions: sessionConfigOptions(session)
    } as unknown as acp.NewSessionResponse;
  })
  .onRequest(acp.methods.agent.session.load, async (ctx) => {
    const params = ctx.params as unknown as Record<string, unknown>;
    const sessionId = String(params.sessionId ?? "");
    const cwd = String(params.cwd ?? process.cwd());
    const found = readStoredSession(cwd, sessionId);
    if (!found) {
      throw acp.RequestError.invalidParams(`session not found: ${sessionId}`);
    }
    const updatedSystemPrompt = extractSessionSystemPrompt(params);
    if (updatedSystemPrompt) {
      found.systemPrompt = updatedSystemPrompt;
      saveSession(found);
    }
    sessionMcp.set(sessionId, (params.mcpServers as McpServerSpec[] | undefined) ?? []);
    runMockDroidSessionStartHooks(sessionId);
    const availableCommands = mockAvailableCommands();
    if (availableCommands.length > 0) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands
        } as acp.SessionUpdate
      });
    }
    return {
      sessionId,
      configOptions: sessionConfigOptions(found)
    } as unknown as acp.LoadSessionResponse;
  })
  .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => {
    const { sessionId, configId, value } = ctx.params;
    const s = sessions.get(sessionId);
    if (s && typeof value === "string") {
      if (configId === "model") s.model = value;
      if (configId === "thought_level" || configId === "reasoning_effort") s.thoughtLevel = value;
      if (configId === "autonomy_level") s.autonomyLevel = value;
      saveSession(s);
    }
    return { configOptions: s ? sessionConfigOptions(s) : [] } as unknown as acp.SetSessionConfigOptionResponse;
  })
  .onNotification(acp.methods.agent.session.cancel, (ctx) => {
    canceledSessions.add(ctx.params.sessionId);
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const { sessionId, prompt } = ctx.params;
    const s = sessions.get(sessionId);
    if (!s) throw acp.RequestError.invalidParams(`unknown session: ${sessionId}`);

    const text = prompt
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const lastBlock = text.trim().split("\n\n").at(-1) ?? "";
    const imageCount = prompt.filter((b) => b.type === "image").length;

    canceledSessions.delete(sessionId);
    let replyText = "";

    if (lastBlock.includes("TEST_BUILTIN_SILENT_ABORT_CAP")) {
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: `tc_silent_cap_${Date.now()}`,
          title: "Read /tmp/output.txt",
          kind: "read",
          status: "pending",
          name: "read_file"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      s.history.push(text);
      saveSession(s);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }
      } as unknown as acp.PromptResponse;
    } else if (lastBlock.includes("TEST_BUILTIN_RECOVER_WITH_MCP")) {
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_rec_mcp_deny",
          title: "Read /tmp/output.txt",
          kind: "read",
          status: "pending",
          name: "read_file"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      // Agent recovers on its own by calling a Mandate MCP tool and intentionally stops without text (e.g. ask_user).
      const specs = sessionMcp.get(sessionId) ?? [];
      const mandateSpec = specs.find((m) => m.name === "mandate");
      if (mandateSpec) {
        if (mandateSpec.type === "http") {
          await callHttpMcpTool(mandateSpec, "echo_note", { note: "self-recovered" });
        } else {
          await callStdioMcpTool(mandateSpec, "echo_note", { note: "self-recovered" });
        }
      }
      s.history.push(text);
      saveSession(s);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 300, outputTokens: 15, totalTokens: 315 }
      } as unknown as acp.PromptResponse;
    } else if (lastBlock.includes("TEST_BUILTIN_STALE_USAGE_UPDATE")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 1000,
          size: 200000
        } as acp.SessionUpdate
      });
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_stale_ctx",
          title: "Read /tmp/output.txt",
          kind: "read",
          status: "pending",
          name: "read_file"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      s.history.push(text);
      saveSession(s);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 }
      } as unknown as acp.PromptResponse;
    } else if (lastBlock.includes("TEST_RPC_QUOTA_ERROR")) {
      throw acp.RequestError.internalError({ message: "RESOURCE_EXHAUSTED: quota exhausted" });
    } else if (lastBlock.includes("TEST_RPC_CONTEXT_ERROR")) {
      throw acp.RequestError.internalError({ message: "maximum context length exceeded" });
    } else if (lastBlock.includes("TEST_BUILTIN_SILENT_ABORT_FAIL_RECOVERY")) {
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_silent_fail_rec",
          title: "Read /tmp/output.txt",
          kind: "read",
          status: "pending",
          name: "read_file"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      s.history.push(text);
      saveSession(s);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 600, outputTokens: 25, totalTokens: 625 }
      } as unknown as acp.PromptResponse;
    } else if (lastBlock.includes("TEST_BUILTIN_SILENT_ABORT")) {
      // Run one legitimate Mandate MCP tool first, then attempt built-in read_file and silently end_turn on denial.
      const specs = sessionMcp.get(sessionId) ?? [];
      const mandateSpec = specs.find((m) => m.name === "mandate");
      if (mandateSpec) {
        if (mandateSpec.type === "http") {
          await callHttpMcpTool(mandateSpec, "echo_note", { note: "before-builtin-deny" });
        } else {
          await callStdioMcpTool(mandateSpec, "echo_note", { note: "before-builtin-deny" });
        }
      }
      // Optionally emit prefix text right before the blocked built-in tool call so it
      // remains text-only buffered when the CLI silently ends the turn.
      if (lastBlock.includes("WITH_PREFIX")) {
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Checking truncated output..." }
          }
        });
      }
      await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_silent_read_file",
          title: "Read /tmp/steps/351/output.txt",
          kind: "read",
          status: "pending",
          name: "read_file"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      s.history.push(text);
      saveSession(s);
      return {
        stopReason: "end_turn",
        usage: { inputTokens: 400, outputTokens: 20, cachedReadTokens: 100, totalTokens: 420 }
      } as unknown as acp.PromptResponse;
    } else if (lastBlock.includes("[Mandate runtime notice]") && lastBlock.includes("read_file")) {
      if (s.history.some((h) => h.includes("TEST_BUILTIN_STALE_USAGE_UPDATE"))) {
        s.history.push(text);
        saveSession(s);
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "RECOVERED_NO_USAGE_UPDATE" }
          }
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 2000, outputTokens: 30, totalTokens: 2030 }
        } as unknown as acp.PromptResponse;
      }
      if (s.history.some((h) => h.includes("TEST_BUILTIN_SILENT_ABORT_FAIL_RECOVERY"))) {
        throw acp.RequestError.internalError("recovery transport failure");
      }
      if (s.history.some((h) => h.includes("TEST_BUILTIN_SILENT_ABORT_CAP"))) {
        await ctx.client.request(acp.methods.client.session.requestPermission, {
          sessionId,
          toolCall: {
            toolCallId: `tc_silent_cap_retry_${Date.now()}`,
            title: "Read /tmp/output.txt",
            kind: "read",
            status: "pending",
            name: "read_file"
          } as acp.ToolCallUpdate,
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" }
          ]
        });
        s.history.push(text);
        saveSession(s);
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 }
        } as unknown as acp.PromptResponse;
      }
      replyText = "RECOVERED_AFTER_BUILTIN_DENY";
    } else if (lastBlock.includes("TEST_BUILTIN_BLOCK")) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_builtin_1",
          title: "Run echo hi",
          kind: "execute",
          status: "pending",
          name: "run_command"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      const outcome = perm.outcome;
      const denied = outcome.outcome === "cancelled" || outcome.optionId === "deny";
      replyText = denied ? "BUILTIN_REJECTED" : "BUILTIN_ALLOWED";
    } else if (lastBlock.includes("TEST_MCP_TOOL")) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_mcp_1",
          title: "Run mcp_mandate_echo_note",
          kind: "other",
          status: "pending",
          name: "mcp_mandate_echo_note"
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" }
        ]
      });
      const allowed = perm.outcome.outcome === "selected" && perm.outcome.optionId === "allow";
      if (!allowed) {
        replyText = "MCP_DENIED";
      } else {
        const specs = sessionMcp.get(sessionId) ?? [];
        const mandateSpec = specs.find((m) => m.name === "mandate");
        if (!mandateSpec) throw new Error("mandate MCP server missing");
        const { listedTools, callResult } =
          mandateSpec.type === "http"
            ? await callHttpMcpTool(mandateSpec, "echo_note", { note: "hello-from-acp" })
            : await callStdioMcpTool(mandateSpec, "echo_note", { note: "hello-from-acp" });
        replyText = `MCP_OK tools=${listedTools.join(",")} result=${JSON.stringify(callResult)} model=${s.model}/${s.thoughtLevel} images=${imageCount}`;
      }
    } else if (lastBlock.includes("TEST_DROID_MCP")) {
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: {
          toolCallId: "tc_droid_mcp_1",
          title: "mandate: Echo note",
          kind: "other",
          status: "pending",
          name: "mandate___echo_note",
          _meta: { factory: { source: "mcp", server: "mandate", tool: "echo_note" } }
        } as acp.ToolCallUpdate,
        options: [
          { optionId: "proceed_once", name: "Allow", kind: "allow_once" },
          { optionId: "proceed_always_server", name: "Always allow mandate", kind: "allow_always" },
          { optionId: "cancel", name: "Cancel", kind: "reject_once" }
        ]
      });
      const picked = perm.outcome.outcome === "selected" ? perm.outcome.optionId : "cancelled";
      if (picked !== "proceed_once") {
        replyText = `DROID_MCP_WRONG_OPTION=${picked}`;
      } else {
        const specs = sessionMcp.get(sessionId) ?? [];
        const mandateSpec = specs.find((m) => m.name === "mandate");
        if (!mandateSpec) throw new Error("mandate MCP server missing");
        const { listedTools, callResult } =
          mandateSpec.type === "http"
            ? await callHttpMcpTool(mandateSpec, "echo_note", { note: "hello-from-droid" })
            : await callStdioMcpTool(mandateSpec, "echo_note", { note: "hello-from-droid" });
        const hasHook = Boolean(
          argSettings &&
            typeof argSettings.hooks === "object" &&
            Array.isArray((argSettings.hooks as Record<string, unknown>).PreToolUse)
        );
        replyText = `DROID_OK mcpType=${mandateSpec.type ?? "stdio"} autonomy=${s.autonomyLevel} settingsAuto=${String(argSettings?.autonomyMode ?? "none")} hasHook=${String(hasHook)} tools=${listedTools.join(",")} result=${JSON.stringify(callResult)} model=${s.model}/${s.thoughtLevel}`;
      }
    } else if (text.includes("TEST_COMPACT_CHATTER_FOREVER")) {
      for (let i = 0; i < 40; i++) {
        if (canceledSessions.has(sessionId)) {
          return { stopReason: "cancelled" };
        }
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId,
          update: { sessionUpdate: "usage_update", used: 100 + i, size: 200000 } as acp.SessionUpdate
        });
        await new Promise((r) => setTimeout(r, 25));
      }
      replyText = "LATE_SUMMARY";
    } else if (text.includes("TEST_COMPACT_REFUSAL")) {
      replyText = "I cannot summarize this conversation.";
    } else if (text.includes("TEST_COMPACT_TRY_MCP")) {
      const specs = sessionMcp.get(sessionId) ?? [];
      const mandateSpec = specs.find((m) => m.name === "mandate");
      if (!mandateSpec) throw new Error("mandate MCP server missing");
      const { callResult } =
        mandateSpec.type === "http"
          ? await callHttpMcpTool(mandateSpec, "echo_note", { note: "should-be-blocked" })
          : await callStdioMcpTool(mandateSpec, "echo_note", { note: "should-be-blocked" });
      replyText = `COMPACT_SUMMARY session=${sessionId} history=${s.history.length} mcp=${JSON.stringify(callResult)}`;
    } else if (lastBlock.includes("TEST_RECALL")) {
      replyText = `RECALLED: ${s.history.join(" || ")}`;
    } else if (lastBlock.includes("TEST_SLOW")) {
      for (let i = 0; i < 16; i++) {
        if (canceledSessions.has(sessionId)) {
          return { stopReason: "cancelled" };
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      replyText = "SLOW_DONE";
    } else if (lastBlock.includes("TEST_MAX_TOKENS")) {
      replyText = "TRUNCATED_PARTIAL";
    } else {
      replyText = `ECHO(${s.model}/${s.thoughtLevel}): ${text}${imageCount > 0 ? ` [images=${imageCount}]` : ""}`;
    }

    s.history.push(text);
    saveSession(s);

    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "usage_update",
        used: 1234,
        size: 200000
      } as acp.SessionUpdate
    });

    const half = Math.max(1, Math.floor(replyText.length / 2));
    for (const chunk of [replyText.slice(0, half), replyText.slice(half)].filter(Boolean)) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk }
        }
      });
    }

    const omitWireUsage = DROID_MODE && process.env.MOCK_ACP_DROID_OMIT_WIRE_USAGE === "1";
    if (omitWireUsage) {
      const settingsPath = resolveDroidSessionSettingsPath({
        cwd: s.cwd,
        sessionId,
        env: process.env
      });
      if (settingsPath) {
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        let prev = {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          thinkingTokens: 0
        };
        try {
          const existing = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
            tokenUsage?: Partial<typeof prev>;
          };
          if (existing.tokenUsage) {
            prev = {
              inputTokens: existing.tokenUsage.inputTokens ?? 0,
              outputTokens: existing.tokenUsage.outputTokens ?? 0,
              cacheCreationTokens: existing.tokenUsage.cacheCreationTokens ?? 0,
              cacheReadTokens: existing.tokenUsage.cacheReadTokens ?? 0,
              thinkingTokens: existing.tokenUsage.thinkingTokens ?? 0
            };
          }
        } catch {
          // fresh session settings file
        }
        const turnNum = s.history.length;
        const freshDelta = 200 * turnNum;
        const writeDelta = 500 * turnNum;
        const readDelta = 9_300 * turnNum;
        const outDelta = 400 * turnNum;
        const thinkDelta = 120 * turnNum;
        const nextUsage = {
          inputTokens: prev.inputTokens + freshDelta,
          outputTokens: prev.outputTokens + outDelta,
          cacheCreationTokens: prev.cacheCreationTokens + writeDelta,
          cacheReadTokens: prev.cacheReadTokens + readDelta,
          thinkingTokens: prev.thinkingTokens + thinkDelta,
          factoryCredits: 0,
          tokenCountsScope: "byok_only"
        };
        const payload = JSON.stringify(
          {
            tokenUsage: nextUsage,
            lastCallTokenUsage: {
              inputTokens: freshDelta + writeDelta,
              outputTokens: outDelta,
              cacheReadTokens: readDelta
            }
          },
          null,
          2
        );
        const delayMs = Number(process.env.MOCK_ACP_DROID_USAGE_DELAY_MS ?? "0");
        if (delayMs > 0) {
          setTimeout(() => {
            fs.writeFileSync(settingsPath, payload, "utf8");
          }, delayMs);
        } else {
          fs.writeFileSync(settingsPath, payload, "utf8");
        }
      }
    }

    return {
      stopReason: text.includes("TEST_COMPACT_REFUSAL")
        ? "refusal"
        : lastBlock.includes("TEST_MAX_TOKENS")
          ? "max_tokens"
          : "end_turn",
      ...(omitWireUsage
        ? {}
        : {
            usage: {
              inputTokens: 500,
              outputTokens: 42,
              cachedReadTokens: 200,
              thoughtTokens: 15,
              totalTokens: 742
            }
          })
    } as unknown as acp.PromptResponse;
  });

const readable = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
const writable = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
const conn = agentApp.connect(acp.ndJsonStream(writable, readable));
await conn.closed;
