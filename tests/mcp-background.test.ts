import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { TOOL_CALL_STOPPED, type ToolContext } from "../src/server/modules/agent/tool-registry.js";
import { buildMcpTool, DEFAULT_MCP_FOREGROUND_MS, PERSONAL_MCP_FOREGROUND_MS } from "../src/server/modules/mcp/mcp-tool.js";
import type { McpService, McpToolExecutionOutput } from "../src/server/modules/mcp/mcp-service.js";
import { createBackgroundCommandService } from "../src/server/runtime/background-commands.js";
import { CommandLimitReached } from "../src/shared/command-messages.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { onCleanup } from "./helpers/cleanup.js";
import { freshStoresEnv, withTempDataDir } from "./helpers/fixtures.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setupScene(opts?: {
  callForScope?: McpService["callForScope"];
  foregroundMs?: number;
  canBackground?: (threadId: string) => boolean;
  perThreadLimit?: number;
}) {
  const env = freshStoresEnv("md-mcp-bg-");
  const data = withTempDataDir();
  onCleanup(() => data.restore());

  const tasks = new BackgroundTaskStore(env.store.db);
  const woken: Array<[string, string]> = [];
  const commands = createBackgroundCommandService({
    db: env.store.db,
    tasks,
    agentStore: env.agentStore,
    runner: { spawn: async () => null },
    dataDir: data.dataDir,
    sse: { emit: () => {} },
    wake: (threadId, reason) => {
      woken.push([threadId, reason]);
      return "wake_test";
    },
    ...(opts?.perThreadLimit !== undefined ? { limits: { perThread: opts.perThreadLimit } } : {})
  });
  onCleanup(() => commands.dispose());

  const personal = env.agentStore.getOrCreatePersonalThread();
  const service: Pick<McpService, "hasEnabledForScope" | "listForScope" | "listToolsForScope" | "callForScope"> = {
    hasEnabledForScope: () => true,
    listForScope: () => [],
    listToolsForScope: async () => ({ server: "deepwiki", tools: [] }),
    callForScope:
      opts?.callForScope ??
      (async () => ({ isError: false, text: "quick result", images: [] }))
  };

  const tool = buildMcpTool({
    service,
    scope: "personal",
    commands,
    foregroundMs: opts?.foregroundMs ?? 40,
    ...(opts?.canBackground ? { canBackground: opts.canBackground } : {})
  });

  const waitTask = async (taskId: string) => {
    for (let i = 0; i < 200; i++) {
      const task = tasks.get(taskId);
      if (task && task.status !== "running") return task;
      await pause(10);
    }
    return tasks.get(taskId)!;
  };

  const mail = (threadId = personal.id) =>
    (env.store.db
      .prepare("select content from agent_mailbox where thread_id = ? and source = 'command-result' order by rowid")
      .all(threadId) as Array<{ content: string }>)
      .map((row) => JSON.parse(row.content) as { text: string; metadata: Record<string, unknown> });

  return { env, tasks, commands, woken, personal, tool, waitTask, mail };
}

describe("mcp call auto-backgrounding", () => {
  test("fast MCP calls stay inline and never create a background task", async () => {
    const s = setupScene({
      foregroundMs: 120,
      callForScope: async () => ({ isError: false, text: "fast inline answer", images: [] })
    });
    const ctx = { threadId: s.personal.id, wakeId: "w1", scope: { kind: "personal" } } as unknown as ToolContext;

    const result = await s.tool.handler(
      { action: "call", server: "deepwiki", tool: "ask_wiki_question", arguments: { q: "hi" } },
      ctx
    );
    expect(result).toBe("fast inline answer");
    expect(s.tasks.listOpen("command")).toHaveLength(0);
    expect(s.woken).toHaveLength(0);
  });

  test("slow MCP call moves to background, survives foreground turn abort, writes output, and wakes parent thread", async () => {
    let finishCall!: (value: McpToolExecutionOutput) => void;
    let capturedSignal: AbortSignal | undefined;
    const s = setupScene({
      foregroundMs: 30,
      callForScope: (_scope, _server, _tool, _args, opts) => {
        capturedSignal = opts?.signal;
        return new Promise<McpToolExecutionOutput>((resolve) => {
          finishCall = resolve;
        });
      }
    });

    const turnAbort = new AbortController();
    const ctx = {
      threadId: s.personal.id,
      wakeId: "w2",
      signal: turnAbort.signal,
      scope: { kind: "personal" }
    } as unknown as ToolContext;

    const moved = (await s.tool.handler(
      { action: "call", server: "deepwiki", tool: "ask_wiki_question", arguments: { q: "slow" } },
      ctx
    )) as { taskId: string; status: string; outputPath: string; movedAfterMs: number; message: string };

    expect(moved.status).toBe("running");
    expect(moved.taskId).toMatch(/^task_/);
    expect(moved.movedAfterMs).toBe(30);
    expect(moved.message).toContain(moved.taskId);
    expect(capturedSignal?.aborted).toBe(false);

    // Aborting the foreground turn after handover must NOT cancel the adopted background MCP call.
    turnAbort.abort();
    expect(capturedSignal?.aborted).toBe(false);

    // Valid 1x1 PNG so image magic-byte detection and disk persistence are exercised end-to-end.
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    finishCall({
      isError: false,
      text: "deepwiki final answer\nline 2",
      images: [{ mimeType: "image/png", data: pngBase64 }]
    });

    const done = await s.waitTask(moved.taskId);
    expect(done.status).toBe("finished");
    expect(done.exitCode).toBe(0);
    expect(done.title).toBe("MCP: deepwiki/ask_wiki_question");
    expect(done.command).toBe("mcp call deepwiki/ask_wiki_question");
    const diskOutput = readFileSync(moved.outputPath, "utf8");
    expect(diskOutput).toContain("deepwiki final answer\nline 2");
    expect(diskOutput).toContain("Saved image(s) (use `read` to view):");
    const imagePathMatch = /- ([^\s]+mcp-img-[a-z0-9-]+\.png) \(image\/png, \d+ bytes\)/.exec(diskOutput);
    expect(imagePathMatch?.[1]).toBeTruthy();
    expect(readFileSync(imagePathMatch![1]!)).toEqual(Buffer.from(pngBase64, "base64"));
    expect(s.mail()[0]?.text).toContain("deepwiki final answer");
    expect(s.mail()[0]?.text).toContain(imagePathMatch![1]!);
    expect(s.woken).toEqual([[s.personal.id, "command-result"]]);
  });

  test("adopted MCP call that fails or returns isError records failed task and wakes parent", async () => {
    let failCall!: (err: Error) => void;
    const s = setupScene({
      foregroundMs: 25,
      callForScope: () =>
        new Promise<McpToolExecutionOutput>((_resolve, reject) => {
          failCall = reject;
        })
    });
    const ctx = { threadId: s.personal.id, wakeId: "w3", scope: { kind: "personal" } } as unknown as ToolContext;

    const moved = (await s.tool.handler(
      { action: "call", server: "internal", tool: "slow_query" },
      ctx
    )) as { taskId: string; outputPath: string };

    failCall(new Error("upstream 504 gateway timeout"));
    const done = await s.waitTask(moved.taskId);
    expect(done.status).toBe("failed");
    expect(done.exitCode).toBe(1);
    expect(readFileSync(moved.outputPath, "utf8")).toContain("upstream 504 gateway timeout");
    expect(s.mail()[0]?.text).toContain("upstream 504 gateway timeout");
    expect(s.woken).toEqual([[s.personal.id, "command-result"]]);
  });

  test("stopping an adopted MCP task aborts the underlying MCP signal and marks task stopped", async () => {
    let capturedSignal: AbortSignal | undefined;
    const s = setupScene({
      foregroundMs: 25,
      callForScope: (_scope, _server, _tool, _args, opts) => {
        capturedSignal = opts?.signal;
        // Intentionally never resolves on its own to prove stop settles immediately.
        return new Promise<McpToolExecutionOutput>(() => {});
      }
    });
    const ctx = { threadId: s.personal.id, wakeId: "w4", scope: { kind: "personal" } } as unknown as ToolContext;

    const moved = (await s.tool.handler(
      { action: "call", server: "deepwiki", tool: "hang" },
      ctx
    )) as { taskId: string };

    expect(capturedSignal?.aborted).toBe(false);
    s.commands.stop(moved.taskId, "user");
    expect(capturedSignal?.aborted).toBe(true);

    const stopped = await s.waitTask(moved.taskId);
    expect(stopped.status).toBe("stopped");
    expect(stopped.stoppedBy).toBe("user");
  });

  test("disposing BackgroundCommandService cancels pending PID-less MCP adapters", async () => {
    let capturedSignal: AbortSignal | undefined;
    const s = setupScene({
      foregroundMs: 25,
      callForScope: (_scope, _server, _tool, _args, opts) => {
        capturedSignal = opts?.signal;
        return new Promise<McpToolExecutionOutput>(() => {});
      }
    });
    const ctx = { threadId: s.personal.id, wakeId: "w_dispose", scope: { kind: "personal" } } as unknown as ToolContext;

    await s.tool.handler({ action: "call", server: "deepwiki", tool: "long_running" }, ctx);
    expect(capturedSignal?.aborted).toBe(false);

    s.commands.dispose();
    expect(capturedSignal?.aborted).toBe(true);
  });

  test("aborting foreground turn before foregroundMs cancels call and does not adopt", async () => {
    let capturedSignal: AbortSignal | undefined;
    const s = setupScene({
      foregroundMs: 500,
      callForScope: (_scope, _server, _tool, _args, opts) => {
        capturedSignal = opts?.signal;
        return new Promise<McpToolExecutionOutput>(() => {});
      }
    });
    const turnAbort = new AbortController();
    const ctx = {
      threadId: s.personal.id,
      wakeId: "w5",
      signal: turnAbort.signal,
      scope: { kind: "personal" }
    } as unknown as ToolContext;

    const pending = s.tool.handler({ action: "call", server: "deepwiki", tool: "slow" }, ctx);
    await pause(15);
    turnAbort.abort();

    await expect(pending).rejects.toThrow(TOOL_CALL_STOPPED);
    expect(capturedSignal?.aborted).toBe(true);
    expect(s.tasks.listOpen("command")).toHaveLength(0);
  });

  test("refusing adoption at the per-thread background limit cancels the call and returns stopped status", async () => {
    let capturedSignal: AbortSignal | undefined;
    const s = setupScene({
      foregroundMs: 20,
      callForScope: (_scope, _server, _tool, _args, opts) => {
        capturedSignal = opts?.signal;
        return new Promise<McpToolExecutionOutput>(() => {});
      }
    });
    const fullTool = buildMcpTool({
      service: {
        hasEnabledForScope: () => true,
        listForScope: () => [],
        listToolsForScope: async () => ({ server: "deepwiki", tools: [] }),
        callForScope: (_scope, _server, _tool, _args, opts) => {
          capturedSignal = opts?.signal;
          return new Promise<McpToolExecutionOutput>(() => {});
        }
      },
      scope: "personal",
      foregroundMs: 20,
      commands: {
        adopt: async () => {
          throw new CommandLimitReached(20);
        }
      }
    });
    const ctx = { threadId: s.personal.id, wakeId: "w6", scope: { kind: "personal" } } as unknown as ToolContext;

    const result = (await fullTool.handler(
      { action: "call", server: "deepwiki", tool: "slow" },
      ctx
    )) as { status: string; movedAfterMs: number; message: string };

    expect(result.status).toBe("stopped");
    expect(result.movedAfterMs).toBe(20);
    expect(result.message).toContain("20 background tasks");
    expect(capturedSignal?.aborted).toBe(true);
  });

  test("scope wiring configures 15s personal, 30s manager/worker, foreground-only subagent, and foreground-only side chat", async () => {
    const env = freshStoresEnv("md-mcp-bg-scopes-");
    const data = withTempDataDir();
    onCleanup(() => data.restore());

    const tasks = new BackgroundTaskStore(env.store.db);
    const fakeMcp = {
      hasEnabledForScope: () => true,
      listForScope: () => [],
      listToolsForScope: async () => ({ server: "deepwiki", tools: [] }),
      callForScope: async () => {
        await pause(20);
        return { isError: false, text: "side-chat-ok", images: [] };
      }
    } as unknown as McpService;

    const runtime = testAgentRuntime(env, { mcp: fakeMcp });
    onCleanup(() => runtime.dispose());

    const personalMcp = runtime.scopes.personal.toolDefinitions.find((t) => t.name === "mcp")!;
    const managerMcp = runtime.scopes.manager.toolDefinitions.find((t) => t.name === "mcp")!;
    const workerMcp = runtime.scopes.worker.toolDefinitions.find((t) => t.name === "mcp")!;

    expect(personalMcp.description).toContain(`${PERSONAL_MCP_FOREGROUND_MS / 1000} s`);
    expect(managerMcp.description).toContain(`${DEFAULT_MCP_FOREGROUND_MS / 1000} s`);
    expect(workerMcp.description).toContain(`${DEFAULT_MCP_FOREGROUND_MS / 1000} s`);

    // Subagent scope uses foreground-only MCP (never advertises or uses backgrounding).
    const parentPersonal = env.agentStore.getOrCreatePersonalThread();
    const childThread = env.agentStore.createSubagentThread("task_sub_mcp");
    tasks.create({
      id: "task_sub_mcp",
      parentThreadId: parentPersonal.id,
      childThreadId: childThread.id,
      type: "general",
      title: "Subagent MCP check",
      task: "check mcp"
    });
    const subDispatcher = runtime.scopes.subagent.dispatcherForThread!(childThread.id);
    const subMcp = subDispatcher.registry.definitions!.find((t) => t.name === "mcp")!;
    expect(subMcp.description).not.toContain("move to the background");

    // Side chat shares personal's prompt/tool definition for cache compatibility,
    // while `canBackground` keeps slow side_chat calls foreground-only even past foregroundMs.
    const sideThread = env.agentStore.createSideChatThread();
    let adoptCount = 0;
    const gatedTool = buildMcpTool({
      service: fakeMcp,
      scope: "personal",
      foregroundMs: 5,
      commands: {
        adopt: async () => {
          adoptCount += 1;
          throw new Error("should not adopt on side_chat");
        }
      },
      canBackground: (threadId) => env.agentStore.getThreadById(threadId)?.scope !== "side_chat"
    });
    const sideDirect = await gatedTool.handler(
      { action: "call", server: "deepwiki", tool: "ask" },
      { threadId: sideThread.id, wakeId: "w_side_direct", scope: { kind: "personal" } } as unknown as ToolContext
    );
    expect(sideDirect).toBe("side-chat-ok");
    expect(adoptCount).toBe(0);

    const sideRes = await runtime.scopes.side_chat.wrappedDispatcher.dispatch(
      { toolCallId: "tc_side", toolName: "mcp", args: { action: "call", server: "deepwiki", tool: "ask" } },
      { threadId: sideThread.id, wakeId: "w_side", scope: runtime.scopes.side_chat.buildToolScope(sideThread.id) }
    );
    expect(sideRes.isError).toBeFalsy();
    expect(sideRes.result).toBe("side-chat-ok");
    expect(tasks.listOpen("command")).toHaveLength(0);
  });
});
