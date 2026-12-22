import { afterEach, describe, expect, test } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { AcpClientManager, type AcpProcessSpawner } from "../src/server/modules/acp/acp-client-manager.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { AcpTaskRunner } from "../src/server/modules/acp/acp-task-runner.js";
import {
  acpContextMetadata, resolveAcpContextTokens
} from "../src/server/modules/acp/acp-turn-helpers.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { latestWakeTokenSignalForThread } from "../src/server/runtime/agent-compression-planning.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** In-memory ACP process spawner (no OS subprocess spawned) that mirrors Grok
 *  CLI's JSON-RPC wire format: no `usage_update` notifications, cumulative
 *  multi-call billing in `_meta.usage`, and optional single-step context size
 *  in `_meta.totalTokens`. */
function createFakeGrokSpawner(promptMeta: Record<string, unknown>): AcpProcessSpawner {
  return () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      pid: 42_000,
      killed: false,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill(signal?: NodeJS.Signals | number) {
        if (!proc.killed) {
          proc.killed = true;
          proc.exitCode = 0;
          proc.signalCode = typeof signal === "string" ? signal : null;
          stdin.end();
          stdout.end();
          stderr.end();
          queueMicrotask(() => proc.emit("exit", 0, proc.signalCode));
        }
        return true;
      }
    });

    const send = (obj: Record<string, unknown>) => {
      if (!stdout.destroyed && !stdout.writableEnded) {
        stdout.write(`${JSON.stringify(obj)}\n`);
      }
    };

    let buf = "";
    stdin.on("data", (chunk: Buffer | string) => {
      buf += chunk.toString();
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg: { id?: unknown; method?: string; params?: Record<string, unknown> };
        try {
          msg = JSON.parse(line) as typeof msg;
        } catch {
          continue;
        }
        if (msg.id === undefined || !msg.method) continue;

        if (msg.method === "initialize") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "mock-grok", version: "2.0.9" },
              agentCapabilities: { loadSession: true, promptCapabilities: {} }
            }
          });
        } else if (msg.method === "session/new") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              sessionId: "grok-sess-1",
              models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7", name: "Grok 4.7" }] }
            }
          });
        } else if (msg.method === "session/set_model") {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        } else if (msg.method === "session/prompt") {
          const sid = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : "grok-sess-1";
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Done checking." }
              }
            }
          });
          send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              stopReason: "end_turn",
              _meta: { sessionId: sid, ...promptMeta }
            }
          });
        }
      }
    });

    return proc as unknown as ChildProcess;
  };
}

describe("ACP Grok context token parsing and resolution", () => {
  test("resolveAcpContextTokens returns measured context only and flags unmeasured multi-call billing as cumulative", () => {
    // 1. Streaming usage_update always wins (agy / codex / droid).
    expect(
      resolveAcpContextTokens({
        streamedContextTokens: 320_000,
        promptContextTokens: 100_000,
        usage: { inputTokens: 960_000, modelCalls: 5 }
      })
    ).toBe(320_000);

    // 2. Grok promptContextTokens (_meta.totalTokens) wins over cumulative usage.inputTokens.
    expect(
      resolveAcpContextTokens({
        streamedContextTokens: null,
        promptContextTokens: 90_000,
        usage: { inputTokens: 1_800_000, modelCalls: 20 }
      })
    ).toBe(90_000);

    // 3. Multi-call usage with no context signal returns null (never averages) and marks metadata cumulative.
    const unmeasuredMulti = { inputTokens: 600_000, modelCalls: 2 };
    const unmeasuredContext = resolveAcpContextTokens({
      streamedContextTokens: null,
      usage: unmeasuredMulti
    });
    expect(unmeasuredContext).toBeNull();
    expect(acpContextMetadata(unmeasuredContext, unmeasuredMulti)).toEqual({
      inputTokensCumulative: true
    });

    // 4. Single-call fallback uses raw inputTokens directly.
    expect(
      resolveAcpContextTokens({
        streamedContextTokens: null,
        usage: { inputTokens: 42_000, modelCalls: 1 }
      })
    ).toBe(42_000);
  });

  test("AcpTurnRunner and AcpTaskRunner record single-step contextInputTokens from Grok _meta.totalTokens without spawning subprocesses", async () => {
    const dir = makeTempDir("mandate-grok-ctx-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager({
      idleEvictMs: 60_000,
      spawner: createFakeGrokSpawner({
        totalTokens: 90_000,
        modelId: "grok-4.7",
        inputTokens: 1_800_000,
        outputTokens: 10_000,
        cachedReadTokens: 1_700_000,
        reasoningTokens: 5_000,
        usage: {
          inputTokens: 1_800_000,
          outputTokens: 10_000,
          totalTokens: 1_810_000,
          cachedReadTokens: 1_700_000,
          cacheCreationTokens: 0,
          reasoningTokens: 5_000,
          modelCalls: 20,
          numTurns: 20
        }
      })
    });
    const mcpServer = new MandateMcpServer();
    cleanups.push(async () => {
      await clientManager.dispose();
      await mcpServer.dispose();
    });

    const target: ResolvedProviderConfig = {
      provider: "acp",
      providerName: "prv_grok",
      providerType: "acp",
      model: "grok-4.7",
      modelRef: "prv_grok/grok-4.7",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: {
        preset: "custom",
        command: "mock-grok-bin",
        args: []
      }
    };

    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);
    const createCallRecorder = (t: ResolvedProviderConfig) =>
      new AgentLlmCallRecorder({
        store,
        provider: "acp",
        providerType: "acp",
        providerName: t.providerName,
        model: t.model,
        baseURL: "",
        apiMode: "acp"
      });

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "You are the personal agent.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder
    });
    cleanups.push(() => runner.dispose());

    const thread = agentStore.getOrCreatePersonalThread();
    const wake = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: wake.id,
      content: { type: "text", text: "Check pending tasks" }
    });

    const observedUsage: number[] = [];
    await runner.runTurn({
      threadId: thread.id,
      wakeId: wake.id,
      target,
      signal: new AbortController().signal,
      onUsage: (n) => observedUsage.push(n)
    });

    // Live context meter receives single-step 90k, NOT cumulative 1.8M.
    expect(observedUsage).toEqual([90_000]);

    // Activity ledger keeps cumulative billed tokens, while metadata.contextInputTokens holds single-step context.
    const row = store.db
      .prepare("select input_tokens, cache_read_tokens, output_tokens, metadata_json from llm_calls where scope_id = ?")
      .get(thread.id) as {
        input_tokens: number;
        cache_read_tokens: number;
        output_tokens: number;
        metadata_json: string;
      };
    expect(row.input_tokens).toBe(1_800_000);
    expect(row.cache_read_tokens).toBe(1_700_000);
    expect(row.output_tokens).toBe(10_000);
    expect(JSON.parse(row.metadata_json).contextInputTokens).toBe(90_000);

    // Compaction planner reads 90_000 (< 500k threshold) instead of 1_800_000.
    expect(latestWakeTokenSignalForThread(store, thread.id).previousInputTokens).toBe(90_000);

    // AcpTaskRunner (background/side_chat/dream/extraction ACP) uses the same resolution.
    const taskRunner = new AcpTaskRunner({ clientManager, mcpServer });
    const taskUsage: number[] = [];
    const taskResult = await taskRunner.run({
      runId: "run_side_1",
      target,
      cwd: dir,
      purpose: "side_chat",
      scopeType: "side_chat",
      scopeId: "side_1",
      system: "Side chat assistant.",
      prompt: "Summarize status",
      recorder: createCallRecorder(target),
      signal: new AbortController().signal,
      onUsage: (n) => taskUsage.push(n)
    });

    expect(taskResult.contextTokens).toBe(90_000);
    expect(taskUsage).toEqual([90_000]);
    const taskRow = store.db
      .prepare("select input_tokens, metadata_json from llm_calls where scope_id = 'side_1'")
      .get() as { input_tokens: number; metadata_json: string };
    expect(taskRow.input_tokens).toBe(1_800_000);
    expect(JSON.parse(taskRow.metadata_json).contextInputTokens).toBe(90_000);
  });
});
