import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import type { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AcpClientManager, probeAcpProvider } from "../src/server/modules/acp/acp-client-manager.js";
import { AcpSessionStore, acpBackendKey } from "../src/server/modules/acp/acp-session-store.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { fetchAcpQuota } from "../src/server/modules/acp/acp-quota.js";
import {
  CODEX_DISABLED_FLAGS,
  CODEX_DYNAMIC_TOOL_PREFIX,
  cancelCodexTurn,
  createCodexSession,
  diffCodexTokenUsage,
  normalizeCodexTurnError,
  parseCodexRateLimits,
  prepareCodexAppServerArgs,
  releaseCodexSession,
  resolveCodexProfileModelCatalog,
  runCodexTurn,
  wireCodexAppServerHandlers,
  type CodexAppServerRuntime,
  type CodexJsonRpcConnection
} from "../src/server/modules/acp/codex-app-server.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { configFileProblems } from "../src/server/config/file-check.js";
import { modelServiceTiers } from "../src/server/config/model-resolution.js";
import { loadConfig } from "../src/server/config.js";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
import { normalizeAcpProviderConfig } from "../src/server/modules/settings/config-normalizers.js";
import { supportsAcpQuota, type AcpProviderConfig } from "../src/shared/settings.js";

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
  test("prepareCodexAppServerArgs adds lockdown flags for sessions only", () => {
    const emptyHome = makeTempDir();
    const cfg: AcpProviderConfig = {
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: "gateway-1"
    };
    const probeArgs = prepareCodexAppServerArgs(cfg, "probe", { homeDir: emptyHome });
    expect(probeArgs).toEqual(["app-server", "--listen", "stdio://"]);

    const sessionArgs = prepareCodexAppServerArgs(cfg, "session", { homeDir: emptyHome });
    for (const flag of CODEX_DISABLED_FLAGS) {
      expect(sessionArgs).toContain(flag);
    }
    expect(sessionArgs).toContain('web_search="disabled"');
  });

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
  });

  test("supportsAcpQuota is true for agy and codex openai, false for custom codex providers", () => {
    expect(supportsAcpQuota({ preset: "agy" })).toBe(true);
    expect(supportsAcpQuota({ preset: "codex" })).toBe(true);
    expect(supportsAcpQuota({ preset: "codex", modelProvider: "openai" })).toBe(true);
    expect(supportsAcpQuota({ preset: "codex", modelProvider: "gateway-1" })).toBe(false);
    expect(supportsAcpQuota({ preset: "droid" })).toBe(false);
  });

  test("parseCodexRateLimits converts primary and secondary windows", () => {
    const snapshot = parseCodexRateLimits({
      rateLimitsByLimitId: {
        codex: {
          planType: "pro",
          primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1800000000 },
          secondary: { usedPercent: 55, windowDurationMins: 10080, resetsAt: 1800500000 }
        }
      }
    });
    expect(snapshot.groupName).toBe("Codex Pro");
    expect(snapshot.buckets).toEqual([
      {
        id: "codex-primary",
        name: "5h",
        window: "5h",
        remainingFraction: 0.65,
        remainingPercent: 65,
        resetAt: new Date(1800000000 * 1000).toISOString()
      },
      {
        id: "codex-secondary",
        name: "weekly",
        window: "weekly",
        remainingFraction: 0.45,
        remainingPercent: 45,
        resetAt: new Date(1800500000 * 1000).toISOString()
      }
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
  });

  test("config validation, normalization, patch clearing, serviceTiers, and backendKey support codex multi-provider", () => {
    const normalized = normalizeAcpProviderConfig({
      preset: "codex",
      modelProvider: "gateway-1"
    });
    expect(normalized).toEqual({
      preset: "codex",
      command: "codex",
      args: ["app-server", "--listen", "stdio://"],
      modelProvider: "gateway-1"
    });
    expect(acpBackendKey("codex-cli", normalized)).not.toBe(
      acpBackendKey("codex-cli", { ...normalized, modelProvider: "openai" })
    );

    const patched = applySettingsConfigPatch(
      {
        models: {
          providers: {
            "codex-cli": {
              type: "acp",
              acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], modelProvider: "gateway-1" }
            }
          }
        }
      },
      {
        models: {
          providers: {
            "codex-cli": {
              type: "acp",
              acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], modelProvider: "" }
            }
          }
        }
      }
    ) as { models: { providers: Record<string, { acp?: { modelProvider?: string } }> } };
    expect(patched.models.providers["codex-cli"]?.acp?.modelProvider).toBe("openai");

    const problems = configFileProblems({
      models: {
        providers: {
          "codex-cli": {
            type: "acp",
            serviceTier: "priority",
            acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], modelProvider: "openai" },
            models: [{ id: "gpt-6.2-sol" }]
          },
          "codex-bad": {
            type: "acp",
            acp: { preset: "codex", modelProvider: "-bad id" }
          }
        }
      }
    });
    expect(problems.some((p) => p.includes("codex-cli"))).toBe(false);
    expect(problems.some((p) => p.includes("codex-bad") && p.includes("modelProvider"))).toBe(true);

    const cfg = loadConfig(undefined, {
      read: () => ({
        models: {
          providers: {
            "codex-cli": {
              type: "acp",
              serviceTier: "priority",
              acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], modelProvider: "openai" },
              models: [{ id: "gpt-6.2-sol" }]
            }
          }
        }
      }),
      write: () => {}
    });
    const tiers = modelServiceTiers(cfg, "codex-cli/gpt-6.2-sol");
    expect(tiers.providerServiceTier).toBe("priority");
    expect(tiers.serviceTiers).toEqual(["priority", "flex", "ultrafast"]);
  });

  test("warm model switch re-resolves per-model default effort and early cancel defers turn/interrupt until turnId arrives", async () => {
    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const notifListeners = new Set<(method: string, params: Record<string, unknown>) => void>();
    let releaseDelayedTurnStart: (() => void) | null = null;
    let delayNextStart = false;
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
        if (method === "config/read") {
          return { config: { mcp_servers: {} } };
        }
        if (method === "model/list") {
          return {
            data: [
              { id: "model-a", defaultReasoningEffort: "medium" },
              { id: "model-b", defaultReasoningEffort: "xhigh" }
            ]
          };
        }
        if (method === "thread/start") {
          return { thread: { id: "thr_1" }, model: "model-a", reasoningEffort: "medium" };
        }
        if (method === "turn/start") {
          const id = `turn_${++turnSeq}`;
          if (delayNextStart) {
            delayNextStart = false;
            await new Promise<void>((resolve) => {
              releaseDelayedTurnStart = resolve;
            });
            return { turn: { id } };
          }
          queueMicrotask(() => {
            for (const fn of notifListeners) {
              fn("turn/completed", { threadId: "thr_1", turn: { id, status: "completed", error: null } });
            }
          });
          return { turn: { id } };
        }
        if (method === "turn/interrupt") {
          queueMicrotask(() => {
            for (const fn of notifListeners) {
              fn("turn/completed", {
                threadId: "thr_1",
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
      { preset: "codex", command: "codex", args: [], modelProvider: "openai" },
      { cwd: "/tmp" }
    );

    // Turn 1: explicit high on model-a
    session.desiredModel = "model-a";
    session.desiredEffort = "high";
    await runCodexTurn(runtime, session.threadId, [{ type: "text", text: "t1" }]);

    // Turn 2: provider-default on model-a restores model-a's default ("medium")
    session.desiredEffort = "provider-default";
    await runCodexTurn(runtime, session.threadId, [{ type: "text", text: "t2" }]);

    // Turn 3: switching to model-b with provider-default resolves model-b's default ("xhigh")
    session.desiredModel = "model-b";
    session.desiredEffort = "provider-default";
    await runCodexTurn(runtime, session.threadId, [{ type: "text", text: "t3" }]);

    const turnStarts = sentRequests
      .filter((r) => r.method === "turn/start")
      .map((r) => ({ model: r.params.model, effort: r.params.effort }));
    expect(turnStarts).toEqual([
      { model: "model-a", effort: "high" },
      { model: "model-a", effort: "medium" },
      { model: "model-b", effort: "xhigh" }
    ]);

    // Turn 4: cancel arriving before turn/start returns still sends turn/interrupt once turnId resolves
    delayNextStart = true;
    const pendingTurn = runCodexTurn(runtime, session.threadId, [{ type: "text", text: "t4" }]);
    await new Promise((r) => setTimeout(r, 10));
    await cancelCodexTurn(runtime, session.threadId);
    expect(sentRequests.filter((r) => r.method === "turn/interrupt").length).toBe(0);
    releaseDelayedTurnStart!();
    const result = await pendingTurn;
    expect(result.stopReason).toBe("cancelled");
    expect(sentRequests.filter((r) => r.method === "turn/interrupt").length).toBe(1);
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

  test("releaseCodexSession settles an active turn immediately with accumulated usage and unsubscribes", async () => {
    const sentRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const notifListeners = new Set<(method: string, params: Record<string, unknown>) => void>();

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
        if (method === "thread/start") return { thread: { id: "thr_rel" }, model: "model-a", reasoningEffort: null };
        if (method === "turn/start") return { turn: { id: "turn_rel" } };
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

    const turnPromise = runCodexTurn(runtime, session.threadId, [{ type: "text", text: "in-flight" }]);
    await new Promise((r) => setTimeout(r, 10));
    for (const fn of notifListeners) {
      fn("thread/tokenUsage/updated", {
        threadId: "thr_rel",
        turnId: "turn_rel",
        tokenUsage: {
          total: { inputTokens: 600, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 5, totalTokens: 640 },
          last: { inputTokens: 600, cachedInputTokens: 100, cacheWriteInputTokens: 0, outputTokens: 40, reasoningOutputTokens: 5, totalTokens: 640 },
          modelContextWindow: 128000
        }
      });
    }

    releaseCodexSession(runtime, "thr_rel");
    let caught: (Error & { acpUsage?: Record<string, unknown> }) | null = null;
    try {
      await turnPromise;
    } catch (err) {
      caught = err as Error & { acpUsage?: Record<string, unknown> };
    }
    expect(caught?.message).toContain("released during turn");
    expect(caught?.acpUsage).toMatchObject({ inputTokens: 600, cachedReadTokens: 100, outputTokens: 40, thoughtTokens: 5 });
    expect(sentRequests.some((r) => r.method === "thread/unsubscribe" && r.params.threadId === "thr_rel")).toBe(true);
  });

  test("probeProviderModels treats explicit empty modelProvider as reset to openai", async () => {
    const probedProviders: Array<string | undefined> = [];
    const svc = new SettingsService({
      configStore: {
        read: () => ({
          models: {
            providers: {
              "codex-cli": {
                type: "acp",
                acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], modelProvider: "custom-gw" },
                models: []
              }
            }
          }
        }),
        write: () => {}
      },
      probeAcp: async (config) => {
        probedProviders.push(config.modelProvider);
        return { models: [], supportsImage: true };
      }
    });
    await svc.probeProviderModels({
      type: "acp",
      providerName: "codex-cli",
      acp: { preset: "codex", command: "codex", args: ["app-server", "--listen", "stdio://"], modelProvider: "", env: {} }
    });
    expect(probedProviders).toEqual(["openai"]);
  });
});

describe("codex app-server live subprocess integration (fake server)", () => {
  test("probeAcpProvider lists local codexProviders and filters models by modelProvider", async () => {
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);

    const openaiProbe = await probeAcpProvider({
      preset: "codex",
      command: process.execPath,
      args: [script],
      modelProvider: "openai"
    });
    expect(openaiProbe.codexProviders?.map((p) => p.id)).toEqual(["openai", "gateway-1", "openrouter"]);
    expect(openaiProbe.models.map((m) => m.id)).toEqual(["gpt-6.2-sol"]);
    expect(openaiProbe.models[0]?.input).toEqual(["text", "image"]);

    const gwProbe = await probeAcpProvider({
      preset: "codex",
      command: process.execPath,
      args: [script],
      modelProvider: "gateway-1"
    });
    expect(gwProbe.models.map((m) => m.id)).toEqual(["gpt-gw-fast"]);
    expect(gwProbe.models[0]?.input).toEqual(["text"]);
  });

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
        ephemeral: true,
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

  test("AcpTurnRunner resets warm Codex session when clearing sticky effort with unknown provider default, and preserves token usage on failed turns", async () => {
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const thread = agentStore.getOrCreatePersonalThread();
    const recordedCalls: Array<{ status: string; usage?: Record<string, unknown> }> = [];

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "System prompt for Mandate.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async () => ({ result: {} })
      }),
      createCallRecorder: () =>
        ({
          startCall: () => `call_${recordedCalls.length + 1}`,
          finishCall: (_id: string | null, opts: { status: string; usage?: Record<string, unknown> }) => {
            recordedCalls.push({ status: opts.status, usage: opts.usage });
          }
        }) as unknown as AgentLlmCallRecorder
    });

    const target: ResolvedProviderConfig = {
      providerName: "codex-custom",
      provider: "acp",
      providerType: "acp",
      model: "custom-model",
      modelRef: "codex-custom/custom-model",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "high",
      serviceTier: "",
      acp: {
        preset: "codex",
        command: process.execPath,
        args: [script],
        modelProvider: "gateway-1",
        env: { FAKE_CODEX_NO_DEFAULT_EFFORT: "1" }
      }
    };

    try {
      // Turn 1: explicit "high" sets sticky effort on codex_thr_1.
      const m1 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TURN_ONE" }
      });
      const w1 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m1.id });
      await runner.runTurn({ threadId: thread.id, wakeId: w1.id, target, signal: new AbortController().signal });
      const reply1 = agentStore.getActiveMessages(thread.id).at(-1)?.content;
      expect(reply1?.type === "assistant" ? reply1.text : "").toContain(
        "REPLY thread=codex_thr_1 turn=1 model=custom-model tier=default effort=high sentEffort=high"
      );

      // Turn 2: switching back to provider-default with unknown default effort opens a fresh thread
      // (codex_thr_2) and omits effort so Codex does not retain the previous "high" override.
      const m2 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "TURN_TWO" }
      });
      const w2 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m2.id });
      await runner.runTurn({
        threadId: thread.id,
        wakeId: w2.id,
        target: { ...target, reasoningEffort: "provider-default" },
        signal: new AbortController().signal
      });
      const reply2 = agentStore.getActiveMessages(thread.id).at(-1)?.content;
      expect(reply2?.type === "assistant" ? reply2.text : "").toContain(
        "REPLY thread=codex_thr_2 turn=1 model=custom-model tier=default effort=none sentEffort= unsub=codex_thr_1"
      );

      // Turn 3: a turn that consumes tokens and then fails still records full cumulative usage.
      const m3 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "FAIL_AFTER_USAGE" }
      });
      const w3 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m3.id });
      await expect(
        runner.runTurn({
          threadId: thread.id,
          wakeId: w3.id,
          target: { ...target, reasoningEffort: "provider-default" },
          signal: new AbortController().signal
        })
      ).rejects.toThrow("upstream 502");
      expect(recordedCalls[2]?.status).toBe("failed");
      expect(recordedCalls[2]?.usage).toMatchObject({
        inputTokens: 1200,
        outputTokens: 80,
        inputTokenDetails: { cacheReadTokens: 300 },
        outputTokenDetails: { reasoningTokens: 20 }
      });
    } finally {
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });

  test("AcpTurnRunner refreshes warm Codex session when dynamic tool definitions change", async () => {
    const dir = makeTempDir();
    const script = writeFakeCodexScript(dir);
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const thread = agentStore.getOrCreatePersonalThread();
    let webSearchEnabled = false;
    const seenToolSets: string[][] = [];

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
        ...(webSearchEnabled
          ? [
              {
                name: "web_search",
                description: "Search the web",
                parameters: z.object({ query: z.string() }),
                handler: async () => ({})
              }
            ]
          : [])
      ],
      toolDispatcherForThread: () => ({
        registry: { tools: {} },
        dispatch: async (call) => {
          const args = (call.args && typeof call.args === "object" ? call.args : {}) as Record<string, unknown>;
          if (Array.isArray(args.registeredTools)) {
            seenToolSets.push(args.registeredTools.map(String));
          }
          return { result: "ok" };
        }
      }),
      createCallRecorder: () =>
        ({
          startCall: () => "call_1",
          finishCall: () => {}
        }) as unknown as AgentLlmCallRecorder
    });

    const target: ResolvedProviderConfig = {
      providerName: "codex-tools",
      provider: "acp",
      providerType: "acp",
      model: "gpt-6.2-sol",
      modelRef: "codex-tools/gpt-6.2-sol",
      apiKey: "",
      baseURL: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      serviceTier: "",
      acp: {
        preset: "codex",
        command: process.execPath,
        args: [script],
        modelProvider: "gateway-1"
      }
    };

    try {
      const m1 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "CALL_ECHO" }
      });
      const w1 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m1.id });
      await runner.runTurn({ threadId: thread.id, wakeId: w1.id, target, signal: new AbortController().signal });

      webSearchEnabled = true;
      const m2 = agentStore.appendMessage({
        threadId: thread.id,
        role: "user",
        source: "user",
        content: { type: "text", text: "CALL_ECHO" }
      });
      const w2 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: m2.id });
      await runner.runTurn({ threadId: thread.id, wakeId: w2.id, target, signal: new AbortController().signal });

      expect(seenToolSets).toEqual([
        [`${CODEX_DYNAMIC_TOOL_PREFIX}echo_tool`],
        [`${CODEX_DYNAMIC_TOOL_PREFIX}echo_tool`, `${CODEX_DYNAMIC_TOOL_PREFIX}web_search`]
      ]);
    } finally {
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    }
  });
});
