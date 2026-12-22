import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { z } from "zod";
import type { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentUserMessageQueue, type QueuedUserMessage } from "../src/server/modules/agent/user-message-queue.js";
import { SqliteQueuedUserMessageStore } from "../src/server/modules/agent/queued-user-message-store.js";
import {
  AcpClientManager,
  probeAcpProvider,
  type AcpProcessSpawner,
  type ManagedAcpProcess
} from "../src/server/modules/acp/acp-client-manager.js";
import { createAcpPromptWatchdog } from "../src/server/modules/acp/acp-turn-helpers.js";
import { AcpSessionStore, acpBackendKey } from "../src/server/modules/acp/acp-session-store.js";
import { AcpTaskRunner } from "../src/server/modules/acp/acp-task-runner.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { fetchAcpQuota } from "../src/server/modules/acp/acp-quota.js";
import {
  CODEX_DISABLED_FLAGS,
  CODEX_DYNAMIC_TOOL_PREFIX,
  CODEX_THREAD_DISABLED_FEATURES,
  cancelCodexTurn,
  createCodexSession,
  diffCodexTokenUsage,
  forkCodexSession,
  getCodexActiveTurnLastError,
  normalizeCodexTurnError,
  prepareCodexAppServerArgs,
  releaseCodexSession,
  resolveCodexProfileModelCatalog,
  resumeCodexSession,
  runCodexTurn,
  steerCodexTurn,
  wireCodexAppServerHandlers,
  type CodexAppServerRuntime,
  type CodexJsonRpcConnection
} from "../src/server/modules/acp/codex-app-server.js";
import { toUserFacingError } from "../src/server/platform/errors.js";
import {
  countsAgainstModel,
  isContentRefusalLlmError,
  isCyberPolicyLlmError,
  isInputRejectedLlmError,
  isNonFallbackLlmError,
  isQuotaLlmError,
  isRetryableLlmError
} from "../src/server/modules/llm/retry-policy.js";
import { configFileProblems } from "../src/server/config/file-check.js";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
import { normalizeAcpProviderConfig } from "../src/server/config/normalizers.js";
import { type AcpProviderConfig } from "../src/shared/settings.js";

const FAKE_CODEX_APP_SERVER_SCRIPT = `
import * as readline from "node:readline";

const argv = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
let threadSeq = 0;
let turnSeq = 0;
const threads = new Map();
const unsubscribedThreadIds = [];
let activeTurn = null;
const pendingToolCalls = new Map();
let reqSeq = 1000;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

function sendServerRequest(method, params) {
  const id = ++reqSeq;
  return new Promise((resolve) => {
    pendingToolCalls.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  // Response to our server request (item/tool/call or approval)
  if (msg.id !== undefined && msg.method === undefined) {
    const resolver = pendingToolCalls.get(msg.id);
    if (resolver) {
      pendingToolCalls.delete(msg.id);
      resolver(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (method === "initialize") {
    if (process.env.FAKE_CODEX_INIT_LOG) {
      const fsMod = await import("node:fs");
      fsMod.appendFileSync(process.env.FAKE_CODEX_INIT_LOG, String(params?.clientInfo?.name ?? "") + "\\n");
    }
    send({ jsonrpc: "2.0", id, result: { userAgent: "fake-codex/0.173.0" } });
    return;
  }
  if (method === "initialized") return;

  if (method === "modelProvider/list") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        defaultProviderId: "openai",
        data: [
          { id: "gateway-1", name: "Gateway One" },
          { id: "openai", name: "OpenAI" },
          { id: "openrouter", name: "OpenRouter" }
        ]
      }
    });
    return;
  }

  if (method === "model/list") {
    if (process.env.FAKE_CODEX_NO_DEFAULT_EFFORT === "1") {
      send({ jsonrpc: "2.0", id, result: { data: [] } });
      return;
    }
    const catalogArgIdx = argv.findIndex((a, i) => a === "-c" && typeof argv[i + 1] === "string" && argv[i + 1].startsWith("model_catalog_json="));
    if (catalogArgIdx >= 0) {
      const rawVal = argv[catalogArgIdx + 1].slice("model_catalog_json=".length);
      const catalogPath = rawVal.startsWith('"') ? JSON.parse(rawVal) : rawVal;
      const fsMod = await import("node:fs");
      const catalog = JSON.parse(fsMod.readFileSync(catalogPath, "utf8"));
      const models = (catalog.models || []).map((m) => ({
        id: m.slug || m.id,
        inputModalities: ["text", "image"],
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }]
      }));
      send({ jsonrpc: "2.0", id, result: { data: models } });
      return;
    }
    const mp = params?.modelProvider ?? "openai";
    if (mp === "gateway-1") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          data: [
            {
              id: "gpt-gw-fast",
              inputModalities: ["text"],
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }]
            }
          ]
        }
      });
    } else {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          data: [
            {
              id: "gpt-6.2-sol",
              inputModalities: ["text", "image"],
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }]
            }
          ]
        }
      });
    }
    return;
  }

  if (method === "account/rateLimits/read") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            planType: "pro",
            primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1800000000 },
            secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: 1800500000 }
          }
        }
      }
    });
    return;
  }

  if (method === "config/read") {
    const cfg = {
      ...(process.env.FAKE_CODEX_NO_DEFAULT_EFFORT === "1" ? {} : { model_reasoning_effort: "medium" }),
      mcp_servers: {
        user_mcp: { command: "echo", args: [] },
        "dotted.mcp": { command: "echo", args: [] }
      }
    };
    send({
      jsonrpc: "2.0",
      id,
      result: { config: cfg }
    });
    return;
  }

  if (method === "thread/start") {
    const threadId = "codex_thr_" + (++threadSeq);
    if (process.env.FAKE_CODEX_THREAD_LOG) {
      const fsMod = await import("node:fs");
      fsMod.appendFileSync(
        process.env.FAKE_CODEX_THREAD_LOG,
        JSON.stringify({ threadId, config: params?.config ?? null }) + "\\n"
      );
    }
    const defaultEff = process.env.FAKE_CODEX_NO_DEFAULT_EFFORT === "1" ? null : "medium";
    threads.set(threadId, {
      id: threadId,
      params,
      argv,
      turns: 0,
      effectiveEffort: defaultEff,
      cumInput: 0,
      cumCached: 0,
      cumOutput: 0
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { thread: { id: threadId }, model: params?.model ?? "gpt-6.2-sol", reasoningEffort: defaultEff }
    });
    return;
  }

  if (method === "thread/unsubscribe") {
    if (params?.threadId) {
      unsubscribedThreadIds.push(params.threadId);
      threads.delete(params.threadId);
    }
    send({ jsonrpc: "2.0", id, result: { status: "unsubscribed" } });
    return;
  }

  if (method === "turn/interrupt") {
    if (activeTurn && activeTurn.turnId === params?.turnId) {
      activeTurn.interrupted = true;
      const t = activeTurn;
      activeTurn = null;
      send({ jsonrpc: "2.0", id, result: {} });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: t.threadId, turn: { id: t.turnId, status: "interrupted", error: null } }
      });
      return;
    }
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "turn/start") {
    const thread = threads.get(params.threadId);
    const turnId = "codex_turn_" + (++turnSeq);
    thread.turns += 1;
    if (params.effort) thread.effectiveEffort = params.effort;
    send({ jsonrpc: "2.0", id, result: { turn: { id: turnId } } });
    send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: thread.id, turn: { id: turnId } } });

    const textInput = (params.input ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\\n");
    const hasImage = (params.input ?? []).some((b) => b.type === "image" && typeof b.url === "string" && b.url.startsWith("data:"));

    if (textInput.includes("WAIT_FOR_INTERRUPT")) {
      activeTurn = { threadId: thread.id, turnId, interrupted: false };
      return;
    }

    if (textInput.includes("TRY_BUILTIN_PATCH") && !textInput.includes("policy gate")) {
      const approval = await sendServerRequest("item/fileChange/requestApproval", { threadId: thread.id, turnId, itemId: "fc_1" });
      if (approval?.decision === "decline") {
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: { threadId: thread.id, turn: { id: turnId, status: "completed", error: null } }
        });
        return;
      }
    }

    if (textInput.includes("FAIL_AFTER_USAGE")) {
      thread.cumInput += 1200;
      thread.cumCached += 300;
      thread.cumOutput += 80;
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: thread.id,
          turnId,
          tokenUsage: {
            total: { inputTokens: thread.cumInput, cachedInputTokens: thread.cumCached, cacheWriteInputTokens: 0, outputTokens: thread.cumOutput, reasoningOutputTokens: 20, totalTokens: thread.cumInput + thread.cumOutput },
            last: { inputTokens: 700, cachedInputTokens: 300, cacheWriteInputTokens: 0, outputTokens: 80, reasoningOutputTokens: 20, totalTokens: 780 },
            modelContextWindow: 475000
          }
        }
      });
      send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: thread.id, turn: { id: turnId, status: "failed", error: { message: "upstream 502", codexErrorInfo: "other" } } }
      });
      return;
    }

    if (textInput.includes("CALL_ECHO")) {
      const registeredTools = (thread.params.dynamicTools ?? []).map((t) => t.name);
      const res = await sendServerRequest("item/tool/call", {
        threadId: thread.id,
        turnId,
        callId: "call_1",
        namespace: null,
        tool: "mandate_echo_tool",
        arguments: {
          msg: "hi",
          tier: params.serviceTier ?? "",
          effort: thread.effectiveEffort,
          provider: thread.params.modelProvider ?? "",
          threadModel: thread.params.model ?? "",
          registeredTools,
          baseInstructions: thread.params.baseInstructions ?? "",
          ephemeral: Boolean(thread.params.ephemeral),
          hasDisableShell: thread.argv.includes("shell_tool"),
          hasDisableGoals: thread.argv.includes("goals"),
          hasDisableUpdatePlan: thread.argv.includes("tools.update_plan.enabled=false"),
          disabledMcp: thread.params.config?.mcp_servers ?? null,
          hasImage
        }
      });
      const returnedText = (res?.contentItems ?? []).map((c) => c.type === "inputText" ? c.text : c.type).join("|");
      thread.cumInput += 1000;
      thread.cumCached += thread.turns > 1 ? 800 : 0;
      thread.cumOutput += 50;
      send({
        jsonrpc: "2.0",
        method: "thread/tokenUsage/updated",
        params: {
          threadId: thread.id,
          turnId,
          tokenUsage: {
            total: { inputTokens: thread.cumInput, cachedInputTokens: thread.cumCached, cacheWriteInputTokens: 0, outputTokens: thread.cumOutput, reasoningOutputTokens: 10, totalTokens: thread.cumInput + thread.cumOutput },
            last: { inputTokens: 1000, cachedInputTokens: thread.turns > 1 ? 800 : 0, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050 },
            modelContextWindow: 475000
          }
        }
      });
      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { threadId: thread.id, turnId, itemId: "m_" + turnId, delta: "TOOL:" + returnedText } });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: thread.id, turn: { id: turnId, status: "completed", error: null } } });
      return;
    }

    thread.cumInput += 400;
    thread.cumCached += 300;
    thread.cumOutput += 25;
    send({
      jsonrpc: "2.0",
      method: "thread/tokenUsage/updated",
      params: {
        threadId: thread.id,
        turnId,
        tokenUsage: {
          total: { inputTokens: thread.cumInput, cachedInputTokens: thread.cumCached, cacheWriteInputTokens: 0, outputTokens: thread.cumOutput, reasoningOutputTokens: 0, totalTokens: thread.cumInput + thread.cumOutput },
          last: { inputTokens: 400, cachedInputTokens: 300, cacheWriteInputTokens: 0, outputTokens: 25, reasoningOutputTokens: 0, totalTokens: 425 },
          modelContextWindow: 475000
        }
      }
    });
      send({
        jsonrpc: "2.0",
        method: "item/agentMessage/delta",
        params: {
          threadId: thread.id,
          turnId,
          itemId: "m_" + turnId,
          delta: "REPLY thread=" + thread.id + " turn=" + thread.turns + " model=" + (params.model ?? "") + " tier=" + (params.serviceTier ?? "") + " effort=" + (thread.effectiveEffort ?? "none") + " sentEffort=" + (params.effort ?? "") + " unsub=" + unsubscribedThreadIds.join(",")
        }
      });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: thread.id, turn: { id: turnId, status: "completed", error: null } } });
  }
});
`;

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-codex-app-server-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeFakeCodexScript(dir: string): string {
  const scriptPath = path.join(dir, "fake-codex.mjs");
  fs.writeFileSync(scriptPath, FAKE_CODEX_APP_SERVER_SCRIPT, "utf8");
  return scriptPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("codex app-server helpers & config", () => {
  test("resolveCodexProfileModelCatalog reads model_catalog_json from matching profile TOML and respects overrides", () => {
    const homeDir = makeTempDir();
    const codexDir = path.join(homeDir, ".codex");
    const catalogsDir = path.join(codexDir, "model-catalogs");
    fs.mkdirSync(catalogsDir, { recursive: true });
    const catalogA = path.join(catalogsDir, "gateway.json");
    const catalogB = path.join(catalogsDir, "other.json");
    fs.writeFileSync(catalogA, JSON.stringify({ models: [{ slug: "custom/model-pro" }] }));
    fs.writeFileSync(catalogB, JSON.stringify({ models: [{ slug: "other/model" }] }));

    // Direct <provider>.config.toml match with inline comment and trailing table
    fs.writeFileSync(
      path.join(codexDir, "gateway-1.config.toml"),
      [
        'model = "custom/model-pro"',
        'model_provider = "gateway-1"',
        `model_catalog_json = "${catalogA}" # custom catalog`,
        "",
        "[features]",
        'model_catalog_json = "/ignored/in/table.json"'
      ].join("\n")
    );
    expect(resolveCodexProfileModelCatalog("gateway-1", { homeDir })).toBe(catalogA);

    // Direct match is skipped for default "openai" even if openai.config.toml exists
    fs.writeFileSync(
      path.join(codexDir, "openai.config.toml"),
      `model_catalog_json = "${catalogA}"\n`
    );
    expect(resolveCodexProfileModelCatalog("openai", { homeDir })).toBeNull();

    // Non-existent catalog file is ignored so codex app-server does not crash on startup
    fs.writeFileSync(
      path.join(codexDir, "missing-cat.config.toml"),
      'model_provider = "missing-cat"\nmodel_catalog_json = "/does/not/exist.json"\n'
    );
    expect(resolveCodexProfileModelCatalog("missing-cat", { homeDir })).toBeNull();

    // Fallback scan finds profile whose filename differs from model_provider (with relative path)
    fs.writeFileSync(
      path.join(codexDir, "work-profile.config.toml"),
      'model_provider = "corp-gw"\nmodel_catalog_json = \'model-catalogs/gateway.json\'\n'
    );
    expect(resolveCodexProfileModelCatalog("corp-gw", { homeDir })).toBe(catalogA);

    // Ambiguous fallback profiles pointing to different catalogs return null
    fs.writeFileSync(
      path.join(codexDir, "dup-1.config.toml"),
      `model_provider = "ambig"\nmodel_catalog_json = "${catalogA}"\n`
    );
    fs.writeFileSync(
      path.join(codexDir, "dup-2.config.toml"),
      `model_provider = "ambig"\nmodel_catalog_json = "${catalogB}"\n`
    );
    expect(resolveCodexProfileModelCatalog("ambig", { homeDir })).toBeNull();

    // Explicit -c model_catalog_json override in config.args is preserved without injecting a second one
    const cfg: AcpProviderConfig = {
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: "gateway-1"
    };
    const injectedProbe = prepareCodexAppServerArgs(cfg, "probe", { homeDir });
    expect(injectedProbe).toEqual([
      "app-server",
      "--listen",
      "stdio://",
      "-c",
      `model_catalog_json=${JSON.stringify(catalogA)}`
    ]);

    const injectedSession = prepareCodexAppServerArgs(cfg, "session", { homeDir });
    expect(injectedSession).toContain(`model_catalog_json=${JSON.stringify(catalogA)}`);

    const explicitOverrideCfg: AcpProviderConfig = {
      ...cfg,
      args: ["app-server", "--listen", "stdio://", "-c", `model_catalog_json=${catalogB}`]
    };
    const preserved = prepareCodexAppServerArgs(explicitOverrideCfg, "probe", { homeDir });
    expect(preserved).toEqual(explicitOverrideCfg.args);

    // CODEX_HOME env override takes precedence over homeDir/.codex
    const customCodexHome = makeTempDir();
    fs.writeFileSync(
      path.join(customCodexHome, "gateway-1.config.toml"),
      `model_provider = "gateway-1"\nmodel_catalog_json = "${catalogB}"\n`
    );
    expect(
      resolveCodexProfileModelCatalog("gateway-1", {
        homeDir,
        env: { CODEX_HOME: customCodexHome }
      })
    ).toBe(catalogB);
  });

  test("probeAcpProvider injects profile model_catalog_json for custom Codex provider", async () => {
    const homeDir = makeTempDir();
    const codexDir = path.join(homeDir, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const catalogPath = path.join(codexDir, "custom-catalog.json");
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({
        models: [{ slug: "custom/model-pro" }, { slug: "custom/model-fast" }]
      })
    );
    fs.writeFileSync(
      path.join(codexDir, "gateway-1.config.toml"),
      `model_provider = "gateway-1"\nmodel_catalog_json = "${catalogPath}"\n`
    );
    const scriptPath = writeFakeCodexScript(homeDir);
    const probed = await probeAcpProvider(
      {
        preset: "codex",
        command: process.execPath,
        args: [scriptPath],
        modelProvider: "gateway-1"
      },
      { homeDir }
    );
    expect(probed.models.map((m) => m.id)).toEqual(["custom/model-pro", "custom/model-fast"]);
    expect(probed.agentVersion).toBe("0.173.0");
  });

  test("Codex 0.179+ lockdown keeps removed flags off CLI, disables new host features per-thread, locks approvalsReviewer, and declines MCP elicitations", async () => {
    const cfg: AcpProviderConfig = {
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: "openai"
    };
    const sessionArgs = prepareCodexAppServerArgs(cfg, "session");
    expect(sessionArgs).not.toContain("skill_search");
    for (const flag of CODEX_DISABLED_FLAGS) {
      expect(sessionArgs).toContain(flag);
    }

    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const responses: Array<{ id: string | number; result: unknown }> = [];
    let serverRequestHandler:
      | ((id: string | number, method: string, params: Record<string, unknown>) => Promise<void> | void)
      | null = null;

    const fakeRpc = {
      closed: new Promise<void>(() => {}),
      onNotification: () => () => {},
      setServerRequestHandler(
        fn: (id: string | number, method: string, params: Record<string, unknown>) => Promise<void> | void
      ) {
        serverRequestHandler = fn;
      },
      respond(id: string | number, result: unknown) {
        responses.push({ id, result });
      },
      respondError() {},
      async request(method: string, params: Record<string, unknown>) {
        sentRequests.push({ method, params });
        if (method === "config/read") return { config: { mcp_servers: {} } };
        if (method === "thread/start") return { thread: { id: "thr_lock_1" }, model: "gpt-6.3-astra", reasoningEffort: "medium" };
        if (method === "thread/resume") return { thread: { id: "thr_lock_1" }, model: "gpt-6.3-astra", reasoningEffort: "medium" };
        if (method === "thread/fork") return { thread: { id: "thr_lock_2" }, model: "gpt-6.3-astra", reasoningEffort: "medium" };
        return {};
      }
    } as unknown as CodexJsonRpcConnection;

    const runtime: CodexAppServerRuntime = {
      rpc: fakeRpc,
      sessions: new Map(),
      defaultEffortByModel: new Map(),
      loadedDefaultEffortsForProvider: new Set()
    };
    const rejections: string[] = [];
    const rejectionListeners = new Map<string, Set<(label: string) => void>>([
      ["thr_lock_1", new Set([(label) => rejections.push(label)])]
    ]);
    wireCodexAppServerHandlers(runtime, new Map(), rejectionListeners);

    await createCodexSession(runtime, cfg, { cwd: "/tmp" });
    await resumeCodexSession(runtime, cfg, { threadId: "thr_lock_1", cwd: "/tmp" });
    await forkCodexSession(runtime, cfg, { sourceThreadId: "thr_lock_1", cwd: "/tmp" });

    for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
      const req = sentRequests.find((r) => r.method === method);
      expect(req?.params.approvalsReviewer).toBe("user");
      const features = (req?.params.config as Record<string, unknown> | undefined)?.features as
        | Record<string, unknown>
        | undefined;
      expect(features).toBeDefined();
      for (const flag of CODEX_THREAD_DISABLED_FEATURES) {
        expect(features?.[flag]).toBe(false);
      }
    }

    expect(serverRequestHandler).not.toBeNull();
    await serverRequestHandler!(77, "mcpServer/elicitation/request", { threadId: "thr_lock_1", serverName: "ext" });
    expect(rejections).toEqual(["mcp elicitation"]);
    expect(responses).toEqual([
      { id: 77, result: { action: "decline", content: null, _meta: null } }
    ]);
  });

  test("diffCodexTokenUsage computes incremental turn usage and normalizeCodexTurnError attaches status", () => {
    const usage = diffCodexTokenUsage(
      { inputTokens: 2500, cachedInputTokens: 1800, cacheWriteInputTokens: 0, outputTokens: 120, reasoningOutputTokens: 30, totalTokens: 2620 },
      { inputTokens: 1000, cachedInputTokens: 500, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 10, totalTokens: 1050 }
    );
    expect(usage).toEqual({
      inputTokens: 1500,
      cachedReadTokens: 1300,
      outputTokens: 70,
      thoughtTokens: 20,
      totalTokens: 1570
    });

    const err = normalizeCodexTurnError({
      message: "Rate limit hit",
      codexErrorInfo: "rateLimitExceeded"
    }) as Error & { status?: number; code?: string };
    expect(err.message).toBe("Rate limit hit");
    expect(err.status).toBe(429);
    expect(err.code).toBe("rateLimitExceeded");

    const retry422 = normalizeCodexTurnError({
      message: "Reconnecting... 1/10",
      codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 422 } },
      additionalDetails: "unexpected status 422 Unprocessable Entity: client not allowed"
    });
    expect(retry422.message).toBe("unexpected status 422 Unprocessable Entity: client not allowed");
    expect(retry422.status).toBe(422);
    expect(retry422.code).toBe("responseStreamDisconnected");

    const modelMissing = normalizeCodexTurnError({
      message: "Model unavailable",
      codexErrorInfo: "modelNotFound",
      additionalDetails: "unknown model id"
    });
    expect(modelMissing.message).toBe("Model unavailable: unknown model id");
    expect(modelMissing.status).toBe(404);

    for (const code of [
      "sessionBudgetExceeded",
      "apiKeySpendLimitExceeded",
      "projectSpendLimitExceeded",
      "organizationSpendLimitExceeded",
      "gatewaySpendLimitExceeded"
    ]) {
      const spendErr = normalizeCodexTurnError({ message: "Budget exhausted", codexErrorInfo: code });
      expect(spendErr.status).toBe(429);
      expect(spendErr.code).toBe(code);
      expect(toUserFacingError(spendErr).category).toBe("rate_limited");
      expect(isQuotaLlmError(spendErr)).toBe(true);
    }

    const flexErr = normalizeCodexTurnError({ message: "Flex tier busy", codexErrorInfo: "flexUnavailable" });
    expect(flexErr.status).toBe(503);
    expect(isRetryableLlmError(flexErr)).toBe(true);

    const cyberErr = normalizeCodexTurnError({ message: "Blocked", codexErrorInfo: "cyberPolicy" });
    expect(cyberErr.status).toBeUndefined();
    expect(toUserFacingError(cyberErr).category).toBe("content_flagged");
    expect(isCyberPolicyLlmError(cyberErr)).toBe(true);
    expect(countsAgainstModel(cyberErr)).toBe(false);

    for (const code of ["bioPolicy", "misalignmentPolicyViolation"]) {
      const refusalErr = normalizeCodexTurnError({ message: "Refused", codexErrorInfo: code });
      expect(refusalErr.status).toBeUndefined();
      expect(toUserFacingError(refusalErr).category).toBe("content_flagged");
      expect(isContentRefusalLlmError(refusalErr)).toBe(true);
      expect(isRetryableLlmError(refusalErr)).toBe(false);
      expect(countsAgainstModel(refusalErr)).toBe(false);
    }

    const ctxErr = normalizeCodexTurnError({ message: "Prompt too big", codexErrorInfo: "contextWindowExceeded" });
    expect(toUserFacingError(ctxErr).category).toBe("context_too_large");
    expect(isInputRejectedLlmError(ctxErr)).toBe(true);
    expect(isNonFallbackLlmError(ctxErr)).toBe(true);
  });

  test("error notifications fail fast on non-retryable 4xx retries and attach lastError on retryable timeouts", async () => {
    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const notifListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
    let turnSeq = 0;

    const fakeRpc = {
      closed: new Promise<void>(() => {}),
      onNotification(fn: (method: string, params: Record<string, unknown>) => void) {
        notifListeners.add(fn);
        return () => notifListeners.delete(fn);
      },
      setServerRequestHandler() {},
      async request(method: string, params: Record<string, unknown>) {
        sentRequests.push({ method, params });
        if (method === "config/read") return { config: { mcp_servers: {} } };
        if (method === "thread/start") return { thread: { id: "thr_err" }, model: "model-a", reasoningEffort: null };
        if (method === "turn/start") return { turn: { id: `turn_${++turnSeq}` } };
        if (method === "turn/interrupt") {
          queueMicrotask(() => {
            for (const fn of notifListeners) {
              fn("turn/completed", {
                threadId: "thr_err",
                turn: { id: params.turnId, status: "interrupted", error: null }
              });
            }
          });
          return {};
        }
        return {};
      }
    } as unknown as CodexJsonRpcConnection;

    const runtime: CodexAppServerRuntime = {
      rpc: fakeRpc,
      sessions: new Map(),
      defaultEffortByModel: new Map(),
      loadedDefaultEffortsForProvider: new Set()
    };
    wireCodexAppServerHandlers(runtime, new Map(), new Map());

    const session = await createCodexSession(
      runtime,
      { preset: "codex", command: "codex", args: [], modelProvider: "gateway-1" },
      { cwd: "/tmp", model: "model-a" }
    );

    // 1. Non-retryable HTTP 422 during willRetry=true interrupts immediately and rejects with the real error.
    const turn1 = runCodexTurn(runtime, session.threadId, [{ type: "text", text: "hi" }]);
    await new Promise((r) => setTimeout(r, 10));
    for (const fn of notifListeners) {
      fn("error", {
        threadId: "thr_err",
        turnId: "turn_1",
        willRetry: true,
        error: {
          message: "Reconnecting... 1/10",
          codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 422 } },
          additionalDetails: "unexpected status 422 Unprocessable Entity: upstream rejected client"
        }
      });
    }
    let caught422: (Error & { status?: number; code?: string }) | null = null;
    try {
      await turn1;
    } catch (err) {
      caught422 = err as Error & { status?: number; code?: string };
    }
    expect(caught422?.status).toBe(422);
    expect(caught422?.code).toBe("responseStreamDisconnected");
    expect(caught422?.message).toContain("upstream rejected client");
    expect(sentRequests.filter((r) => r.method === "turn/interrupt")).toHaveLength(1);
    expect(session.activeTurn).toBeNull();

    // 2. Retryable HTTP 409/425/503 do not fail fast; if watchdog times out, it surfaces the recorded upstream error.
    const turn2 = runCodexTurn(runtime, session.threadId, [{ type: "text", text: "retry me" }]);
    turn2.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    for (const status of [409, 425, 503]) {
      for (const fn of notifListeners) {
        fn("error", {
          threadId: "thr_err",
          turnId: "turn_2",
          willRetry: true,
          error: {
            message: "Reconnecting... 1/10",
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: status } },
            additionalDetails: `unexpected status ${status} Service Unavailable`
          }
        });
      }
    }
    expect(sentRequests.filter((r) => r.method === "turn/interrupt")).toHaveLength(1);
    expect(getCodexActiveTurnLastError(runtime, "thr_err")?.status).toBe(503);

    const managed = { codex: runtime } as unknown as ManagedAcpProcess;
    const watchdog = createAcpPromptWatchdog({
      clientManager: {
        cancel: async () => {},
        terminateProcess: () => {}
      },
      managed,
      sessionId: "thr_err",
      signal: new AbortController().signal,
      cancelGraceMs: 50,
      idleTimeoutMs: 25,
      idleTimeoutMessage: "ACP prompt timed out after 25ms without activity"
    });
    watchdog.resetIdleTimer();
    let timeoutErr: (Error & { status?: number; code?: string }) | null = null;
    try {
      await watchdog.stallPromise;
    } catch (err) {
      timeoutErr = err as Error & { status?: number; code?: string };
    } finally {
      watchdog.dispose();
    }
    expect(timeoutErr?.message).toContain("ACP prompt timed out after 25ms without activity");
    expect(timeoutErr?.message).toContain("unexpected status 503 Service Unavailable");
    expect(timeoutErr?.status).toBe(503);
    expect(timeoutErr?.code).toBe("responseStreamDisconnected");
    releaseCodexSession(runtime, "thr_err", false);
  });

  test("cancelCodexTurn during uncached model/list cancels cleanly without calling turn/start", async () => {
    const sentMethods: string[] = [];
    let releaseModelList: (() => void) | null = null;
    const notifListeners = new Set<(method: string, params: Record<string, unknown>) => void>();

    const fakeRpc = {
      closed: new Promise<void>(() => {}),
      onNotification(fn: (method: string, params: Record<string, unknown>) => void) {
        notifListeners.add(fn);
        return () => notifListeners.delete(fn);
      },
      setServerRequestHandler() {},
      async request(method: string) {
        sentMethods.push(method);
        if (method === "config/read") {
          return { config: { mcp_servers: {} } };
        }
        if (method === "thread/start") {
          return { thread: { id: "thr_cancel" }, model: "model-a", reasoningEffort: "medium" };
        }
        if (method === "model/list") {
          await new Promise<void>((resolve) => {
            releaseModelList = resolve;
          });
          return { data: [{ id: "model-a", defaultReasoningEffort: "medium" }] };
        }
        if (method === "turn/start") {
          queueMicrotask(() => {
            for (const fn of notifListeners) {
              fn("turn/completed", { threadId: "thr_cancel", turn: { id: "turn_1", status: "completed", error: null } });
            }
          });
          return { turn: { id: "turn_1" } };
        }
        return {};
      }
    } as unknown as CodexJsonRpcConnection;

    const runtime: CodexAppServerRuntime = {
      rpc: fakeRpc,
      sessions: new Map(),
      defaultEffortByModel: new Map(),
      loadedDefaultEffortsForProvider: new Set()
    };
    wireCodexAppServerHandlers(runtime, new Map(), new Map());

    const session = await createCodexSession(
      runtime,
      { preset: "codex", command: "codex", args: [], modelProvider: "openai" },
      { cwd: "/tmp", model: "model-a" }
    );

    // First turn sets sticky effort so the second turn must query model/list for provider-default.
    session.desiredModel = "model-a";
    session.desiredEffort = "high";
    await runCodexTurn(runtime, session.threadId, [{ type: "text", text: "t1" }]);
    const startsBeforeCancel = sentMethods.filter((m) => m === "turn/start").length;

    // Second turn triggers uncached model/list; cancel arrives while model/list is still pending.
    session.desiredEffort = "provider-default";
    const pendingTurn = runCodexTurn(runtime, session.threadId, [{ type: "text", text: "t2" }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseModelList).not.toBeNull();
    await cancelCodexTurn(runtime, session.threadId);
    releaseModelList!();

    const result = await pendingTurn;
    expect(result.stopReason).toBe("cancelled");
    expect(sentMethods.filter((m) => m === "turn/start").length).toBe(startsBeforeCancel);
    expect(sentMethods.includes("turn/interrupt")).toBe(false);
    expect(session.activeTurn).toBeNull();
  });

  test("steerCodexTurn sends turn/steer with expectedTurnId after turn ready and degrades cleanly on rejection or cancel", async () => {
    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const notifListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
    let releaseTurnStart: (() => void) | null = null;
    let rejectSteer: "none" | "rpc" | "timeout" = "none";

    const fakeRpc = {
      closed: new Promise<void>(() => {}),
      onNotification(fn: (method: string, params: Record<string, unknown>) => void) {
        notifListeners.add(fn);
        return () => notifListeners.delete(fn);
      },
      setServerRequestHandler() {},
      async request(method: string, params: Record<string, unknown>) {
        sentRequests.push({ method, params });
        if (method === "config/read") return { config: { mcp_servers: {} } };
        if (method === "thread/start") return { thread: { id: "thr_steer" }, model: "model-a", reasoningEffort: null };
        if (method === "turn/start") {
          await new Promise<void>((resolve) => {
            releaseTurnStart = resolve;
          });
          return { turn: { id: "turn_steer_1" } };
        }
        if (method === "turn/steer") {
          if (rejectSteer === "rpc") {
            throw Object.assign(new Error("activeTurnNotSteerable"), { code: -32600 });
          }
          if (rejectSteer === "timeout") {
            throw new Error("Codex app-server turn/steer timed out after 5000ms");
          }
          return { turnId: params.expectedTurnId };
        }
        if (method === "turn/interrupt") {
          queueMicrotask(() => {
            for (const fn of notifListeners) {
              fn("turn/completed", { threadId: "thr_steer", turn: { id: params.turnId, status: "interrupted", error: null } });
            }
          });
          return {};
        }
        return {};
      }
    } as unknown as CodexJsonRpcConnection;

    const runtime: CodexAppServerRuntime = {
      rpc: fakeRpc,
      sessions: new Map(),
      defaultEffortByModel: new Map(),
      loadedDefaultEffortsForProvider: new Set()
    };
    wireCodexAppServerHandlers(runtime, new Map(), new Map());

    const session = await createCodexSession(
      runtime,
      { preset: "codex", command: "codex", args: [], modelProvider: "openai" },
      { cwd: "/tmp", model: "model-a" }
    );

    // No active turn yet -> returns { steered: false } without RPC.
    expect(await steerCodexTurn(runtime, session.threadId, [{ type: "text", text: "early" }])).toEqual({ steered: false });

    let readyCalls = 0;
    const turnPromise = runCodexTurn(runtime, session.threadId, [{ type: "text", text: "initial" }], {
      onTurnReady: () => { readyCalls++; }
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(releaseTurnStart).not.toBeNull();

    // Before turnId arrives -> returns { steered: false } without RPC.
    expect(await steerCodexTurn(runtime, session.threadId, [{ type: "text", text: "before turnId" }])).toEqual({ steered: false });
    expect(sentRequests.filter((r) => r.method === "turn/steer")).toHaveLength(0);

    // Emit turn/started notification and then resolve turn/start: onTurnReady must fire exactly once.
    for (const fn of notifListeners) {
      fn("turn/started", { threadId: "thr_steer", turn: { id: "turn_steer_1" } });
    }
    releaseTurnStart!();
    await new Promise((r) => setTimeout(r, 10));
    expect(readyCalls).toBe(1);

    // Active turn with turnId -> sends turn/steer with text + image blocks.
    const steered = await steerCodexTurn(runtime, session.threadId, [
      { type: "text", text: "change course" },
      { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
    ]);
    expect(steered).toEqual({ steered: true, turnId: "turn_steer_1" });
    const steerReq = sentRequests.find((r) => r.method === "turn/steer");
    expect(steerReq?.params).toEqual({
      threadId: "thr_steer",
      expectedTurnId: "turn_steer_1",
      input: [
        { type: "text", text: "change course", text_elements: [] },
        { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" }
      ]
    });

    // Explicit JSON-RPC rejection returns { steered: false } (not indeterminate);
    // timeout/transport failure returns { steered: false, indeterminate: true }.
    rejectSteer = "rpc";
    expect(await steerCodexTurn(runtime, session.threadId, [{ type: "text", text: "rejected" }])).toEqual({ steered: false });
    rejectSteer = "timeout";
    expect(await steerCodexTurn(runtime, session.threadId, [{ type: "text", text: "timed out" }])).toEqual({ steered: false, indeterminate: true });

    // Once cancelled, steerCodexTurn refuses without sending an RPC.
    rejectSteer = "none";
    const steerCountBeforeCancel = sentRequests.filter((r) => r.method === "turn/steer").length;
    await cancelCodexTurn(runtime, session.threadId);
    expect(await steerCodexTurn(runtime, session.threadId, [{ type: "text", text: "after cancel" }])).toEqual({ steered: false });
    expect(sentRequests.filter((r) => r.method === "turn/steer")).toHaveLength(steerCountBeforeCancel);
    expect((await turnPromise).stopReason).toBe("cancelled");
  });

});

describe("codex app-server live subprocess integration (fake server)", () => {
  test("fetchAcpQuota reads Codex rate limits for openai preset", async () => {
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);
    const quota = await fetchAcpQuota({
      preset: "codex",
      command: process.execPath,
      args: [script],
      modelProvider: "openai"
    });
    expect(quota.groupName).toBe("Codex Pro");
    expect(quota.buckets.map((b) => [b.window, b.remainingPercent])).toEqual([
      ["5h", 65],
      ["weekly", 45]
    ]);
  });

  test("AcpTurnRunner runs dynamicTools, warm multi-turn reuse, built-in denial recovery, and interrupt", async () => {
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const thread = agentStore.getOrCreatePersonalThread();
    const recordedCalls: Array<{ status: string; usage?: unknown }> = [];
    const dispatchedCalls: Array<{ toolName: string; args: Record<string, unknown> }> = [];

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
          dispatchedCalls.push({ toolName: call.toolName, args });
          return {
            result: {
              type: "view_image_result",
              message: `echoed:${String(args.msg)}`,
              image: {
                mediaType: "image/png",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
              }
            }
          };
        }
      }),
      createCallRecorder: () =>
        ({
          startCall: () => `call_${recordedCalls.length + 1}`,
          finishCall: (_id: string | null, opts: { status: string; usage?: unknown }) => {
            recordedCalls.push({ status: opts.status, usage: opts.usage });
          }
        }) as unknown as AgentLlmCallRecorder
    });

    const target: ResolvedProviderConfig = {
      providerName: "codex-cli",
      provider: "acp",
      providerType: "acp",
      model: "gpt-6.2-sol",
      modelRef: "codex-cli/gpt-6.2-sol",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "high",
      serviceTier: "priority",
      acp: {
        preset: "codex",
        command: process.execPath,
        args: [script],
        modelProvider: "gateway-1"
      }
    };

    try {
      // Turn 1: dynamicTool call with image return + lockdown args check
      const msg1 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "CALL_ECHO" }
      });
      const wake1 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg1.id });
      await runner.runTurn({
        threadId: thread.id,
        wakeId: wake1.id,
        target,
        signal: new AbortController().signal
      });
      expect(dispatchedCalls.length).toBe(1);
      expect(dispatchedCalls[0]?.toolName).toBe("echo_tool");
      expect(dispatchedCalls[0]?.args).toMatchObject({
        msg: "hi",
        tier: "priority",
        effort: "high",
        provider: "gateway-1",
        threadModel: "gpt-6.2-sol",
        registeredTools: [`${CODEX_DYNAMIC_TOOL_PREFIX}echo_tool`],
        ephemeral: false,
        hasDisableShell: true,
        hasDisableGoals: true,
        hasDisableUpdatePlan: true,
        disabledMcp: {
          user_mcp: { enabled: false },
          "dotted.mcp": { enabled: false }
        }
      });
      const baseInstructions = String(dispatchedCalls[0]?.args.baseInstructions ?? "");
      expect(baseInstructions).toContain(`${CODEX_DYNAMIC_TOOL_PREFIX}bash`);
      expect(baseInstructions).not.toContain("mcp_mandate_");
      const msgsAfter1 = agentStore.getActiveMessages(thread.id);
      const last1 = msgsAfter1.at(-1)?.content;
      expect(last1?.type === "assistant" ? last1.text : "").toContain("TOOL:echoed:hi|inputImage");
      expect(recordedCalls[0]?.usage).toMatchObject({ inputTokens: 1000, outputTokens: 50 });

      // Turn 2 on warm session: switching back to provider-default explicitly restores "medium" effort + incremental token usage
      const msg2 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "SECOND_TURN" }
      });
      const wake2 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg2.id });
      await runner.runTurn({
        threadId: thread.id,
        wakeId: wake2.id,
        target: { ...target, serviceTier: "ultrafast", reasoningEffort: "provider-default" },
        signal: new AbortController().signal
      });
      const last2 = agentStore.getActiveMessages(thread.id).at(-1)?.content;
      expect(last2?.type === "assistant" ? last2.text : "").toContain(
        "REPLY thread=codex_thr_1 turn=2 model=gpt-6.2-sol tier=ultrafast effort=medium sentEffort=medium"
      );
      expect(recordedCalls[1]?.usage).toMatchObject({
        inputTokens: 400,
        inputTokenDetails: { cacheReadTokens: 300 },
        outputTokens: 25
      });

      // Turn 3: built-in apply_patch approval is declined and recovers silently
      const msg3 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TRY_BUILTIN_PATCH" }
      });
      const wake3 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg3.id });
      await runner.runTurn({
        threadId: thread.id,
        wakeId: wake3.id,
        target,
        signal: new AbortController().signal
      });
      const last3 = agentStore.getActiveMessages(thread.id).at(-1)?.content;
      expect(last3?.type === "assistant" ? last3.text : "").toContain("REPLY thread=codex_thr_1 turn=4");

      // Turn 4: AbortSignal triggers turn/interrupt cleanly
      const msg4 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_INTERRUPT" }
      });
      const wake4 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg4.id });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await expect(
        runner.runTurn({ threadId: thread.id, wakeId: wake4.id, target, signal: ac.signal })
      ).rejects.toThrow();
    } finally {
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });

  test("Codex app-server configurable clientName flows through config validation, backend key, probe, quota, and session initialize handshake", async () => {
    // 1. Normalization & config validation
    expect(
      normalizeAcpProviderConfig({
        preset: "codex",
        command: "codex",
        args: ["app-server", "--listen", "stdio://"],
        clientName: "  custom-codex-client  "
      }).clientName
    ).toBe("custom-codex-client");

    // Default "mandate" and empty strings normalize to omitted so existing configs & backend keys stay untouched.
    expect(
      normalizeAcpProviderConfig({
        preset: "codex",
        command: "codex",
        args: ["app-server", "--listen", "stdio://"],
        clientName: "mandate"
      }).clientName
    ).toBeUndefined();
    expect(
      normalizeAcpProviderConfig({
        preset: "codex",
        command: "codex",
        args: ["app-server", "--listen", "stdio://"],
        clientName: "   "
      }).clientName
    ).toBeUndefined();
    expect(
      normalizeAcpProviderConfig({
        preset: "agy",
        command: "agy",
        args: ["acp"],
        clientName: "ignored-non-codex"
      }).clientName
    ).toBeUndefined();

    const problems = configFileProblems({
      models: {
        providers: {
          "codex-ok": {
            type: "acp",
            acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], clientName: "org/my-client_v2" }
          },
          "codex-bad-space": {
            type: "acp",
            acp: { preset: "codex", clientName: "bad client id" }
          },
          "codex-bad-long": {
            type: "acp",
            acp: { preset: "codex", clientName: "x".repeat(129) }
          }
        }
      }
    });
    expect(problems.some((p) => p.includes("codex-ok"))).toBe(false);
    expect(problems.some((p) => p.includes("codex-bad-space") && p.includes("clientName"))).toBe(true);
    expect(problems.some((p) => p.includes("codex-bad-long") && p.includes("clientName"))).toBe(true);

    // applySettingsConfigPatch rejects invalid clientName immediately
    expect(() =>
      applySettingsConfigPatch(
        { models: { providers: {} } },
        {
          models: {
            providers: {
              "codex-cli": {
                type: "acp",
                acp: { preset: "codex", command: "codex", args: [], clientName: "bad id" }
              }
            }
          }
        }
      )
    ).toThrow(/clientName/i);

    // 2. acpBackendKey treats unset, empty, and default "mandate" identically, and distinguishes custom clientName
    const baseAcp: AcpProviderConfig = {
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: "openai"
    };
    const keyDefault = acpBackendKey("codex-cli", baseAcp);
    expect(acpBackendKey("codex-cli", { ...baseAcp, clientName: "" })).toBe(keyDefault);
    expect(acpBackendKey("codex-cli", { ...baseAcp, clientName: "mandate" })).toBe(keyDefault);
    expect(acpBackendKey("codex-cli", { ...baseAcp, clientName: "custom-client" })).not.toBe(keyDefault);

    // 3. End-to-end initialize handshake carries custom clientInfo.name for probe, quota, and session process
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);
    const initLog = path.join(dir, "init-clients.log");
    const defaultCfg: AcpProviderConfig = {
      preset: "codex",
      command: process.execPath,
      args: [script],
      modelProvider: "openai",
      env: { FAKE_CODEX_INIT_LOG: initLog }
    };
    const customCfg: AcpProviderConfig = {
      ...defaultCfg,
      clientName: "codex_custom_id"
    };

    await probeAcpProvider(defaultCfg, { timeoutMs: 5_000 });
    await probeAcpProvider(customCfg, { timeoutMs: 5_000 });
    await fetchAcpQuota(customCfg, { timeoutMs: 5_000 });

    const clientManager = new AcpClientManager();
    try {
      await clientManager.ensureProcess(
        "thr_client_id",
        acpBackendKey("codex-cli", customCfg),
        customCfg,
        new AbortController().signal
      );
    } finally {
      await clientManager.dispose();
    }

    const seenClientIds = fs.readFileSync(initLog, "utf8").trim().split("\n");
    expect(seenClientIds).toEqual([
      "mandate",
      "codex_custom_id",
      "codex_custom_id",
      "codex_custom_id"
    ]);
  });

  test("AcpTurnRunner and AcpTaskRunner size Codex model_context_window from Mandate threshold and refresh on change", async () => {
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);
    const threadLog = path.join(dir, "codex-threads.log");
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const thread = agentStore.getOrCreatePersonalThread();
    let threshold = 500_000;

    const recorder = {
      startCall: () => "call_1",
      finishCall: () => {}
    } as unknown as AgentLlmCallRecorder;

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      compressionThresholdTokens: () => threshold,
      buildSystemPrompt: () => "System prompt.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async () => ({ result: "ok" })
      }),
      createCallRecorder: () => recorder
    });

    const taskRunner = new AcpTaskRunner({
      clientManager,
      mcpServer,
      compressionThresholdTokens: () => threshold
    });

    const target: ResolvedProviderConfig = {
      providerName: "codex-cli",
      provider: "acp",
      providerType: "acp",
      model: "gpt-6.3-astra",
      modelRef: "codex-cli/gpt-6.3-astra",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: {
        preset: "codex",
        command: process.execPath,
        args: [script],
        modelProvider: "openai",
        env: { FAKE_CODEX_THREAD_LOG: threadLog }
      }
    };

    const readStartedThreads = () =>
      fs
        .readFileSync(threadLog, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { threadId: string; config: Record<string, unknown> | null });

    try {
      // Turn 1 starts Codex with 500k * 1.2 = 600k.
      const msg1 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TURN_1" }
      });
      const wake1 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg1.id });
      await runner.runTurn({ threadId: thread.id, wakeId: wake1.id, target, signal: new AbortController().signal });
      expect(runner.willReplayFullHistory(thread.id, target)).toBe(false);
      expect(readStartedThreads()).toHaveLength(1);
      expect(readStartedThreads()[0]?.config?.model_context_window).toBe(600_000);

      // Threshold changes from 500k -> 300k: willReplayFullHistory flags full replay,
      // while compactSession still rides the warm 600k thread before invalidating it.
      threshold = 300_000;
      expect(runner.willReplayFullHistory(thread.id, target)).toBe(true);
      await runner.compactSession({
        threadId: thread.id,
        target,
        compactPrompt: "Summarize."
      });
      // Compaction rode the warm session without creating an extra thread.
      expect(readStartedThreads()).toHaveLength(1);

      // Next normal turn creates a fresh Codex thread with 300k * 1.2 = 360k.
      const msg2 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TURN_2" }
      });
      const wake2 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg2.id });
      await runner.runTurn({ threadId: thread.id, wakeId: wake2.id, target, signal: new AbortController().signal });
      expect(readStartedThreads()).toHaveLength(2);
      expect(readStartedThreads()[1]?.config?.model_context_window).toBe(360_000);

      // Without compaction, changing threshold from 300k -> 700k refreshes the warm session on the next turn.
      threshold = 700_000;
      const msg3 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TURN_3" }
      });
      const wake3 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: msg3.id });
      await runner.runTurn({ threadId: thread.id, wakeId: wake3.id, target, signal: new AbortController().signal });
      expect(readStartedThreads()).toHaveLength(3);
      expect(readStartedThreads()[2]?.config?.model_context_window).toBe(840_000);

      // AcpTaskRunner also sizes ephemeral Codex sessions from compressionThresholdTokens.
      await taskRunner.run({
        runId: "task_ctx_1",
        target,
        system: "Task system.",
        prompt: "Do task.",
        purpose: "test_task",
        scopeType: "test",
        scopeId: "task_ctx_1",
        recorder
      });
      expect(readStartedThreads()).toHaveLength(4);
      expect(readStartedThreads()[3]?.config?.model_context_window).toBe(840_000);
    } finally {
      await runner.dispose();
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });

  test("Codex interactive threads persist for thread/resume across idle eviction and native Side chat thread/fork, while subagents stay ephemeral", async () => {
    const dir = makeTempDir();
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);

    // In-memory fake Codex app-server spawner (no child processes launched).
    let threadSeq = 0;
    let callSeq = 0;
    const persistedRollouts = new Map<
      string,
      { id: string; model: string; dynamicTools: unknown[]; cumInput: number; cumOutput: number }
    >();
    const threadOps: Array<{
      op: string;
      threadId: string;
      sourceThreadId?: string;
      ephemeral?: boolean;
      excludeTurns?: boolean;
    }> = [];
    const recordedTurns: Array<{ threadId: string; textInput: string }> = [];

    const spawner: AcpProcessSpawner = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = new EventEmitter() as unknown as ChildProcess & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        killed: boolean;
        kill: (sig?: NodeJS.Signals | number) => boolean;
      };
      child.stdin = stdin;
      child.stdout = stdout;
      child.stderr = stderr;
      child.exitCode = null;
      child.signalCode = null;
      child.killed = false;
      child.kill = () => {
        if (!child.killed) {
          child.killed = true;
          child.exitCode = 0;
          stdout.end();
          stderr.end();
          child.emit("exit", 0, null);
        }
        return true;
      };

      const send = (msg: Record<string, unknown>) => {
        if (!child.killed) stdout.write(`${JSON.stringify(msg)}\n`);
      };

      const localThreads = new Map<
        string,
        { id: string; model: string; ephemeral: boolean; dynamicTools: unknown[]; cumInput: number; cumOutput: number }
      >();
      const pendingToolCalls = new Map<number, () => void>();
      let buf = "";

      stdin.on("data", (chunk: Buffer | string) => {
        buf += chunk.toString();
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as {
              id?: number;
              method?: string;
              params?: Record<string, unknown>;
            };
            if (!msg.method && typeof msg.id === "number" && pendingToolCalls.has(msg.id)) {
              const resume = pendingToolCalls.get(msg.id)!;
              pendingToolCalls.delete(msg.id);
              resume();
            } else if (msg.method === "initialize") {
              send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex/0.177" } });
            } else if (msg.method === "config/read") {
              send({ jsonrpc: "2.0", id: msg.id, result: { config: { mcp_servers: {} } } });
            } else if (msg.method === "thread/start") {
              const params = msg.params ?? {};
              const threadId = `codex_mem_${++threadSeq}`;
              const model = typeof params.model === "string" ? params.model : "gpt-6.3-astra";
              const ephemeral = Boolean(params.ephemeral);
              const dynamicTools = Array.isArray(params.dynamicTools) ? params.dynamicTools : [];
              const state = { id: threadId, model, ephemeral, dynamicTools, cumInput: 0, cumOutput: 0 };
              localThreads.set(threadId, state);
              if (!ephemeral) {
                persistedRollouts.set(threadId, { id: threadId, model, dynamicTools, cumInput: 0, cumOutput: 0 });
              }
              threadOps.push({ op: "start", threadId, ephemeral });
              send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId }, model, reasoningEffort: "medium" } });
            } else if (msg.method === "thread/resume") {
              const params = msg.params ?? {};
              const tid = String(params.threadId ?? "");
              const saved = persistedRollouts.get(tid);
              if (!saved) {
                send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `no rollout found for ${tid}` } });
              } else {
                const model = typeof params.model === "string" ? params.model : saved.model;
                localThreads.set(tid, {
                  id: tid,
                  model,
                  ephemeral: false,
                  dynamicTools: saved.dynamicTools,
                  cumInput: saved.cumInput,
                  cumOutput: saved.cumOutput
                });
                threadOps.push({ op: "resume", threadId: tid, excludeTurns: Boolean(params.excludeTurns) });
                send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid }, model, reasoningEffort: "medium" } });
                // Mirror upstream Codex: restored usage is replayed right after
                // the response only when `excludeTurns` is not true.
                if (!params.excludeTurns && saved.cumInput > 0) {
                  send({
                    jsonrpc: "2.0",
                    method: "thread/tokenUsage/updated",
                    params: {
                      threadId: tid,
                      turnId: "turn_prev",
                      tokenUsage: {
                        total: {
                          inputTokens: saved.cumInput,
                          cachedInputTokens: 0,
                          cacheWriteInputTokens: 0,
                          outputTokens: saved.cumOutput,
                          reasoningOutputTokens: 0,
                          totalTokens: saved.cumInput + saved.cumOutput
                        },
                        last: {
                          inputTokens: 100,
                          cachedInputTokens: 0,
                          cacheWriteInputTokens: 0,
                          outputTokens: 25,
                          reasoningOutputTokens: 0,
                          totalTokens: 125
                        },
                        modelContextWindow: 200000
                      }
                    }
                  });
                }
              }
            } else if (msg.method === "thread/fork") {
              const params = msg.params ?? {};
              const srcId = String(params.threadId ?? "");
              const saved = persistedRollouts.get(srcId);
              if (!saved) {
                send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `no rollout found for ${srcId}` } });
              } else {
                const newId = `codex_fork_${++threadSeq}`;
                const model = typeof params.model === "string" ? params.model : saved.model;
                const ephemeral = Boolean(params.ephemeral);
                localThreads.set(newId, {
                  id: newId,
                  model,
                  ephemeral,
                  dynamicTools: saved.dynamicTools,
                  cumInput: saved.cumInput,
                  cumOutput: saved.cumOutput
                });
                if (!ephemeral) {
                  persistedRollouts.set(newId, {
                    id: newId,
                    model,
                    dynamicTools: saved.dynamicTools,
                    cumInput: saved.cumInput,
                    cumOutput: saved.cumOutput
                  });
                }
                threadOps.push({
                  op: "fork",
                  threadId: newId,
                  sourceThreadId: srcId,
                  ephemeral,
                  excludeTurns: Boolean(params.excludeTurns)
                });
                send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: newId }, model, reasoningEffort: "medium" } });
                if (!params.excludeTurns && saved.cumInput > 0) {
                  send({
                    jsonrpc: "2.0",
                    method: "thread/tokenUsage/updated",
                    params: {
                      threadId: newId,
                      turnId: "turn_prev",
                      tokenUsage: {
                        total: {
                          inputTokens: saved.cumInput,
                          cachedInputTokens: 0,
                          cacheWriteInputTokens: 0,
                          outputTokens: saved.cumOutput,
                          reasoningOutputTokens: 0,
                          totalTokens: saved.cumInput + saved.cumOutput
                        },
                        last: {
                          inputTokens: 100,
                          cachedInputTokens: 0,
                          cacheWriteInputTokens: 0,
                          outputTokens: 25,
                          reasoningOutputTokens: 0,
                          totalTokens: 125
                        },
                        modelContextWindow: 200000
                      }
                    }
                  });
                }
              }
            } else if (msg.method === "thread/unsubscribe") {
              const tid = String(msg.params?.threadId ?? "");
              localThreads.delete(tid);
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else if (msg.method === "turn/start") {
              const params = msg.params ?? {};
              const tid = String(params.threadId ?? "");
              const thread = localThreads.get(tid);
              if (!thread) {
                send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `unknown thread ${tid}` } });
              } else {
                const turnId = `turn_${++callSeq}`;
                const inputBlocks = Array.isArray(params.input)
                  ? (params.input as Array<{ type?: string; text?: string }>)
                  : [];
                const textInput = inputBlocks
                  .filter((b) => b.type === "text" && typeof b.text === "string")
                  .map((b) => b.text)
                  .join("\n");
                recordedTurns.push({ threadId: tid, textInput });
                send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
                send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

                const finishTurn = () => {
                  thread.cumInput += 100;
                  thread.cumOutput += 25;
                  if (!thread.ephemeral) {
                    const persisted = persistedRollouts.get(tid);
                    if (persisted) {
                      persisted.cumInput = thread.cumInput;
                      persisted.cumOutput = thread.cumOutput;
                    }
                  }
                  send({
                    jsonrpc: "2.0",
                    method: "item/agentMessage/delta",
                    params: { threadId: tid, itemId: `item_${turnId}`, delta: `REPLY:${tid}` }
                  });
                  send({
                    jsonrpc: "2.0",
                    method: "thread/tokenUsage/updated",
                    params: {
                      threadId: tid,
                      turnId,
                      tokenUsage: {
                        total: {
                          inputTokens: thread.cumInput,
                          cachedInputTokens: 0,
                          cacheWriteInputTokens: 0,
                          outputTokens: thread.cumOutput,
                          reasoningOutputTokens: 0,
                          totalTokens: thread.cumInput + thread.cumOutput
                        },
                        last: {
                          inputTokens: 100,
                          cachedInputTokens: 0,
                          cacheWriteInputTokens: 0,
                          outputTokens: 25,
                          reasoningOutputTokens: 0,
                          totalTokens: 125
                        },
                        modelContextWindow: 200000
                      }
                    }
                  });
                  send({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: tid, turn: { id: turnId, status: "completed" } } });
                };

                if (textInput.includes("CALL_ECHO")) {
                  const reqId = 9000 + (++callSeq);
                  pendingToolCalls.set(reqId, finishTurn);
                  send({
                    jsonrpc: "2.0",
                    id: reqId,
                    method: "item/tool/call",
                    params: {
                      threadId: tid,
                      turnId,
                      callId: `call_${reqId}`,
                      tool: `${CODEX_DYNAMIC_TOOL_PREFIX}echo_tool`,
                      arguments: { msg: "hi" }
                    }
                  });
                } else {
                  finishTurn();
                }
              }
            }
          }
          nl = buf.indexOf("\n");
        }
      });

      return child as unknown as ChildProcess;
    };

    const clientManager = new AcpClientManager({ spawner });
    const mcpServer = new MandateMcpServer();
    const personal = agentStore.getOrCreatePersonalThread();
    const subagent = agentStore.createSubagentThread(personal.id);

    let extraToolEnabled = false;
    const dispatchedByThread: Array<{ threadId: string; toolName: string }> = [];
    const recordedCallInputTokens: number[] = [];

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
        },
        ...(extraToolEnabled
          ? [
              {
                name: "extra_tool",
                description: "Extra tool added after restart",
                parameters: z.object({ x: z.string() }),
                handler: async () => ({})
              }
            ]
          : [])
      ],
      toolDispatcherForThread: (tid) => ({
        registry: { tools: {} },
        dispatch: async (call) => {
          dispatchedByThread.push({ threadId: tid, toolName: call.toolName });
          return { result: `ok:${tid}` };
        }
      }),
      createCallRecorder: () =>
        ({
          startCall: () => "call_codex_rf",
          finishCall: (_id: string, info: { usage?: { inputTokens?: number } }) => {
            if (typeof info.usage?.inputTokens === "number") {
              recordedCallInputTokens.push(info.usage.inputTokens);
            }
          }
        }) as unknown as AgentLlmCallRecorder
    });

    const target: ResolvedProviderConfig = {
      providerName: "codex-cli",
      provider: "acp",
      providerType: "acp",
      model: "gpt-6.3-astra",
      modelRef: "codex-cli/gpt-6.3-astra",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: {
        preset: "codex",
        command: "codex",
        args: ["app-server"],
        modelProvider: "openai"
      }
    };

    try {
      // 1. Personal thread starts persisted (ephemeral: false).
      const m1 = agentStore.appendMessage({
        threadId: personal.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "PARENT_SECRET_HISTORY_1" }
      });
      const w1 = agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: m1.id });
      agentStore.finishWake(w1.id, "finished");
      await runner.runTurn({ threadId: personal.id, wakeId: w1.id, target, signal: new AbortController().signal });
      const parentCodexId = sessionStore.get(personal.id)?.acpSessionId;
      expect(parentCodexId).toBeTruthy();
      expect(sessionStore.get(personal.id)?.supportsLoadSession).toBe(true);
      expect(threadOps[0]).toMatchObject({ op: "start", threadId: parentCodexId, ephemeral: false });

      // 2. Simulate 30m idle eviction: next turn resumes via thread/resume (with restored usage baseline and delta-only prompt).
      clientManager.terminateThread(personal.id);
      expect(runner.willReplayFullHistory(personal.id, target)).toBe(false);
      const m2 = agentStore.appendMessage({
        threadId: personal.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "AFTER_EVICTION_DELTA_2" }
      });
      const w2 = agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: m2.id });
      agentStore.finishWake(w2.id, "finished");
      await runner.runTurn({ threadId: personal.id, wakeId: w2.id, target, signal: new AbortController().signal });
      expect(threadOps[1]).toMatchObject({ op: "resume", threadId: parentCodexId, excludeTurns: false });
      const turn2 = recordedTurns[1]!;
      expect(turn2.threadId).toBe(parentCodexId!);
      expect(turn2.textInput).toContain("AFTER_EVICTION_DELTA_2");
      expect(turn2.textInput).not.toContain("PARENT_SECRET_HISTORY_1");
      expect(recordedCallInputTokens).toEqual([100, 100]);

      // 3. Open Side chat from settled personal thread: forks natively via thread/fork, sends delta only, routes tools to side chat!
      const side = agentStore.createSideChatThread();
      const copy = agentStore.copyConversation(personal.id, side.id);
      agentStore.appendMessage({
        threadId: side.id,
        role: "user",
        source: "side-chat-boundary",
        content: { type: "text", text: "SIDE_CHAT_BOUNDARY_MARKER" }
      });
      runner.registerForkSeed({
        parentThreadId: personal.id,
        sideChatId: side.id,
        copiedSeqByOrigSeq: copy.copiedSeqByOrigSeq
      });
      expect(runner.willReplayFullHistory(side.id, target)).toBe(false);

      const sm1 = agentStore.appendMessage({
        threadId: side.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "SIDE_FIRST_QUESTION CALL_ECHO" }
      });
      const sw1 = agentStore.createWake({ threadId: side.id, reason: "user", triggerMessageId: sm1.id });
      agentStore.finishWake(sw1.id, "finished");
      await runner.runTurn({ threadId: side.id, wakeId: sw1.id, target, signal: new AbortController().signal });
      const sideCodexId = sessionStore.get(side.id)?.acpSessionId;
      expect(sideCodexId).toBeTruthy();
      expect(sideCodexId).not.toBe(parentCodexId);
      expect(threadOps[2]).toMatchObject({
        op: "fork",
        threadId: sideCodexId,
        sourceThreadId: parentCodexId,
        ephemeral: false,
        excludeTurns: false
      });
      expect(recordedCallInputTokens).toEqual([100, 100, 100]);
      const sideTurn1 = recordedTurns[2]!;
      expect(sideTurn1.threadId).toBe(sideCodexId!);
      expect(sideTurn1.textInput).toContain("SIDE_CHAT_BOUNDARY_MARKER");
      expect(sideTurn1.textInput).toContain("SIDE_FIRST_QUESTION");
      expect(sideTurn1.textInput).not.toContain("PARENT_SECRET_HISTORY_1");
      expect(sideTurn1.textInput).not.toContain("AFTER_EVICTION_DELTA_2");
      expect(dispatchedByThread).toContainEqual({ threadId: side.id, toolName: "echo_tool" });

      // 4. Changing Mandate's dynamic tool catalog invalidates Codex resume and forces fresh thread/start.
      clientManager.terminateThread(personal.id);
      extraToolEnabled = true;
      expect(runner.willReplayFullHistory(personal.id, target)).toBe(true);
      const m3 = agentStore.appendMessage({
        threadId: personal.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "AFTER_TOOL_CHANGE_3" }
      });
      const w3 = agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: m3.id });
      agentStore.finishWake(w3.id, "finished");
      await runner.runTurn({ threadId: personal.id, wakeId: w3.id, target, signal: new AbortController().signal });
      expect(threadOps[3]).toMatchObject({ op: "start", ephemeral: false });

      // 5. Subagent thread stays ephemeral: true (no rollout persistence).
      const subMsg = agentStore.appendMessage({
        threadId: subagent.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "SUBAGENT_WORK" }
      });
      const subWake = agentStore.createWake({ threadId: subagent.id, reason: "user", triggerMessageId: subMsg.id });
      agentStore.finishWake(subWake.id, "finished");
      await runner.runTurn({ threadId: subagent.id, wakeId: subWake.id, target, signal: new AbortController().signal });
      expect(threadOps[4]).toMatchObject({ op: "start", ephemeral: true });
      expect(sessionStore.get(subagent.id)?.supportsLoadSession).toBe(false);
    } finally {
      await runner.dispose();
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });

  test("Codex AcpTurnRunner mid-turn auto-steer: preserves zero-gap boundary, defers during active tool calls, avoids retransmit on DB contention, and defers unsupported images", async () => {
    const dir = makeTempDir();
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    const queuedStore = new SqliteQueuedUserMessageStore(store.db);

    const recordedTurns: Array<{ threadId: string; textInput: string }> = [];
    const recordedSteers: Array<{ threadId: string; expectedTurnId: string; textInput: string }> = [];
    const personNotedWakes: string[] = [];
    let rejectSteerMode = false;
    let completeImmediatelyInSameChunk = false;
    let callToolOnSteer = false;
    let triggerTurnComplete: (() => void) | null = null;
    let onSteerReceived: ((text: string) => void) | null = null;
    let turnStartedSignal: (() => void) | null = null;

    const spawner: AcpProcessSpawner = () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr,
        pid: 55001,
        killed: false,
        kill() {
          child.killed = true;
          child.emit("exit", 0, null);
          return true;
        }
      });

      const send = (obj: unknown) => {
        stdout.write(JSON.stringify(obj) + "\n");
      };

      let threadSeq = 0;
      let turnSeq = 0;
      let callSeq = 0;
      const pendingToolCalls = new Map<number, () => void>();
      let currentActive: { threadId: string; turnId: string; steeredTexts: string[]; finish: () => void } | null = null;

      let buf = "";
      stdin.setEncoding("utf8");
      stdin.on("data", (chunk: string) => {
        buf += chunk;
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown };
            if (msg.id !== undefined && msg.method === undefined) {
              const resolver = pendingToolCalls.get(msg.id);
              if (resolver) {
                pendingToolCalls.delete(msg.id);
                resolver();
              }
            } else if (msg.method === "initialize") {
              send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex/0.179.0" } });
            } else if (msg.method === "config/read") {
              send({ jsonrpc: "2.0", id: msg.id, result: { config: { model_reasoning_effort: "medium", mcp_servers: {} } } });
            } else if (msg.method === "model/list") {
              send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "gpt-6.3-astra", inputModalities: ["text", "image"] }] } });
            } else if (msg.method === "thread/start") {
              const tid = `codex_steer_thr_${++threadSeq}`;
              send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: tid }, model: "gpt-6.3-astra", reasoningEffort: "medium" } });
            } else if (msg.method === "thread/unsubscribe") {
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else if (msg.method === "turn/steer") {
              const params = msg.params ?? {};
              const tid = String(params.threadId ?? "");
              const expectedTurnId = String(params.expectedTurnId ?? "");
              const inputBlocks = Array.isArray(params.input) ? (params.input as Array<{ type?: string; text?: string }>) : [];
              const textInput = inputBlocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
              if (rejectSteerMode || !currentActive || currentActive.turnId !== expectedTurnId) {
                send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "activeTurnNotSteerable" } });
              } else {
                recordedSteers.push({ threadId: tid, expectedTurnId, textInput });
                currentActive.steeredTexts.push(textInput);
                if (completeImmediatelyInSameChunk) {
                  // Emit steer RPC response, post-steer delta, and turn/completed in one single stdout write
                  // with zero event-loop gap to verify synchronous pre/post-steer boundary separation.
                  const active = currentActive;
                  currentActive = null;
                  const summary = `FINAL_AFTER_STEER:${active.steeredTexts.join("|")}`;
                  stdout.write(
                    JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { turnId: expectedTurnId } }) + "\n" +
                    JSON.stringify({
                      jsonrpc: "2.0",
                      method: "item/agentMessage/delta",
                      params: { threadId: tid, itemId: `item_final_${active.turnId}`, delta: summary }
                    }) + "\n" +
                    JSON.stringify({
                      jsonrpc: "2.0",
                      method: "turn/completed",
                      params: { threadId: tid, turn: { id: active.turnId, status: "completed" } }
                    }) + "\n"
                  );
                } else if (callToolOnSteer) {
                  send({ jsonrpc: "2.0", id: msg.id, result: { turnId: expectedTurnId } });
                  const active = currentActive;
                  const reqId = 7500 + (++callSeq);
                  pendingToolCalls.set(reqId, () => {
                    triggerTurnComplete = active.finish;
                  });
                  setTimeout(() => {
                    send({
                      jsonrpc: "2.0",
                      id: reqId,
                      method: "item/tool/call",
                      params: {
                        threadId: tid,
                        turnId: active.turnId,
                        callId: `call_${reqId}`,
                        tool: `${CODEX_DYNAMIC_TOOL_PREFIX}slow_tool`,
                        arguments: { label: "after_retry" }
                      }
                    });
                  }, 20);
                } else {
                  send({ jsonrpc: "2.0", id: msg.id, result: { turnId: expectedTurnId } });
                }
                onSteerReceived?.(textInput);
              }
            } else if (msg.method === "turn/start") {
              const params = msg.params ?? {};
              const tid = String(params.threadId ?? "");
              const turnId = `turn_${++turnSeq}`;
              const inputBlocks = Array.isArray(params.input) ? (params.input as Array<{ type?: string; text?: string }>) : [];
              const textInput = inputBlocks.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("\n");
              recordedTurns.push({ threadId: tid, textInput });
              send({ jsonrpc: "2.0", id: msg.id, result: { turn: { id: turnId } } });
              send({ jsonrpc: "2.0", method: "turn/started", params: { threadId: tid, turn: { id: turnId } } });

              const finish = () => {
                const active = currentActive;
                currentActive = null;
                const summary = active && active.steeredTexts.length > 0
                  ? `FINAL_AFTER_STEER:${active.steeredTexts.join("|")}`
                  : `FINAL:${textInput}`;
                send({
                  jsonrpc: "2.0",
                  method: "item/agentMessage/delta",
                  params: { threadId: tid, itemId: `item_final_${turnId}`, delta: summary }
                });
                send({
                  jsonrpc: "2.0",
                  method: "turn/completed",
                  params: { threadId: tid, turn: { id: turnId, status: "completed" } }
                });
              };

              currentActive = { threadId: tid, turnId, steeredTexts: [], finish };

              if (textInput.includes("WAIT_FOR_STEER")) {
                send({
                  jsonrpc: "2.0",
                  method: "item/agentMessage/delta",
                  params: { threadId: tid, itemId: `item_pre_${turnId}`, delta: "PRE_STEER_TEXT" }
                });
                triggerTurnComplete = finish;
                turnStartedSignal?.();
              } else if (textInput.includes("TOOL_THEN_STEER")) {
                const reqId = 7000 + (++callSeq);
                pendingToolCalls.set(reqId, () => {
                  triggerTurnComplete = finish;
                });
                send({
                  jsonrpc: "2.0",
                  id: reqId,
                  method: "item/tool/call",
                  params: {
                    threadId: tid,
                    turnId,
                    callId: `call_${reqId}`,
                    tool: `${CODEX_DYNAMIC_TOOL_PREFIX}slow_tool`,
                    arguments: { label: "step1" }
                  }
                });
              } else {
                finish();
              }
            }
          }
          nl = buf.indexOf("\n");
        }
      });

      return child as unknown as ChildProcess;
    };

    const clientManager = new AcpClientManager({ spawner });
    const mcpServer = new MandateMcpServer();
    const thread = agentStore.getOrCreatePersonalThread();
    const queueChangedListeners = new Set<(threadId: string) => void>();
    const sseEvents: Array<{ event: string; payload: unknown }> = [];
    const sse = {
      emit: (event: string, payload: unknown) => {
        sseEvents.push({ event, payload });
      }
    };
    let busy = true;
    let openPlanQuestions: string[] = [];
    const userMessageQueue = new AgentUserMessageQueue({
      agentStore,
      store: queuedStore,
      sse,
      wakeScheduler: { wake: () => "wake_next", isThreadBusy: () => busy },
      previewMetadataOnLanding: (_tid, msg) =>
        msg.source === "user" && msg.control === null && openPlanQuestions.length > 0
          ? { questionsCleared: [...openPlanQuestions] }
          : null,
      metadataOnLanding: (_tid, msg) => {
        if (msg.source !== "user" || msg.control !== null || openPlanQuestions.length === 0) return null;
        const cleared = [...openPlanQuestions];
        openPlanQuestions = [];
        return { questionsCleared: cleared };
      },
      onQueueChanged: (tid) => {
        for (const fn of queueChangedListeners) fn(tid);
      }
    });

    let supportsImages = true;
    let releaseSlowTool: (() => void) | null = null;
    let slowToolStarted: (() => void) | null = null;

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse,
      midTurnSteer: {
        subscribe: (listener) => {
          queueChangedListeners.add(listener);
          return () => { queueChangedListeners.delete(listener); };
        },
        claimQueued: (tid) => userMessageQueue.claimQueuedForSteer(tid),
        commitSteered: (tid, items, wId) => {
          const res = userMessageQueue.commitSteeredQueued(tid, items as QueuedUserMessage[]);
          if (res.written.length > 0) {
            personNotedWakes.push(wId);
          }
          return res;
        },
        releaseSteered: (items) => userMessageQueue.releaseSteeredQueued(items as QueuedUserMessage[])
      },
      supportsImageForThread: () => supportsImages,
      buildSystemPrompt: () => "System prompt.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [
        {
          name: "slow_tool",
          description: "Slow tool for testing steer deferral",
          parameters: z.object({ label: z.string() }),
          handler: async () => ({})
        }
      ],
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async (call) => {
          slowToolStarted?.();
          await new Promise<void>((resolve) => {
            releaseSlowTool = resolve;
          });
          return { result: `done:${String((call.args as { label?: string })?.label ?? "")}` };
        }
      }),
      createCallRecorder: () =>
        ({
          startCall: () => "call_steer_test",
          finishCall: () => {}
        }) as unknown as AgentLlmCallRecorder
    });

    const target: ResolvedProviderConfig = {
      providerName: "codex-cli",
      provider: "acp",
      providerType: "acp",
      model: "gpt-6.3-astra",
      modelRef: "codex-cli/gpt-6.3-astra",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: {
        preset: "codex",
        command: "codex",
        args: ["app-server"],
        modelProvider: "openai"
      }
    };

    try {
      // 1. Mid-turn auto-steer with ZERO event-loop gap (steer response + post-steer delta + turn/completed
      //    arriving in one stdout chunk) preserves pre-steer vs post-steer boundary, includes cleared plan
      //    question notice in the steered prompt, notifies wake scheduler, and preserves the warm session.
      openPlanQuestions = ["Use branch B?"];
      completeImmediatelyInSameChunk = true;
      const m1 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_STEER" }
      });
      const w1 = agentStore.createWake({ threadId: thread.id, reason: "alarm", triggerMessageId: m1.id });
      const turn1Started = new Promise<void>((resolve) => { turnStartedSignal = resolve; });
      const steer1Delivered = new Promise<void>((resolve) => {
        onSteerReceived = () => resolve();
      });

      const run1 = runner.runTurn({ threadId: thread.id, wakeId: w1.id, target, signal: new AbortController().signal });
      await turn1Started;
      await new Promise((r) => setTimeout(r, 15));

      const queued1 = userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "SWITCH_TO_PLAN_B",
        source: "user",
        clientRequestId: "req-steer-1"
      });
      expect(queued1.queued).toBe(true);
      await steer1Delivered;
      await run1;
      completeImmediatelyInSameChunk = false;

      expect(recordedSteers).toHaveLength(1);
      expect(recordedSteers[0]!.textInput).toContain("SWITCH_TO_PLAN_B");
      expect(recordedSteers[0]!.textInput).toContain("Use branch B?");
      expect(openPlanQuestions).toEqual([]);
      expect(personNotedWakes).toEqual([w1.id]);
      expect(userMessageQueue.pendingCount(thread.id)).toBe(0);

      const msgsAfter1 = agentStore.getActiveMessages(thread.id);
      expect(msgsAfter1.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(msgsAfter1[1]!.content).toMatchObject({ type: "assistant", text: "PRE_STEER_TEXT", endTurn: false });
      expect(msgsAfter1[2]!.content).toMatchObject({ type: "text", text: "SWITCH_TO_PLAN_B", clientRequestId: "req-steer-1" });
      expect(msgsAfter1[3]!.content.type).toBe("assistant");
      expect(msgsAfter1[3]!.content.type === "assistant" ? msgsAfter1[3]!.content.text : "").toContain("FINAL_AFTER_STEER:");
      expect((msgsAfter1[3]!.content as { endTurn?: boolean }).endTurn).toBeUndefined();
      const sessionAfter1 = sessionStore.get(thread.id);
      expect(sessionAfter1?.acpSessionId).toBe("codex_steer_thr_1");
      expect(sessionAfter1?.lastSyncedSeq).toBe(msgsAfter1[msgsAfter1.length - 1]!.seq);

      // Next turn on the same warm session must NOT replay SWITCH_TO_PLAN_B.
      onSteerReceived = null;
      const m2 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "FOLLOW_UP_CLEAN" }
      });
      const w2 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m2.id });
      await runner.runTurn({ threadId: thread.id, wakeId: w2.id, target, signal: new AbortController().signal });
      expect(recordedTurns).toHaveLength(2);
      expect(recordedTurns[1]!.threadId).toBe("codex_steer_thr_1");
      expect(recordedTurns[1]!.textInput).toContain("FOLLOW_UP_CLEAN");
      expect(recordedTurns[1]!.textInput).not.toContain("SWITCH_TO_PLAN_B");

      // 2. Message queued during an active Mandate tool call waits until tool completes so user never wedges between assistant(toolCalls) and tool(tool_result).
      const m3 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TOOL_THEN_STEER" }
      });
      const w3 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m3.id });
      const toolEntered = new Promise<void>((resolve) => { slowToolStarted = resolve; });
      const steer2Delivered = new Promise<void>((resolve) => {
        onSteerReceived = () => {
          resolve();
          setTimeout(() => triggerTurnComplete?.(), 15);
        };
      });
      const run3 = runner.runTurn({ threadId: thread.id, wakeId: w3.id, target, signal: new AbortController().signal });
      await toolEntered;

      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "AFTER_TOOL_STEER",
        source: "user",
        clientRequestId: "req-steer-tool"
      });
      // Give the event loop a tick: steer must NOT fire while slow_tool is still executing.
      await new Promise((r) => setTimeout(r, 30));
      expect(recordedSteers).toHaveLength(1);
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);

      // Releasing slow_tool triggers onToolEnd -> auto-steer fires and lands strictly after tool_result.
      releaseSlowTool!();
      await steer2Delivered;
      await run3;

      const msgsAfter3 = agentStore.getActiveMessages(thread.id).slice(-5);
      expect(msgsAfter3.map((m) => `${m.role}:${m.content.type}`)).toEqual([
        "user:text",
        "assistant:assistant",
        "tool:tool_result",
        "user:text",
        "assistant:assistant"
      ]);
      expect(msgsAfter3[3]!.content).toMatchObject({ type: "text", text: "AFTER_TOOL_STEER" });
      expect(recordedSteers).toHaveLength(2);

      // 3. Rejection fallback (activeTurnNotSteerable) leaves message queued & cancellable, then flushes cleanly if uncancelled.
      rejectSteerMode = true;
      onSteerReceived = null;
      const m4 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_STEER" }
      });
      const w4 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m4.id });
      const turn4Started = new Promise<void>((resolve) => { turnStartedSignal = resolve; });
      const run4 = runner.runTurn({ threadId: thread.id, wakeId: w4.id, target, signal: new AbortController().signal });
      await turn4Started;

      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "CANCEL_WHEN_REJECTED",
        source: "user",
        clientRequestId: "req-reject-cancel"
      });
      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "FALLBACK_NEXT_TURN",
        source: "user",
        clientRequestId: "req-reject-keep"
      });
      await new Promise((r) => setTimeout(r, 30));
      // Rejected steer leaves both unlocked in the queue so the user can cancel one.
      expect(userMessageQueue.pendingCount(thread.id)).toBe(2);
      expect(userMessageQueue.removeQueuedMessage(thread.id, "req-reject-cancel")).toBe(true);
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);

      triggerTurnComplete!();
      await run4;
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);
      expect(agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "text" && m.content.text === "FALLBACK_NEXT_TURN")).toBe(false);

      // Once idle, normal queue flush lands FALLBACK_NEXT_TURN with zero loss.
      busy = false;
      expect(userMessageQueue.flushIfIdle(thread.id)).toBe("wake_next");
      expect(userMessageQueue.pendingCount(thread.id)).toBe(0);
      expect(agentStore.getActiveMessages(thread.id).at(-1)?.content).toMatchObject({ type: "text", text: "FALLBACK_NEXT_TURN" });

      // 4. Image-bearing queued message is NOT steered on a non-image model even on a text-only turn
      //    where requireImageSupport is omitted/false.
      rejectSteerMode = false;
      supportsImages = false;
      busy = true;
      const m5 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_STEER" }
      });
      const w5 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m5.id });
      const turn5Started = new Promise<void>((resolve) => { turnStartedSignal = resolve; });
      const run5 = runner.runTurn({
        threadId: thread.id,
        wakeId: w5.id,
        target,
        signal: new AbortController().signal
      });
      await turn5Started;

      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "SEE_THIS_IMAGE",
        source: "user",
        clientRequestId: "req-img-guard",
        attachments: [{
          type: "image",
          id: "img_guard_1",
          name: "pic.png",
          mediaType: "image/png",
          data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
          sizeBytes: 68
        }]
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(recordedSteers).toHaveLength(2);
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);
      triggerTurnComplete!();
      await run5;
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);
      expect(userMessageQueue.removeQueuedMessage(thread.id, "req-img-guard")).toBe(true);

      // 5. Transient persistence failure after Codex accepts steer does NOT retransmit turn/steer;
      //    if a tool call follows, persistence retries before recording the tool call so transcript order stays exact.
      supportsImages = true;
      callToolOnSteer = true;
      const m6 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_STEER" }
      });
      const w6 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m6.id });
      const turn6Started = new Promise<void>((resolve) => { turnStartedSignal = resolve; });
      const steer6Delivered = new Promise<void>((resolve) => {
        onSteerReceived = () => resolve();
      });
      const toolAfterSteerEntered = new Promise<void>((resolve) => { slowToolStarted = resolve; });
      const run6 = runner.runTurn({ threadId: thread.id, wakeId: w6.id, target, signal: new AbortController().signal });
      await turn6Started;

      // Fail ONLY the user-message append during mid-turn commit (allow pre-steer assistant flush to succeed).
      const origAppend = agentStore.appendMessage.bind(agentStore);
      let failedUserOnce = false;
      const appendSpy = spyOn(agentStore, "appendMessage").mockImplementation((input) => {
        if (!failedUserOnce && input.role === "user") {
          failedUserOnce = true;
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        return origAppend(input);
      });

      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "NO_RETRANSMIT_ON_BUSY",
        source: "user",
        clientRequestId: "req-no-retransmit"
      });
      await steer6Delivered;
      await toolAfterSteerEntered;
      appendSpy.mockRestore();
      expect(failedUserOnce).toBe(true);
      expect(recordedSteers.filter((s) => s.textInput.includes("NO_RETRANSMIT_ON_BUSY"))).toHaveLength(1);
      // Retried right before recording assistant(toolCalls), so the steered user message is already persisted.
      expect(userMessageQueue.pendingCount(thread.id)).toBe(0);
      releaseSlowTool!();
      await new Promise((r) => setTimeout(r, 20));
      callToolOnSteer = false;

      triggerTurnComplete!();
      await run6;
      expect(userMessageQueue.pendingCount(thread.id)).toBe(0);
      const msgsAfter6 = agentStore.getActiveMessages(thread.id).slice(-6);
      expect(msgsAfter6.map((m) => `${m.role}:${m.content.type}`)).toEqual([
        "user:text",
        "assistant:assistant",
        "user:text",
        "assistant:assistant",
        "tool:tool_result",
        "assistant:assistant"
      ]);
      expect(msgsAfter6[2]!.content).toMatchObject({ type: "text", text: "NO_RETRANSMIT_ON_BUSY" });
      expect(msgsAfter6[5]!.content.type).toBe("assistant");
      expect(msgsAfter6[5]!.content.type === "assistant" ? msgsAfter6[5]!.content.text : "").toContain("FINAL_AFTER_STEER:");

      // 6. Transient failure during pre-steer assistant flush preserves both buffered assistant text
      //    and the accepted user batch without retransmitting or dropping either.
      const m7 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_STEER" }
      });
      const w7 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m7.id });
      const turn7Started = new Promise<void>((resolve) => { turnStartedSignal = resolve; });
      const steer7Delivered = new Promise<void>((resolve) => {
        onSteerReceived = () => resolve();
      });
      const run7 = runner.runTurn({ threadId: thread.id, wakeId: w7.id, target, signal: new AbortController().signal });
      await turn7Started;

      let failedAssistantOnce = false;
      const assistantFailSpy = spyOn(agentStore, "appendMessage").mockImplementation((input) => {
        if (!failedAssistantOnce && input.role === "assistant") {
          failedAssistantOnce = true;
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        return origAppend(input);
      });

      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "KEEP_ON_ASSISTANT_FLUSH_ERR",
        source: "user",
        clientRequestId: "req-assistant-flush-err"
      });
      await steer7Delivered;
      await new Promise((r) => setTimeout(r, 30));
      assistantFailSpy.mockRestore();
      expect(failedAssistantOnce).toBe(true);
      expect(recordedSteers.filter((s) => s.textInput.includes("KEEP_ON_ASSISTANT_FLUSH_ERR"))).toHaveLength(1);
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);

      triggerTurnComplete!();
      await run7;
      expect(userMessageQueue.pendingCount(thread.id)).toBe(0);
      const msgsAfter7 = agentStore.getActiveMessages(thread.id).slice(-3);
      expect(msgsAfter7.map((m) => m.role)).toEqual(["user", "user", "assistant"]);
      expect(msgsAfter7[1]!.content).toMatchObject({ type: "text", text: "KEEP_ON_ASSISTANT_FLUSH_ERR" });
      expect(msgsAfter7[2]!.content.type).toBe("assistant");
      const final7Text = msgsAfter7[2]!.content.type === "assistant" ? (msgsAfter7[2]!.content.text ?? "") : "";
      expect(final7Text).toContain("PRE_STEER_TEXT");
      expect(final7Text).toContain("FINAL_AFTER_STEER:");

      // 7. Switching the thread's model mid-turn disables steering so follow-up messages
      //    wait in the queue for normal next-turn routing to the newly selected model.
      const m8 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "WAIT_FOR_STEER" }
      });
      const w8 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m8.id });
      const turn8Started = new Promise<void>((resolve) => { turnStartedSignal = resolve; });
      const steersBeforeSwitch = recordedSteers.length;
      const run8 = runner.runTurn({ threadId: thread.id, wakeId: w8.id, target, signal: new AbortController().signal });
      await turn8Started;

      agentStore.setThreadModelOverride(thread.id, "other-provider/new-model");
      userMessageQueue.submitThreadUserMessage({
        threadId: thread.id,
        content: "ANSWER_WITH_NEW_MODEL",
        source: "user",
        clientRequestId: "req-after-model-switch"
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(recordedSteers).toHaveLength(steersBeforeSwitch);
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);
      triggerTurnComplete!();
      await run8;
      expect(userMessageQueue.pendingCount(thread.id)).toBe(1);
    } finally {
      await runner.dispose();
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });
});
