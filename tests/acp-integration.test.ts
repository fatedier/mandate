import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { MandateStore } from "../src/server/app/store.js";
import { loadConfig } from "../src/server/config/load-config.js";
import { configFileProblems } from "../src/server/config/file-check.js";
import { chatModelChoices, listedChatModelRef } from "../src/server/config/model-resolution.js";
import { createAgentModelRouter } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { buildSubagentScope, pickPageSubagentTools, pickSubagentTools } from "../src/server/runtime/scopes/subagent-scope.js";
import { buildManagerScope } from "../src/server/runtime/scopes/manager-scope.js";
import { toolPack } from "../src/server/runtime/tool-packs.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { WorkerRecordStore } from "../src/server/modules/plans/record-store.js";
import { SkillRegistry } from "../src/server/modules/skills/skill-registry.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { WakeLock } from "../src/server/modules/agent/wake-lock.js";
import { RepeatFailureTracker } from "../src/server/modules/agent/repeat-failures.js";
import { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { createSkillNudge } from "../src/server/modules/skills/skill-nudge.js";
import { createAgentCompressionController, planAcpCompaction } from "../src/server/runtime/agent-compression-controller.js";
import { createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { createDisabledLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import {
  AGY_ACP_ENV,
  AcpClientManager,
  acpChildProcessEnv,
  choosePermissionOutcome,
  ensureAgyStrictSettings,
  isMandateMcpPermissionRequest,
  probeAcpProvider,
  resolveAgyMcpSchemaRoot
} from "../src/server/modules/acp/acp-client-manager.js";
import { attachSystemPrompt } from "../src/server/modules/acp/acp-protocol.js";
import { AcpSessionStore, acpBackendKey } from "../src/server/modules/acp/acp-session-store.js";
import { AcpImageUnsupportedError, AcpTurnRunner, type AcpTurnRunnerDeps, normalizeAcpUsage } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import {
  DROID_DISABLED_BUILTIN_SKILLS,
  DROID_ISOLATION_ENV,
  DROID_LLM_REQUEST_TIMEOUT_MS,
  computeDroidUsageDelta,
  droidSessionProjectKey,
  evaluateDroidHookInput,
  isAllowedDroidHookToolName,
  isDroidGateArmedForSession,
  neutralizeDroidPromptBlocks,
  neutralizeDroidSlashCommands,
  prepareDroidSpawnArgs,
  readDroidSessionUsageSnapshot,
  recordDroidSessionStartSentinel,
  resolveDroidSessionSettingsPath,
  waitForDroidUsageDelta
} from "../src/server/modules/acp/droid-gate.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { QUESTIONS_TOOL } from "../src/shared/questions.js";
import { NAME_THREAD_TOOL } from "../src/server/modules/agent/tools/thread-tools.js";
import {
  defaultAcpConfigForPreset,
  providerBilling,
  type AcpProviderConfig
} from "../src/shared/settings.js";
import { toUserFacingError } from "../src/server/platform/errors.js";
import { decideLlmFailure, isInputRejectedLlmError } from "../src/server/modules/llm/retry-policy.js";
const MOCK_ACP_AGENT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "./helpers/mock-acp-agent.ts"
);

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function acpRecorderFactory(store: MandateStore): AcpTurnRunnerDeps["createCallRecorder"] {
  return (target) =>
    new AgentLlmCallRecorder({
      store,
      provider: "acp",
      providerType: "acp",
      providerName: target.providerName,
      model: target.model,
      baseURL: "",
      apiMode: "acp"
    });
}

function mockAcpConfig(overrides: Partial<AcpProviderConfig> = {}): AcpProviderConfig {
  return {
    preset: "custom",
    command: process.execPath,
    args: [MOCK_ACP_AGENT],
    ...overrides
  };
}

function mockAcpTarget(model = "mock-pro", overrides: Partial<AcpProviderConfig> = {}) {
  return {
    provider: "acp" as const,
    providerType: "acp" as const,
    providerName: "mockacp",
    baseURL: "",
    apiKey: "",
    organizationId: "",
    model,
    modelRef: `mockacp/${model}`,
    reasoningEffort: "provider-default" as const,
    serviceTier: "" as const,
    acp: mockAcpConfig(overrides)
  };
}

function createAcpEnv(dir: string) {
  const store = new MandateStore(dir);
  cleanups.push(() => store.db.close());
  const agentStore = new AgentStore(store.db);
  const sessionStore = new AcpSessionStore(store.db);
  const clientManager = new AcpClientManager({ idleEvictMs: 60_000 });
  const mcpServer = new MandateMcpServer();
  cleanups.push(async () => {
    await clientManager.dispose();
    await mcpServer.dispose();
  });
  return { store, agentStore, sessionStore, clientManager, mcpServer };
}

function summaryModel(delta: string, input: number, output: number, cacheRead = 0) {
  return createScriptedStreamLLM([[
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta },
    { type: "text-end", id: "t1" },
    {
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: input, noCache: input - cacheRead, cacheRead, cacheWrite: 0 },
        outputTokens: { total: output, text: output, reasoning: 0 }
      }
    }
  ]]);
}

function createMemoryConfigStore(initial: Record<string, unknown>) {
  let data = structuredClone(initial);
  return {
    read: () => structuredClone(data),
    write: (next: Record<string, unknown>) => {
      data = structuredClone(next);
    }
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ACP provider config, validation, and routing guards", () => {
  test("validates ACP provider config, defaults billing to plan, and rejects unsafe appDataDir", () => {
    expect(providerBilling({ type: "acp" })).toBe("plan");

    const badProblems = configFileProblems({
      models: {
        providers: {
          agy: {
            type: "acp",
            acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "../escape" }
          }
        }
      }
    });
    expect(badProblems.some((p) => p.includes("appDataDir"))).toBe(true);

    // Antigravity (agy) preset restricts models to first-party Gemini models.
    const thirdPartyProblems = configFileProblems({
      models: {
        providers: {
          agy: {
            type: "acp",
            acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp" },
            models: [{ id: "gemini-2.5-pro" }, { id: "claude-opus-4" }]
          }
        }
      },
      agent: {
        routes: {
          personal: { model: "agy/claude-opus-4" }
        }
      }
    });
    expect(thirdPartyProblems.filter((p) => p.includes("first-party Gemini")).length).toBe(2);

    // Optional non-sensitive acp.env validates names and blocks reserved keys (HOME, MANDATE_*).
    const badEnvProblems = configFileProblems({
      models: {
        providers: {
          agy: {
            type: "acp",
            acp: {
              preset: "agy",
              command: "agy",
              args: ["acp"],
              appDataDir: "mandate-acp",
              env: {
                HOME: "/tmp/evil",
                MANDATE_MCP_TOKEN: "forged",
                "123BAD": "x",
                OK_VAR: "line1\nline2"
              }
            }
          }
        }
      }
    });
    expect(badEnvProblems.length).toBe(4);
    expect(
      acpBackendKey("agy", { preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp", env: { HTTPS_PROXY: "http://127.0.0.1:7890" } })
    ).not.toBe(
      acpBackendKey("agy", { preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp" })
    );

    const goodFile = {
      models: {
        default: { model: "openai/gpt-5" },
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          agy: {
            type: "acp",
            acp: { preset: "agy" },
            models: [{ id: "gemini-2.5-pro" }]
          }
        }
      },
      agent: {
        routes: {
          personal: { model: "agy/gemini-2.5-pro", reasoningEffort: "high" }
        }
      }
    };
    expect(configFileProblems(goodFile)).toEqual([]);

    const cfg = loadConfig(undefined, createMemoryConfigStore(goodFile));
    expect(cfg.models.providers.agy?.type).toBe("acp");
    expect(cfg.models.providers.agy?.acp?.command).toBe("agy");
    expect(cfg.models.providers.agy?.acp?.appDataDir).toBe("mandate-acp");
    expect(cfg.agent.personal.providerType).toBe("acp");
    expect(cfg.agent.personal.acp?.command).toBe("agy");

    // ACP models are listed and accepted only when allowAcp is true.
    expect(chatModelChoices(cfg).map((g) => g.providerName)).toEqual(["openai"]);
    expect(chatModelChoices(cfg, { allowAcp: true }).map((g) => g.providerName)).toEqual(["openai", "agy"]);
    expect(listedChatModelRef(cfg, "agy/gemini-2.5-pro")).toBeNull();
    expect(listedChatModelRef(cfg, "agy/gemini-2.5-pro", { allowAcp: true })).toBe("agy/gemini-2.5-pro");

    // Reconciles --app-data-dir launch flag when appDataDir is customized on agy preset.
    const customDirCfg = loadConfig(
      undefined,
      createMemoryConfigStore({
        models: {
          providers: {
            agy: {
              type: "acp",
              acp: {
                preset: "agy",
                command: "agy",
                args: ["acp", "--stdio", "--app-data-dir", "mandate-acp"],
                appDataDir: "mandate-acp-custom"
              },
              models: [{ id: "gemini-2.5-pro" }]
            }
          }
        }
      })
    );
    expect(customDirCfg.models.providers.agy?.acp?.args).toContain("mandate-acp-custom");
    expect(customDirCfg.models.providers.agy?.acp?.args).not.toContain("mandate-acp");

    // Allows ACP on models.default while still enforcing agy first-party model rules.
    const acpOnDefault = configFileProblems({
      models: {
        default: { model: "agy/gemini-2.5-pro" },
        providers: { agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] } }
      }
    });
    expect(acpOnDefault).toEqual([]);

    const badAgyOnDefault = configFileProblems({
      models: {
        default: { model: "agy/claude-opus-4" },
        providers: { agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] } }
      }
    });
    expect(badAgyOnDefault.some((p) => p.includes("models.default.model"))).toBe(true);

    const acpWithFallback = configFileProblems({
      models: {
        default: { model: "openai/gpt-5" },
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] }
        }
      },
      agent: {
        routes: {
          personal: { model: "agy/gemini-2.5-pro", fallbacks: [{ model: "openai/gpt-5" }] }
        }
      }
    });
    expect(acpWithFallback).toEqual([]);

    const acpAsFallback = configFileProblems({
      models: {
        default: { model: "openai/gpt-5" },
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] }
        }
      },
      agent: {
        routes: {
          personal: { model: "openai/gpt-5", fallbacks: [{ model: "agy/gemini-2.5-pro" }] }
        }
      }
    });
    expect(acpAsFallback).toEqual([]);

    // Antigravity Gemini-only policy still applies in fallback slots.
    const agyNonGeminiFallback = configFileProblems({
      models: {
        default: { model: "openai/gpt-5" },
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] }
        }
      },
      agent: {
        routes: {
          personal: { model: "openai/gpt-5", fallbacks: [{ model: "agy/claude-opus-4" }] }
        }
      }
    });
    expect(agyNonGeminiFallback.some((p) => p.includes("agent.routes.personal.fallbacks[0].model"))).toBe(true);

    // Retired agent.routes.subagent / agent.routes.skillReview keys left in
    // older config.json files are ignored cleanly even when referencing an ACP provider.
    const legacyRetiredRoutes = configFileProblems({
      models: {
        default: { model: "openai/gpt-5" },
        providers: {
          openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
          agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] }
        }
      },
      agent: {
        routes: {
          subagent: { model: "agy/gemini-2.5-pro" },
          skillReview: { model: "agy/gemini-2.5-pro" }
        }
      }
    });
    expect(legacyRetiredRoutes).toEqual([]);
  });

});

describe("ACP strict isolation and permission gating", () => {
  test("ensureAgyStrictSettings writes strict toolPermission in isolated dir and refuses user default dir", () => {
    const fakeHome = makeTempDir("mandate-acp-home-");
    const customDir = path.join(fakeHome, ".gemini", "mandate-acp");
    fs.mkdirSync(customDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, "settings.json"), JSON.stringify({ model: "keep-me" }));

    ensureAgyStrictSettings({ preset: "agy", command: "agy", args: ["acp"], appDataDir: "mandate-acp" }, fakeHome);
    const written = JSON.parse(fs.readFileSync(path.join(customDir, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(written.toolPermission).toBe("strict");
    expect(written.model).toBe("keep-me");

    // Must refuse the user's personal antigravity-cli directory (fail closed) both
    // in config validation and before spawning.
    expect(
      configFileProblems({
        models: {
          providers: {
            agy: {
              type: "acp",
              acp: { preset: "agy", command: "agy", args: ["acp"], appDataDir: "antigravity-cli" }
            }
          }
        }
      }).some((p) => p.includes("appDataDir"))
    ).toBe(true);
    expect(() =>
      ensureAgyStrictSettings(
        { preset: "agy", command: "agy", args: ["acp"], appDataDir: "antigravity-cli" },
        fakeHome
      )
    ).toThrow();
    expect(fs.existsSync(path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json"))).toBe(false);
  });

  test("agy ACP preset injects AGY_CLI_AUTO_COMPACT_OVERRIDE=95% above host env while honoring explicit provider env", async () => {
    expect(AGY_ACP_ENV).toEqual({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "95%" });
    const prevHostOverride = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
    process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = "300K";
    try {
      expect(acpChildProcessEnv(undefined, AGY_ACP_ENV).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("95%");
      expect(
        acpChildProcessEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" }, AGY_ACP_ENV).AGY_CLI_AUTO_COMPACT_OVERRIDE
      ).toBe("80%");

      const fakeHome = makeTempDir("mandate-agy-compact-home-");
      const capturedEnvs: Array<NodeJS.ProcessEnv> = [];
      const spyingSpawner = (
        cmd: string,
        args: readonly string[],
        options: { stdio: ["pipe", "pipe", "pipe"]; cwd?: string; env: NodeJS.ProcessEnv }
      ) => {
        capturedEnvs.push({ ...options.env });
        return spawn(cmd, args, options);
      };

      const agyDefaultCfg = mockAcpConfig({ preset: "agy", appDataDir: "mandate-acp" });
      await probeAcpProvider(agyDefaultCfg, { homeDir: fakeHome, spawner: spyingSpawner });
      expect(capturedEnvs[0]?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("95%");

      const clientManager = new AcpClientManager({ idleEvictMs: 0, homeDir: fakeHome, spawner: spyingSpawner });
      cleanups.push(() => clientManager.dispose());
      await clientManager.ensureProcess("thr_agy_default_compact", "agy:default", agyDefaultCfg);
      expect(capturedEnvs[1]?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("95%");

      const agyExplicitCfg = mockAcpConfig({
        preset: "agy",
        appDataDir: "mandate-acp",
        env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: "80%" }
      });
      await clientManager.ensureProcess("thr_agy_explicit_compact", "agy:explicit", agyExplicitCfg);
      expect(capturedEnvs[2]?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("80%");

      const customCfg = mockAcpConfig({ preset: "custom" });
      await clientManager.ensureProcess("thr_custom_compact", "custom:default", customCfg);
      expect(capturedEnvs[3]?.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe("300K");
    } finally {
      if (prevHostOverride === undefined) {
        delete process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE;
      } else {
        process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE = prevHostOverride;
      }
    }
  });

  test("permission gate allows mcp_mandate_* and denies built-in CLI tools", () => {
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const }
    ];
    const mcpByName = {
      sessionId: "s1",
      toolCall: { toolCallId: "1", name: "mcp_mandate_threads", title: "List threads", status: "pending" as const },
      options
    };
    const mcpById = {
      sessionId: "s1",
      toolCall: { toolCallId: "mcp_mandate_threads-1", title: "mcp_mandate_threads", status: "pending" as const },
      options
    };
    const builtinReq = {
      sessionId: "s1",
      toolCall: { toolCallId: "2", title: "echo hi", name: "run_command", status: "pending" as const },
      options
    };
    // Built-in command whose descriptive title mentions mcp_mandate_* MUST be denied.
    const spoofedTitleWithName = {
      sessionId: "s1",
      toolCall: { toolCallId: "3", name: "run_command", title: "Run echo mcp_mandate_bash", status: "pending" as const },
      options
    };
    const spoofedTitleNoName = {
      sessionId: "s1",
      toolCall: { toolCallId: "4", title: "Run echo mcp_mandate_bash", status: "pending" as const },
      options
    };
    expect(isMandateMcpPermissionRequest(mcpByName)).toBe(true);
    expect(isMandateMcpPermissionRequest(mcpById)).toBe(true);
    expect(isMandateMcpPermissionRequest(builtinReq)).toBe(false);
    expect(isMandateMcpPermissionRequest(spoofedTitleWithName)).toBe(false);
    expect(isMandateMcpPermissionRequest(spoofedTitleNoName)).toBe(false);
    expect(isMandateMcpPermissionRequest(spoofedTitleNoName, "mcp_mandate_bash")).toBe(true);
    expect(isMandateMcpPermissionRequest(spoofedTitleNoName, "run_command")).toBe(false);
    expect(choosePermissionOutcome(mcpByName, true)).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(choosePermissionOutcome(builtinReq, false)).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
  });

  test("permission gate supports agy 1.5.26+ call_mcp_tool and isolated Lazy MCP schema reads while blocking non-Mandate targets", () => {
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const }
    ];
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-perm-"));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const agyMcpSchemaRoot = path.join(tmpRoot, ".gemini", "mandate-acp", "mcp");
    const mandateDir = path.join(agyMcpSchemaRoot, "mandate");
    const hashedDir = path.join(agyMcpSchemaRoot, "mandate_3344b159");
    const otherDir = path.join(agyMcpSchemaRoot, "other");
    fs.mkdirSync(mandateDir, { recursive: true });
    fs.mkdirSync(hashedDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    const pingSchema = path.join(mandateDir, "ping_mandate.json");
    const alarmsSchema = path.join(hashedDir, "list_my_alarms.json");
    const otherSchema = path.join(otherDir, "tool.json");
    const outsideFile = path.join(tmpRoot, "secret.json");
    const nonJsonFile = path.join(mandateDir, "notes.txt");
    fs.writeFileSync(pingSchema, "{}");
    fs.writeFileSync(alarmsSchema, "{}");
    fs.writeFileSync(otherSchema, "{}");
    fs.writeFileSync(outsideFile, '{"secret":true}');
    fs.writeFileSync(nonJsonFile, "nope");
    const symlinkEscape = path.join(mandateDir, "escape.json");
    fs.symlinkSync(outsideFile, symlinkEscape);
    const danglingSymlink = path.join(mandateDir, "dangling.json");
    fs.symlinkSync(path.join(tmpRoot, "missing.json"), danglingSymlink);
    const symlinkServerDir = path.join(agyMcpSchemaRoot, "mandate_deadbeef");
    fs.symlinkSync(tmpRoot, symlinkServerDir);
    const trailingSpaceSymlink = `${pingSchema} `;
    fs.symlinkSync(outsideFile, trailingSpaceSymlink);
    const outsideSub = path.join(tmpRoot, "outside-sub");
    fs.mkdirSync(outsideSub, { recursive: true });
    const innerSymlink = path.join(mandateDir, "link");
    fs.symlinkSync(outsideSub, innerSymlink);
    const trailingSpaceDir = path.join(agyMcpSchemaRoot, "mandate ");
    fs.mkdirSync(trailingSpaceDir, { recursive: true });
    const trailingSpaceDirFile = path.join(trailingSpaceDir, "secret.json");
    fs.writeFileSync(trailingSpaceDirFile, '{"secret":true}');

    const callReq = (rawInput: unknown, name = "call_mcp_tool") => ({
      sessionId: "s1",
      toolCall: { toolCallId: "tc_call", name, title: "MCP Tool", status: "pending" as const, rawInput },
      options
    });
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate", ToolName: "get_worker_status", Arguments: {} }))).toBe(true);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate_3344b159", ToolName: "list_my_alarms", Arguments: {} }))).toBe(true);
    expect(isMandateMcpPermissionRequest(callReq({ serverName: "mandate", toolName: "bash" }))).toBe(true);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "other", ToolName: "bash" }))).toBe(false);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate_evil", ToolName: "bash" }))).toBe(false);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate_1234567", ToolName: "bash" }))).toBe(false);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate", serverName: "other", ToolName: "bash" }))).toBe(false);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate", ToolName: "" }))).toBe(false);
    expect(isMandateMcpPermissionRequest(callReq({ ServerName: "mandate", ToolName: "../bash" }))).toBe(false);
    expect(isMandateMcpPermissionRequest(callReq(null))).toBe(false);

    // Flat hashed tool name format (e.g. mcp_mandate_<8hex>_<tool>) is also accepted.
    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: { toolCallId: "tc_flat", name: "mcp_mandate_3344b159_bash", status: "pending" as const },
        options
      })
    ).toBe(true);

    const readReq = (filePath: string, locations?: Array<{ path: string }>) => ({
      sessionId: "s1",
      toolCall: {
        toolCallId: "tc_read",
        name: "read_file",
        title: `File ${filePath}`,
        status: "pending" as const,
        rawInput: { Path: filePath },
        ...(locations ? { locations } : {})
      },
      options
    });
    // Allowed strictly for agyMcpSchemaRoot + mandate/mandate_<8hex>/*.json.
    expect(isMandateMcpPermissionRequest(readReq(pingSchema, [{ path: fs.realpathSync(pingSchema) }]), undefined, { agyMcpSchemaRoot })).toBe(true);
    expect(isMandateMcpPermissionRequest(readReq(alarmsSchema), undefined, { agyMcpSchemaRoot })).toBe(true);
    // Without agyMcpSchemaRoot (e.g. non-agy presets), read_file is always denied.
    expect(isMandateMcpPermissionRequest(readReq(pingSchema))).toBe(false);
    // Traversal, non-Mandate server dir, non-.json, outside file, symlinks, and mismatched locations are denied.
    expect(isMandateMcpPermissionRequest(readReq(otherSchema), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(outsideFile), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(nonJsonFile), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(path.join(mandateDir, "..", "other", "tool.json")), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(path.join(mandateDir, "nested", "tool.json")), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(symlinkEscape), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(danglingSymlink), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(path.join(symlinkServerDir, "secret.json")), undefined, { agyMcpSchemaRoot })).toBe(false);
    // Trailing whitespace symlink and `link/../secret.json` symlink traversal must both be denied.
    expect(isMandateMcpPermissionRequest(readReq(trailingSpaceSymlink, [{ path: trailingSpaceSymlink }]), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(`${mandateDir}/link/../secret.json`, [{ path: `${mandateDir}/link/../secret.json` }]), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(trailingSpaceDirFile, [{ path: trailingSpaceDirFile }]), undefined, { agyMcpSchemaRoot })).toBe(false);
    expect(isMandateMcpPermissionRequest(readReq(pingSchema, [{ path: outsideFile }]), undefined, { agyMcpSchemaRoot })).toBe(false);

    // resolveAgyMcpSchemaRoot honors default homeDir, explicit --gemini-dir, and ignores non-agy / invalid appDataDir.
    expect(
      resolveAgyMcpSchemaRoot(
        { preset: "agy", command: "agy", args: ["acp", "--app-data-dir", "mandate-acp"], appDataDir: "mandate-acp" },
        tmpRoot
      )
    ).toBe(agyMcpSchemaRoot);
    expect(
      resolveAgyMcpSchemaRoot(
        { preset: "agy", command: "agy", args: ["acp", "--gemini-dir", "/custom/gem", "--app-data-dir", "mandate-acp"], appDataDir: "mandate-acp" },
        tmpRoot
      )
    ).toBe("/custom/gem/mandate-acp/mcp");
    expect(
      resolveAgyMcpSchemaRoot(
        { preset: "custom", command: "agy", args: ["acp"], appDataDir: "mandate-acp" },
        tmpRoot
      )
    ).toBeUndefined();
    expect(
      resolveAgyMcpSchemaRoot(
        { preset: "agy", command: "agy", args: ["acp"], appDataDir: "antigravity-cli" },
        tmpRoot
      )
    ).toBeUndefined();
  });

  test("attachSystemPrompt sends string append for _meta.antigravity.systemPrompt while preserving existing _meta keys", () => {
    const agyManaged = {
      config: { preset: "agy" as const, command: "agy", args: ["acp"], appDataDir: "mandate-acp" },
      initResult: {
        protocolVersion: 1,
        agentCapabilities: {
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } }
        }
      }
    };
    const agyParams: Record<string, unknown> = {
      cwd: "/tmp/work",
      _meta: { traceId: "tr_1", antigravity: { tier: "fast" } }
    };
    expect(attachSystemPrompt(agyManaged as never, agyParams, "Mandate role prompt", "new")).toBe(true);
    expect(agyParams._meta).toEqual({
      traceId: "tr_1",
      antigravity: {
        tier: "fast",
        systemPrompt: { append: "Mandate role prompt" }
      }
    });
    expect(agyParams.systemPrompt).toBeUndefined();

    // Standard ACP sessionCapabilities.systemPrompt keeps { mode, content } shape.
    const stdManaged = {
      config: { preset: "custom" as const, command: "custom-acp", args: [] },
      initResult: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { systemPrompt: {} }
        }
      }
    };
    const stdParams: Record<string, unknown> = { cwd: "/tmp/work" };
    expect(attachSystemPrompt(stdManaged as never, stdParams, "Standard prompt", "load")).toBe(true);
    expect(stdParams.systemPrompt).toEqual({
      mode: "append",
      content: [{ type: "text", text: "Standard prompt" }]
    });
  });
});

describe("ACP probing and SettingsService integration", () => {
  test("probeAcpProvider discovers models and SettingsService check/probe work end-to-end", async () => {
    const probed = await probeAcpProvider(
      mockAcpConfig({ env: { MOCK_ACP_ENV_TAG: "proxy-on", HOME: "/tmp/must-be-ignored" } })
    );
    expect(probed.models.map((m) => m.id)).toEqual(["mock-pro", "mock-fast"]);
    expect(probed.supportsImage).toBe(true);
    expect(probed.models[0]?.supportsReasoning).toBe(true);
    expect(probed.agentVersion).toBe("1.0.0+proxy-on");

    const store = createMemoryConfigStore({
      models: {
        providers: {
          mockacp: {
            type: "acp",
            acp: mockAcpConfig(),
            models: []
          },
          emptyacp: { type: "acp", acp: { preset: "custom", command: "", args: [] }, models: [] }
        }
      }
    });
    let probeCalls = 0;
    const settings = new SettingsService({
      configStore: store,
      probeAcp: (cfg) => {
        probeCalls++;
        return probeAcpProvider(cfg);
      }
    });

    settings.updateConfig({
      models: {
        providers: {
          mockacp: {
            type: "acp",
            acp: { preset: "custom", command: mockAcpConfig().command, args: mockAcpConfig().args },
            models: [{ id: "mock-pro", input: ["text", "image"] }]
          },
          emptyacp: {
            type: "acp",
            acp: { preset: "custom", command: "", args: [] },
            models: []
          }
        }
      }
    });
    const publicCfg = settings.getConfigPayload(false);
    expect(publicCfg.models.providers.mockacp?.acp?.command).toBe(mockAcpConfig().command);

    // Rejects reserved env overrides in both updateConfig and probeProviderModels.
    expect(() =>
      settings.updateConfig({
        models: {
          providers: {
            mockacp: {
              type: "acp",
              acp: { preset: "custom", command: mockAcpConfig().command, args: mockAcpConfig().args, env: { HOME: "/tmp/evil" } },
              models: [{ id: "mock-pro", input: ["text", "image"] }]
            }
          }
        }
      })
    ).toThrow(/HOME cannot be overridden/);
    await expect(
      settings.probeProviderModels({
        type: "acp",
        acp: { ...mockAcpConfig(), env: { MANDATE_MCP_TOKEN: "forged" } }
      })
    ).rejects.toThrow(/MANDATE_MCP_TOKEN cannot be overridden/);

    // Non-sensitive env saves, round-trips in config payload, and clears when env: {} is sent.
    settings.updateConfig({
      models: {
        providers: {
          mockacp: {
            type: "acp",
            acp: {
              preset: "custom",
              command: mockAcpConfig().command,
              args: mockAcpConfig().args,
              env: { HTTPS_PROXY: "http://127.0.0.1:7890" }
            },
            models: [{ id: "mock-pro", input: ["text", "image"] }]
          },
          emptyacp: {
            type: "acp",
            acp: { preset: "custom", command: "", args: [] },
            models: []
          }
        }
      }
    });
    expect(settings.getConfigPayload(false).models.providers.mockacp?.acp?.env).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:7890"
    });
    settings.updateConfig({
      models: {
        providers: {
          mockacp: {
            type: "acp",
            acp: { preset: "custom", command: mockAcpConfig().command, args: mockAcpConfig().args, env: {} },
            models: [{ id: "mock-pro", input: ["text", "image"] }]
          },
          emptyacp: {
            type: "acp",
            acp: { preset: "custom", command: "", args: [] },
            models: []
          }
        }
      }
    });
    expect(settings.getConfigPayload(false).models.providers.mockacp?.acp?.env).toBeUndefined();

    const probeRes = await settings.probeProviderModels({
      type: "acp",
      acp: mockAcpConfig()
    });
    expect(probeRes.source).toBe("live");
    expect(probeRes.models.map((m) => m.id)).toEqual(["mock-pro", "mock-fast"]);

    // Concurrent checkProvider + listProviderModels share a single in-flight probe.
    probeCalls = 0;
    const [readyCheck, listed] = await Promise.all([
      settings.checkProvider("mockacp"),
      settings.listProviderModels("mockacp")
    ]);
    expect(probeCalls).toBe(1);
    expect(readyCheck.result).toBe("ready");
    if (readyCheck.result === "ready") {
      expect(readyCheck.modelCount).toBe(2);
    }
    expect(listed.source).toBe("live");
    expect(listed.models.map((m) => m.id)).toEqual(["mock-pro", "mock-fast"]);

    const unchecked = await settings.checkProvider("emptyacp");
    expect(unchecked).toEqual({ providerName: "emptyacp", result: "unchecked", reason: "no-command" });

    // Antigravity (agy) preset filters out third-party models during live probe/listing.
    const agyStore = createMemoryConfigStore({
      models: {
        providers: {
          agy: {
            type: "acp",
            acp: { preset: "agy", command: "agy", args: ["acp", "--app-data-dir", "mandate-acp"], appDataDir: "mandate-acp" },
            models: [{ id: "gemini-2.5-pro" }]
          }
        }
      }
    });
    const agySettings = new SettingsService({
      configStore: agyStore,
      probeAcp: async () => ({
        models: [
          { id: "gemini-2.5-pro", input: ["text", "image"], supportsReasoning: true },
          { id: "gemini-2.5-flash", input: ["text", "image"], supportsReasoning: true },
          { id: "claude-opus-4", input: ["text", "image"], supportsReasoning: true },
          { id: "claude-sonnet-4", input: ["text", "image"], supportsReasoning: true }
        ],
        supportsImage: true
      })
    });
    const agyListed = await agySettings.listProviderModels("agy");
    expect(agyListed.models.map((m) => m.id)).toEqual(["gemini-2.5-pro", "gemini-2.5-flash"]);
    const agyCheck = await agySettings.checkProvider("agy");
    expect(agyCheck.result).toBe("ready");
    if (agyCheck.result === "ready") {
      expect(agyCheck.modelCount).toBe(2);
    }
  });
});

describe("End-to-end WakeScheduler + AcpTurnRunner + MandateMcpServer + mcp-bridge", () => {
  async function setupHarness() {
    const dir = makeTempDir("mandate-acp-e2e-");
    const workDir = path.join(dir, "personal-workdir");
    fs.mkdirSync(workDir, { recursive: true });
    const store = new MandateStore(dir);
    const agentStore = new AgentStore(store.db);
    const thread = agentStore.getOrCreatePersonalThread();

    const registry = new ToolRegistry();
    const toolCallsObserved: Array<{ note: string; threadId: string; wakeId: string; persistedBeforeExec: boolean }> = [];
    registry.register({
      name: "echo_note",
      description: "Echoes a note back from Mandate.",
      parameters: z.object({ note: z.string() }),
      handler: async ({ note }, ctx) => {
        // The assistant/tool-call row must already be in SQLite before dispatch executes.
        const persistedBeforeExec = agentStore
          .getActiveMessages(ctx.threadId)
          .some(
            (m) =>
              m.role === "assistant" &&
              m.content.type === "assistant" &&
              m.content.toolCalls?.some((tc) => tc.toolName === "echo_note")
          );
        toolCallsObserved.push({ note, threadId: ctx.threadId, wakeId: ctx.wakeId, persistedBeforeExec });
        return { echoed: note.toUpperCase() };
      }
    });
    const dispatcher = new ToolDispatcher(registry);
    const wrappedDispatcher = {
      registry: { get tools() { return registry.tools; }, offeredSpecs: () => registry.offeredSpecs() },
      dispatch: (call: { toolCallId: string; toolName: string; args: unknown }, ctx: Parameters<ToolDispatcher["dispatch"]>[1]) =>
        dispatcher.dispatch(call, ctx)
    };

    const events: Array<{ event: string; data: unknown }> = [];
    const sse = {
      emit: (event: string, data: unknown) => {
        events.push({ event, data });
      },
      flushMessageDelta: () => {}
    };

    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse,
      buildSystemPrompt: () => "You are Mandate's Personal Agent.",
      buildToolScope: () => ({ kind: "manager", managerDir: workDir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => wrappedDispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });

    const target = {
      providerName: "mockacp",
      provider: "acp",
      providerType: "acp",
      model: "mock-fast",
      modelRef: "mockacp/mock-fast",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig()
    };

    const scheduler = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are Mandate's Personal Agent.",
      toolDispatcherForThread: () => wrappedDispatcher,
      buildToolScope: () => ({ kind: "manager", managerDir: workDir, projectWorkingDirs: [] }),
      llmModel: createDisabledLanguageModel("unused"),
      acpTurnForThread: (tid) => (tid === thread.id ? target : null),
      acpRunner: runner,
      contextBudgetTokens: 200_000,
      sse
    });

    cleanups.push(async () => {
      scheduler.dispose();
      await runner.dispose();
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    });

    const waitWakeEnd = async (wakeId: string) => {
      for (let i = 0; i < 200; i++) {
        const w = agentStore.getWakeById(wakeId);
        if (w && w.status !== "running") return w;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`wake ${wakeId} did not finish`);
    };

    return { store, agentStore, thread, sessionStore, clientManager, runner, scheduler, events, toolCallsObserved, waitWakeEnd };
  }

  test("blocks built-in tools, executes Mandate MCP tools over mcp-bridge, records transcript/usage/llm_calls, and recovers via session/load", async () => {
    const h = await setupHarness();

    // 1. Built-in tool request must be rejected by Mandate's permission handler.
    const m1 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "TEST_BUILTIN_BLOCK" }
    });
    const w1 = h.scheduler.wake(h.thread.id, "user", m1.id)!;
    const ended1 = await h.waitWakeEnd(w1);
    expect(ended1.status).toBe("finished");
    const msgs1 = h.agentStore.getActiveMessages(h.thread.id);
    const reply1 = msgs1.filter((m) => m.role === "assistant").at(-1);
    expect(reply1?.content.type === "assistant" && reply1.content.text).toBe("BUILTIN_REJECTED");

    // 2. MCP tool call traverses mock-acp-agent -> mandate mcp-bridge -> MandateMcpServer -> ToolDispatcher.
    const m2 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "TEST_MCP_TOOL" }
    });
    const w2 = h.scheduler.wake(h.thread.id, "user", m2.id)!;
    const ended2 = await h.waitWakeEnd(w2);
    expect(ended2.status).toBe("finished");
    expect(h.toolCallsObserved).toHaveLength(1);
    expect(h.toolCallsObserved[0]?.note).toBe("hello-from-acp");
    expect(h.toolCallsObserved[0]?.persistedBeforeExec).toBe(true);
    expect(h.toolCallsObserved[0]?.threadId).toBe(h.thread.id);
    expect(h.toolCallsObserved[0]?.wakeId).toBe(w2);

    const msgs2 = h.agentStore.getActiveMessages(h.thread.id);
    const toolResultMsg = msgs2.find((m) => m.role === "tool");
    expect(toolResultMsg?.content.type).toBe("tool_result");
    if (toolResultMsg?.content.type === "tool_result") {
      expect(toolResultMsg.content.toolName).toBe("echo_note");
      expect(toolResultMsg.content.result).toEqual({ echoed: "HELLO-FROM-ACP" });
    }
    const reply2 = msgs2.filter((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text).at(-1);
    expect(reply2?.content.type === "assistant" && reply2.content.text).toContain("MCP_OK");
    expect(reply2?.content.type === "assistant" && reply2.content.text).toContain("model=mock-fast/high");

    // Verify SSE deltas, model announcement, context usage (from usage_update.used,
    // NOT overwritten by cumulative promptResult.usage.totalTokens), and Activity llm_calls row.
    expect(h.events.some((e) => e.event === SSE_EVENTS.agentMessageDelta)).toBe(true);
    expect(h.events.some((e) => e.event === SSE_EVENTS.agentWakeModel)).toBe(true);
    const usageEvents = h.events
      .filter((e) => e.event === SSE_EVENTS.agentContextUsageUpdated)
      .map((e) => (e.data as { contextUsage?: { inputTokens?: number } }).contextUsage?.inputTokens);
    expect(usageEvents.at(-1)).toBe(1234);
    const llmCalls = h.store.db.prepare("select provider, provider_name, model, input_tokens, cache_read_tokens, metadata_json from llm_calls").all() as Array<{
      provider: string;
      provider_name: string;
      model: string;
      input_tokens: number;
      cache_read_tokens: number;
      metadata_json: string | null;
    }>;
    expect(llmCalls.length).toBeGreaterThanOrEqual(2);
    expect(llmCalls.at(-1)).toMatchObject({
      provider: "acp",
      provider_name: "mockacp",
      model: "mock-fast",
      input_tokens: 700,
      cache_read_tokens: 200
    });
    const lastMeta = JSON.parse(llmCalls.at(-1)?.metadata_json ?? "{}") as Record<string, unknown>;
    expect(lastMeta.threadScope).toBe("personal");
    expect(lastMeta.acpProvider).toBe("mockacp");
    expect(typeof lastMeta.acpSessionId).toBe("string");
    expect(typeof lastMeta.wakeId).toBe("string");
    expect(lastMeta.contextInputTokens).toBe(1234);
    expect(typeof lastMeta.promptMaxSeq).toBe("number");
    expect(lastMeta.promptMaxSeq as number).toBeGreaterThan(0);

    // Usage normalization reconciles both cache-exclusive (e.g. agy) and inclusive ACP backends.
    expect(
      normalizeAcpUsage({
        inputTokens: 34_070,
        outputTokens: 3_274,
        cachedReadTokens: 431_085,
        cachedWriteTokens: 0,
        thoughtTokens: 278,
        totalTokens: 468_429
      })
    ).toMatchObject({
      inputTokens: 465_155,
      outputTokens: 3_274,
      cachedReadTokens: 431_085,
      thoughtTokens: 278,
      totalTokens: 468_429
    });
    expect(
      normalizeAcpUsage({
        inputTokens: 1_000,
        outputTokens: 100,
        cachedReadTokens: 400,
        thoughtTokens: 20,
        totalTokens: 1_100
      })
    ).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 100,
      cachedReadTokens: 400,
      thoughtTokens: 20
    });
    expect(
      normalizeAcpUsage({
        inputTokens: 1_000,
        outputTokens: 100,
        cachedReadTokens: 400,
        thoughtTokens: 50,
        totalTokens: 1_150
      })
    ).toMatchObject({
      inputTokens: 1_000,
      outputTokens: 150,
      cachedReadTokens: 400,
      thoughtTokens: 50
    });
    expect(
      normalizeAcpUsage({
        inputTokens: 500,
        outputTokens: 40,
        cachedReadTokens: 900
      })
    ).toMatchObject({
      inputTokens: 1_400,
      outputTokens: 40,
      totalTokens: 1_440
    });

    // 3. Simulate a Voice message landing between turns AND a full ACP subprocess restart -> session/load recovery!
    const savedSessionBeforeRestart = h.sessionStore.get(h.thread.id)?.acpSessionId;
    expect(savedSessionBeforeRestart).toBeTruthy();
    await h.clientManager.dispose();
    // Simulate server restart losing live in-memory map while keeping SQLite session row.
    await h.runner.dispose();

    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "voice",
      content: { type: "text", text: "voice note between turns" }
    });
    const m3 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "TEST_RECALL" }
    });
    const w3 = h.scheduler.wake(h.thread.id, "user", m3.id)!;
    const ended3 = await h.waitWakeEnd(w3);
    expect(ended3.status).toBe("finished");
    expect(h.sessionStore.get(h.thread.id)?.acpSessionId).toBe(savedSessionBeforeRestart);
    const reply3 = h.agentStore.getActiveMessages(h.thread.id).filter((m) => m.role === "assistant").at(-1);
    expect(reply3?.content.type === "assistant" && reply3.content.text).toContain("TEST_BUILTIN_BLOCK");
    expect(reply3?.content.type === "assistant" && reply3.content.text).toContain("TEST_MCP_TOOL");

    // 4. Compaction invalidation clears the stored session and opens a fresh sessionId next turn.
    h.runner.invalidateSession(h.thread.id);
    expect(h.sessionStore.get(h.thread.id)).toBeNull();
    const m4 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "fresh after compact" }
    });
    const w4 = h.scheduler.wake(h.thread.id, "user", m4.id)!;
    const ended4 = await h.waitWakeEnd(w4);
    expect(ended4.status).toBe("finished");
    const newSessionId = h.sessionStore.get(h.thread.id)?.acpSessionId;
    expect(newSessionId).toBeTruthy();
    expect(newSessionId).not.toBe(savedSessionBeforeRestart);
  });

  test("supports cancellation via session/cancel, mid-turn interleaving reset, and transcript replay", async () => {
    const h = await setupHarness();

    // Warm up the ACP session first so TEST_SLOW enters prompt immediately.
    const mWarm = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "warm-up" }
    });
    const wWarm = h.scheduler.wake(h.thread.id, "user", mWarm.id)!;
    expect((await h.waitWakeEnd(wWarm)).status).toBe("finished");
    expect(h.sessionStore.get(h.thread.id)).not.toBeNull();

    // Cancellation: send TEST_SLOW and cancelWake.
    const m2 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "TEST_SLOW" }
    });
    const w2 = h.scheduler.wake(h.thread.id, "user", m2.id)!;
    await new Promise((r) => setTimeout(r, 120));
    expect(h.scheduler.cancelWake(w2).ok).toBe(true);
    const ended2 = await h.waitWakeEnd(w2);
    expect(ended2.status).toBe("canceled");
    // Cancellation must invalidate the ACP session so the next wake resynchronizes cleanly.
    expect(h.sessionStore.get(h.thread.id)).toBeNull();

    // Mid-turn external message arriving before our own reply interleaves the
    // transcript: runner invalidates the ACP session so the next wake rebuilds
    // cleanly from SQLite without gaps or duplicates.
    const m3 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "TEST_SLOW" }
    });
    const w3 = h.scheduler.wake(h.thread.id, "user", m3.id)!;
    for (let i = 0; i < 60 && !h.sessionStore.get(h.thread.id); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await new Promise((r) => setTimeout(r, 100));
    const midTurnVoice = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "voice",
      content: { type: "text", text: "must-not-be-skipped" }
    });
    const ended3 = await h.waitWakeEnd(w3);
    expect(ended3.status).toBe("finished");
    // Session invalidated because midTurnVoice landed before SLOW_DONE reply.
    expect(h.sessionStore.get(h.thread.id)).toBeNull();

    const w4 = h.scheduler.wake(h.thread.id, "user", midTurnVoice.id)!;
    const ended4 = await h.waitWakeEnd(w4);
    expect(ended4.status).toBe("finished");
    const reply4 = h.agentStore.getActiveMessages(h.thread.id).filter((m) => m.role === "assistant").at(-1);
    expect(reply4?.content.type === "assistant" && reply4.content.text).toContain("must-not-be-skipped");
    expect(h.sessionStore.get(h.thread.id)?.lastSyncedSeq).toBeGreaterThanOrEqual(reply4!.seq);

    // Subprocess exit between turns (without runner.dispose()): runner detects
    // the new process identity and reloads the session via session/load.
    await h.clientManager.dispose();
    const m5 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "",
        metadata: {
          pageQuotes: [{ path: "/notes.md", text: "Ship ACP quote-only test" }]
        }
      }
    });
    const w5 = h.scheduler.wake(h.thread.id, "user", m5.id)!;
    const ended5 = await h.waitWakeEnd(w5);
    expect(ended5.status).toBe("finished");
    const reply5 = h.agentStore.getActiveMessages(h.thread.id).filter((m) => m.role === "assistant").at(-1);
    expect(reply5?.content.type === "assistant" && reply5.content.text).toContain("Ship ACP quote-only test");

    // Intervening native model turn (assistant + tool call + tool result) between
    // ACP turns must be synchronized into the returning ACP session, not dropped.
    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "native-question" }
    });
    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "native-checking-now",
        toolCalls: [{ toolCallId: "tc_native_1", toolName: "echo_note", args: { note: "from-native" } }]
      }
    });
    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "tool",
      source: "self",
      content: {
        type: "tool_result",
        toolCallId: "tc_native_1",
        toolName: "echo_note",
        result: { echoed: "NATIVE_FACT_42" }
      }
    });
    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "native-answer-done" }
    });
    const m6 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "back-on-acp" }
    });
    const w6 = h.scheduler.wake(h.thread.id, "user", m6.id)!;
    const ended6 = await h.waitWakeEnd(w6);
    expect(ended6.status).toBe("finished");
    const reply6 = h.agentStore.getActiveMessages(h.thread.id).filter((m) => m.role === "assistant").at(-1);
    const reply6Text = reply6?.content.type === "assistant" ? (reply6.content.text ?? "") : "";
    expect(reply6Text).toContain("native-answer-done");
    expect(reply6Text).toContain("NATIVE_FACT_42");
    expect(reply6Text).toContain("back-on-acp");

    // Switching effort from explicit ("high") back to "provider-default" restores
    // the session's initial default thought level ("medium") even across session/load.
    const effortDir = makeTempDir("mandate-acp-effort-");
    const managed = await h.clientManager.ensureProcess("thr-effort-check", "effort-check", mockAcpConfig());
    const meta = await h.clientManager.createSession(managed, {
      cwd: effortDir,
      mcpServers: []
    });
    const initialDefault = meta.configOptions.find((o) => o.id === "thought_level")?.defaultValue ?? null;
    expect(initialDefault).toBe("medium");
    const highApplied = await h.clientManager.applyModelAndEffort(managed, meta, "mock-fast", "high");
    expect(highApplied.thoughtLevel).toBe("high");
    // Reload session after restart: session/load reports "high" as current, but
    // passing persisted defaultThoughtLevel restores "medium" on provider-default,
    // and systemPromptAppend is reapplied via the negotiated capability.
    const reloaded = await h.clientManager.loadSession(managed, {
      sessionId: meta.sessionId,
      cwd: effortDir,
      mcpServers: [],
      systemPromptAppend: "Mandate instructions",
      defaultThoughtLevel: initialDefault
    });
    expect(reloaded).not.toBeNull();
    expect(reloaded!.systemPromptApplied).toBe(true);
    const defaultRestored = await h.clientManager.applyModelAndEffort(managed, reloaded!, "mock-fast", "provider-default");
    expect(defaultRestored.thoughtLevel).toBe("medium");
    // Requesting an unavailable ACP model must fail instead of silently running another model.
    await expect(
      h.clientManager.applyModelAndEffort(managed, reloaded!, "nonexistent-model", "provider-default")
    ).rejects.toThrow(/not available/);

    // Small image attachment (where FittedImages.forModel returns null) must still
    // be forwarded as an ACP image block (even in an image-only message).
    const tinyPngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const imgMsg = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "",
        attachments: [
          {
            type: "image",
            id: "img_tiny_1",
            name: "tiny.png",
            mediaType: "image/png",
            data: tinyPngBase64,
            sizeBytes: 68
          }
        ]
      }
    });
    const wImg = h.scheduler.wake(h.thread.id, "user", imgMsg.id)!;
    const endedImg = await h.waitWakeEnd(wImg);
    expect(endedImg.status).toBe("finished");
    const replyImg = h.agentStore.getActiveMessages(h.thread.id).filter((m) => m.role === "assistant").at(-1);
    expect(replyImg?.content.type === "assistant" && replyImg.content.text).toContain("images=1");

    // Text-only ACP model capability must suppress image blocks even when CLI supports images.
    const textOnlyMcp = new MandateMcpServer();
    cleanups.push(() => {
      void textOnlyMcp.dispose();
    });
    const textOnlyRunner = new AcpTurnRunner({
      agentStore: h.agentStore,
      sessionStore: h.sessionStore,
      clientManager: h.clientManager,
      mcpServer: textOnlyMcp,
      sse: { emit() {} },
      supportsImageForThread: () => false,
      buildSystemPrompt: () => "You are personal agent.",
      buildToolScope: () => ({
        kind: "manager",
        managerDir: makeTempDir("mandate-acp-textonly-"),
        projectWorkingDirs: []
      }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => new ToolDispatcher(new ToolRegistry()),
      createCallRecorder: () =>
        new AgentLlmCallRecorder({
          store: h.store,
          provider: "acp",
          providerType: "acp",
          providerName: "mockacp",
          model: "mock-fast",
          baseURL: "",
          apiMode: "acp"
        })
    });
    cleanups.push(() => {
      void textOnlyRunner.dispose();
    });
    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "text-only-check",
        attachments: [
          {
            type: "image",
            id: "img_tiny_2",
            name: "tiny2.png",
            mediaType: "image/png",
            data: tinyPngBase64,
            sizeBytes: 68
          }
        ]
      }
    });
    await textOnlyRunner.runTurn({
      threadId: h.thread.id,
      wakeId: "wk_text_only",
      target: {
        provider: "acp",
        providerType: "acp",
        providerName: "mockacp",
        model: "mock-fast",
        modelRef: "mockacp/mock-fast",
        baseURL: "",
        organizationId: "",
        apiKey: "",
        reasoningEffort: "provider-default",
        serviceTier: "",
        acp: mockAcpConfig()
      },
      signal: new AbortController().signal
    });
    const textOnlyReply = h.agentStore.getActiveMessages(h.thread.id).filter((m) => m.role === "assistant").at(-1);
    const textOnlyStr = textOnlyReply?.content.type === "assistant" ? (textOnlyReply.content.text ?? "") : "";
    expect(textOnlyStr).not.toContain("images=1");
    expect(textOnlyStr).toContain("Image attachments omitted");

    // Output-limit stop (stopReason: "max_tokens") surfaces as a cut_off failure row.
    const maxTokMsg = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "TEST_MAX_TOKENS" }
    });
    const wMax = h.scheduler.wake(h.thread.id, "user", maxTokMsg.id)!;
    const endedMax = await h.waitWakeEnd(wMax);
    expect(endedMax.status).toBe("finished");
    const failureRow = h.agentStore
      .getMessagesSince(h.thread.id, 0)
      .find((m) => m.role === "system" && m.content.type === "wake_failure" && m.wakeId === wMax);
    expect(failureRow?.content.type === "wake_failure" && failureRow.content.status).toBe("cut_off");

    // Deleting a consumed message must invalidate the ACP session before the next turn.
    const sessionBeforeDelete = h.sessionStore.get(h.thread.id)?.acpSessionId;
    expect(sessionBeforeDelete).toBeTruthy();
    h.agentStore.removeMessages(h.thread.id, [maxTokMsg.id]);
    const afterDeleteMsg = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "after-delete-check" }
    });
    const wDel = h.scheduler.wake(h.thread.id, "user", afterDeleteMsg.id)!;
    const endedDel = await h.waitWakeEnd(wDel);
    expect(endedDel.status).toBe("finished");
    const sessionAfterDelete = h.sessionStore.get(h.thread.id)?.acpSessionId;
    expect(sessionAfterDelete).toBeTruthy();
    expect(sessionAfterDelete).not.toBe(sessionBeforeDelete);

    // Persisted session with lastSyncedSeq === 0 (e.g. canceled during setup
    // before its first prompt ran) must be recreated after restart rather than
    // session/load'd without its fallback system instructions.
    const preZeroStored = h.sessionStore.get(h.thread.id)!;
    h.sessionStore.upsert({
      threadId: preZeroStored.threadId,
      backendKey: preZeroStored.backendKey,
      acpSessionId: preZeroStored.acpSessionId,
      lastSyncedSeq: 0,
      modelId: preZeroStored.modelId,
      thoughtLevel: preZeroStored.thoughtLevel,
      defaultThoughtLevel: preZeroStored.defaultThoughtLevel
    });
    await h.runner.dispose();
    await h.clientManager.dispose();
    const afterZeroMsg = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "after-zero-seq-restart" }
    });
    const wZero = h.scheduler.wake(h.thread.id, "user", afterZeroMsg.id)!;
    expect((await h.waitWakeEnd(wZero)).status).toBe("finished");
    const sessionAfterZero = h.sessionStore.get(h.thread.id)?.acpSessionId;
    expect(sessionAfterZero).toBeTruthy();
    expect(sessionAfterZero).not.toBe(preZeroStored.acpSessionId);

    // MandateMcpServer tracks repeated identical tool failures (nudge at 3, stop at 5)
    // and drainTurn waits for in-flight local tool executions before settling.
    const mcp = new MandateMcpServer();
    cleanups.push(() => {
      void mcp.dispose();
    });
    let releaseSlowTool: (() => void) | null = null;
    let slowToolFinished = false;
    const reg = new ToolRegistry();
    reg.register({
      name: "always_fail",
      description: "Always fails.",
      parameters: z.object({ x: z.number(), kind: z.enum(["report", "design", ""]).optional() }),
      handler: async () => {
        throw new Error("boom");
      }
    });
    reg.register({
      name: "slow_tool",
      description: "Waits for release.",
      parameters: z.object({}),
      handler: async () => {
        await new Promise<void>((resolve) => {
          releaseSlowTool = resolve;
        });
        slowToolFinished = true;
        return { ok: true };
      }
    });
    const disp = new ToolDispatcher(reg);
    const sess = mcp.registerSession({
      threadId: h.thread.id,
      getDefinitions: () => reg.definitions,
      getDispatcher: () => disp,
      getToolScope: () => ({ kind: "manager", managerDir: makeTempDir("mandate-acp-mcp-"), projectWorkingDirs: [] })
    });
    const tracker = new RepeatFailureTracker();
    let stopReason: string | null = null;
    mcp.bindTurn(sess.token, {
      wakeId: "wk_repeat",
      repeatFailures: tracker,
      onRepeatStop: (r) => {
        stopReason = r;
      }
    });
    const callMcp = async (name: string, args: Record<string, unknown>) => {
      const res = await mcp.handleRequest(
        new Request(sess.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${sess.token}`
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Math.floor(Math.random() * 1e6),
            method: "tools/call",
            params: { name, arguments: args }
          })
        })
      );
      return (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    };
    // tools/list strips empty-string enum values rejected by strict providers (e.g. Gemini).
    const listRes = await mcp.handleRequest(
      new Request(sess.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${sess.token}`
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} })
      })
    );
    const listedBody = (await listRes.json()) as {
      result?: { tools?: Array<{ name: string; inputSchema?: { properties?: Record<string, { enum?: string[] }> } }> };
    };
    const alwaysFailTool = listedBody.result?.tools?.find((t) => t.name === "always_fail");
    expect(alwaysFailTool?.inputSchema?.properties?.kind?.enum).toEqual(["report", "design"]);

    for (let i = 0; i < 5; i++) {
      await callMcp("always_fail", { x: 1 });
    }
    expect(String(stopReason)).toContain("always_fail failed 5 times in a row");

    // Soft { error: string } results also trigger repeat-failure tracking with scope-aware nudges.
    reg.register({
      name: "soft_fail",
      description: "Returns a pure error object.",
      parameters: z.object({ id: z.string() }),
      handler: async () => ({ error: "schedule not found" })
    });
    const softTracker = new RepeatFailureTracker();
    let softStopReason: string | null = null;
    mcp.bindTurn(sess.token, {
      wakeId: "wk_soft_repeat",
      threadScope: "subagent",
      repeatFailures: softTracker,
      onRepeatStop: (r) => {
        softStopReason = r;
      }
    });
    let thirdText = "";
    for (let i = 0; i < 5; i++) {
      const res = await callMcp("soft_fail", { id: "missing" });
      if (i === 2) thirdText = res.result?.content?.[0]?.text ?? "";
    }
    expect(thirdText).toContain("failed 3 times in a row");
    expect(thirdText).not.toContain("`alarms`");
    expect(thirdText).not.toContain("`monitor`");
    expect(String(softStopReason)).toContain("soft_fail failed 5 times in a row");

    const slowPromise = callMcp("slow_tool", {});
    for (let i = 0; i < 40 && !releaseSlowTool; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(releaseSlowTool).not.toBeNull();
    let drained = false;
    const drainPromise = mcp.drainTurn(sess.token).then(() => {
      drained = true;
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(drained).toBe(false);
    expect(slowToolFinished).toBe(false);
    releaseSlowTool!();
    await drainPromise;
    await slowPromise;
    expect(drained).toBe(true);
    expect(slowToolFinished).toBe(true);
  });

  test("invalidates session on failed model setup and never arms idle timer after turn cleanup", async () => {
    const h = await setupHarness();
    // Establish a live session first.
    const m1 = h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "setup-session" }
    });
    const w1 = h.scheduler.wake(h.thread.id, "user", m1.id)!;
    expect((await h.waitWakeEnd(w1)).status).toBe("finished");
    expect(h.sessionStore.get(h.thread.id)).not.toBeNull();

    // Failing model selection (e.g. unavailable model or canceled set_config_option)
    // must invalidate the session so cached configOptions can never drift.
    h.agentStore.appendMessage({
      threadId: h.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "trigger-bad-model" }
    });
    const baseTarget = {
      providerName: "mockacp",
      provider: "acp",
      providerType: "acp" as const,
      model: "nonexistent-model",
      modelRef: "mockacp/nonexistent-model",
      reasoningEffort: "provider-default" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig()
    };
    await expect(
      h.runner.runTurn({
        threadId: h.thread.id,
        wakeId: "wk-bad-model",
        target: baseTarget,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/not available/);
    expect(h.sessionStore.get(h.thread.id)).toBeNull();

    // Draining a local MCP tool after prompt failure must not arm a stale idle
    // timer that terminates the managed process after runTurn has settled.
    let terminateCalls = 0;
    let boundTurn: { onToolStart?: () => void; onToolEnd?: () => void } | null = null;
    const fakeManaged = {
      backendKey: "fake",
      config: mockAcpConfig(),
      proc: {} as never,
      connection: {} as never,
      initResult: { protocolVersion: 1 },
      listeners: new Map(),
      sessionMetas: new Map(),
      toolNamesById: new Map(),
      stderrTail: [],
      closed: false
    };
    const fakeRunner = new AcpTurnRunner({
      agentStore: h.agentStore,
      sessionStore: h.sessionStore,
      clientManager: {
        ensureProcess: async () => fakeManaged,
        createSession: async () => ({
          sessionId: "fake-sess-1",
          configOptions: [],
          availableModelIds: ["mock-pro"],
          currentModelId: "mock-pro",
          systemPromptApplied: true
        }),
        loadSession: async () => null,
        applyModelAndEffort: async () => ({ modelId: "mock-pro", thoughtLevel: null }),
        subscribeSession: () => () => {},
        prompt: async () => {
          boundTurn?.onToolStart?.();
          throw new Error("simulated prompt crash");
        },
        cancel: async () => {},
        terminateProcess: () => {
          terminateCalls++;
        }
      } as unknown as AcpClientManager,
      mcpServer: {
        registerSession: () => ({
          token: "tok-fake",
          url: "http://127.0.0.1:1/mcp",
          stdioSpec: { name: "mandate", command: "true", args: [], env: [] }
        }),
        unregisterSession: () => {},
        bindTurn: (_token: string, turn: { onToolStart?: () => void; onToolEnd?: () => void } | null) => {
          if (turn) boundTurn = turn;
        },
        drainTurn: async () => {
          // Simulates the in-flight MCP tool finishing while finally awaits drainTurn.
          boundTurn?.onToolEnd?.();
        }
      } as unknown as MandateMcpServer,
      sse: { emit: () => {} },
      idleTimeoutMs: 40,
      buildSystemPrompt: () => "You are helpful.",
      buildToolScope: () => ({ kind: "manager", managerDir: makeTempDir("mandate-acp-fake-"), projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => new ToolDispatcher(new ToolRegistry()),
      createCallRecorder: () =>
        ({
          startCall: () => "call-1",
          finishCall: () => {}
        }) as unknown as AgentLlmCallRecorder
    });

    const controller = new AbortController();
    await expect(
      fakeRunner.runTurn({
        threadId: h.thread.id,
        wakeId: "wk-fake-drain",
        target: {
          ...baseTarget,
          model: "mock-pro",
          modelRef: "mockacp/mock-pro"
        },
        signal: controller.signal
      })
    ).rejects.toThrow("simulated prompt crash");
    // Wait past idleTimeoutMs (40ms): no stale timer should fire!
    await new Promise((r) => setTimeout(r, 120));
    expect(terminateCalls).toBe(0);
  });
});

describe("ACP multi-scope routing, per-thread isolation, idle eviction, and subagents", () => {
  test("isolates ACP subprocesses per thread, evicts idle and stale backends, and disposes cleanly", async () => {
    const clientManager = new AcpClientManager({ idleEvictMs: 120 });
    cleanups.push(() => clientManager.dispose());

    const cfgA = mockAcpConfig({ env: { MANDATE_TEST_TAG: "v1" } });
    const keyA = acpBackendKey("mockacp", cfgA);
    const proc1 = await clientManager.ensureProcess("thr_a", keyA, cfgA);
    const proc2 = await clientManager.ensureProcess("thr_b", keyA, cfgA);

    // Distinct subprocesses per thread even on identical backendKey.
    expect(proc1).not.toBe(proc2);
    expect(proc1.proc.pid).not.toBe(proc2.proc.pid);
    expect(clientManager.hasLiveProcess("thr_a")).toBe(true);
    expect(clientManager.hasLiveProcess("thr_b")).toBe(true);

    // Canceling / terminating thread A never kills thread B's subprocess.
    clientManager.beginTurn(proc2);
    clientManager.terminateThread("thr_a", { force: true });
    expect(clientManager.hasLiveProcess("thr_a")).toBe(false);
    expect(clientManager.hasLiveProcess("thr_b")).toBe(true);
    expect(proc2.closed).toBe(false);

    // Stale backend eviction marks an active thread to retire after its turn ends,
    // without interrupting the active turn, and immediately kills idle stale processes.
    const procIdle = await clientManager.ensureProcess("thr_idle", keyA, cfgA);
    expect(clientManager.hasLiveProcess("thr_idle")).toBe(true);
    clientManager.evictStaleBackends(new Set(["mockacp:new-hash"]));
    expect(clientManager.hasLiveProcess("thr_idle")).toBe(false);
    expect(procIdle.closed).toBe(true);
    expect(clientManager.hasLiveProcess("thr_b")).toBe(true);
    clientManager.endTurn(proc2);
    expect(clientManager.hasLiveProcess("thr_b")).toBe(false);
    expect(proc2.closed).toBe(true);

    // Idle eviction reaps an idle subprocess automatically after idleEvictMs.
    const procEvict = await clientManager.ensureProcess("thr_evict", keyA, cfgA);
    clientManager.beginTurn(procEvict);
    clientManager.endTurn(procEvict);
    expect(clientManager.hasLiveProcess("thr_evict")).toBe(true);
    await new Promise((r) => setTimeout(r, 220));
    expect(clientManager.hasLiveProcess("thr_evict")).toBe(false);
    expect(procEvict.closed).toBe(true);
  });

  test("records subagent_step metadata, uses worker cwd, disposes subagent subprocesses, and exposes per-thread scope tools", async () => {
    const dir = makeTempDir("mandate-acp-p2-sub-");
    const workerDir = makeTempDir("mandate-acp-worker-cwd-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const parentThread = agentStore.createManagerThread("Parent");
    const subThread = agentStore.createSubagentThread("task_sub_1");
    const wake = agentStore.createWake({ threadId: subThread.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: subThread.id,
      role: "user",
      source: "user",
      wakeId: wake.id,
      content: { type: "text", text: "Subagent check" }
    });

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      stepRecordingForThread: (tid) =>
        tid === subThread.id
          ? { purpose: "subagent_step", metadata: { parentThreadId: parentThread.id } }
          : null,
      buildSystemPrompt: () => "You are a subagent.",
      buildToolScope: () => ({
        kind: "worker",
        worker: { workingDir: workerDir },
        project: { workingDir: dir }
      }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => new ToolDispatcher(new ToolRegistry()),
      createCallRecorder: acpRecorderFactory(store)
    });

    const target = mockAcpTarget();

    const outcome = await runner.runTurn({
      threadId: subThread.id,
      wakeId: wake.id,
      target,
      signal: new AbortController().signal
    });
    expect(outcome.stepCount).toBe(1);
    expect(clientManager.hasLiveProcess(subThread.id)).toBe(true);
    expect(sessionStore.get(subThread.id)).not.toBeNull();

    const callRow = store.db
      .prepare("select purpose, metadata_json from llm_calls where scope_id = ?")
      .get(subThread.id) as { purpose: string; metadata_json: string } | null;
    expect(callRow?.purpose).toBe("subagent_step");
    const meta = JSON.parse(callRow!.metadata_json) as Record<string, unknown>;
    expect(meta.parentThreadId).toBe(parentThread.id);
    expect(meta.threadScope).toBe("subagent");

    // Disposing the subagent thread tears down its subprocess and persisted ACP session row.
    runner.disposeThread(subThread.id);
    expect(clientManager.hasLiveProcess(subThread.id)).toBe(false);
    expect(sessionStore.get(subThread.id)).toBeNull();

    // Verify dynamic per-thread registry definitions on subagent & duty manager scopes.
    const makeTool = (name: string) => ({
      name,
      description: name,
      parameters: z.object({}),
      handler: async () => "ok"
    });
    const personalPack = toolPack("personal.test", ["personal"], [
      makeTool("read"),
      makeTool("memory_read"),
      makeTool("ask")
    ]);
    const managerPack = toolPack("manager.test", ["manager"], [
      makeTool("read"),
      makeTool(QUESTIONS_TOOL),
      makeTool(NAME_THREAD_TOOL)
    ]);
    const backgroundTasks = new BackgroundTaskStore(store.db);
    const projectsStore = new ProjectsStore(store.db);
    const workersStore = new WorkersStore(store.db);
    const generalTask = backgroundTasks.create({
      id: "task_sub_1",
      parentThreadId: parentThread.id,
      childThreadId: subThread.id,
      type: "general",
      title: "Gen",
      task: "do it"
    });
    const pageSubThread = agentStore.createSubagentThread("task_page_1");
    const personalOwner = agentStore.getOrCreateThread("personal", null);
    backgroundTasks.create({
      id: "task_page_1",
      parentThreadId: personalOwner.id,
      childThreadId: pageSubThread.id,
      type: "page",
      title: "Page",
      task: "update page"
    });
    expect(generalTask.id).toBeTruthy();

    const subScope = buildSubagentScope({
      agentStore,
      backgroundTasks,
      workersStore,
      projectsStore,
      toolPacks: {
        worker: pickSubagentTools("worker", []),
        manager: pickSubagentTools("manager", [managerPack]),
        personal: pickSubagentTools("personal", [personalPack])
      },
      parentToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      page: { dir, toolPack: pickPageSubagentTools([personalPack]) }
    });
    expect(subScope.toolDefinitions).toEqual([]);
    expect(subScope.dispatcherForThread?.(subThread.id).registry.definitions?.map((d) => d.name)).toEqual(["read"]);
    expect(subScope.dispatcherForThread?.(pageSubThread.id).registry.definitions?.map((d) => d.name)).toEqual(["read"]);

    const mgrScope = buildManagerScope({
      agentStore,
      projectsStore,
      workersStore,
      records: new WorkerRecordStore(store.db),
      skillRegistry: new SkillRegistry(),
      toolPacks: [managerPack],
      duty: {
        isDutyThread: (tid) => tid === parentThread.id,
        context: () => null
      }
    });
    expect(mgrScope.wrappedDispatcher.registry.definitions?.map((d) => d.name)).toEqual([
      "read",
      NAME_THREAD_TOOL,
      "describe_tools",
      "call_tool"
    ]);
    expect(mgrScope.dispatcherForThread?.(parentThread.id).registry.definitions?.map((d) => d.name)).toEqual(["read"]);
  });

  test("disposeThread during an active MCP tool call rejects new calls while waiting for in-flight tool drain", async () => {
    const dir = makeTempDir("mandate-acp-p2-drain-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const mgrThread = agentStore.createManagerThread("Archive mid-tool");
    const wake = agentStore.createWake({ threadId: mgrThread.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: mgrThread.id,
      role: "user",
      source: "user",
      wakeId: wake.id,
      content: { type: "text", text: "TEST_MCP_TOOL" }
    });

    let toolStartedResolve!: () => void;
    const toolStarted = new Promise<void>((r) => {
      toolStartedResolve = r;
    });
    let releaseTool!: () => void;
    const toolGate = new Promise<void>((r) => {
      releaseTool = r;
    });
    let toolFinished = false;

    const registry = new ToolRegistry();
    registry.register({
      name: "echo_note",
      description: "Blocks until released",
      parameters: z.object({ message: z.string().optional() }),
      handler: async () => {
        toolStartedResolve();
        await toolGate;
        toolFinished = true;
        return "slow-finished";
      }
    });
    const dispatcher = new ToolDispatcher(registry);

    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "You are a manager.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });

    const target = mockAcpTarget();

    let turnSettled = false;
    const turnPromise = runner
      .runTurn({
        threadId: mgrThread.id,
        wakeId: wake.id,
        target,
        signal: new AbortController().signal
      })
      .finally(() => {
        turnSettled = true;
      });
    turnPromise.catch(() => {});

    // Wait until the local Mandate MCP tool is actively executing.
    await toolStarted;
    const registeredToken = (runner as unknown as { liveSessions: Map<string, { mcpToken: string }> }).liveSessions.get(
      mgrThread.id
    )?.mcpToken;
    expect(registeredToken).toBeTruthy();

    // Simulate archiving the thread mid-tool: disposeThread terminates the subprocess
    // and unregisters the MCP session, but runTurn MUST wait for the local tool to finish.
    runner.disposeThread(mgrThread.id);

    // New MCP requests on the unregistered token must be rejected immediately with 401.
    const mcpUrl = mcpServer.ensureStarted();
    const rejectedRes = await mcpServer.handleRequest(
      new Request(mcpUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${registeredToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      })
    );
    expect(rejectedRes.status).toBe(401);

    // Give the subprocess termination plenty of time to reject promptPromise;
    // runTurn must STILL be blocked in drainTurn while slow_tool is unfinished.
    await new Promise((r) => setTimeout(r, 150));
    expect(toolFinished).toBe(false);
    expect(turnSettled).toBe(false);

    // Release slow_tool: now drainTurn finishes and runTurn settles cleanly.
    releaseTool();
    await expect(turnPromise).rejects.toThrow();
    expect(toolFinished).toBe(true);
    expect(turnSettled).toBe(true);
    expect(clientManager.hasLiveProcess(mgrThread.id)).toBe(false);
    expect(sessionStore.get(mgrThread.id)).toBeNull();
    // Transcript must include the finished tool result written before the wake lock released.
    const toolResults = agentStore.getActiveMessages(mgrThread.id).filter((m) => m.role === "tool");
    expect(toolResults.length).toBe(1);
    expect(toolResults[0]?.content.type === "tool_result" ? toolResults[0].content.result : null).toBe("slow-finished");
  });
});

describe("Factory Droid (droid) ACP preset, PreToolUse gate, and HTTP MCP", () => {
  test("Droid PreToolUse gate allows only ToolSearch, Script, WaitForScript, and mandate__* / mandate___* tools", () => {
    expect(isAllowedDroidHookToolName("ToolSearch")).toBe(true);
    expect(isAllowedDroidHookToolName("Script")).toBe(true);
    expect(isAllowedDroidHookToolName("WaitForScript")).toBe(true);
    expect(isAllowedDroidHookToolName("mandate__bash")).toBe(true);
    expect(isAllowedDroidHookToolName("mandate__read")).toBe(true);
    expect(isAllowedDroidHookToolName("mandate___read")).toBe(true);
    expect(isAllowedDroidHookToolName("mandate___exec")).toBe(true);

    // Built-in tools, other MCP servers, empty suffixes, and non-strings must be blocked.
    for (const bad of [
      "Read",
      "Execute",
      "Edit",
      "Create",
      "Grep",
      "Glob",
      "LS",
      "WebSearch",
      "FetchUrl",
      "Task",
      "Skill",
      "TodoWrite",
      "other__read",
      "other___read",
      "mandate__",
      "mandate___",
      "mandate____",
      "mandate__foo bar",
      "",
      null,
      undefined
    ]) {
      expect(isAllowedDroidHookToolName(bad)).toBe(false);
    }

    // Spoofed tool_input containing an allowed tool name must never fool JSON parsing.
    const spoofed = evaluateDroidHookInput(
      JSON.stringify({
        hookEventName: "PreToolUse",
        tool_name: "Execute",
        tool_input: { command: 'echo \'"tool_name":"ToolSearch"\'' }
      })
    );
    expect(spoofed).toEqual({ allow: false, toolName: "Execute" });

    expect(evaluateDroidHookInput(JSON.stringify({ tool_name: "mandate__bash" }))).toEqual({
      allow: true,
      toolName: "mandate__bash"
    });
    expect(evaluateDroidHookInput(JSON.stringify({ tool_name: "mandate___ping" }))).toEqual({
      allow: true,
      toolName: "mandate___ping"
    });
    expect(evaluateDroidHookInput("not-json")).toEqual({ allow: false, toolName: null });
  });

  test("prepareDroidSpawnArgs writes isolated normal-mode settings with PreToolUse hook and merges user settings safely", () => {
    const dir = makeTempDir("mandate-droid-args-");
    const userSettings = path.join(dir, "user-settings.json");
    fs.writeFileSync(
      userSettings,
      JSON.stringify({
        autonomyMode: "auto-high",
        sessionDefaultSettings: {
          interactionMode: "spec",
          autonomyLevel: "high",
          specModeModel: "keep-spec-model"
        },
        customSetting: "keep-me",
        disabledSkills: ["my-custom-skill", "Review"],
        hooks: {
          hooksDisabled: true,
          PreToolUse: [{ matcher: "Other", hooks: [] }]
        }
      }),
      "utf8"
    );

    const prepared = prepareDroidSpawnArgs(
      ["exec", "--output-format", "acp", "--settings", userSettings],
      dir,
      {
        gateCommand: "'/bin/mandate' acp-droid-gate",
        sessionStartCommand: "'/bin/mandate' acp-droid-gate '--session-start-sentinel' '/tmp/s.log'"
      }
    );
    const outArgs = prepared.args;
    const settingsIdx = outArgs.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(-1);
    const writtenPath = outArgs[settingsIdx + 1]!;
    expect(writtenPath).not.toBe(userSettings);
    expect(outArgs.filter((a) => a === "--settings").length).toBe(1);

    const written = JSON.parse(fs.readFileSync(writtenPath, "utf8")) as Record<string, unknown>;
    expect(written.autonomyMode).toBe("normal");
    expect(written.sessionDefaultSettings).toEqual({
      interactionMode: "auto",
      autonomyLevel: "off",
      specModeModel: "keep-spec-model"
    });
    expect(written.blockOnStartupLoad).toBe(true);
    expect(written.llmRequestTimeout).toBe(DROID_LLM_REQUEST_TIMEOUT_MS);
    expect(written.customSetting).toBe("keep-me");
    const disabledSkills = written.disabledSkills as string[];
    expect(Array.isArray(disabledSkills)).toBe(true);
    expect(disabledSkills[0]).toBe("my-custom-skill");
    // Case-insensitive deduplication preserves user entry while disabling all built-in Droid skills.
    expect(disabledSkills.filter((s) => s.toLowerCase() === "review")).toEqual(["Review"]);
    for (const builtin of DROID_DISABLED_BUILTIN_SKILLS) {
      expect(disabledSkills.some((s) => s.toLowerCase() === builtin)).toBe(true);
    }
    const hooks = written.hooks as Record<string, unknown>;
    expect(hooks.hooksDisabled).toBe(false);
    const preToolUse = hooks.PreToolUse as Array<{
      matcher: string;
      hooks: Array<{ command: string; onFailure?: string }>;
    }>;
    expect(preToolUse[0]?.matcher).toBe("*");
    expect(preToolUse[0]?.hooks[0]?.command).toBe("'/bin/mandate' acp-droid-gate");
    expect(preToolUse[0]?.hooks[0]?.onFailure).toBe("block");
    expect(preToolUse.length).toBe(2);
    const sessionStart = hooks.SessionStart as Array<{
      matcher: string;
      hooks: Array<{ command: string; onFailure?: string }>;
    }>;
    expect(sessionStart[0]?.matcher).toBe("*");
    expect(sessionStart[0]?.hooks[0]?.command).toBe(
      "'/bin/mandate' acp-droid-gate '--session-start-sentinel' '/tmp/s.log'"
    );
    expect(sessionStart[0]?.hooks[0]?.onFailure).toBe("block");

    // Sentinel verification accepts only valid SessionStart payloads matching the session id.
    expect(isDroidGateArmedForSession(prepared.sentinelPath, "sess-1")).toBe(false);
    expect(
      recordDroidSessionStartSentinel(
        JSON.stringify({ hook_event_name: "PreToolUse", session_id: "sess-1" }),
        prepared.sentinelPath
      )
    ).toBe(false);
    expect(
      recordDroidSessionStartSentinel(
        JSON.stringify({ hook_event_name: "SessionStart", session_id: "sess-1" }),
        prepared.sentinelPath
      )
    ).toBe(true);
    expect(isDroidGateArmedForSession(prepared.sentinelPath, "sess-1")).toBe(true);
    expect(isDroidGateArmedForSession(prepared.sentinelPath, "sess-2")).toBe(false);

    // User's original settings file must remain untouched.
    const untouched = JSON.parse(fs.readFileSync(userSettings, "utf8")) as Record<string, unknown>;
    expect(untouched.autonomyMode).toBe("auto-high");

    // JSONC settings files (comments + trailing commas) must preserve custom fields across overlay merge.
    const jsoncSettings = path.join(dir, "user-settings.jsonc");
    const jsoncRaw = [
      "{",
      "  // Comment in Droid runtime settings",
      '  "autonomyMode": "auto-high",',
      '  "customModels": [{"model": "sample-model", "displayName": "Sample"}],',
      "}",
      ""
    ].join("\n");
    fs.writeFileSync(jsoncSettings, jsoncRaw, "utf8");
    const jsoncPrepared = prepareDroidSpawnArgs(
      ["exec", "--output-format", "acp", `--settings=${jsoncSettings}`],
      dir,
      {
        gateCommand: "'/bin/mandate' acp-droid-gate",
        sessionStartCommand: "'/bin/mandate' acp-droid-gate '--session-start-sentinel' '/tmp/s.log'"
      }
    );
    const mergedJsonc = JSON.parse(fs.readFileSync(jsoncPrepared.args.at(-1)!, "utf8")) as Record<string, unknown>;
    expect(mergedJsonc.autonomyMode).toBe("normal");
    expect(mergedJsonc.llmRequestTimeout).toBe(DROID_LLM_REQUEST_TIMEOUT_MS);
    expect(mergedJsonc.customModels).toEqual([{ model: "sample-model", displayName: "Sample" }]);
    expect(Array.isArray(mergedJsonc.disabledSkills)).toBe(true);
    expect((mergedJsonc.disabledSkills as string[]).includes("review")).toBe(true);
    expect(fs.readFileSync(jsoncSettings, "utf8")).toBe(jsoncRaw);

    // llmRequestTimeout clamps values above DROID_LLM_REQUEST_TIMEOUT_MS, preserves shorter valid values,
    // and replaces values below Droid's 1000ms minimum.
    for (const [input, expected] of [
      [600_000, DROID_LLM_REQUEST_TIMEOUT_MS],
      [45_000, 45_000],
      [500, DROID_LLM_REQUEST_TIMEOUT_MS]
    ] as const) {
      const cfgPath = path.join(dir, `timeout-${input}.json`);
      fs.writeFileSync(cfgPath, JSON.stringify({ llmRequestTimeout: input }), "utf8");
      const outDir = path.join(dir, `out-${input}`);
      fs.mkdirSync(outDir, { recursive: true });
      const res = prepareDroidSpawnArgs(["exec", "--settings", cfgPath], outDir, {
        gateCommand: "'/bin/mandate' acp-droid-gate",
        sessionStartCommand: "'/bin/mandate' acp-droid-gate '--session-start-sentinel' '/tmp/s.log'"
      });
      const merged = JSON.parse(fs.readFileSync(res.args.at(-1)!, "utf8")) as Record<string, unknown>;
      expect(merged.llmRequestTimeout).toBe(expected);
    }
  });

  test("neutralizeDroidSlashCommands escapes active and built-in Droid slash tokens without corrupting paths", () => {
    const active = new Set(["custom-audit", "team-lint"]);
    const input = [
      "/help check status",
      "step: run /capture /review /simplify /deliver and /REVIEW and /custom-audit",
      "\n/team-lint\n/loop 5m",
      "paths: /tmp /etc/hosts /Users/dev/review foo/review https://example.com/review"
    ].join("\n");

    const sanitized = neutralizeDroidSlashCommands(input, active);
    expect(sanitized).toBe(
      [
        "\u2060/help check status",
        "step: run \u2060/capture \u2060/review \u2060/simplify \u2060/deliver and \u2060/REVIEW and \u2060/custom-audit",
        "\n\u2060/team-lint\n\u2060/loop 5m",
        "paths: /tmp /etc/hosts /Users/dev/review foo/review https://example.com/review"
      ].join("\n")
    );
    // Idempotent when called repeatedly.
    expect(neutralizeDroidSlashCommands(sanitized, active)).toBe(sanitized);

    // Non-matching blocks keep original array reference; mixed blocks only rewrite text blocks.
    const untouchedBlocks = [{ type: "text" as const, text: "Check /tmp and /etc/hosts" }];
    expect(neutralizeDroidPromptBlocks(untouchedBlocks, active)).toBe(untouchedBlocks);

    const imageBlock = { type: "image" as const, data: "abc", mimeType: "image/png" };
    const mixed = [{ type: "text" as const, text: "Run /review on /tmp" }, imageBlock];
    const rewritten = neutralizeDroidPromptBlocks(mixed, active);
    expect(rewritten).not.toBe(mixed);
    expect(rewritten[0]).toEqual({ type: "text", text: "Run \u2060/review on /tmp" });
    expect(rewritten[1]).toBe(imageBlock);
  });

  test("AcpClientManager neutralizes Droid built-in and dynamically advertised slash commands without altering non-Droid prompts", async () => {
    const dir = makeTempDir("mandate-droid-slash-");
    const clientManager = new AcpClientManager({ idleEvictMs: 60_000 });
    cleanups.push(() => clientManager.dispose());

    const droidCfg = mockAcpConfig({
      preset: "droid",
      env: {
        MOCK_ACP_DROID_MODE: "1",
        MOCK_ACP_AVAILABLE_COMMANDS: "custom-audit,team-lint"
      }
    });
    const droidProc = await clientManager.ensureProcess("thr_droid_slash", "droid:slash", droidCfg);
    const droidMeta = await clientManager.createSession(droidProc, {
      cwd: dir,
      mcpServers: []
    });
    expect(droidProc.availableCommandsBySession.get(droidMeta.sessionId)).toEqual(
      new Set(["custom-audit", "team-lint"])
    );

    const droidChunks: string[] = [];
    clientManager.subscribeSession(droidProc, droidMeta.sessionId, (upd) => {
      if (upd.sessionUpdate === "agent_message_chunk" && upd.content.type === "text") {
        droidChunks.push(upd.content.text);
      }
    });
    await clientManager.prompt(droidProc, droidMeta.sessionId, [
      {
        type: "text",
        text: "step: run /review and /custom-audit on /tmp and /etc/hosts"
      }
    ]);
    const droidEcho = droidChunks.join("");
    expect(droidEcho).toContain("\u2060/review");
    expect(droidEcho).toContain("\u2060/custom-audit");
    expect(droidEcho).toContain("on /tmp and /etc/hosts");
    expect(droidEcho).not.toContain("\u2060/tmp");

    clientManager.releaseSession(droidProc, droidMeta.sessionId);
    expect(droidProc.availableCommandsBySession.has(droidMeta.sessionId)).toBe(false);

    // Non-Droid presets receive prompt text verbatim.
    const otherCfg = mockAcpConfig({
      preset: "custom",
      env: { MOCK_ACP_AVAILABLE_COMMANDS: "custom-audit" }
    });
    const otherProc = await clientManager.ensureProcess("thr_other_slash", "custom:slash", otherCfg);
    const otherMeta = await clientManager.createSession(otherProc, {
      cwd: dir,
      mcpServers: []
    });
    const otherChunks: string[] = [];
    clientManager.subscribeSession(otherProc, otherMeta.sessionId, (upd) => {
      if (upd.sessionUpdate === "agent_message_chunk" && upd.content.type === "text") {
        otherChunks.push(upd.content.text);
      }
    });
    await clientManager.prompt(otherProc, otherMeta.sessionId, [
      {
        type: "text",
        text: "step: run /review and /custom-audit on /tmp"
      }
    ]);
    const otherEcho = otherChunks.join("");
    expect(otherEcho).toContain("run /review and /custom-audit on /tmp");
    expect(otherEcho).not.toContain("\u2060/");
  });

  test("Droid local session usage helpers compute projectKey, parse snapshots, and calculate inclusive per-turn deltas", async () => {
    const dir = makeTempDir("mandate-droid-usage-");
    const factoryHome = path.join(dir, "factory-home");
    const workdir = path.join(dir, "workspace");
    fs.mkdirSync(workdir, { recursive: true });

    const projectKey = droidSessionProjectKey(workdir);
    expect(projectKey.startsWith("-")).toBe(true);
    expect(projectKey).not.toContain("/");

    // Reject path-traversal session IDs; honor FACTORY_HOME_OVERRIDE and FACTORY_ENV=development.
    expect(resolveDroidSessionSettingsPath({ cwd: workdir, sessionId: "../evil" })).toBeNull();
    expect(resolveDroidSessionSettingsPath({ cwd: workdir, sessionId: "a/b" })).toBeNull();
    const devPath = resolveDroidSessionSettingsPath({
      cwd: workdir,
      sessionId: "sess-dev",
      env: { FACTORY_HOME_OVERRIDE: factoryHome, FACTORY_ENV: "development" }
    });
    expect(devPath).toBe(path.join(factoryHome, ".factory-dev", "sessions", projectKey, "sess-dev.settings.json"));

    const settingsPath = resolveDroidSessionSettingsPath({
      cwd: workdir,
      sessionId: "sess-1",
      env: { FACTORY_HOME_OVERRIDE: factoryHome }
    })!;
    expect(readDroidSessionUsageSnapshot(settingsPath)).toBeNull();

    // First turn delta from zero baseline: inputTokens is inclusive (fresh + cacheWrite + cacheRead);
    // outputTokens is already inclusive of thinkingTokens.
    const snap1 = {
      inputTokens: 1_200,
      outputTokens: 600,
      cacheCreationTokens: 800,
      cacheReadTokens: 18_000,
      thinkingTokens: 250
    };
    expect(computeDroidUsageDelta(null, snap1)).toEqual({
      inputTokens: 20_000,
      outputTokens: 600,
      cachedReadTokens: 18_000,
      cachedWriteTokens: 800,
      thoughtTokens: 250,
      totalTokens: 20_600
    });

    // Second turn delta subtracts first snapshot cleanly.
    const snap2 = {
      inputTokens: 1_500,
      outputTokens: 900,
      cacheCreationTokens: 1_000,
      cacheReadTokens: 38_000,
      thinkingTokens: 250
    };
    expect(computeDroidUsageDelta(snap1, snap2)).toEqual({
      inputTokens: 20_500,
      outputTokens: 300,
      cachedReadTokens: 20_000,
      cachedWriteTokens: 200,
      totalTokens: 20_800
    });

    // Unchanged or decreased (rewound session) counters return undefined.
    expect(computeDroidUsageDelta(snap2, snap2)).toBeUndefined();
    expect(computeDroidUsageDelta(snap2, snap1)).toBeUndefined();

    // waitForDroidUsageDelta picks up async delayed atomic writes and lastCallContextTokens.
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({ tokenUsage: snap1 }), "utf8");
    setTimeout(() => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          tokenUsage: snap2,
          lastCallTokenUsage: { inputTokens: 500, outputTokens: 300, cacheReadTokens: 20_000 }
        }),
        "utf8"
      );
    }, 30);
    const waited = await waitForDroidUsageDelta(settingsPath, snap1, { maxWaitMs: 300, pollMs: 10 });
    expect(waited).not.toBeNull();
    expect(waited!.usage).toEqual({
      inputTokens: 20_500,
      outputTokens: 300,
      cachedReadTokens: 20_000,
      cachedWriteTokens: 200,
      totalTokens: 20_800
    });
    expect(waited!.snapshot.lastCallContextTokens).toBe(20_500);

    // Droid >= 1.38: default preset uses `droid acp`, inclusiveTokenUsage takes precedence
    // over zeroed BYOK-scoped tokenUsage and sums byModel[*].modelCalls into usage delta,
    // and Droid's client-side context overflow phrasing is classified as input-rejected.
    expect(defaultAcpConfigForPreset("droid")).toEqual({
      preset: "droid",
      command: "droid",
      args: ["acp"]
    });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        tokenUsage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          thinkingTokens: 0,
          tokenCountsScope: "byok_only"
        },
        inclusiveTokenUsage: {
          inputTokens: 2_000,
          outputTokens: 1_200,
          cacheCreationTokens: 1_500,
          cacheReadTokens: 40_000,
          thinkingTokens: 300,
          byModel: {
            "claude-opus-5-5": { modelCalls: 3 },
            "claude-sonnet-5-5": { modelCalls: 2 }
          }
        }
      }),
      "utf8"
    );
    const inclusiveSnap = readDroidSessionUsageSnapshot(settingsPath);
    expect(inclusiveSnap?.tokenUsage.modelCalls).toBe(5);
    expect(computeDroidUsageDelta({ ...snap2, modelCalls: 2 }, inclusiveSnap!.tokenUsage)).toEqual({
      inputTokens: 3_000,
      outputTokens: 300,
      cachedReadTokens: 2_000,
      cachedWriteTokens: 500,
      thoughtTokens: 50,
      totalTokens: 3_300,
      modelCalls: 3
    });

    const droidOverflow = Object.assign(
      new Error(
        "Internal error: Error: Your message is about 668,522 tokens, but Cindy Claude Opus 5.5 can hold at most 600,000 tokens of conversation. The message was not sent."
      ),
      { status: 500 }
    );
    expect(toUserFacingError(droidOverflow).category).toBe("context_too_large");
    expect(isInputRejectedLlmError(droidOverflow)).toBe(true);
    expect(decideLlmFailure(droidOverflow, { candidateIndex: 0, attempt: 1, hasNext: true })).toEqual({
      decision: "throw",
      canFallback: false
    });
  });

  test("AcpClientManager reads Droid session settings tokenUsage deltas across turns and resumed sessions when wire usage is omitted", async () => {
    const dir = makeTempDir("mandate-droid-delta-e2e-");
    const factoryHome = path.join(dir, "factory-home");
    const workdir = path.join(dir, "workdir");
    fs.mkdirSync(workdir, { recursive: true });

    const clientManager = new AcpClientManager({ idleEvictMs: 60_000 });
    cleanups.push(() => clientManager.dispose());

    const droidCfg = mockAcpConfig({
      preset: "droid",
      env: {
        MOCK_ACP_DROID_MODE: "1",
        MOCK_ACP_DROID_OMIT_WIRE_USAGE: "1",
        MOCK_ACP_DROID_USAGE_DELAY_MS: "25",
        FACTORY_HOME_OVERRIDE: factoryHome
      }
    });
    const proc = await clientManager.ensureProcess("thr_droid_usage", "droid:usage", droidCfg);
    const meta = await clientManager.createSession(proc, { cwd: workdir, mcpServers: [] });

    // Turn 1: fresh=200, write=500, read=9300 => inputTokens=10000, output=400 (thinking=120)
    const r1 = await clientManager.prompt(proc, meta.sessionId, [{ type: "text", text: "Turn 1" }]);
    expect(r1.usage).toEqual({
      inputTokens: 10_000,
      outputTokens: 400,
      cachedReadTokens: 9_300,
      cachedWriteTokens: 500,
      thoughtTokens: 120,
      totalTokens: 10_400
    });
    expect(r1.contextTokens).toBe(10_000);

    // Turn 2: delta only (fresh=400, write=1000, read=18600 => inputTokens=20000, output=800, thinking=240)
    const r2 = await clientManager.prompt(proc, meta.sessionId, [{ type: "text", text: "Turn 2" }]);
    expect(r2.usage).toEqual({
      inputTokens: 20_000,
      outputTokens: 800,
      cachedReadTokens: 18_600,
      cachedWriteTokens: 1_000,
      thoughtTokens: 240,
      totalTokens: 20_800
    });

    // Simulate process restart + session/load: baseline must seed from persisted cumulative total
    // so turn 3 records only turn 3's delta (30000 in / 1200 out), not the whole session cumulative total.
    clientManager.releaseSession(proc, meta.sessionId);
    const loaded = await clientManager.loadSession(proc, {
      sessionId: meta.sessionId,
      cwd: workdir,
      mcpServers: []
    });
    expect(loaded).not.toBeNull();
    const r3 = await clientManager.prompt(proc, meta.sessionId, [{ type: "text", text: "Turn 3" }]);
    expect(r3.usage).toEqual({
      inputTokens: 30_000,
      outputTokens: 1_200,
      cachedReadTokens: 27_900,
      cachedWriteTokens: 1_500,
      thoughtTokens: 360,
      totalTokens: 31_200
    });
  });

  test("isMandateMcpPermissionRequest recognizes Droid _meta.factory and mandate__* / mandate___* while rejecting other servers", () => {
    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc1",
          name: "mandate__bash",
          title: "mandate: Bash",
          _meta: { factory: { source: "mcp", server: "mandate", tool: "bash" } }
        },
        options: []
      } as never)
    ).toBe(true);

    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc1b",
          name: "mandate___read",
          title: "mandate: Read",
          _meta: { factory: { source: "mcp", server: "mandate", tool: "read" } }
        },
        options: []
      } as never)
    ).toBe(true);

    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc2",
          name: "mandate__read",
          title: "mandate: Read"
        },
        options: []
      } as never)
    ).toBe(true);

    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc2b",
          name: "mandate___read",
          title: "mandate: Read"
        },
        options: []
      } as never)
    ).toBe(true);

    // Bare prefixes without a valid tool suffix must be rejected.
    for (const emptyName of ["mandate__", "mandate___"]) {
      expect(
        isMandateMcpPermissionRequest({
          sessionId: "s1",
          toolCall: {
            toolCallId: `tc-empty-${emptyName}`,
            name: emptyName,
            title: emptyName
          },
          options: []
        } as never)
      ).toBe(false);
    }

    // Droid >= 1.35 omits `source: "mcp"` in `_meta.factory` and reports `{ server, tool }`.
    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc1c",
          name: "mandate__ping",
          title: "mandate: Ping",
          _meta: { factory: { server: "mandate", tool: "ping" } }
        },
        options: []
      } as never)
    ).toBe(true);

    // Non-Mandate MCP server in _meta.factory must be rejected even if name starts with mandate__ / mandate___
    // and regardless of whether Droid includes `source: "mcp"` or omits `source`.
    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc3",
          name: "mandate___spoofed",
          title: "mandate___spoofed",
          _meta: { factory: { source: "mcp", server: "other", tool: "spoofed" } }
        },
        options: []
      } as never)
    ).toBe(false);

    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc3b",
          name: "mandate__spoofed",
          title: "mandate: Spoofed",
          _meta: { factory: { server: "other", tool: "spoofed" } }
        },
        options: []
      } as never)
    ).toBe(false);

    // Non-MCP `_meta.factory.source` must not grant access via `server`.
    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: {
          toolCallId: "tc3c",
          name: "Read",
          title: "Read file",
          _meta: { factory: { source: "builtin", server: "mandate", tool: "read" } }
        },
        options: []
      } as never)
    ).toBe(false);

    expect(
      isMandateMcpPermissionRequest({
        sessionId: "s1",
        toolCall: { toolCallId: "tc4", name: "Read", title: "Read file" },
        options: []
      } as never)
    ).toBe(false);
  });

  test("Factory Droid preset injects FACTORY_REQUIRE_FOLDER_TRUST into both probe and session subprocesses", async () => {
    expect(DROID_ISOLATION_ENV).toEqual({ FACTORY_REQUIRE_FOLDER_TRUST: "1" });
    const capturedEnvs: Array<NodeJS.ProcessEnv> = [];
    const spyingSpawner = (
      cmd: string,
      args: readonly string[],
      options: { stdio: ["pipe", "pipe", "pipe"]; cwd?: string; env: NodeJS.ProcessEnv }
    ) => {
      capturedEnvs.push({ ...options.env });
      return spawn(cmd, args, options);
    };

    const droidCfg = mockAcpConfig({
      preset: "droid",
      env: { MOCK_ACP_DROID_MODE: "1" }
    });

    await probeAcpProvider(droidCfg, { spawner: spyingSpawner });
    expect(capturedEnvs.length).toBe(1);
    expect(capturedEnvs[0]?.FACTORY_REQUIRE_FOLDER_TRUST).toBe("1");

    const clientManager = new AcpClientManager({ idleEvictMs: 0, spawner: spyingSpawner });
    cleanups.push(() => clientManager.dispose());
    await clientManager.ensureProcess("thr_droid_trust", "droid:trust", droidCfg);
    expect(capturedEnvs.length).toBe(2);
    expect(capturedEnvs[1]?.FACTORY_REQUIRE_FOLDER_TRUST).toBe("1");
  });

  test("Factory Droid preset fails closed when organization policy suppresses runtime hooks", async () => {
    const suppressedCfg = mockAcpConfig({
      preset: "droid",
      env: { MOCK_ACP_DROID_MODE: "1", MOCK_ACP_DROID_SUPPRESS_HOOKS: "1" }
    });

    await expect(probeAcpProvider(suppressedCfg)).rejects.toThrow(/tool-policy gate/i);

    const dir = makeTempDir("mandate-droid-suppressed-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const thread = agentStore.getOrCreateThread("personal", null);
    const wake = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: wake.id,
      content: { type: "text", text: "TEST_DROID_MCP" }
    });

    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);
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
      createCallRecorder: acpRecorderFactory(store)
    });

    await expect(
      runner.runTurn({
        threadId: thread.id,
        wakeId: wake.id,
        target: {
          provider: "acp",
          providerType: "acp",
          providerName: "droid",
          baseURL: "",
          apiKey: "",
          organizationId: "",
          model: "droid-sonnet",
          modelRef: "droid/droid-sonnet",
          reasoningEffort: "provider-default",
          serviceTier: "",
          acp: suppressedCfg
        },
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/tool-policy hook did not run/i);
    // Process must be terminated when the gate fails closed.
    expect(clientManager.hasLiveProcess(thread.id)).toBe(false);
  });

  test("AcpTurnRunner automatically recovers when an ACP CLI silently ends a turn after a built-in tool denial, and caps retries", async () => {
    const dir = makeTempDir("mandate-acp-recover-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const registry = new ToolRegistry();
    registry.register({
      name: "echo_note",
      description: "Echo a note",
      parameters: z.object({ note: z.string() }),
      handler: async (args) => ({ echoed: args.note })
    });
    const dispatcher = new ToolDispatcher(registry);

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
      createCallRecorder: acpRecorderFactory(store)
    });

    const target = mockAcpTarget();

    // Case 1: MCP tool succeeds, then built-in read_file is denied and ACP silently returns end_turn -> Mandate recovers seamlessly.
    const thread = agentStore.getOrCreateThread("personal", null);
    const wake1 = agentStore.createWake({ threadId: thread.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: wake1.id,
      content: { type: "text", text: "TEST_BUILTIN_SILENT_ABORT" }
    });

    const outcome1 = await runner.runTurn({
      threadId: thread.id,
      wakeId: wake1.id,
      target,
      signal: new AbortController().signal
    });
    expect(outcome1.stepCount).toBeGreaterThanOrEqual(2);
    const msgs1 = agentStore.getActiveMessages(thread.id);
    const assistantTexts1 = msgs1
      .filter((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text)
      .map((m) => (m.content.type === "assistant" ? m.content.text : ""));
    expect(assistantTexts1.join("\n")).toContain("RECOVERED_AFTER_BUILTIN_DENY");

    // Activity records one llm_calls row per session/prompt RPC (attempt 1 + recovery attempt 2).
    const calls1 = store.db
      .prepare("select status, input_tokens, output_tokens, metadata_json from llm_calls where scope_id = ? order by rowid asc")
      .all(thread.id) as Array<{ status: string; input_tokens: number; output_tokens: number; metadata_json: string }>;
    expect(calls1.length).toBe(2);
    expect(calls1[0]?.status).toBe("succeeded");
    expect(calls1[0]?.input_tokens).toBe(400);
    expect(calls1[0]?.output_tokens).toBe(20);
    expect(JSON.parse(calls1[0]!.metadata_json).acpBuiltinRejectionBlockedTools).toBe("read_file");
    expect(calls1[1]?.status).toBe("succeeded");
    expect(calls1[1]?.input_tokens).toBe(700);
    expect(calls1[1]?.output_tokens).toBe(42);
    expect(JSON.parse(calls1[1]!.metadata_json).acpBuiltinRejectionRecoveryAttempt).toBe(1);

    // Case 2: Model emitted prefix text BEFORE built-in read_file denial, then silently ended -> still recovers after flushing prefix.
    const thread2 = agentStore.createManagerThread("Prefix before denial");
    const wake2 = agentStore.createWake({ threadId: thread2.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread2.id,
      role: "user",
      source: "user",
      wakeId: wake2.id,
      content: { type: "text", text: "TEST_BUILTIN_SILENT_ABORT WITH_PREFIX" }
    });

    await runner.runTurn({
      threadId: thread2.id,
      wakeId: wake2.id,
      target,
      signal: new AbortController().signal
    });
    const assistantMsgs2 = agentStore
      .getActiveMessages(thread2.id)
      .filter((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text);
    const texts2 = assistantMsgs2.map((m) => (m.content.type === "assistant" ? m.content.text : ""));
    expect(texts2.join("\n")).toContain("Checking truncated output...");
    expect(texts2.join("\n")).toContain("RECOVERED_AFTER_BUILTIN_DENY");
    // Pre-recovery text must be marked non-final so the client keeps Stop enabled during recovery.
    const prefixMsg2 = assistantMsgs2.find(
      (m) => m.content.type === "assistant" && m.content.text?.includes("Checking truncated output...")
    );
    expect(prefixMsg2?.content.type === "assistant" ? prefixMsg2.content.endTurn : undefined).toBe(false);
    const finalMsg2 = assistantMsgs2.find(
      (m) => m.content.type === "assistant" && m.content.text?.includes("RECOVERED_AFTER_BUILTIN_DENY")
    );
    expect(finalMsg2?.content.type === "assistant" ? finalMsg2.content.endTurn : undefined).toBeUndefined();

    // Case 3: Repeated built-in denials cap recovery at 2 attempts so a stubborn CLI never loops forever.
    const thread3 = agentStore.createManagerThread("Stubborn cap");
    const wake3 = agentStore.createWake({ threadId: thread3.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread3.id,
      role: "user",
      source: "user",
      wakeId: wake3.id,
      content: { type: "text", text: "TEST_BUILTIN_SILENT_ABORT_CAP" }
    });

    await runner.runTurn({
      threadId: thread3.id,
      wakeId: wake3.id,
      target,
      signal: new AbortController().signal
    });
    const calls3 = store.db
      .prepare("select input_tokens, metadata_json from llm_calls where scope_id = ? order by rowid asc")
      .all(thread3.id) as Array<{ input_tokens: number; metadata_json: string }>;
    expect(calls3.length).toBe(3); // 1 initial + 2 recovery attempts
    expect(calls3.map((c) => c.input_tokens)).toEqual([100, 100, 100]);
    const meta3Last = JSON.parse(calls3[2]!.metadata_json) as Record<string, unknown>;
    expect(meta3Last.acpBuiltinRejectionRecoveryAttempt).toBe(2);
    expect(meta3Last.contextInputTokens).toBe(100);

    // Case 4: If a recovery attempt fails, attempt 1's completed llm_calls row retains its usage and attempt 2 records failed.
    const thread4 = agentStore.createManagerThread("Failed recovery usage");
    const wake4 = agentStore.createWake({ threadId: thread4.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread4.id,
      role: "user",
      source: "user",
      wakeId: wake4.id,
      content: { type: "text", text: "TEST_BUILTIN_SILENT_ABORT_FAIL_RECOVERY" }
    });

    await expect(
      runner.runTurn({
        threadId: thread4.id,
        wakeId: wake4.id,
        target,
        signal: new AbortController().signal
      })
    ).rejects.toThrow(/internal error/i);
    const calls4 = store.db
      .prepare("select status, input_tokens, output_tokens, metadata_json from llm_calls where scope_id = ? order by rowid asc")
      .all(thread4.id) as Array<{ status: string; input_tokens: number | null; output_tokens: number | null; metadata_json: string }>;
    expect(calls4.length).toBe(2);
    expect(calls4[0]?.status).toBe("succeeded");
    expect(calls4[0]?.input_tokens).toBe(600);
    expect(calls4[0]?.output_tokens).toBe(25);
    expect(JSON.parse(calls4[0]!.metadata_json).contextInputTokens).toBe(600);
    expect(calls4[1]?.status).toBe("failed");
    expect(JSON.parse(calls4[1]!.metadata_json).acpBuiltinRejectionRecoveryAttempt).toBe(1);

    // Case 5: If the agent recovers from a built-in denial by calling a Mandate MCP tool
    // and intentionally stops without text, Mandate must NOT fire a duplicate recovery prompt.
    const thread5 = agentStore.createManagerThread("Self-recovered MCP stop");
    const wake5 = agentStore.createWake({ threadId: thread5.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread5.id,
      role: "user",
      source: "user",
      wakeId: wake5.id,
      content: { type: "text", text: "TEST_BUILTIN_RECOVER_WITH_MCP" }
    });
    await runner.runTurn({
      threadId: thread5.id,
      wakeId: wake5.id,
      target,
      signal: new AbortController().signal
    });
    const calls5 = store.db
      .prepare("select input_tokens, metadata_json from llm_calls where scope_id = ? order by rowid asc")
      .all(thread5.id) as Array<{ input_tokens: number; metadata_json: string }>;
    expect(calls5.length).toBe(1);
    expect(calls5[0]?.input_tokens).toBe(300);
    expect(JSON.parse(calls5[0]!.metadata_json).acpBuiltinRejectionRecoveryAttempt).toBeUndefined();

    // Case 6: An earlier attempt's usage_update.used must not suppress the recovery attempt's
    // response-only inputTokens from updating contextInputTokens and onUsage.
    const thread6 = agentStore.createManagerThread("Scoped context update");
    const wake6 = agentStore.createWake({ threadId: thread6.id, reason: "user", triggerMessageId: null });
    agentStore.appendMessage({
      threadId: thread6.id,
      role: "user",
      source: "user",
      wakeId: wake6.id,
      content: { type: "text", text: "TEST_BUILTIN_STALE_USAGE_UPDATE" }
    });
    const usageUpdates: number[] = [];
    await runner.runTurn({
      threadId: thread6.id,
      wakeId: wake6.id,
      target,
      signal: new AbortController().signal,
      onUsage: (n) => usageUpdates.push(n)
    });
    expect(usageUpdates).toEqual([1000, 2000]);
    const calls6 = store.db
      .prepare("select input_tokens, metadata_json from llm_calls where scope_id = ? order by rowid asc")
      .all(thread6.id) as Array<{ input_tokens: number; metadata_json: string }>;
    expect(calls6.length).toBe(2);
    expect(calls6[0]?.input_tokens).toBe(1000);
    expect(calls6[1]?.input_tokens).toBe(2000);
    const meta6Last = JSON.parse(calls6[1]!.metadata_json) as Record<string, unknown>;
    expect(meta6Last.contextInputTokens).toBe(2000);
    expect(meta6Last.acpBuiltinRejectionRecoveryAttempt).toBe(1);
  });
});

function createMockTextModel(opts: {
  id: string;
  onStream: (callIndex: number) => Promise<
    | { kind: "text"; text: string }
    | { kind: "tool_call"; toolCallId: string; toolName: string; input: string }
    | { kind: "error"; error: Error }
  >;
}) {
  let calls = 0;
  return {
    specificationVersion: "v4" as const,
    provider: "openai.chat",
    modelId: opts.id,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error("streams only");
    },
    doStream: async () => {
      const outcome = await opts.onStream(++calls);
      if (outcome.kind === "error") throw outcome.error;
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (outcome.kind === "text") {
              controller.enqueue({ type: "text-start", id: "t1" });
              controller.enqueue({ type: "text-delta", id: "t1", delta: outcome.text });
              controller.enqueue({ type: "text-end", id: "t1" });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: {
                  inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, text: 10, reasoning: 0 }
                }
              });
            } else {
              controller.enqueue({
                type: "tool-call",
                toolCallId: outcome.toolCallId,
                toolName: outcome.toolName,
                input: outcome.input
              });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage: {
                  inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 12, text: 0, reasoning: 0 }
                }
              });
            }
            controller.close();
          }
        })
      };
    }
  };
}

describe("Mixed ACP ↔ Native fallback chains", () => {
  test("router preserves mixed ACP/native order on personal and side_chat, keeps composer pick first, and keeps native compression fallback", () => {
    const dir = makeTempDir("mandate-acp-mixed-router-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);

    const personalThread = agentStore.getOrCreateThread("personal", null);
    const managerThread = agentStore.createManagerThread("Mixed manager");
    const workerThread = agentStore.getOrCreateThread("worker", "wrk_mixed");
    const sideChatThread = agentStore.createSideChatThread();

    const cfg = loadConfig(
      dir,
      createMemoryConfigStore({
        models: {
          default: {
            model: "openai/gpt-5",
            fallbacks: [{ model: "anthropic/claude-haiku-4-5" }]
          },
          providers: {
            openai: { type: "openai", apiKey: "sk-test", models: [{ id: "gpt-5" }] },
            anthropic: { type: "custom", baseURL: "https://gw.example.test/v1", apiKey: "sk-ant", models: [{ id: "claude-haiku-4-5", protocol: "messages" }] },
            agy: { type: "acp", acp: { preset: "agy" }, models: [{ id: "gemini-2.5-pro" }] },
            droid: { type: "acp", acp: { preset: "droid" }, models: [{ id: "claude-sonnet-4-5" }] }
          }
        },
        agent: {
          routes: {
            // Mixed ACP primary -> native fallback -> ACP fallback
            personal: {
              model: "agy/gemini-2.5-pro",
              fallbacks: [{ model: "anthropic/claude-haiku-4-5" }, { model: "droid/claude-sonnet-4-5" }]
            },
            // Mixed native primary -> ACP fallback
            manager: {
              model: "openai/gpt-5",
              fallbacks: [{ model: "agy/gemini-2.5-pro" }]
            },
            // Standalone ACP without explicit fallbacks must NOT inherit models.default fallbacks
            worker: {
              model: "agy/gemini-2.5-pro"
            }
          }
        }
      })
    );

    const providers = createAgentRuntimeProviders(cfg);
    const recorders = createAgentRuntimeLlmRecorders({ config: cfg, store });
    const router = createAgentModelRouter({
      config: () => cfg,
      providers: () => providers,
      recorders: () => recorders,
      store,
      scopeOf: (id) => agentStore.getThreadById(id)?.scope,
      parentOf: () => undefined,
      modelOverrideOf: (id) => agentStore.threadModelOverride(id)
    });

    const personalRefs = router.turnCandidatesFor(personalThread.id).map((c) =>
      c.kind === "acp" ? `acp:${c.target.modelRef}` : `native:${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`
    );
    expect(personalRefs).toEqual([
      "acp:agy/gemini-2.5-pro",
      "native:anthropic/claude-haiku-4-5",
      "acp:droid/claude-sonnet-4-5"
    ]);

    const managerRefs = router.turnCandidatesFor(managerThread.id).map((c) =>
      c.kind === "acp" ? `acp:${c.target.modelRef}` : `native:${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`
    );
    expect(managerRefs).toEqual(["native:openai/gpt-5", "acp:agy/gemini-2.5-pro"]);

    const workerRefs = router.turnCandidatesFor(workerThread.id).map((c) =>
      c.kind === "acp" ? `acp:${c.target.modelRef}` : `native:${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`
    );
    expect(workerRefs).toEqual(["acp:agy/gemini-2.5-pro"]);

    // Side chat inherits Personal's full mixed ACP/native route order, while native compression uses native steps.
    const sideChatRefs = router.turnCandidatesFor(sideChatThread.id).map((c) =>
      c.kind === "acp" ? `acp:${c.target.modelRef}` : `native:${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`
    );
    expect(sideChatRefs).toEqual([
      "acp:agy/gemini-2.5-pro",
      "native:anthropic/claude-haiku-4-5",
      "acp:droid/claude-sonnet-4-5"
    ]);
    expect(router.compressionForThread(personalThread.id).candidates.map((c) => c.provider)).toEqual(["anthropic"]);
    // All-ACP worker route still falls back to models.default for compression.
    expect(router.compressionForThread(workerThread.id).candidates.map((c) => c.provider)).toEqual(["openai", "anthropic"]);

    // Composer override pins the picked model strictly with no automatic route fallbacks.
    agentStore.setThreadModelOverride(personalThread.id, "openai/gpt-5");
    const overriddenRefs = router.turnCandidatesFor(personalThread.id).map((c) =>
      c.kind === "acp" ? `acp:${c.target.modelRef}` : `native:${c.candidate.meta?.providerName}/${c.candidate.meta?.model}`
    );
    expect(overriddenRefs).toEqual(["native:openai/gpt-5"]);
  });

  test("WakeScheduler falls back from failing ACP primary to native model across multi-step tools and resets streaming bubble", async () => {
    const dir = makeTempDir("mandate-acp-fb-to-native-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const registry = new ToolRegistry();
    registry.register({
      name: "echo_note",
      description: "Echo a note",
      parameters: z.object({ note: z.string() }),
      handler: async (args) => ({ echoed: args.note })
    });
    const dispatcher = new ToolDispatcher(registry);

    const sseEvents: Array<{ event: string; data: unknown }> = [];
    const sse = { emit: (event: string, data: unknown) => sseEvents.push({ event, data }) };

    const acpRunner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse,
      buildSystemPrompt: () => "You are the personal agent.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });

    let acpAttempts = 0;
    const origRunTurn = acpRunner.runTurn.bind(acpRunner);
    acpRunner.runTurn = async (input) => {
      acpAttempts++;
      if (input.target.model === "broken-acp") {
        input.onModelStart?.(input.target);
        // Simulate partial streamed text before ACP fails.
        sse.emit(SSE_EVENTS.agentMessageDelta, {
          threadId: input.threadId,
          wakeId: input.wakeId,
          deltaText: "partial before fail"
        });
        throw new Error("ACP connection closed");
      }
      return origRunTurn(input);
    };

    const nativeModel = createMockTextModel({
      id: "gpt-5",
      onStream: async (callIndex) => {
        if (callIndex === 1) {
          return {
            kind: "tool_call",
            toolCallId: "tc_native_1",
            toolName: "echo_note",
            input: JSON.stringify({ note: "from-native-fallback" })
          };
        }
        return { kind: "text", text: "NATIVE_FALLBACK_DONE" };
      }
    });
    const nativeRecorder = new AgentLlmCallRecorder({
      store,
      provider: "openai",
      providerType: "openai",
      providerName: "openai",
      model: "gpt-5",
      baseURL: "https://api.openai.com/v1",
      apiMode: "streamText"
    });

    const brokenAcpTarget = mockAcpTarget("broken-acp");

    const scheduler = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are the personal agent.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: nativeModel as never,
      turnCandidatesForThread: () => [
        { kind: "acp", target: brokenAcpTarget },
        {
          kind: "native",
          candidate: {
            model: nativeModel as never,
            llmCallRecorder: nativeRecorder,
            supportsImageInput: true,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "gpt-5" }
          }
        }
      ],
      acpRunner,
      sse,
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const thread = agentStore.getOrCreateThread("personal", null);
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: { type: "text", text: "hello fallback" }
    });
    const wakeId = scheduler.wake(thread.id, "user", null);
    expect(wakeId).toBeTruthy();

    // Wait for wake to finish.
    const deadline = Date.now() + 5_000;
    while (scheduler.isThreadBusy(thread.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const wake = agentStore.getWakeById(wakeId!);
    expect(wake?.status).toBe("finished");
    // Step 2 of the same wake skipped the already-failed ACP primary instead of retrying it.
    expect(acpAttempts).toBe(1);

    const messages = agentStore.getActiveMessages(thread.id);
    expect(
      messages.some((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text === "NATIVE_FALLBACK_DONE")
    ).toBe(true);
    // Streaming bubble was reset before native fallback streamed.
    expect(
      sseEvents.some(
        (e) =>
          e.event === SSE_EVENTS.agentMessageDelta &&
          (e.data as { deltaText?: string; totalText?: string }).deltaText === "" &&
          (e.data as { deltaText?: string; totalText?: string }).totalText === ""
      )
    ).toBe(true);
    // Model-in-flight switched from broken ACP to native fallback.
    const modelRefs = sseEvents
      .filter((e) => e.event === SSE_EVENTS.agentWakeModel)
      .map((e) => (e.data as { model: { ref: string } }).model.ref);
    expect(modelRefs).toEqual(["mockacp/broken-acp", "openai/gpt-5"]);

    const llmCalls = store.db
      .prepare("select provider_name, model, status, metadata_json from llm_calls where scope_id = ? order by rowid asc")
      .all(thread.id) as Array<{ provider_name: string; model: string; status: string; metadata_json: string }>;
    expect(llmCalls.length).toBe(2);
    for (const row of llmCalls) {
      expect(row.provider_name).toBe("openai");
      expect(row.status).toBe("succeeded");
      const meta = JSON.parse(row.metadata_json) as Record<string, unknown>;
      // Both step 1 and step 2 of the fallback wake must preserve the original route index.
      expect(meta.fallbackAttempt).toBe(true);
      expect(meta.candidateIndex).toBe(1);
    }
  });

  test("Canceling an ACP primary never falls back to a native fallback model", async () => {
    const dir = makeTempDir("mandate-acp-cancel-no-fb-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);
    const acpRunner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      cancelGraceMs: 500,
      buildSystemPrompt: () => "You are a manager.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });

    let nativeFallbackCalled = false;
    const nativeFallback = createMockTextModel({
      id: "gpt-5",
      onStream: async () => {
        nativeFallbackCalled = true;
        return { kind: "text", text: "SHOULD_NOT_RUN" };
      }
    });

    const slowAcpTarget = mockAcpTarget();

    const scheduler = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are a manager.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: nativeFallback as never,
      turnCandidatesForThread: () => [
        { kind: "acp", target: slowAcpTarget },
        {
          kind: "native",
          candidate: {
            model: nativeFallback as never,
            supportsImageInput: true,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "gpt-5" }
          }
        }
      ],
      acpRunner,
      sse: { emit: () => {} },
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const thread = agentStore.createManagerThread("Cancel no fallback");
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: { type: "text", text: "TEST_SLOW" }
    });
    const wakeId = scheduler.wake(thread.id, "user", null);
    await new Promise((r) => setTimeout(r, 150));
    scheduler.cancelWake(wakeId!);
    const deadline = Date.now() + 5_000;
    while (scheduler.isThreadBusy(thread.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(agentStore.getWakeById(wakeId!)?.status).toBe("canceled");
    expect(nativeFallbackCalled).toBe(false);
  });

  test("Image-bearing mixed chains skip image-incompatible ACP fallbacks and never skip a paused sole vision primary", async () => {
    const dir = makeTempDir("mandate-acp-mixed-images-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);
    const acpRunner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "You are a manager.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });

    const imageAttachment = {
      type: "image" as const,
      id: "img_1",
      name: "dot.png",
      mediaType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      sizeBytes: 68
    };

    // Case A: [failing vision native -> text-only ACP -> vision native] must skip text-only ACP.
    let textOnlyAcpCalls = 0;
    const origRunTurn = acpRunner.runTurn.bind(acpRunner);
    acpRunner.runTurn = async (input) => {
      if (input.target.model === "text-only-acp") {
        textOnlyAcpCalls++;
      }
      return origRunTurn(input);
    };

    const failingVision = createMockTextModel({
      id: "vision-primary",
      onStream: async () => ({ kind: "error", error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) })
    });
    const visionFallback = createMockTextModel({
      id: "vision-fallback",
      onStream: async () => ({ kind: "text", text: "VISION_FALLBACK_OK" })
    });
    const visionFallbackRecorder = new AgentLlmCallRecorder({
      store,
      provider: "openai",
      providerType: "openai",
      providerName: "openai",
      model: "vision-fallback",
      baseURL: "https://api.openai.com/v1",
      apiMode: "streamText"
    });
    const textOnlyAcpTarget = mockAcpTarget("text-only-acp");

    const schedulerA = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are a manager.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: failingVision as never,
      supportsInputForThread: () => true,
      turnCandidatesForThread: () => [
        {
          kind: "native",
          candidate: {
            model: failingVision as never,
            supportsImageInput: true,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "vision-primary" }
          }
        },
        { kind: "acp", target: textOnlyAcpTarget, supportsImageInput: false },
        {
          kind: "native",
          candidate: {
            model: visionFallback as never,
            llmCallRecorder: visionFallbackRecorder,
            supportsImageInput: true,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "vision-fallback" }
          }
        }
      ],
      acpRunner,
      sse: { emit: () => {} },
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const threadA = agentStore.createManagerThread("Skip text-only ACP fallback on image");
    agentStore.appendMessage({
      threadId: threadA.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: { type: "text", text: "Describe this image", attachments: [imageAttachment] }
    });
    const wakeA = schedulerA.wake(threadA.id, "user", null);
    const deadlineA = Date.now() + 8_000;
    while (schedulerA.isThreadBusy(threadA.id) && Date.now() < deadlineA) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(agentStore.getWakeById(wakeA!)?.status).toBe("finished");
    expect(textOnlyAcpCalls).toBe(0);
    expect(
      agentStore
        .getActiveMessages(threadA.id)
        .some((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text === "VISION_FALLBACK_OK")
    ).toBe(true);
    const rowA = store.db
      .prepare("select metadata_json from llm_calls where scope_id = ? and model = 'vision-fallback' order by rowid desc limit 1")
      .get(threadA.id) as { metadata_json: string };
    const metaA = JSON.parse(rowA.metadata_json) as { fallbackAttempt?: boolean; candidateIndex?: number };
    expect(metaA.fallbackAttempt).toBe(true);
    expect(metaA.candidateIndex).toBe(2);

    // Case B: [paused vision ACP primary -> unpaused text-only native fallback] must NOT skip
    // the sole vision-compatible primary on an image request.
    const pausesB = new ModelPauses();
    const acpErr = new Error("ACP connection closed");
    pausesB.end("mockacp/mock-pro", null, { error: acpErr });
    pausesB.end("mockacp/mock-pro", null, { error: acpErr });
    pausesB.end("mockacp/mock-pro", null, { error: acpErr });
    expect(pausesB.blockedUntil("mockacp/mock-pro")).not.toBeNull();

    let textOnlyNativeCalls = 0;
    const textOnlyNative = createMockTextModel({
      id: "text-only-native",
      onStream: async () => {
        textOnlyNativeCalls++;
        return { kind: "text", text: "SHOULD_NOT_RUN" };
      }
    });
    const visionAcpPrimary = mockAcpTarget();

    const schedulerB = new WakeScheduler({
      modelPauses: pausesB,
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are a manager.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: textOnlyNative as never,
      supportsInputForThread: () => true,
      turnCandidatesForThread: () => [
        { kind: "acp", target: visionAcpPrimary, supportsImageInput: true },
        {
          kind: "native",
          candidate: {
            model: textOnlyNative as never,
            supportsImageInput: false,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "text-only-native" }
          }
        }
      ],
      acpRunner,
      sse: { emit: () => {} },
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const threadB = agentStore.createManagerThread("Paused sole vision ACP primary");
    agentStore.appendMessage({
      threadId: threadB.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: { type: "text", text: "What is in this picture?", attachments: [imageAttachment] }
    });
    const wakeB = schedulerB.wake(threadB.id, "user", null);
    const deadlineB = Date.now() + 8_000;
    while (schedulerB.isThreadBusy(threadB.id) && Date.now() < deadlineB) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(agentStore.getWakeById(wakeB!)?.status).toBe("finished");
    expect(textOnlyNativeCalls).toBe(0);
    const textsB = agentStore
      .getActiveMessages(threadB.id)
      .filter((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text)
      .map((m) => (m.content.type === "assistant" ? m.content.text : ""));
    expect(textsB.join("\n")).toContain("[images=1]");
  });

  test("re-evaluates image eligibility after an ACP primary persists a tool-result image and fails", async () => {
    const dir = makeTempDir("mandate-acp-midturn-image-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);
    const acpRunner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "You are a manager.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => dispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });

    const onePixelPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    let staticTextOnlyCalls = 0;
    const runtimeTextOnlyRequireFlags: Array<boolean | undefined> = [];

    acpRunner.runTurn = async (input) => {
      if (input.target.model === "vision-acp-primary") {
        // Simulate an ACP primary that calls view_image (persisting a tool_result
        // image into SQLite) and then fails before finishing the turn.
        agentStore.appendMessage({
          threadId: input.threadId,
          role: "assistant",
          source: "self",
          wakeId: input.wakeId,
          content: {
            type: "assistant",
            toolCalls: [{ toolCallId: "tc_view_1", toolName: "view_image", args: { path: "diagram.png" } }]
          }
        });
        agentStore.appendMessage({
          threadId: input.threadId,
          role: "tool",
          source: "self",
          wakeId: input.wakeId,
          content: {
            type: "tool_result",
            toolCallId: "tc_view_1",
            toolName: "view_image",
            isError: false,
            result: {
              type: "view_image_result",
              message: "Loaded diagram.png",
              image: {
                type: "image",
                id: "img_tool_1",
                name: "diagram.png",
                displayPath: "diagram.png",
                mediaType: "image/png",
                data: onePixelPng,
                sizeBytes: 68
              }
            }
          }
        });
        throw new Error("ACP connection closed");
      }
      if (input.target.model === "static-text-only-acp") {
        staticTextOnlyCalls++;
        return { stepCount: 1 };
      }
      if (input.target.model === "runtime-text-only-acp") {
        runtimeTextOnlyRequireFlags.push(input.requireImageSupport);
        if (input.requireImageSupport) {
          throw new Error("ACP model mockacp/runtime-text-only-acp does not support image input");
        }
        return { stepCount: 1 };
      }
      return { stepCount: 1 };
    };

    let nativeVisionCalls = 0;
    const visionNative = createMockTextModel({
      id: "vision-native",
      onStream: async () => {
        nativeVisionCalls++;
        return { kind: "text", text: "SAW_TOOL_IMAGE_OK" };
      }
    });
    const visionNativeRecorder = new AgentLlmCallRecorder({
      store,
      provider: "openai",
      providerType: "openai",
      providerName: "openai",
      model: "vision-native",
      baseURL: "https://api.openai.com/v1",
      apiMode: "streamText"
    });

    const scheduler = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are a manager.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: visionNative as never,
      supportsInputForThread: () => true,
      supportsToolResultImagesForThread: () => true,
      turnCandidatesForThread: () => [
        { kind: "acp", target: mockAcpTarget("vision-acp-primary"), supportsImageInput: true },
        { kind: "acp", target: mockAcpTarget("static-text-only-acp"), supportsImageInput: false },
        { kind: "acp", target: mockAcpTarget("runtime-text-only-acp") },
        {
          kind: "native",
          candidate: {
            model: visionNative as never,
            llmCallRecorder: visionNativeRecorder,
            supportsImageInput: true,
            supportsToolResultImages: true,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "vision-native" }
          }
        }
      ],
      acpRunner,
      sse: { emit: () => {} },
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const thread = agentStore.createManagerThread("Mid-turn tool image handoff");
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: { type: "text", text: "Inspect diagram.png" }
    });

    const wakeId = scheduler.wake(thread.id, "user", null);
    const deadline = Date.now() + 8_000;
    while (scheduler.isThreadBusy(thread.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(agentStore.getWakeById(wakeId!)?.status).toBe("finished");
    // Static text-only ACP must be filtered out after vision-acp-primary persisted the image.
    expect(staticTextOnlyCalls).toBe(0);
    // Runtime-only ACP must be invoked with requireImageSupport: true because the transcript now has an image.
    expect(runtimeTextOnlyRequireFlags).toEqual([true]);
    // Native vision fallback must run and finish the wake.
    expect(nativeVisionCalls).toBe(1);
    expect(
      agentStore
        .getActiveMessages(thread.id)
        .some((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text === "SAW_TOOL_IMAGE_OK")
    ).toBe(true);
  });

  test("restores the pending cache seal when canceled during native image preparation", async () => {
    const dir = makeTempDir("mandate-acp-seal-cancel-");
    const store = new MandateStore(dir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);
    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);

    let sealStarted = 0;
    let sealNotCalled = 0;
    let sealFailed = 0;
    let releaseImagePrepare!: () => void;
    let imagePrepareEntered!: () => void;
    const imagePrepareEnteredPromise = new Promise<void>((resolve) => {
      imagePrepareEntered = resolve;
    });
    const imagePrepareGate = new Promise<void>((resolve) => {
      releaseImagePrepare = resolve;
    });

    const nativeModel = createMockTextModel({
      id: "gpt-5",
      onStream: async () => ({ kind: "text", text: "SHOULD_NOT_RUN" })
    });

    const scheduler = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are a manager.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: nativeModel as never,
      modelImages: {
        prepare: async () => {
          imagePrepareEntered();
          await imagePrepareGate;
          return { forModel: () => undefined };
        }
      } as never,
      cacheSeal: {
        shortMarksFor: () => true,
        noteCallStarted: () => {
          sealStarted++;
        },
        noteStepNotCalled: () => {
          sealNotCalled++;
        },
        noteStepFailed: () => {
          sealFailed++;
        },
        noteStepSucceeded: () => {}
      } as never,
      sse: { emit: () => {} },
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const thread = agentStore.createManagerThread("Cancel during image prepare");
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: { type: "text", text: "Hello" }
    });

    const wakeId = scheduler.wake(thread.id, "user", null);
    await imagePrepareEnteredPromise;
    scheduler.cancelWake(wakeId!);
    releaseImagePrepare();

    const deadline = Date.now() + 8_000;
    while (scheduler.isThreadBusy(thread.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(agentStore.getWakeById(wakeId!)?.status).toBe("canceled");
    expect(sealStarted).toBe(1);
    expect(sealNotCalled).toBe(1);
    expect(sealFailed).toBe(0);
  });

  test("reconsiders a skipped paused vision native model when the trailing ACP fallback lacks runtime image support", async () => {
    const dir = makeTempDir("mandate-acp-reconsider-paused-vision-");
    const { store, agentStore, sessionStore, clientManager, mcpServer } = createAcpEnv(dir);

    const registry = new ToolRegistry();
    const dispatcher = new ToolDispatcher(registry);
    const acpRunner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "You are a manager.",
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => dispatcher,
      supportsImageForThread: () => true,
      createCallRecorder: acpRecorderFactory(store)
    });

    // Native vision model is currently paused, while trailing ACP is configured as
    // image-capable in config but advertises promptCapabilities.image = false at runtime.
    const pauses = new ModelPauses();
    const err503 = Object.assign(new Error("Service Unavailable"), { statusCode: 503 });
    pauses.end("openai/vision-primary", null, { error: err503 });
    pauses.end("openai/vision-primary", null, { error: err503 });
    pauses.end("openai/vision-primary", null, { error: err503 });
    expect(pauses.blockedUntil("openai/vision-primary")).not.toBeNull();

    let nativeVisionCalls = 0;
    const visionNative = createMockTextModel({
      id: "vision-primary",
      onStream: async () => {
        nativeVisionCalls++;
        return { kind: "text", text: "PAUSED_VISION_NATIVE_RECOVERED" };
      }
    });
    const runtimeNoImageAcp = mockAcpTarget("mock-pro", { env: { MOCK_ACP_IMAGE_CAPABILITY: "0" } });

    const scheduler = new WakeScheduler({
      modelPauses: pauses,
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are a manager.",
      toolDispatcherForThread: () => dispatcher,
      llmModel: visionNative as never,
      supportsInputForThread: () => true,
      turnCandidatesForThread: () => [
        {
          kind: "native",
          candidate: {
            model: visionNative as never,
            supportsImageInput: true,
            meta: { provider: "openai", providerType: "openai", providerName: "openai", model: "vision-primary" }
          }
        },
        { kind: "acp", target: runtimeNoImageAcp, supportsImageInput: true }
      ],
      acpRunner,
      sse: { emit: () => {} },
      buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] })
    });

    const thread = agentStore.createManagerThread("Reconsider paused vision native");
    const onePixelPng =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=";
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      wakeId: null,
      content: {
        type: "text",
        text: "Describe this image",
        attachments: [
          { type: "image", id: "img_reconsider_1", name: "dot.png", mediaType: "image/png", data: onePixelPng, sizeBytes: 68 }
        ]
      }
    });

    const wakeId = scheduler.wake(thread.id, "user", null);
    const deadline = Date.now() + 8_000;
    while (scheduler.isThreadBusy(thread.id) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(agentStore.getWakeById(wakeId!)?.status).toBe("finished");
    expect(nativeVisionCalls).toBe(1);
    expect(
      agentStore
        .getActiveMessages(thread.id)
        .some((m) => m.role === "assistant" && m.content.type === "assistant" && m.content.text === "PAUSED_VISION_NATIVE_RECOVERED")
    ).toBe(true);
  });

  test("ACP wakes skip skill_review_nudge, warm ACP compaction blocks MCP tools and invalidates the session, and ACP failure falls back to standalone native compaction", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-compact-"));
    cleanups.push(() => {
      fs.rmSync(workDir, { recursive: true, force: true });
    });
    const store = new MandateStore(workDir);
    const agentStore = new AgentStore(store.db);
    const thread = agentStore.getOrCreatePersonalThread();
    const registry = new ToolRegistry();
    const toolCallsObserved: Array<{ note: string }> = [];
    registry.register({
      name: "echo_note",
      description: "Echoes a note",
      parameters: z.object({ note: z.string() }),
      handler: async ({ note }) => {
        toolCallsObserved.push({ note });
        return { echoed: note.toUpperCase() };
      }
    });
    const dispatcher = new ToolDispatcher(registry);
    const wrappedDispatcher = {
      registry: { get tools() { return registry.tools; }, offeredSpecs: () => registry.offeredSpecs() },
      dispatch: (call: { toolCallId: string; toolName: string; args: unknown }, ctx: Parameters<ToolDispatcher["dispatch"]>[1]) =>
        dispatcher.dispatch(call, ctx)
    };
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {}, flushMessageDelta: () => {} },
      buildSystemPrompt: () => "You are Mandate's Personal Agent.",
      buildToolScope: () => ({ kind: "manager", managerDir: workDir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => registry.definitions,
      toolDispatcherForThread: () => wrappedDispatcher,
      createCallRecorder: acpRecorderFactory(store)
    });
    const waitWakeEnd = async (wakeId: string) => {
      for (let i = 0; i < 200; i++) {
        const w = agentStore.getWakeById(wakeId);
        if (w && w.status !== "running") return w;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`wake ${wakeId} did not finish`);
    };
    cleanups.push(async () => {
      await runner.dispose();
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    });

    const postWakeInfos: Array<{ wakeId: string; status: string; executedBy?: unknown }> = [];
    let nudgePromptCalls = 0;
    const nudge = createSkillNudge({
      endedTurn: () => ({
        status: "finished",
        scope: "personal",
        duty: false,
        toolNames: [],
        workDone: true
      }),
      stepPromptFor: async () => {
        nudgePromptCalls++;
        return { system: "sys", tools: {}, candidates: [], messagesFor: () => [] } as never;
      },
      send: async () => ({ toolCalls: [] }),
      requestReview: async () => {}
    });

    const acpTarget = {
      providerName: "mockacp",
      provider: "acp",
      providerType: "acp" as const,
      model: "mock-fast",
      modelRef: "mockacp/mock-fast",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig()
    };
    const schedulerWithHook = new WakeScheduler({
      agentStore,
      lock: new WakeLock(),
      buildSystemPrompt: () => "You are Mandate's Personal Agent.",
      toolDispatcherForThread: () => wrappedDispatcher,
      buildToolScope: () => ({ kind: "manager", managerDir: workDir, projectWorkingDirs: [] }),
      llmModel: createDisabledLanguageModel("unused"),
      acpTurnForThread: (tid) => (tid === thread.id ? acpTarget : null),
      acpRunner: runner,
      contextBudgetTokens: 200_000,
      sse: { emit: () => {}, flushMessageDelta: () => {} },
      postWakeHook: async (threadId, info) => {
        postWakeInfos.push({ wakeId: info.wakeId, status: info.status, executedBy: info.executedBy });
        await nudge.afterTurn(threadId, info);
      }
    });
    cleanups.push(() => schedulerWithHook.dispose());

    // 1. Run an ACP turn: postWakeHook receives executedBy.kind === "acp" and skill nudge skips without building a prompt.
    const m1 = agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Hello ACP warm session" }
    });
    const w1 = schedulerWithHook.wake(thread.id, "user", m1.id)!;
    const ended1 = await waitWakeEnd(w1);
    expect(ended1.status).toBe("finished");
    expect(postWakeInfos).toHaveLength(1);
    expect(postWakeInfos[0]?.executedBy).toEqual({ kind: "acp", ref: "mockacp/mock-fast" });
    expect(nudgePromptCalls).toBe(0);
    expect(runner.hasLiveSession(thread.id)).toBe(true);
    const warmSessionId = sessionStore.get(thread.id)?.acpSessionId;
    expect(warmSessionId).toBeTruthy();

    // 2. Run ACP warm-session compaction: reuses the warm session, blocks MCP tools,
    //    writes no transcript rows, logs an agent_compression llm_calls row, and invalidates the session.
    const messageCountBefore = agentStore.getActiveMessages(thread.id).length;
    const toolCallsBefore = toolCallsObserved.length;
    const compacted = await runner.compactSession({
      threadId: thread.id,
      target: acpTarget,
      compactPrompt: "TEST_COMPACT_TRY_MCP summarize everything cleanly."
    });
    expect(compacted.summaryText).toContain(`session=${warmSessionId}`);
    expect(compacted.summaryText).toContain("history=1");
    expect(compacted.summaryText).toContain("Tools are disabled during context compaction");
    expect(toolCallsObserved.length).toBe(toolCallsBefore);
    expect(agentStore.getActiveMessages(thread.id).length).toBe(messageCountBefore);
    expect(runner.hasLiveSession(thread.id)).toBe(false);
    expect(sessionStore.get(thread.id)).toBeNull();

    const compRows = store.db
      .prepare("SELECT purpose, provider_name, model, status, metadata_json FROM llm_calls WHERE scope_id = ? AND purpose = 'agent_compression'")
      .all(thread.id) as Array<{ purpose: string; provider_name: string; model: string; status: string; metadata_json: string | null }>;
    expect(compRows).toHaveLength(1);
    expect(compRows[0]?.provider_name).toBe("mockacp");
    expect(compRows[0]?.model).toBe("mock-fast");
    expect(compRows[0]?.status).toBe("succeeded");
    expect(compRows[0]?.metadata_json).toContain('"acpCompaction":true');

    // 3. AgentCompressionController uses ACP compaction first without touching stepPromptForThread,
    //    and on ACP failure falls back to standalone native compaction (still skipping stepPromptForThread).
    const cfg = loadConfig();
    let stepPromptCalls = 0;
    let acpCompactCalls = 0;
    let shouldFailAcpCompact = false;
    let standaloneNativeCalls = 0;
    const nativeFallbackModel = summaryModel("NATIVE_STANDALONE_SUMMARY", 100, 20);
    const fallbackRecorder = new AgentLlmCallRecorder({
      store,
      provider: "anthropic",
      providerType: "anthropic",
      providerName: "gw",
      model: "claude-opus-5-5",
      baseURL: "",
      apiMode: "messages"
    });
    const controller = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: {
          ...nativeFallbackModel,
          doStream: async (opts: Parameters<typeof nativeFallbackModel.doStream>[0]) => {
            standaloneNativeCalls++;
            return nativeFallbackModel.doStream(opts);
          }
        } as never,
        provider: "anthropic",
        supportsReasoning: false,
        recorder: fallbackRecorder
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      stepPromptForThread: () => {
        stepPromptCalls++;
        throw new Error("stepPromptForThread must not be called for ACP-primary compaction");
      },
      acpCompaction: {
        planForThread: () => ({
          targets: [acpTarget],
          preferColdNativeFallback: true,
          hasNativeFallback: true
        }),
        compactSession: async () => {
          acpCompactCalls++;
          if (shouldFailAcpCompact) throw new Error("ACP session unavailable");
          return { summaryText: "ACP_WARM_SUMMARY" };
        }
      }
    });

    // Seed enough text to exceed the 50-token threshold.
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "alpha ".repeat(120) }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "beta ".repeat(120) }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "latest turn" }
    });

    const r1 = await controller.beforeModelCallHook(thread.id, { wakeId: "w_cmp_1", reason: "user", triggerMessageId: null });
    expect(r1.historyChanged).toBe(true);
    expect([acpCompactCalls, standaloneNativeCalls, stepPromptCalls]).toEqual([1, 0, 0]);
    expect(
      agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "summary" && m.content.summary === "ACP_WARM_SUMMARY")
    ).toBe(true);

    // Now fail ACP compaction: must fall back to standalone native compaction without calling stepPromptForThread.
    shouldFailAcpCompact = true;
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "gamma ".repeat(120) }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "delta ".repeat(120) }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "newest turn" }
    });
    const r2 = await controller.beforeModelCallHook(thread.id, { wakeId: "w_cmp_2", reason: "user", triggerMessageId: null });
    expect(r2.historyChanged).toBe(true);
    expect([acpCompactCalls, standaloneNativeCalls, stepPromptCalls]).toEqual([2, 1, 0]);
    expect(
      agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "summary" && m.content.summary === "NATIVE_STANDALONE_SUMMARY")
    ).toBe(true);
  });

  test("planAcpCompaction prefers a warm live ACP fallback over an unpaused ACP primary, and controller derives native fallback from compressionForThread", async () => {
    const primaryAcp = {
      providerName: "acp-primary",
      provider: "acp",
      providerType: "acp" as const,
      model: "m1",
      modelRef: "acp-primary/m1",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig({ preset: "custom" })
    };
    const fallbackAcp = {
      providerName: "acp-fallback",
      provider: "acp",
      providerType: "acp" as const,
      model: "m2",
      modelRef: "acp-fallback/m2",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig({ preset: "custom", args: ["--fallback"] })
    };
    const fallbackLiveKey = acpBackendKey(fallbackAcp.providerName, fallbackAcp.acp);

    // Warm fallback ACP session must be tried before cold primary ACP (both across
    // backends and across sibling models on the same ACP provider).
    const planned = planAcpCompaction({
      turnCandidates: [
        { kind: "acp", target: primaryAcp },
        { kind: "acp", target: fallbackAcp }
      ],
      liveSession: { backendKey: fallbackLiveKey, model: "m2", reasoningEffort: "high" }
    });
    expect(planned.preferColdNativeFallback).toBe(true);
    expect(planned.targets.map((t) => t.providerName)).toEqual(["acp-fallback", "acp-primary"]);

    const sameProviderSibling = { ...primaryAcp, model: "m2", modelRef: "acp-primary/m2" };
    const sameBackendKey = acpBackendKey(primaryAcp.providerName, primaryAcp.acp);
    const plannedSibling = planAcpCompaction({
      turnCandidates: [
        { kind: "acp", target: primaryAcp },
        { kind: "acp", target: sameProviderSibling }
      ],
      liveSession: { backendKey: sameBackendKey, model: "m2", reasoningEffort: "high" }
    });
    expect(plannedSibling.targets.map((t) => t.model)).toEqual(["m2", "m1"]);

    // ACP-only turnCandidates + native default from compressionForThread: controller derives
    // hasNativeFallback from compressionForThread instead of throwing when ACP fails.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-cmp-default-"));
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const store = new MandateStore(workDir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);
    const thread = agentStore.getOrCreatePersonalThread();
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "one ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "two ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "latest" } });

    const defaultNativeModel = summaryModel("DEFAULT_NATIVE_SUMMARY", 80, 15);
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: "openai",
      providerType: "openai",
      providerName: "default-gw",
      model: "gpt-default",
      baseURL: "",
      apiMode: "streamText"
    });
    const cfg = loadConfig();
    const controllerWithDefault = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: defaultNativeModel,
        provider: "openai",
        supportsReasoning: false,
        recorder,
        candidates: [{ model: defaultNativeModel, provider: "openai", supportsReasoning: false, recorder }]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [{ kind: "acp", target: primaryAcp }],
            liveSession: null
          }),
        compactSession: async () => {
          throw new Error("ACP unavailable");
        }
      }
    });

    const hookRes = await controllerWithDefault.beforeModelCallHook(thread.id, { wakeId: "w_default_fb", reason: "user", triggerMessageId: null });
    expect(hookRes.historyChanged).toBe(true);
    expect(
      agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "summary" && m.content.summary === "DEFAULT_NATIVE_SUMMARY")
    ).toBe(true);

    // When compressionForThread has zero usable native candidates (disabled model only), ACP error surfaces cleanly.
    const disabledController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: createDisabledLanguageModel("no native model"),
        provider: "",
        supportsReasoning: false,
        recorder,
        candidates: []
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [{ kind: "acp", target: primaryAcp }],
            liveSession: null
          }),
        compactSession: async () => {
          throw new Error("ACP_ONLY_FAILURE");
        }
      }
    });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "three ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "four ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "tail" } });
    await expect(
      disabledController.beforeModelCallHook(thread.id, { wakeId: "w_acp_only", reason: "user", triggerMessageId: null })
    ).rejects.toThrow("ACP_ONLY_FAILURE");
  });

  test("ACP compaction rejects refusal stopReason and image-incompatible ACP targets when a vision fallback exists", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-cmp-guards-"));
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const store = new MandateStore(workDir);
    const agentStore = new AgentStore(store.db);
    const thread = agentStore.getOrCreatePersonalThread();
    const sessionStore = new AcpSessionStore(store.db);
    const clientManager = new AcpClientManager();
    const mcpServer = new MandateMcpServer();
    const runner = new AcpTurnRunner({
      agentStore,
      sessionStore,
      clientManager,
      mcpServer,
      sse: { emit: () => {}, flushMessageDelta: () => {} },
      buildSystemPrompt: () => "System",
      buildToolScope: () => ({ kind: "manager", managerDir: workDir, projectWorkingDirs: [] }),
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => ({ registry: { tools: {} }, dispatch: async () => ({ result: "ok" }) }),
      createCallRecorder: acpRecorderFactory(store)
    });
    cleanups.push(async () => {
      await runner.dispose();
      await clientManager.dispose();
      await mcpServer.dispose();
      store.db.close();
    });

    // 1. Refusal stopReason must reject instead of committing refusal text as a summary.
    const refusalTarget = {
      providerName: "mockacp",
      provider: "acp",
      providerType: "acp" as const,
      model: "mock-fast",
      modelRef: "mockacp/mock-fast",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig()
    };
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "discuss topic" } });
    await expect(
      runner.compactSession({
        threadId: thread.id,
        target: refusalTarget,
        compactPrompt: "TEST_COMPACT_REFUSAL"
      })
    ).rejects.toThrow("ACP compaction stopped with refusal");
    const failedRow = store.db
      .prepare("SELECT status FROM llm_calls WHERE scope_id = ? AND purpose = 'agent_compression' ORDER BY created_at DESC LIMIT 1")
      .get(thread.id) as { status: string } | undefined;
    expect(failedRow?.status).toBe("failed");

    // 2. Image-bearing thread + ACP agent with promptCapabilities.image === false + requireImageSupport: true
    //    must reject with AcpImageUnsupportedError so a vision-capable fallback can summarize with the image.
    const noImageTarget = {
      ...refusalTarget,
      providerName: "mockacp-noimg",
      modelRef: "mockacp-noimg/mock-fast",
      acp: mockAcpConfig({ env: { MOCK_ACP_IMAGE_CAPABILITY: "0" } })
    };
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "describe this screenshot",
        attachments: [
          {
            type: "image",
            id: "img_1",
            name: "dot.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        ]
      }
    });
    await expect(
      runner.compactSession({
        threadId: thread.id,
        target: noImageTarget,
        compactPrompt: "Summarize",
        requireImageSupport: true
      })
    ).rejects.toThrow("does not support image input");

    // 3. Total wall-clock timeout terminates a chattering ACP compaction even when updates reset idleTimeoutMs.
    await expect(
      runner.compactSession({
        threadId: thread.id,
        target: refusalTarget,
        compactPrompt: "TEST_COMPACT_CHATTER_FOREVER",
        totalTimeoutMs: 120
      })
    ).rejects.toThrow("exceeded total timeout");

    // 4. Native standalone fallback after ACP failure preserves image-capability filtering
    //    and records fallbackAttempt + candidateIndex metadata in Activity llm_calls.
    let textOnlyCalls = 0;
    let visionCalls = 0;
    const textOnlyModel = createScriptedStreamLLM([]);
    const visionModel = summaryModel("VISION_FALLBACK_SUMMARY", 90, 18);
    const textRecorder = new AgentLlmCallRecorder({
      store,
      provider: "openai",
      providerType: "openai",
      providerName: "gw",
      model: "text-only",
      baseURL: "",
      apiMode: "streamText"
    });
    const visionRecorder = new AgentLlmCallRecorder({
      store,
      provider: "anthropic",
      providerType: "anthropic",
      providerName: "gw",
      model: "vision-model",
      baseURL: "",
      apiMode: "messages"
    });
    const cfg = loadConfig();
    const imgController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: textOnlyModel,
        provider: "openai",
        supportsReasoning: false,
        supportsImageInput: false,
        recorder: textRecorder,
        candidates: [
          {
            model: {
              ...textOnlyModel,
              doStream: async (opts: Parameters<typeof textOnlyModel.doStream>[0]) => {
                textOnlyCalls++;
                return textOnlyModel.doStream(opts);
              }
            } as never,
            provider: "openai",
            supportsReasoning: false,
            supportsImageInput: false,
            recorder: textRecorder
          },
          {
            model: {
              ...visionModel,
              doStream: async (opts: Parameters<typeof visionModel.doStream>[0]) => {
                visionCalls++;
                return visionModel.doStream(opts);
              }
            } as never,
            provider: "anthropic",
            supportsReasoning: false,
            supportsImageInput: true,
            recorder: visionRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [{ kind: "acp", target: refusalTarget }],
            liveSession: null
          }),
        compactSession: async () => {
          throw new Error("ACP unavailable");
        }
      }
    });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "notes ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "latest" } });
    const fbRes = await imgController.beforeModelCallHook(thread.id, { wakeId: "w_fb_meta", reason: "user", triggerMessageId: null });
    expect(fbRes.historyChanged).toBe(true);
    expect([textOnlyCalls, visionCalls]).toEqual([0, 1]);
    const latestCompRow = store.db
      .prepare("SELECT model, status, metadata_json FROM llm_calls WHERE scope_id = ? AND purpose = 'agent_compression' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(thread.id) as { model: string; status: string; metadata_json: string | null } | undefined;
    expect(latestCompRow?.model).toBe("vision-model");
    expect(latestCompRow?.status).toBe("succeeded");
    const meta = JSON.parse(latestCompRow?.metadata_json ?? "{}") as Record<string, unknown>;
    expect(meta.fallbackAttempt).toBe(true);
    expect(meta.candidateIndex).toBe(2);

    // 5. Image-bearing history + paused vision ACP + unpaused text-only ACP + no native fallback:
    //    text-only ACP is filtered BEFORE pause selection, so the paused vision ACP target runs instead of dropping images.
    const visionAcp = { ...refusalTarget, providerName: "acp-vision", model: "v1", modelRef: "acp-vision/v1" };
    const textOnlyAcp = { ...refusalTarget, providerName: "acp-text", model: "t1", modelRef: "acp-text/t1" };
    const pauses = new ModelPauses();
    const pauseCheck = pauses.begin("acp-vision/v1");
    pauses.end("acp-vision/v1", pauseCheck, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    const pauseCheck2 = pauses.begin("acp-vision/v1");
    pauses.end("acp-vision/v1", pauseCheck2, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    const pauseCheck3 = pauses.begin("acp-vision/v1");
    pauses.end("acp-vision/v1", pauseCheck3, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    expect(pauses.blockedUntil("acp-vision/v1")).not.toBeNull();

    const triedAcpRefs: Array<{ ref: string; requireImageSupport?: boolean }> = [];
    const visionGuardController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      modelPauses: pauses,
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: createDisabledLanguageModel("no native"),
        provider: "",
        supportsReasoning: false,
        recorder: textRecorder,
        candidates: []
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [
              { kind: "acp", target: visionAcp, supportsImageInput: true },
              { kind: "acp", target: textOnlyAcp, supportsImageInput: false }
            ],
            liveSession: null
          }),
        compactSession: async (input) => {
          triedAcpRefs.push({ ref: input.target.modelRef, requireImageSupport: input.requireImageSupport });
          return { summaryText: "VISION_ACP_SUMMARY" };
        }
      }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "inspect chart ".repeat(80),
        attachments: [
          {
            type: "image",
            id: "img_guard_2",
            name: "chart.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        ]
      }
    });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "analysis ".repeat(80) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "next" } });
    const vgRes = await visionGuardController.beforeModelCallHook(thread.id, { wakeId: "w_vg", reason: "user", triggerMessageId: null });
    expect(vgRes.historyChanged).toBe(true);
    expect(triedAcpRefs).toEqual([{ ref: "acp-vision/v1", requireImageSupport: true }]);

    // 6. ACP-primary route where ACP is paused and the latest wake step already ran on native:
    //    compaction rides the warm native stepPromptForThread instead of resending uncached via summarizeAlone.
    const warmNativeCallId = visionRecorder.startCall({
      purpose: "agent_wake_step",
      scopeType: "agent_thread",
      scopeId: thread.id
    });
    visionRecorder.finishCall(warmNativeCallId, { status: "succeeded", latencyMs: 10 });
    const warmNativeModel = summaryModel("WARM_STEP_PROMPT_SUMMARY", 100, 15, 90);
    let warmStepPromptCalls = 0;
    let pausedAcpCalls = 0;
    const warmNativeFallbackController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      modelPauses: pauses,
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: warmNativeModel,
        provider: "anthropic",
        supportsReasoning: false,
        supportsImageInput: true,
        recorder: visionRecorder,
        candidates: [{ model: warmNativeModel, provider: "anthropic", supportsReasoning: false, supportsImageInput: true, recorder: visionRecorder }]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      stepPromptForThread: () => {
        warmStepPromptCalls++;
        return {
          systemContent: "System",
          system: "System",
          tools: {},
          candidates: [
            {
              model: warmNativeModel,
              meta: { provider: "anthropic", providerName: "gw", model: "vision-model", supportsReasoning: false },
              llmCallRecorder: visionRecorder
            }
          ],
          messagesFor: () => [{ role: "user", content: "warm cached history" }],
          messages: [{ role: "user", content: "warm cached history" }],
          promptMaxSeq: 10
        };
      },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [{ kind: "acp", target: visionAcp, supportsImageInput: true }],
            liveSession: null
          }),
        compactSession: async () => {
          pausedAcpCalls++;
          throw new Error("paused ACP must be skipped");
        }
      }
    });
    // Pause visionAcp again (it cleared on success in step 5).
    for (let i = 0; i < 3; i++) {
      const c = pauses.begin("acp-vision/v1");
      pauses.end("acp-vision/v1", c, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    }
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "more ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "reply ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "last" } });
    const warmRes = await warmNativeFallbackController.beforeModelCallHook(thread.id, { wakeId: "w_warm_native", reason: "user", triggerMessageId: null });
    expect(warmRes.historyChanged).toBe(true);
    expect([pausedAcpCalls, warmStepPromptCalls]).toEqual([0, 1]);
    const warmCompRow = store.db
      .prepare("SELECT model, status, metadata_json FROM llm_calls WHERE scope_id = ? AND purpose = 'agent_compression' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(thread.id) as { model: string; status: string; metadata_json: string | null } | undefined;
    expect(warmCompRow?.model).toBe("vision-model");
    const warmMeta = JSON.parse(warmCompRow?.metadata_json ?? "{}") as Record<string, unknown>;
    expect(warmMeta.stepPrompt).toBe(true);
    expect(warmMeta.fallbackAttempt).toBe(true);
    expect(warmMeta.candidateIndex).toBe(1);
    expect(Array.isArray(warmMeta.pausedSkipped)).toBe(true);

    // 7. Image-bearing history + paused vision ACP + ONLY text-only native fallback:
    //    text-only native fallback is excluded before pause selection so paused vision ACP runs instead of dropping images.
    const pauses2 = new ModelPauses();
    for (let i = 0; i < 3; i++) {
      const c = pauses2.begin("acp-vision/v1");
      pauses2.end("acp-vision/v1", c, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    }
    let textOnlyFallbackCalls = 0;
    let pausedVisionAcpCalls = 0;
    const textOnlyNativeFallbackController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      modelPauses: pauses2,
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: {
          ...textOnlyModel,
          doStream: async (opts: Parameters<typeof textOnlyModel.doStream>[0]) => {
            textOnlyFallbackCalls++;
            return textOnlyModel.doStream(opts);
          }
        } as never,
        provider: "openai",
        supportsReasoning: false,
        supportsImageInput: false,
        recorder: textRecorder,
        candidates: [
          {
            model: {
              ...textOnlyModel,
              doStream: async (opts: Parameters<typeof textOnlyModel.doStream>[0]) => {
                textOnlyFallbackCalls++;
                return textOnlyModel.doStream(opts);
              }
            } as never,
            provider: "openai",
            supportsReasoning: false,
            supportsImageInput: false,
            recorder: textRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [{ kind: "acp", target: visionAcp, supportsImageInput: true }],
            liveSession: null
          }),
        compactSession: async () => {
          pausedVisionAcpCalls++;
          return { summaryText: "PAUSED_VISION_ACP_PRESERVED_IMAGES" };
        }
      }
    });
    agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "keep image ".repeat(80),
        attachments: [
          {
            type: "image",
            id: "img_guard_3",
            name: "keep.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        ]
      }
    });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "notes ".repeat(80) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });
    const r7 = await textOnlyNativeFallbackController.beforeModelCallHook(thread.id, { wakeId: "w_r7", reason: "user", triggerMessageId: null });
    expect(r7.historyChanged).toBe(true);
    expect([pausedVisionAcpCalls, textOnlyFallbackCalls]).toEqual([1, 0]);

    // 8. Tool-result view_image history (no user image attachment) sets requireImageSupport: true
    //    so a runtime image-incompatible ACP primary falls back to a vision-capable ACP target.
    const toolImgThread = agentStore.createManagerThread("Tool Image Compaction");
    agentStore.appendMessage({ threadId: toolImgThread.id, role: "user", source: "user", content: { type: "text", text: "read screenshot ".repeat(60) } });
    agentStore.appendMessage({
      threadId: toolImgThread.id,
      role: "tool",
      source: "self",
      content: {
        type: "tool_result",
        toolCallId: "tc_img_1",
        toolName: "read",
        result: {
          type: "view_image_result",
          message: "Loaded screenshot.png",
          image: {
            type: "image",
            id: "img_tool_1",
            name: "screenshot.png",
            displayPath: "/tmp/screenshot.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        }
      }
    });
    agentStore.appendMessage({ threadId: toolImgThread.id, role: "assistant", source: "self", content: { type: "assistant", text: "seen ".repeat(60) } });
    agentStore.appendMessage({ threadId: toolImgThread.id, role: "user", source: "user", content: { type: "text", text: "next" } });

    const seenToolImgFlags: Array<{ ref: string; requireImageSupport?: boolean }> = [];
    const toolImgController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: createDisabledLanguageModel("no native"),
        provider: "",
        supportsReasoning: false,
        recorder: textRecorder,
        candidates: []
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [
              { kind: "acp", target: noImageTarget, supportsImageInput: true },
              { kind: "acp", target: visionAcp, supportsImageInput: true }
            ],
            liveSession: null
          }),
        compactSession: async (input) => {
          seenToolImgFlags.push({ ref: input.target.modelRef, requireImageSupport: input.requireImageSupport });
          if (input.target.modelRef === noImageTarget.modelRef) {
            return runner.compactSession(input);
          }
          return { summaryText: "TOOL_IMG_VISION_SUMMARY" };
        }
      }
    });
    const r8 = await toolImgController.beforeModelCallHook(toolImgThread.id, { wakeId: "w_r8", reason: "user", triggerMessageId: null });
    expect(r8.historyChanged).toBe(true);
    expect(seenToolImgFlags).toEqual([
      { ref: noImageTarget.modelRef, requireImageSupport: true },
      { ref: visionAcp.modelRef, requireImageSupport: true }
    ]);

    // 9. When ACP fails on a thread with view_image_result tool images and falls back to standalone native
    //    compaction, tool-result image bytes are preserved (not replaced with an omission placeholder).
    const toolImgNativeThread = agentStore.createManagerThread("Tool Image Native Fallback");
    agentStore.appendMessage({ threadId: toolImgNativeThread.id, role: "user", source: "user", content: { type: "text", text: "inspect ".repeat(60) } });
    agentStore.appendMessage({
      threadId: toolImgNativeThread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", toolCalls: [{ toolCallId: "tc_img_2", toolName: "read", args: {} }] }
    });
    agentStore.appendMessage({
      threadId: toolImgNativeThread.id,
      role: "tool",
      source: "self",
      content: {
        type: "tool_result",
        toolCallId: "tc_img_2",
        toolName: "read",
        result: {
          type: "view_image_result",
          message: "Loaded chart.png",
          image: {
            type: "image",
            id: "img_tool_2",
            name: "chart.png",
            displayPath: "/tmp/chart.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        }
      }
    });
    agentStore.appendMessage({ threadId: toolImgNativeThread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done ".repeat(60) } });
    agentStore.appendMessage({ threadId: toolImgNativeThread.id, role: "user", source: "user", content: { type: "text", text: "next" } });

    let capturedPromptJson = "";
    const toolImgVisionModel = summaryModel("NATIVE_WITH_TOOL_IMAGE_SUMMARY", 100, 15);
    const toolImgNativeController = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: toolImgVisionModel,
        provider: "anthropic",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: visionRecorder,
        candidates: [
          {
            model: {
              ...toolImgVisionModel,
              doStream: async (opts: Parameters<typeof toolImgVisionModel.doStream>[0]) => {
                capturedPromptJson = JSON.stringify(opts.prompt);
                return toolImgVisionModel.doStream(opts);
              }
            } as never,
            provider: "anthropic",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: visionRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () =>
          planAcpCompaction({
            turnCandidates: [{ kind: "acp", target: refusalTarget, supportsImageInput: true }],
            liveSession: null
          }),
        compactSession: async () => {
          throw new Error("ACP unavailable");
        }
      }
    });
    const r9 = await toolImgNativeController.beforeModelCallHook(toolImgNativeThread.id, { wakeId: "w_r9", reason: "user", triggerMessageId: null });
    expect(r9.historyChanged).toBe(true);
    expect(capturedPromptJson).toContain("image/png");
    expect(capturedPromptJson).not.toContain("Image omitted because the current model path does not support image tool-result input");
  });

  test("compaction keeps cold ACP fallbacks behind earlier native candidates while still trying a warm live ACP session first", async () => {
    const agyTarget = {
      providerName: "agy",
      provider: "acp",
      providerType: "acp" as const,
      model: "gemini-4-neon",
      modelRef: "agy/gemini-4-neon",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig({ preset: "agy" })
    };
    const droidTarget = {
      providerName: "droid",
      provider: "acp",
      providerType: "acp" as const,
      model: "claude-opus",
      modelRef: "droid/claude-opus",
      reasoningEffort: "high" as const,
      baseURL: "",
      organizationId: "",
      apiKey: "",
      serviceTier: "",
      acp: mockAcpConfig({ preset: "droid", args: ["--droid"] })
    };
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-cmp-order-"));
    cleanups.push(() => fs.rmSync(workDir, { recursive: true, force: true }));
    const store = new MandateStore(workDir);
    cleanups.push(() => store.db.close());
    const agentStore = new AgentStore(store.db);
    const nativeRecorder = new AgentLlmCallRecorder({
      store,
      provider: "google",
      providerType: "google",
      providerName: "cindy",
      model: "gemini-4-neon",
      baseURL: "",
      apiMode: "streamText"
    });
    const nativeWakeCandidate = {
      kind: "native" as const,
      candidate: {
        model: summaryModel("NATIVE_SUMMARY", 100, 15),
        meta: { provider: "google", providerName: "cindy", model: "gemini-4-neon", supportsReasoning: false },
        supportsImageInput: true,
        supportsToolResultImages: true,
        llmCallRecorder: nativeRecorder
      }
    };

    // 1. Route [agy (ACP), cindy (Native), droid (ACP)] with no warm droid session:
    //    only agy is in primary targets; cold droid goes into trailingTargets behind cindy.
    const mixedRoute = [
      { kind: "acp" as const, target: agyTarget, supportsImageInput: true },
      nativeWakeCandidate,
      { kind: "acp" as const, target: droidTarget, supportsImageInput: true }
    ];
    const coldPlan = planAcpCompaction({ turnCandidates: mixedRoute, liveSession: null });
    expect(coldPlan.targets.map((t) => t.providerName)).toEqual(["agy"]);
    expect(coldPlan.trailingTargets.map((t) => t.providerName)).toEqual(["droid"]);
    expect(coldPlan.preferColdNativeFallback).toBe(true);

    // 2. When droid holds a warm live session, warm droid runs first for cache reuse,
    //    followed by leading agy, then native cindy.
    const droidLiveKey = acpBackendKey(droidTarget.providerName, droidTarget.acp);
    const warmDroidPlan = planAcpCompaction({
      turnCandidates: mixedRoute,
      liveSession: { backendKey: droidLiveKey, model: "claude-opus", reasoningEffort: "high" }
    });
    expect(warmDroidPlan.targets.map((t) => t.providerName)).toEqual(["droid", "agy"]);
    expect(warmDroidPlan.trailingTargets).toEqual([]);
    expect(warmDroidPlan.preferColdNativeFallback).toBe(true);

    // 3. Native-primary route [cindy (Native), agy (ACP), droid (ACP)]:
    //    when cold, targets is empty and both ACPs stay in trailingTargets;
    //    when droid is warm, warm droid runs first, then cindy, then trailing agy.
    const nativePrimaryRoute = [
      nativeWakeCandidate,
      { kind: "acp" as const, target: agyTarget, supportsImageInput: true },
      { kind: "acp" as const, target: droidTarget, supportsImageInput: true }
    ];
    const nativeColdPlan = planAcpCompaction({ turnCandidates: nativePrimaryRoute, liveSession: null });
    expect(nativeColdPlan.targets).toEqual([]);
    expect(nativeColdPlan.trailingTargets.map((t) => t.providerName)).toEqual(["agy", "droid"]);
    expect(nativeColdPlan.preferColdNativeFallback).toBe(false);

    const nativeWarmDroidPlan = planAcpCompaction({
      turnCandidates: nativePrimaryRoute,
      liveSession: { backendKey: droidLiveKey, model: "claude-opus", reasoningEffort: "high" }
    });
    expect(nativeWarmDroidPlan.targets.map((t) => t.providerName)).toEqual(["droid"]);
    expect(nativeWarmDroidPlan.trailingTargets.map((t) => t.providerName)).toEqual(["agy"]);
    expect(nativeWarmDroidPlan.preferColdNativeFallback).toBe(true);

    // 4. End-to-end controller on [agy, cindy, droid]: when agy fails and cindy succeeds,
    //    cold droid is NEVER invoked.
    const thread = agentStore.getOrCreatePersonalThread();
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "alpha ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "beta ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "next" } });

    const callOrder: string[] = [];
    const cfg = loadConfig();
    const okNativeModel = summaryModel("CINDY_NATIVE_SUMMARY", 100, 15);
    const controllerNativeWins = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: okNativeModel,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: {
              ...okNativeModel,
              doStream: async (opts: Parameters<typeof okNativeModel.doStream>[0]) => {
                callOrder.push("native:cindy");
                return okNativeModel.doStream(opts);
              }
            } as never,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: nativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => coldPlan,
        compactSession: async (input) => {
          callOrder.push(`acp:${input.target.providerName}`);
          throw new Error(`${input.target.providerName} prompt exceeded limit`);
        }
      }
    });
    const res1 = await controllerNativeWins.beforeModelCallHook(thread.id, { wakeId: "w_order_1", reason: "user", triggerMessageId: null });
    expect(res1.historyChanged).toBe(true);
    expect(callOrder).toEqual(["acp:agy", "native:cindy"]);

    // 5. When BOTH agy AND native cindy fail, trailing cold droid runs after cindy and rescues compaction.
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "gamma ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "delta ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "again" } });

    const callOrder2: string[] = [];
    const seenMetadata: Array<Record<string, unknown> | undefined> = [];
    const failingNativeModel = {
      ...okNativeModel,
      doStream: async () => {
        callOrder2.push("native:cindy");
        throw Object.assign(new Error("Invalid request"), { statusCode: 400 });
      }
    };
    const controllerTrailingRescues = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: failingNativeModel as never,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: failingNativeModel as never,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: nativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => coldPlan,
        compactSession: async (input) => {
          callOrder2.push(`acp:${input.target.providerName}`);
          seenMetadata.push(input.metadata);
          if (input.target.providerName === "agy") {
            throw new Error("agy exceeded 180KB");
          }
          return { summaryText: "DROID_TRAILING_SUMMARY" };
        }
      }
    });
    const res2 = await controllerTrailingRescues.beforeModelCallHook(thread.id, { wakeId: "w_order_2", reason: "user", triggerMessageId: null });
    expect(res2.historyChanged).toBe(true);
    expect(callOrder2).toEqual(["acp:agy", "native:cindy", "acp:droid"]);
    expect(seenMetadata[1]?.candidateIndex).toBe(2);
    expect(seenMetadata[1]?.fallbackAttempt).toBe(true);
    expect(
      agentStore.getActiveMessages(thread.id).some((m) => m.content.type === "summary" && m.content.summary === "DROID_TRAILING_SUMMARY")
    ).toBe(true);

    // 6. Interleaved route [ACP agy, Native cindy, ACP droid, Native backup]:
    //    when agy and cindy fail, droid runs BEFORE backup (never moved behind all native candidates).
    const backupNativeRecorder = new AgentLlmCallRecorder({
      store,
      provider: "openai",
      providerType: "openai",
      providerName: "backup-gw",
      model: "gpt-backup",
      baseURL: "",
      apiMode: "streamText"
    });
    const backupNativeModel = summaryModel("BACKUP_NATIVE_SUMMARY", 100, 15);
    const interleavedRoute = [
      { kind: "acp" as const, target: agyTarget, supportsImageInput: true },
      nativeWakeCandidate,
      { kind: "acp" as const, target: droidTarget, supportsImageInput: true },
      {
        kind: "native" as const,
        candidate: {
          model: backupNativeModel,
          meta: { provider: "openai", providerName: "backup-gw", model: "gpt-backup", supportsReasoning: false },
          supportsImageInput: true,
          supportsToolResultImages: true,
          llmCallRecorder: backupNativeRecorder
        }
      }
    ];
    const interleavedPlan = planAcpCompaction({ turnCandidates: interleavedRoute, liveSession: null });
    expect(interleavedPlan.steps.map((s) => (s.kind === "acp" ? `acp:${s.target.providerName}` : `native:${s.modelRef}`))).toEqual([
      "acp:agy",
      "native:cindy/gemini-4-neon",
      "acp:droid",
      "native:backup-gw/gpt-backup"
    ]);

    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "interleaved ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "reply ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });

    const callOrder3: string[] = [];
    const controllerInterleaved = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: failingNativeModel as never,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: {
              ...okNativeModel,
              doStream: async () => {
                callOrder3.push("native:cindy");
                throw Object.assign(new Error("Invalid request"), { statusCode: 400 });
              }
            } as never,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: nativeRecorder
          },
          {
            model: {
              ...backupNativeModel,
              doStream: async (opts: Parameters<typeof backupNativeModel.doStream>[0]) => {
                callOrder3.push("native:backup");
                return backupNativeModel.doStream(opts);
              }
            } as never,
            provider: "openai",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: backupNativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => interleavedPlan,
        compactSession: async (input) => {
          callOrder3.push(`acp:${input.target.providerName}`);
          if (input.target.providerName === "agy") {
            throw new Error("agy failed");
          }
          return { summaryText: "DROID_BEFORE_BACKUP_SUMMARY" };
        }
      }
    });
    const res3 = await controllerInterleaved.beforeModelCallHook(thread.id, { wakeId: "w_order_3", reason: "user", triggerMessageId: null });
    expect(res3.historyChanged).toBe(true);
    expect(callOrder3).toEqual(["acp:agy", "native:cindy", "acp:droid"]);

    // 7. When agy fails, native cindy is paused, and trailing ACP droid is unpaused,
    //    compaction skips paused native cindy and runs healthy droid directly.
    const mixedPauses = new ModelPauses();
    for (let i = 0; i < 3; i++) {
      const c = mixedPauses.begin("cindy/gemini-4-neon");
      mixedPauses.end("cindy/gemini-4-neon", c, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
    }
    expect(mixedPauses.blockedUntil("cindy/gemini-4-neon")).not.toBeNull();

    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "paused ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "native ".repeat(120) } });
    agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "skip" } });

    const callOrder4: string[] = [];
    const droidMeta4: Array<Record<string, unknown> | undefined> = [];
    const controllerSkipPausedNative = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      modelPauses: mixedPauses,
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: okNativeModel,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: {
              ...okNativeModel,
              doStream: async (opts: Parameters<typeof okNativeModel.doStream>[0]) => {
                callOrder4.push("native:cindy");
                return okNativeModel.doStream(opts);
              }
            } as never,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: nativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => coldPlan,
        compactSession: async (input) => {
          callOrder4.push(`acp:${input.target.providerName}`);
          if (input.target.providerName === "agy") {
            throw new Error("agy failed");
          }
          droidMeta4.push(input.metadata);
          return { summaryText: "DROID_SKIPPED_PAUSED_NATIVE_SUMMARY" };
        }
      }
    });
    const res4 = await controllerSkipPausedNative.beforeModelCallHook(thread.id, { wakeId: "w_order_4", reason: "user", triggerMessageId: null });
    expect(res4.historyChanged).toBe(true);
    expect(callOrder4).toEqual(["acp:agy", "acp:droid"]);
    expect(droidMeta4[0]?.candidateIndex).toBe(2);
    expect(Array.isArray(droidMeta4[0]?.pausedSkipped)).toBe(true);
    expect((droidMeta4[0]?.pausedSkipped as Array<{ model: string }>)[0]?.model).toBe("cindy/gemini-4-neon");

    // 8. Image-bearing history on [text-only ACP primary, vision native fallback]:
    //    filtering out text-only ACP preserves candidateIndex: 1 and fallbackAttempt: true on the native call.
    const imgFallbackThread = agentStore.createManagerThread("Text-only ACP -> Vision Native Index");
    agentStore.appendMessage({
      threadId: imgFallbackThread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "inspect ".repeat(80),
        attachments: [
          {
            type: "image",
            id: "img_idx_1",
            name: "screen.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        ]
      }
    });
    agentStore.appendMessage({ threadId: imgFallbackThread.id, role: "assistant", source: "self", content: { type: "assistant", text: "done ".repeat(80) } });
    agentStore.appendMessage({ threadId: imgFallbackThread.id, role: "user", source: "user", content: { type: "text", text: "next" } });

    const textOnlyAcpPlan = planAcpCompaction({
      turnCandidates: [
        { kind: "acp", target: agyTarget, supportsImageInput: false },
        nativeWakeCandidate
      ],
      liveSession: null
    });
    const filteredNativeModel = summaryModel("FILTERED_NATIVE_SUMMARY", 100, 15);
    const controllerFilteredIdx = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: filteredNativeModel,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: filteredNativeModel,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: nativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => textOnlyAcpPlan,
        compactSession: async () => {
          throw new Error("text-only ACP must be filtered out");
        }
      }
    });
    const res8 = await controllerFilteredIdx.beforeModelCallHook(imgFallbackThread.id, { wakeId: "w_order_8", reason: "user", triggerMessageId: null });
    expect(res8.historyChanged).toBe(true);
    const filteredRow = store.db
      .prepare("SELECT metadata_json FROM llm_calls WHERE scope_id = ? AND purpose = 'agent_compression' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(imgFallbackThread.id) as { metadata_json: string | null } | undefined;
    const filteredMeta = JSON.parse(filteredRow?.metadata_json ?? "{}") as Record<string, unknown>;
    expect(filteredMeta.fallbackAttempt).toBe(true);
    expect(filteredMeta.candidateIndex).toBe(1);

    // 9. Image-bearing history on [paused vision native A, unpaused ACP B (AcpImageUnsupportedError), paused vision native C (fails)]:
    //    C failing does not abort before skipped-vision recovery reconsiders paused native A.
    const recoveryThread = agentStore.createManagerThread("Skipped Vision Native Recovery");
    agentStore.appendMessage({
      threadId: recoveryThread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "diagram ".repeat(80),
        attachments: [
          {
            type: "image",
            id: "img_rec_1",
            name: "diagram.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        ]
      }
    });
    agentStore.appendMessage({ threadId: recoveryThread.id, role: "assistant", source: "self", content: { type: "assistant", text: "ok ".repeat(80) } });
    agentStore.appendMessage({ threadId: recoveryThread.id, role: "user", source: "user", content: { type: "text", text: "go" } });

    const recoveryPauses = new ModelPauses();
    for (const ref of ["cindy/gemini-4-neon", "backup-gw/gpt-backup"]) {
      for (let i = 0; i < 3; i++) {
        const c = recoveryPauses.begin(ref);
        recoveryPauses.end(ref, c, { error: Object.assign(new Error("Service Unavailable"), { statusCode: 503 }) });
      }
    }
    const recoveryPlan = planAcpCompaction({
      turnCandidates: [
        nativeWakeCandidate,
        { kind: "acp", target: droidTarget, supportsImageInput: true },
        {
          kind: "native",
          candidate: {
            model: backupNativeModel,
            meta: { provider: "openai", providerName: "backup-gw", model: "gpt-backup", supportsReasoning: false },
            supportsImageInput: true,
            supportsToolResultImages: true,
            llmCallRecorder: backupNativeRecorder
          }
        }
      ],
      liveSession: null
    });
    const callOrder9: string[] = [];
    const recoveryNativeModel = summaryModel("RECOVERED_NATIVE_SUMMARY", 100, 15);
    const controllerRecovery = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      modelPauses: recoveryPauses,
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: recoveryNativeModel,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        supportsToolResultImages: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: {
              ...recoveryNativeModel,
              doStream: async (opts: Parameters<typeof recoveryNativeModel.doStream>[0]) => {
                callOrder9.push("native:cindy");
                return recoveryNativeModel.doStream(opts);
              }
            } as never,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: nativeRecorder
          },
          {
            model: {
              ...backupNativeModel,
              doStream: async () => {
                callOrder9.push("native:backup");
                throw Object.assign(new Error("Invalid request"), { statusCode: 400 });
              }
            } as never,
            provider: "openai",
            supportsReasoning: false,
            supportsImageInput: true,
            supportsToolResultImages: true,
            recorder: backupNativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => recoveryPlan,
        compactSession: async (input) => {
          callOrder9.push(`acp:${input.target.providerName}`);
          throw new AcpImageUnsupportedError(input.target.modelRef);
        }
      }
    });
    const res9 = await controllerRecovery.beforeModelCallHook(recoveryThread.id, { wakeId: "w_order_9", reason: "user", triggerMessageId: null });
    expect(res9.historyChanged).toBe(true);
    expect(callOrder9).toEqual(["acp:droid", "native:backup", "native:cindy"]);

    // 10. Image-bearing history on [text-only native primary, vision ACP fallback] preserves
    //     candidateIndex: 1 and fallbackAttempt: true on the ACP fallback, and native-to-ACP
    //     failover records noteFallback with the Compaction scope.
    const textNativeThread = agentStore.createManagerThread("Text-only Native -> Vision ACP Index");
    agentStore.appendMessage({
      threadId: textNativeThread.id,
      role: "user",
      source: "user",
      content: {
        type: "text",
        text: "screenshot ".repeat(80),
        attachments: [
          {
            type: "image",
            id: "img_idx_2",
            name: "screen2.png",
            mediaType: "image/png",
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
            sizeBytes: 68
          }
        ]
      }
    });
    agentStore.appendMessage({ threadId: textNativeThread.id, role: "assistant", source: "self", content: { type: "assistant", text: "ok ".repeat(80) } });
    agentStore.appendMessage({ threadId: textNativeThread.id, role: "user", source: "user", content: { type: "text", text: "next" } });

    const acpFallbackMeta10: Array<Record<string, unknown> | undefined> = [];
    const textNativeToVisionAcpPlan = planAcpCompaction({
      turnCandidates: [
        {
          kind: "native",
          candidate: {
            model: okNativeModel,
            meta: { provider: "google", providerName: "cindy", model: "gemini-4-neon", supportsReasoning: false },
            supportsImageInput: false,
            llmCallRecorder: nativeRecorder
          }
        },
        { kind: "acp", target: droidTarget, supportsImageInput: true }
      ],
      liveSession: null
    });
    const controllerTextNativeFiltered = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: okNativeModel,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: false,
        recorder: nativeRecorder,
        candidates: [
          {
            model: okNativeModel,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: false,
            recorder: nativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => textNativeToVisionAcpPlan,
        compactSession: async (input) => {
          acpFallbackMeta10.push(input.metadata);
          return { summaryText: "VISION_ACP_AFTER_FILTERED_NATIVE" };
        }
      }
    });
    const res10 = await controllerTextNativeFiltered.beforeModelCallHook(textNativeThread.id, { wakeId: "w_order_10", reason: "user", triggerMessageId: null });
    expect(res10.historyChanged).toBe(true);
    expect(acpFallbackMeta10[0]?.fallbackAttempt).toBe(true);
    expect(acpFallbackMeta10[0]?.candidateIndex).toBe(1);

    // Native failure -> trailing ACP success reports noteFallback with Compaction scope.
    const failoverThread = agentStore.createManagerThread("Native -> ACP Failover Event");
    agentStore.appendMessage({ threadId: failoverThread.id, role: "user", source: "user", content: { type: "text", text: "failover ".repeat(80) } });
    agentStore.appendMessage({ threadId: failoverThread.id, role: "assistant", source: "self", content: { type: "assistant", text: "reply ".repeat(80) } });
    agentStore.appendMessage({ threadId: failoverThread.id, role: "user", source: "user", content: { type: "text", text: "go" } });

    const recordedFallbacks: Array<{ fromRef: string; toRef: string; scopeLabel?: string }> = [];
    const failoverPauses = new ModelPauses();
    failoverPauses.onFallback((event) => {
      recordedFallbacks.push({ fromRef: event.fromRef, toRef: event.toRef, scopeLabel: event.scopeLabel });
    });
    const nativeToAcpPlan = planAcpCompaction({
      turnCandidates: [
        nativeWakeCandidate,
        { kind: "acp", target: droidTarget, supportsImageInput: true }
      ],
      liveSession: null
    });
    const controllerNativeToAcpFailover = createAgentCompressionController({
      config: { ...cfg, agent: { ...cfg.agent, compressionThresholdTokens: 50 } },
      modelPauses: failoverPauses,
      store,
      agentStore,
      sse: { emit: () => {} } as never,
      compressionForThread: () => ({
        model: failingNativeModel as never,
        provider: "google",
        supportsReasoning: false,
        supportsImageInput: true,
        recorder: nativeRecorder,
        candidates: [
          {
            model: {
              ...okNativeModel,
              doStream: async () => {
                throw Object.assign(new Error("Invalid request"), { statusCode: 400 });
              }
            } as never,
            provider: "google",
            supportsReasoning: false,
            supportsImageInput: true,
            recorder: nativeRecorder
          }
        ]
      }),
      buildSystemPrompt: () => "System",
      extractWindow: () => {},
      cursors: { resetThread: () => {} },
      acpCompaction: {
        planForThread: () => nativeToAcpPlan,
        compactSession: async () => ({ summaryText: "DROID_FAILOVER_SUMMARY" })
      }
    });
    const res11 = await controllerNativeToAcpFailover.beforeModelCallHook(failoverThread.id, { wakeId: "w_order_11", reason: "user", triggerMessageId: null });
    expect(res11.historyChanged).toBe(true);
    expect(recordedFallbacks).toEqual([
      { fromRef: "cindy/gemini-4-neon", toRef: "droid/claude-opus", scopeLabel: "Compaction" }
    ]);
  });
});
