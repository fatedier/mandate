import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { z } from "zod";
import type { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import {
  AcpClientManager,
  probeAcpProvider,
  type AcpProcessSpawner
} from "../src/server/modules/acp/acp-client-manager.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import {
  fetchAcpQuota,
  parseGrokUsageJson,
  type AgyQuotaProcessLike
} from "../src/server/modules/acp/acp-quota.js";
import {
  GROK_CLAUDE_MCP_TOOL_PREFIX,
  GROK_ISOLATION_ENV,
  GROK_MCP_TOOL_PREFIX,
  evaluateGrokHookInput,
  isGrokGateArmedForSession,
  isMandateGrokMcpToolName,
  runGrokGateCli
} from "../src/server/modules/acp/grok-gate.js";
import {
  type AcpProviderConfig
} from "../src/shared/settings.js";
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-grok-acp-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function invokeGateInProcess(argv: string[], stdinPayload: string): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const stdin = (async function* () {
    yield Buffer.from(stdinPayload, "utf8");
  })();
  const code = await runGrokGateCli(argv, {
    stdin,
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } }
  });
  return { code, stdout, stderr };
}

/**
 * Pure in-process fake Grok ACP process over PassThrough streams (zero child
 * processes, zero network sockets). Reads the generated `--plugin-dir`
 * `hooks/hooks.json` and dispatches hook handlers directly via `runGrokGateCli`.
 */
function createFakeGrokSpawner(opts: {
  skipHooks?: boolean;
  delaySessionStartMs?: number;
  onSessionLoad?: () => void;
} = {}): AcpProcessSpawner {
  return (_command, args, spawnOpts) => {
    const proc = new EventEmitter() as unknown as ChildProcess;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(proc, {
      stdin,
      stdout,
      stderr,
      killed: false,
      exitCode: null,
      kill() {
        if (!proc.killed) {
          (proc as { killed: boolean }).killed = true;
          stdout.end();
          stderr.end();
          queueMicrotask(() => proc.emit("exit", 0, null));
        }
        return true;
      }
    });

    const pluginIdx = args.indexOf("--plugin-dir");
    const pluginDir = pluginIdx >= 0 ? args[pluginIdx + 1] : null;
    const send = (obj: unknown) => {
      if (!proc.killed) stdout.write(`${JSON.stringify(obj)}\n`);
    };

    const runInProcessHook = async (
      eventName: "SessionStart" | "PreToolUse",
      payload: Record<string, unknown>
    ): Promise<Record<string, unknown> | null> => {
      if (opts.skipHooks || !pluginDir) return null;
      const raw = fs.readFileSync(path.join(pluginDir, "hooks", "hooks.json"), "utf8");
      const parsed = JSON.parse(raw) as {
        hooks?: Record<string, Array<{ hooks?: Array<{ args?: string[] }> }>>;
      };
      const groups = parsed.hooks?.[eventName] ?? [];
      for (const group of groups) {
        for (const handler of group.hooks ?? []) {
          const fullArgs = handler.args ?? [];
          const gateIdx = fullArgs.indexOf("acp-grok-gate");
          const gateArgs = gateIdx >= 0 ? fullArgs.slice(gateIdx + 1) : [];
          const res = await invokeGateInProcess(gateArgs, JSON.stringify(payload));
          if (eventName === "PreToolUse") {
            return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
          }
        }
      }
      return null;
    };

    let sessionSeq = 0;
    const sessions = new Map<
      string,
      { id: string; model: string; params: Record<string, unknown> }
    >();

    let buf = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
        try {
          msg = JSON.parse(trimmed) as { id?: unknown; method?: string; params?: Record<string, unknown> };
        } catch {
          continue;
        }
        void handleRpc(msg);
      }
    });

    const handleRpc = async (msg: { id?: unknown; method?: string; params?: Record<string, unknown> }) => {
      const { id, method, params = {} } = msg;
      if (method === "initialize") {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true, audio: false, embeddedContext: true },
              mcpCapabilities: { http: true, sse: true }
            },
            _meta: { agentVersion: "2.0.9" }
          }
        });
        return;
      }

      if (method === "session/new") {
        const sid = `grok_sess_${++sessionSeq}`;
        sessions.set(sid, { id: sid, model: "composer-2.5", params });
        const fireStart = () =>
          void runInProcessHook("SessionStart", {
            hookEventName: "session_start",
            hook_event_name: "SessionStart",
            sessionId: sid,
            session_id: sid,
            source: "new"
          });
        if (opts.delaySessionStartMs && opts.delaySessionStartMs > 0) {
          setTimeout(fireStart, opts.delaySessionStartMs);
        } else {
          await runInProcessHook("SessionStart", {
            hookEventName: "session_start",
            hook_event_name: "SessionStart",
            sessionId: sid,
            session_id: sid,
            source: "new"
          });
        }
        send({
          jsonrpc: "2.0",
          id,
          result: {
            sessionId: sid,
            models: {
              currentModelId: "composer-2.5",
              availableModels: [
                {
                  modelId: "grok-4.7",
                  name: "Grok 4.7",
                  _meta: { agentType: "grok-build-plan", totalContextTokens: 256000 }
                },
                {
                  modelId: "composer-2.5",
                  name: "Composer 2.5",
                  _meta: { agentType: "grok-build-plan", totalContextTokens: 200000 }
                }
              ]
            },
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: "composer-2.5",
                options: [
                  { value: "grok-4.7", name: "Grok 4.7" },
                  { value: "composer-2.5", name: "Composer 2.5" }
                ]
              }
            ]
          }
        });
        return;
      }

      if (method === "session/load") {
        opts.onSessionLoad?.();
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: "session/load must not be called for grok after restart" }
        });
        return;
      }

      if (method === "session/set_config_option") {
        const sid = String(params.sessionId ?? "");
        const sess = sessions.get(sid);
        if (sess && params.configId === "model" && typeof params.value === "string") {
          sess.model = params.value;
        }
        send({
          jsonrpc: "2.0",
          id,
          result: {
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: sess?.model ?? "composer-2.5",
                options: [
                  { value: "grok-4.7", name: "Grok 4.7" },
                  { value: "composer-2.5", name: "Composer 2.5" }
                ]
              }
            ]
          }
        });
        return;
      }

      if (method === "session/prompt") {
        const sid = String(params.sessionId ?? "");
        const sess = sessions.get(sid);
        const shellDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "Shell",
          toolInput: { command: "echo nope" }
        });
        const discoverDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "GetDynamicTools",
          toolInput: { namespace: "mandate", toolName: "echo_tool" }
        });
        const mcpToolsDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "GetMcpTools",
          toolInput: { server: "mandate" }
        });
        const searchToolDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "search_tool",
          toolInput: { query: "mandate read", limit: 5 }
        });
        const useToolDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "use_tool",
          toolInput: { tool_name: "mandate__echo_tool", tool_input: { msg: "from-grok" } }
        });
        const useToolFileDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "use_tool",
          toolInput: { tool_name: "mandate__echo_tool", tool_input_file: "/etc/hosts" }
        });
        const mcpDecision = await runInProcessHook("PreToolUse", {
          hookEventName: "pre_tool_use",
          toolName: "mandate__echo_tool",
          toolInput: { msg: "from-grok" }
        });

        const metaObj = (sess?.params._meta ?? {}) as Record<string, unknown>;
        const mcpServers = Array.isArray(sess?.params.mcpServers)
          ? (sess.params.mcpServers as Array<Record<string, unknown>>)
          : [];
        const promptBlocks = Array.isArray(params.prompt)
          ? (params.prompt as Array<{ type?: string; text?: string }>)
          : [];

        const decisionOf = (res: Record<string, unknown> | null) =>
          (res?.hookSpecificOutput as Record<string, unknown> | undefined)?.permissionDecision;

        const summary = JSON.stringify({
          sessionId: sid,
          model: sess?.model,
          yolo: metaObj.yoloMode === true,
          hasSysOverride:
            typeof metaObj.systemPromptOverride === "string" &&
            metaObj.systemPromptOverride.includes("Mandate ACP Runtime Rules"),
          stdioAfterPlugin: args.indexOf("--plugin-dir") < args.indexOf("stdio"),
          hasHttpMandateMcp: mcpServers.some((s) => s.name === "mandate" && s.type === "http"),
          env: {
            claudeMcps: spawnOpts.env.GROK_CLAUDE_MCPS_ENABLED,
            claudeSessions: spawnOpts.env.GROK_CLAUDE_SESSIONS_ENABLED,
            codexMcps: spawnOpts.env.GROK_CODEX_MCPS_ENABLED,
            codexSkills: spawnOpts.env.GROK_CODEX_SKILLS_ENABLED,
            codexHooks: spawnOpts.env.GROK_CODEX_HOOKS_ENABLED,
            codexSessions: spawnOpts.env.GROK_CODEX_SESSIONS_ENABLED,
            cursorMcps: spawnOpts.env.GROK_CURSOR_MCPS_ENABLED,
            cursorProjectPolicy: spawnOpts.env.GROK_CURSOR_PROJECT_POLICY,
            cursorSessions: spawnOpts.env.GROK_CURSOR_SESSIONS_ENABLED,
            memory: spawnOpts.env.GROK_MEMORY,
            subagents: spawnOpts.env.GROK_SUBAGENTS,
            subagentBundle: spawnOpts.env.GROK_SUBAGENT_BUNDLE,
            managedMcpGateway: spawnOpts.env.GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED,
            sendFeedbackTool: spawnOpts.env.GROK_SEND_FEEDBACK_TOOL,
            pluginRefreshOnOpen: spawnOpts.env.GROK_PLUGIN_REFRESH_ON_OPEN,
            modelListRefresh: spawnOpts.env.GROK_MODEL_LIST_REFRESH,
            sessionRecap: spawnOpts.env.GROK_SESSION_RECAP,
            turnSummary: spawnOpts.env.GROK_TURN_SUMMARY,
            autoCompactThreshold: spawnOpts.env.GROK_AUTO_COMPACT_THRESHOLD_PERCENT,
            maxMcpOutputBytes: spawnOpts.env.GROK_MAX_MCP_OUTPUT_BYTES
          },
          shellDecision: decisionOf(shellDecision),
          discoverDecision: decisionOf(discoverDecision),
          mcpToolsDecision: decisionOf(mcpToolsDecision),
          searchToolDecision: decisionOf(searchToolDecision),
          useToolDecision: decisionOf(useToolDecision),
          useToolFileDecision: decisionOf(useToolFileDecision),
          mcpDecision: decisionOf(mcpDecision),
          promptText: promptBlocks
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n")
        });

        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: summary }
            }
          }
        });
        send({
          jsonrpc: "2.0",
          id,
          result: {
            stopReason: "end_turn",
            _meta: {
              usage: {
                inputTokens: 1200,
                outputTokens: 90,
                totalTokens: 1290,
                cachedReadTokens: 400,
                cacheCreationTokens: 50,
                reasoningTokens: 35
              }
            }
          }
        });
      }
    };

    return proc;
  };
}

describe("grok ACP gate, quota, and config helpers", () => {
  test("evaluateGrokHookInput allows Mandate MCP tools and all three Grok MCP discovery tools", () => {
    expect(isMandateGrokMcpToolName(`${GROK_MCP_TOOL_PREFIX}bash`)).toBe(true);
    expect(isMandateGrokMcpToolName(`${GROK_CLAUDE_MCP_TOOL_PREFIX}read`)).toBe(true);
    expect(isMandateGrokMcpToolName(GROK_MCP_TOOL_PREFIX)).toBe(false);
    expect(isMandateGrokMcpToolName("Shell")).toBe(false);

    expect(evaluateGrokHookInput(JSON.stringify({ toolName: "mandate__bash" }))).toEqual({
      allow: true,
      toolName: "mandate__bash"
    });
    expect(evaluateGrokHookInput(JSON.stringify({ tool_name: "mcp__mandate__read" }))).toEqual({
      allow: true,
      toolName: "mcp__mandate__read"
    });
    expect(
      evaluateGrokHookInput(
        JSON.stringify({ toolName: "GetDynamicTools", toolInput: { namespace: "mandate", toolName: "bash" } })
      )
    ).toEqual({ allow: true, toolName: "GetDynamicTools" });
    expect(
      evaluateGrokHookInput(
        JSON.stringify({ toolName: "GetMcpTools", toolInput: { server: "mandate" } })
      )
    ).toEqual({ allow: true, toolName: "GetMcpTools" });
    expect(
      evaluateGrokHookInput(
        JSON.stringify({ tool_name: "GetMcpTools", tool_input: { serverName: "mandate" } })
      )
    ).toEqual({ allow: true, toolName: "GetMcpTools" });
    expect(
      evaluateGrokHookInput(
        JSON.stringify({ toolName: "search_tool", toolInput: { query: "mandate read", limit: 5 } })
      )
    ).toEqual({ allow: true, toolName: "search_tool" });
    expect(
      evaluateGrokHookInput(
        JSON.stringify({
          toolName: "use_tool",
          toolInput: { tool_name: "mandate__bash", tool_input: { command: "pwd" } }
        })
      )
    ).toEqual({ allow: true, toolName: "use_tool" });
    expect(
      evaluateGrokHookInput(
        JSON.stringify({
          tool_name: "use_tool",
          tool_input: { toolName: "mcp__mandate__read_file", toolInput: { path: "README.md" } }
        })
      )
    ).toEqual({ allow: true, toolName: "use_tool" });

    // Built-in execution tools, file-backed use_tool, other namespaces/servers, other MCP servers, and malformed JSON are denied fail-closed.
    for (const payload of [
      JSON.stringify({ toolName: "Shell", toolInput: { command: "ls" } }),
      JSON.stringify({ toolName: "Read", toolInput: { path: "/etc/hosts" } }),
      JSON.stringify({ toolName: "WebSearch", toolInput: { query: "test" } }),
      JSON.stringify({ toolName: "playwright__click" }),
      JSON.stringify({ toolName: "use_tool", toolInput: { tool_name: "playwright__click", tool_input: {} } }),
      JSON.stringify({ toolName: "use_tool", toolInput: { tool_name: "mandate__", tool_input: {} } }),
      JSON.stringify({ toolName: "use_tool", toolInput: { file: "/tmp/mcp-call.json" } }),
      JSON.stringify({
        toolName: "use_tool",
        toolInput: { tool_name: "mandate__bash", tool_input_file: "/tmp/mcp-args.json" }
      }),
      JSON.stringify({
        toolName: "use_tool",
        toolInput: { tool_name: "mandate__bash", toolInputFile: "/tmp/mcp-args.json" }
      }),
      JSON.stringify({
        toolName: "use_tool",
        toolInput: { tool_name: "mandate__bash", file: "/tmp/mcp-call.json" }
      }),
      JSON.stringify({
        toolName: "use_tool",
        toolInput: { tool_name: "mandate__bash", toolName: "playwright__click" }
      }),
      JSON.stringify({ toolName: "use_tool", toolInput: { tool_name: 123 } }),
      JSON.stringify({ toolName: "use_tool", toolInput: {} }),
      JSON.stringify({ toolName: "use_tool" }),
      JSON.stringify({ toolName: "GetDynamicTools", toolInput: { namespace: "playwright" } }),
      JSON.stringify({ toolName: "GetDynamicTools", toolInput: {} }),
      JSON.stringify({ toolName: "GetMcpTools", toolInput: { server: "playwright" } }),
      JSON.stringify({ toolName: "GetMcpTools", toolInput: {} }),
      "not-json",
      "{}"
    ]) {
      expect(evaluateGrokHookInput(payload).allow).toBe(false);
    }
  });

  test("runGrokGateCli allows Mandate MCP/discovery tools, denies built-ins, and records sentinel in-process", async () => {
    const dir = makeTempDir();
    const sentinel = path.join(dir, "cli-sentinel.log");

    const allowRes = await invokeGateInProcess([], JSON.stringify({ toolName: "mandate__bash" }));
    expect(allowRes.code).toBe(0);
    expect(JSON.parse(allowRes.stdout).hookSpecificOutput.permissionDecision).toBe("allow");

    const searchRes = await invokeGateInProcess(
      [],
      JSON.stringify({ toolName: "search_tool", toolInput: { query: "mandate read", limit: 5 } })
    );
    expect(searchRes.code).toBe(0);
    expect(JSON.parse(searchRes.stdout).hookSpecificOutput.permissionDecision).toBe("allow");

    const denyRes = await invokeGateInProcess([], JSON.stringify({ toolName: "Shell" }));
    expect(denyRes.code).toBe(0);
    const denyParsed = JSON.parse(denyRes.stdout);
    expect(denyParsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(denyParsed.hookSpecificOutput.permissionDecisionReason).toContain("Shell");

    const ssRes = await invokeGateInProcess(
      ["--session-start-sentinel", sentinel],
      JSON.stringify({ hookEventName: "session_start", sessionId: "sess-cli-1" })
    );
    expect(ssRes.code).toBe(0);
    expect(isGrokGateArmedForSession(sentinel, "sess-cli-1")).toBe(true);
  });

  test("parseGrokUsageJson parses official grok usage --json and handles errors", () => {
    const snap = parseGrokUsageJson(
      JSON.stringify({
        status: "ok",
        plan: "Plus",
        period: "weekly",
        usedPercent: 41.53846153846154,
        resetsAt: "2026-12-08T06:45:05Z"
      })
    );
    expect(snap.groupName).toBe("Grok Plus");
    expect(snap.buckets).toHaveLength(1);
    expect(snap.buckets[0]).toMatchObject({
      id: "grok-weekly",
      window: "weekly",
      remainingPercent: 58,
      resetAt: "2026-12-08T06:45:05.000Z"
    });

    const fiveHour = parseGrokUsageJson(JSON.stringify({ status: "ok", period: "5h", usedPercent: 20 }));
    expect(fiveHour.groupName).toBe("Grok");
    expect(fiveHour.buckets[0]).toMatchObject({ window: "5h", remainingPercent: 80, resetAt: null });

    expect(() => parseGrokUsageJson(JSON.stringify({ status: "error", error: "not logged in" }))).toThrow(
      /not logged in/
    );
    expect(() => parseGrokUsageJson(JSON.stringify({ status: "ok" }))).toThrow(/No usage percentage/);
  });
});

describe("grok ACP in-process integration (fake ACP streams)", () => {
  test("probeAcpProvider discovers models, waits for delayed SessionStart gate, and fails closed when hooks do not run", async () => {
    const cfg: AcpProviderConfig = {
      preset: "grok",
      command: "grok",
      args: ["agent", "stdio"]
    };

    const probed = await probeAcpProvider(cfg, { spawner: createFakeGrokSpawner() });
    expect(probed.models.map((m) => m.id)).toEqual(["grok-4.7", "composer-2.5"]);
    expect(probed.models.map((m) => m.contextWindowTokens)).toEqual([256000, 200000]);
    expect(probed.supportsImage).toBe(true);
    expect(probed.agentName).toBe("grok");
    expect(probed.agentVersion).toBe("2.0.9");

    // Async SessionStart hook completing after a preceding 600ms user hook still succeeds.
    const delayed = await probeAcpProvider(cfg, {
      spawner: createFakeGrokSpawner({ delaySessionStartMs: 600 })
    });
    expect(delayed.models.map((m) => m.id)).toEqual(["grok-4.7", "composer-2.5"]);

    await expect(
      probeAcpProvider(cfg, {
        timeoutMs: 120,
        spawner: createFakeGrokSpawner({ skipHooks: true })
      })
    ).rejects.toThrow(/tool-policy gate/);
  });

  test("fetchAcpQuota parses grok usage --json via in-process fake spawner", async () => {
    const quota = await fetchAcpQuota(
      {
        preset: "grok",
        command: "grok",
        args: ["agent", "stdio"]
      },
      {
        spawner: (cmd, args, opts) => {
          expect(cmd).toBe("grok");
          expect(args).toEqual(["usage", "--json"]);
          expect(opts.env.GROK_DISABLE_AUTOUPDATER).toBe("1");
          const emitter = new EventEmitter();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const fakeProc: AgyQuotaProcessLike = {
            stdout,
            stderr,
            kill: () => true,
            once: (ev, fn) => emitter.once(ev, fn)
          };
          queueMicrotask(() => {
            stdout.end(
              JSON.stringify({
                status: "ok",
                plan: "Plus",
                period: "weekly",
                usedPercent: 41.53846153846154,
                resetsAt: "2026-12-08T06:45:05Z"
              })
            );
            stderr.end();
            emitter.emit("close", 0);
          });
          return fakeProc;
        }
      }
    );
    expect(quota.groupName).toBe("Grok Plus");
    expect(quota.buckets[0]?.remainingPercent).toBe(58);
  });

  test("AcpTurnRunner enforces Grok isolation + PreToolUse gate, records _meta.usage, and recreates session after eviction", async () => {
    const dir = makeTempDir();
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    let sessionLoadCalled = false;
    const clientManager = new AcpClientManager({
      spawner: createFakeGrokSpawner({
        onSessionLoad: () => {
          sessionLoadCalled = true;
        }
      })
    });
    const mcpServer = new MandateMcpServer();
    const thread = agentStore.getOrCreatePersonalThread();
    const recordedCalls: Array<{
      status: string;
      usage?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    }> = [];

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "System prompt for Mandate.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [
        {
          name: "echo_tool",
          description: "Echo test tool",
          parameters: z.object({ msg: z.string() }),
          handler: async () => ({})
        }
      ],
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async (call) => {
          const args = (call.args && typeof call.args === "object" ? call.args : {}) as Record<string, unknown>;
          return { result: `echoed:${String(args.msg)}` };
        }
      }),
      createCallRecorder: () =>
        ({
          startCall: () => `call_${recordedCalls.length + 1}`,
          finishCall: (
            _id: string | null,
            opts: { status: string; usage?: Record<string, unknown>; metadata?: Record<string, unknown> }
          ) => {
            recordedCalls.push({ status: opts.status, usage: opts.usage, metadata: opts.metadata });
          }
        }) as unknown as AgentLlmCallRecorder
    });

    const target: ResolvedProviderConfig = {
      providerName: "grok",
      provider: "acp",
      providerType: "acp",
      model: "grok-4.7",
      modelRef: "grok/grok-4.7",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: {
        preset: "grok",
        command: "grok",
        args: ["agent", "--no-leader", "--always-approve", "stdio"]
      }
    };

    try {
      const m1 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Run echo_tool" }
      });
      const w1 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m1.id });
      await runner.runTurn({ threadId: thread.id, wakeId: w1.id, target, signal: new AbortController().signal });

      const last = agentStore.getActiveMessages(thread.id).at(-1)?.content;
      expect(last?.type).toBe("assistant");
      const summary = JSON.parse(last?.type === "assistant" && last.text ? last.text : "{}") as Record<
        string,
        unknown
      >;
      expect(summary).toMatchObject({
        model: "grok-4.7",
        yolo: true,
        hasSysOverride: true,
        stdioAfterPlugin: true,
        hasHttpMandateMcp: true,
        env: {
          claudeMcps: GROK_ISOLATION_ENV.GROK_CLAUDE_MCPS_ENABLED,
          claudeSessions: GROK_ISOLATION_ENV.GROK_CLAUDE_SESSIONS_ENABLED,
          codexMcps: GROK_ISOLATION_ENV.GROK_CODEX_MCPS_ENABLED,
          codexSkills: GROK_ISOLATION_ENV.GROK_CODEX_SKILLS_ENABLED,
          codexHooks: GROK_ISOLATION_ENV.GROK_CODEX_HOOKS_ENABLED,
          codexSessions: GROK_ISOLATION_ENV.GROK_CODEX_SESSIONS_ENABLED,
          cursorMcps: GROK_ISOLATION_ENV.GROK_CURSOR_MCPS_ENABLED,
          cursorProjectPolicy: "0",
          cursorSessions: GROK_ISOLATION_ENV.GROK_CURSOR_SESSIONS_ENABLED,
          memory: GROK_ISOLATION_ENV.GROK_MEMORY,
          subagents: GROK_ISOLATION_ENV.GROK_SUBAGENTS,
          subagentBundle: "0",
          managedMcpGateway: "0",
          sendFeedbackTool: "0",
          pluginRefreshOnOpen: "0",
          modelListRefresh: "0",
          sessionRecap: "0",
          turnSummary: "0",
          autoCompactThreshold: "95",
          maxMcpOutputBytes: "524288"
        },
        shellDecision: "deny",
        discoverDecision: "allow",
        mcpToolsDecision: "allow",
        searchToolDecision: "allow",
        useToolDecision: "allow",
        useToolFileDecision: "deny",
        mcpDecision: "allow"
      });

      expect(recordedCalls[0]?.status).toBe("succeeded");
      expect(recordedCalls[0]?.metadata?.acpContextWindowTokens).toBe(256000);
      expect(recordedCalls[0]?.usage).toMatchObject({
        inputTokens: 1200,
        outputTokens: 90,
        totalTokens: 1290,
        inputTokenDetails: {
          cacheReadTokens: 400,
          cacheWriteTokens: 50
        },
        outputTokenDetails: {
          reasoningTokens: 35
        }
      });

      // Switching models on the live session updates the advertised context window.
      const mSwitch = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "Switch to composer-2.5" }
      });
      const wSwitch = agentStore.createWake({
        threadId: thread.id,
        reason: "user",
        triggerMessageId: mSwitch.id
      });
      await runner.runTurn({
        threadId: thread.id,
        wakeId: wSwitch.id,
        target: { ...target, model: "composer-2.5", modelRef: "grok/composer-2.5" },
        signal: new AbortController().signal
      });
      expect(recordedCalls[1]?.metadata?.acpContextWindowTokens).toBe(200000);

      // After subprocess idle eviction/restart, Grok must reopen a fresh session
      // (with a newly armed --plugin-dir gate and transcript replay) rather than
      // calling session/load on the evicted session whose original plugin dir was removed.
      clientManager.terminateThread(thread.id);
      const m2 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "After eviction turn" }
      });
      const w2 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m2.id });
      await runner.runTurn({ threadId: thread.id, wakeId: w2.id, target, signal: new AbortController().signal });
      expect(sessionLoadCalled).toBe(false);
      const last2 = agentStore.getActiveMessages(thread.id).at(-1)?.content;
      const summary2 = JSON.parse(last2?.type === "assistant" && last2.text ? last2.text : "{}") as Record<
        string,
        unknown
      >;
      expect(summary2).toMatchObject({
        sessionId: "grok_sess_1",
        model: "grok-4.7",
        shellDecision: "deny",
        searchToolDecision: "allow",
        mcpDecision: "allow"
      });
      expect(String(summary2.promptText ?? "")).toContain("Run echo_tool");
      expect(String(summary2.promptText ?? "")).toContain("After eviction turn");
    } finally {
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });
});
