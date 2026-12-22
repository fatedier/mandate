import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { classifyAgyErrorStep, watchAgyPromptOutcome } from "../src/server/modules/acp/agy-turn-outcome.js";
import { detectAcpInlineErrorBanner } from "../src/server/modules/acp/acp-turn-helpers.js";
import { mergeConfigOptionsFromResponse, type AcpSessionMeta } from "../src/server/modules/acp/acp-protocol.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { AcpClientManager, type ManagedAcpProcess } from "../src/server/modules/acp/acp-client-manager.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import {
  countsAgainstModel,
  isQuotaLlmError,
  isTimeoutLlmError
} from "../src/server/modules/llm/retry-policy.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import type { AcpProviderConfig } from "../src/shared/settings.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { stub } from "./helpers/typed.js";

const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeAgyConfig(geminiDir: string, appDataDir = "mandate-acp"): AcpProviderConfig {
  return {
    preset: "agy",
    command: "agy",
    args: ["acp", `--gemini-dir=${geminiDir}`],
    appDataDir
  };
}

function createStepsDb(
  dbPath: string,
  steps: Array<{ idx: number; stepType: number; status?: number; payload: Uint8Array | string }>,
  opts: { wal?: boolean; keepOpen?: boolean } = {}
): Database | null {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  if (opts.wal) {
    db.exec("PRAGMA journal_mode = WAL");
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER, step_payload BLOB)"
  );
  const insert = db.prepare(
    "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)"
  );
  for (const step of steps) {
    const payload = typeof step.payload === "string" ? Buffer.from(step.payload, "utf8") : step.payload;
    insert.run(step.idx, step.stepType, step.status ?? 3, payload);
  }
  if (opts.keepOpen) return db;
  db.close();
  return null;
}

function appendStep(
  dbPath: string,
  step: { idx: number; stepType: number; status?: number; payload: Uint8Array | string },
  openDb?: Database | null
): void {
  const db = openDb ?? new Database(dbPath);
  const payload = typeof step.payload === "string" ? Buffer.from(step.payload, "utf8") : step.payload;
  db.prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)").run(
    step.idx,
    step.stepType,
    step.status ?? 3,
    payload
  );
  if (!openDb) db.close();
}

const openDbs: Database[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // Ignore already-closed DB.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveAgyProfileRoot and classifyAgyErrorStep", () => {
  test("classifies quota, verification, thinking signature, timeout, network, and model output error steps", () => {
    const nowMs = Date.parse("2026-12-13T01:00:00.000Z");

    const quota = classifyAgyErrorStep(
      "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s.",
      "end_turn",
      nowMs
    );
    expect(quota?.status).toBe(429);
    expect(quota?.code).toBe("RESOURCE_EXHAUSTED");
    expect(quota?.resetAt).toBe("2026-12-13T01:26:26.000Z");
    expect(isQuotaLlmError(quota)).toBe(true);
    expect(countsAgainstModel(quota)).toBe(true);

    const quotaWithDelay = classifyAgyErrorStep(
      "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]",
      "end_turn",
      nowMs
    );
    expect(quotaWithDelay?.status).toBe(429);
    expect(quotaWithDelay?.resetAt).toBe("2026-12-13T02:00:00.000Z");
    expect(quotaWithDelay?.message).toContain("Resets in 3600s");

    const quotaWithValidTimestamp = classifyAgyErrorStep(
      "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[quotaResetDelay:300s quotaResetTimeStamp:2026-12-13T01:05:00Z] reason:QUOTA_EXHAUSTED]",
      "end_turn",
      nowMs
    );
    expect(quotaWithValidTimestamp?.status).toBe(429);
    expect(quotaWithValidTimestamp?.resetAt).toBe("2026-12-13T01:05:00.000Z");
    expect(quotaWithValidTimestamp?.message).toContain("Resets in 5m");

    const quotaWithTimestampOnly = classifyAgyErrorStep(
      '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"reason":"QUOTA_EXHAUSTED","metadata":{"quotaResetTimeStamp":"2026-12-13T01:26:26Z"}}]}}',
      "end_turn",
      nowMs
    );
    expect(quotaWithTimestampOnly?.resetAt).toBe("2026-12-13T01:26:26.000Z");
    expect(quotaWithTimestampOnly?.message).toContain("Resets in 26m26s");

    const verification = classifyAgyErrorStep(
      `Verification Required\n${JSON.stringify({
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              domain: "cloudcode-pa.googleapis.com",
              reason: "VALIDATION_REQUIRED",
              metadata: { validation_url: "https://accounts.google.com/v3/signin/continue?plt=test" }
            }
          ]
        }
      })}`,
      "end_turn",
      nowMs
    );
    expect(verification?.status).toBe(403);
    expect(verification?.code).toBe("VALIDATION_REQUIRED");
    expect(verification?.message).toContain("https://accounts.google.com/v3/signin/continue?plt=test");

    const badSig = classifyAgyErrorStep(
      'Error 400, Message: {"type":"error","error":{"message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT',
      "end_turn",
      nowMs
    );
    expect(badSig?.status).toBe(400);
    expect(badSig?.code).toBe("INVALID_THINKING_SIGNATURE");

    const idleTimeout = classifyAgyErrorStep(
      "agent executor error: request failed: stream idle timeout",
      "end_turn",
      nowMs
    );
    expect(idleTimeout?.status).toBe(504);
    expect(idleTimeout?.code).toBe("STREAM_IDLE_TIMEOUT");
    expect(isTimeoutLlmError(idleTimeout)).toBe(true);

    const networkDrop = classifyAgyErrorStep(
      'stream reading error: read tcp 127.0.0.1: connection reset by peer',
      "end_turn",
      nowMs
    );
    expect(networkDrop?.status).toBe(503);
    expect(networkDrop?.code).toBe("NETWORK_ERROR");

    const invalidOutput = classifyAgyErrorStep(
      "Model produced invalid output.\x12|model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again",
      "end_turn",
      nowMs
    );
    expect(invalidOutput?.status).toBe(502);
    expect(invalidOutput?.code).toBe("MODEL_OUTPUT_ERROR");
    expect(invalidOutput?.message).toContain("model output must contain either output text or tool calls");
    expect(countsAgainstModel(invalidOutput)).toBe(true);

    const refusalOnly = classifyAgyErrorStep(null, "refusal", nowMs);
    expect(refusalOnly?.status).toBe(429);
    expect(refusalOnly?.agyOutcomeSource).toBe("stop_reason");
    expect(isQuotaLlmError(refusalOnly)).toBe(true);
  });
});

describe("watchAgyPromptOutcome session DB verification", () => {
  test("detects step_type=17 added during prompt, ignores earlier error steps, and trusts step_type=15 with zero false positives", () => {
    const geminiDir = makeTempDir("mandate-agy-gemini-");
    const config = makeAgyConfig(geminiDir);
    const sessionId = "581c56fa-d350-4f7a-b258-7e9f462790b7";
    const dbPath = path.join(geminiDir, "mandate-acp", "conversations", `${sessionId}.db`);

    // Historical turn ended with an error step (idx=10), followed by a cleanly-closed WAL DB.
    createStepsDb(
      dbPath,
      [
        {
          idx: 10,
          stepType: ERROR_MESSAGE,
          payload: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 5m."
        }
      ],
      { wal: true }
    );

    // Turn 1: succeeds with a normal PLANNER_RESPONSE (step_type=15), even if its reply
    // literally ends with a quoted quota banner — native DB proves zero error step occurred.
    const checkSuccess = watchAgyPromptOutcome(config, sessionId);
    appendStep(dbPath, { idx: 11, stepType: PLANNER_RESPONSE, payload: "Normal planner step" });
    expect(
      checkSuccess({
        stopReason: "end_turn",
        bufferedText: "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s.\n"
      })
    ).toBeNull();

    // Turn 2: fails with a new ERROR_MESSAGE (step_type=17) on an actively open WAL DB.
    const liveDb = new Database(dbPath);
    openDbs.push(liveDb);
    const checkError = watchAgyPromptOutcome(config, sessionId);
    appendStep(
      dbPath,
      {
        idx: 12,
        stepType: ERROR_MESSAGE,
        payload:
          "Model produced invalid output.\x12|model output error: model output must contain either output text or tool calls"
      },
      liveDb
    );
    const err = checkError({ stopReason: "end_turn", bufferedText: "" });
    expect(err).not.toBeNull();
    expect(err!.agyOutcomeSource).toBe("session_db");
    expect(err!.code).toBe("MODEL_OUTPUT_ERROR");
    expect(err!.status).toBe(502);
  });

  test("rejects symlinked session DBs and falls back safely to inline banner detection", () => {
    const geminiDir = makeTempDir("mandate-agy-symlink-");
    const externalDir = makeTempDir("mandate-agy-outside-");
    const externalDb = path.join(externalDir, "foreign.db");
    createStepsDb(externalDb, [
      { idx: 1, stepType: ERROR_MESSAGE, payload: "RESOURCE_EXHAUSTED (code 429): fake foreign error" }
    ]);

    const convDir = path.join(geminiDir, "mandate-acp", "conversations");
    fs.mkdirSync(convDir, { recursive: true });
    const sessionId = "symlink-session";
    fs.symlinkSync(externalDb, path.join(convDir, `${sessionId}.db`));

    const config = makeAgyConfig(geminiDir);
    const check = watchAgyPromptOutcome(config, sessionId);
    // Symlinked DB is ignored; normal text returns null.
    expect(check({ stopReason: "end_turn", bufferedText: "All good." })).toBeNull();
    // Inline banner fallback still catches a real quota banner when DB is untrusted.
    const fallbackErr = check({
      stopReason: "end_turn",
      bufferedText: "\n⚠ Individual quota reached. Resets in 10m.\n"
    });
    expect(fallbackErr?.agyOutcomeSource).toBe("inline_banner");
    expect(fallbackErr?.status).toBe(429);

    // When DB is unavailable and stopReason is refusal, preserve inline reset details.
    const refusalWithInline = check({
      stopReason: "refusal",
      bufferedText: "\n⚠ Individual quota reached. Resets in 5m.\n"
    });
    expect(refusalWithInline?.agyOutcomeSource).toBe("inline_banner");
    expect(refusalWithInline?.status).toBe(429);
    expect(refusalWithInline?.code).toBe("QUOTA_EXHAUSTED");
    expect(refusalWithInline?.message).toContain("Resets in 5m");
  });
});

describe("WakeLoop failover backed by agy session DB step_type=17", () => {
  let env: StoresEnv | null = null;
  let mcpServer: MandateMcpServer | null = null;

  afterEach(async () => {
    if (mcpServer) {
      await mcpServer.dispose();
      mcpServer = null;
    }
    if (env) {
      env.cleanup();
      env = null;
    }
  });

  test("fails over and pauses agy when session DB records step_type=17 without any inline warning text", async () => {
    env = freshStoresEnv();
    mcpServer = new MandateMcpServer();
    const geminiDir = makeTempDir("mandate-agy-wake-");
    fs.mkdirSync(path.join(geminiDir, "mandate-acp", "conversations"), { recursive: true });
    const sessionId = "wake-session-db-1";
    const dbPath = path.join(geminiDir, "mandate-acp", "conversations", `${sessionId}.db`);
    const agyConfig = makeAgyConfig(geminiDir);

    const thread = env.agentStore.getOrCreateThread("personal", null);
    env.agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Summarize status" },
      wakeId: null
    });

    const managed = {
      config: agyConfig,
      initResult: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } }
      },
      closed: false
    } as unknown as ManagedAcpProcess;

    const clientManager = stub<AcpClientManager>({
      ensureProcess: async () => managed,
      beginTurn: () => {},
      endTurn: () => {},
      createSession: async () => ({
        sessionId,
        currentModelId: "gemini-4-neon",
        availableModelIds: ["gemini-4-neon"],
        configOptions: [],
        systemPromptApplied: true
      }),
      loadSession: async () => null,
      applyModelAndEffort: async (_proc, _meta, modelId) => ({ modelId, thoughtLevel: null }),
      needsSessionResetForModelOrEffort: async () => false,
      releaseSession: () => {},
      cancel: async () => {},
      terminateProcess: () => {},
      terminateThread: () => {},
      subscribeSession: () => () => {},
      subscribePermissionRejection: () => () => {},
      prompt: async () => {
        // agy writes step_type=17 to its SQLite DB and returns end_turn with empty text.
        createStepsDb(dbPath, [
          {
            idx: 1,
            stepType: ERROR_MESSAGE,
            payload:
              "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 26m26s."
          }
        ]);
        return { stopReason: "end_turn" as const };
      }
    });

    const agyTarget: ResolvedProviderConfig = {
      provider: "acp",
      providerType: "acp",
      providerName: "agy",
      model: "gemini-4-neon",
      modelRef: "agy/gemini-4-neon",
      baseURL: "",
      apiKey: "",
      organizationId: "",
      reasoningEffort: "provider-default",
      supportsReasoning: true,
      serviceTier: "",
      acp: agyConfig
    };

    const runner = new AcpTurnRunner({
      agentStore: env.agentStore,
      sessionStore: new AcpSessionStore(env.store.db),
      clientManager,
      mcpServer,
      sse: { emit: () => {} },
      buildSystemPrompt: () => "System prompt",
      buildToolScope: MANAGER_SCOPE,
      toolDefinitionsForThread: () => [],
      toolDispatcherForThread: () => new ToolDispatcher(new ToolRegistry()),
      createCallRecorder: (target) =>
        new AgentLlmCallRecorder({
          store: env!.store,
          provider: "acp",
          providerId: target.providerName,
          providerName: target.providerName,
          model: target.model,
          baseURL: "",
          apiMode: "acp"
        })
    });

    const fallbackLlm = createMockLLM([{ text: "Fallback answered cleanly." }], { mode: "stream" });
    const fallbackRecorder = new AgentLlmCallRecorder({
      store: env.store,
      provider: "openai",
      providerId: "backup",
      providerName: "backup",
      model: "backup-model",
      baseURL: "https://example.invalid/v1",
      apiMode: "streamText"
    });
    const pauses = new ModelPauses();
    const judgeMessages: string[] = [];
    const { wakeAndWait } = createTestWakeScheduler({
      agentStore: env.agentStore,
      buildToolScope: MANAGER_SCOPE,
      llmModel: fallbackLlm,
      acpRunner: runner,
      modelPauses: pauses,
      judgeAcpFallback: async (input) => {
        judgeMessages.push(input.errorMessage);
        return {
          category: "quota_or_long",
          action: "fallback",
          resetAfterSeconds: 26 * 60 + 26,
          shortReason: "individual quota reached"
        };
      },
      turnCandidatesForThread: () => [
        { kind: "acp", target: agyTarget },
        {
          kind: "native",
          candidate: {
            model: fallbackLlm,
            provider: "backup",
            modelId: "backup-model",
            modelRef: "backup/backup-model",
            reasoningEffort: "provider-default",
            recorder: fallbackRecorder
          }
        }
      ]
    });

    const wakeId = await wakeAndWait(thread.id, "user", null);
    expect(env.agentStore.getWakeById(wakeId)?.status).toBe("finished");
    expect(judgeMessages).toHaveLength(1);
    expect(judgeMessages[0]).toContain("RESOURCE_EXHAUSTED (code 429)");
    expect(judgeMessages[0]).toContain("Resets in 26m26s");

    const pauseSnap = pauses.snapshot().find((entry) => entry.ref === "agy/gemini-4-neon");
    expect(pauseSnap?.status).toBe("paused");
    expect(pauseSnap?.kind).toBe("quota");

    const replies = env.agentStore
      .getActiveMessages(thread.id)
      .filter((m) => m.role === "assistant" && m.content.type === "assistant")
      .map((m) => (m.content.type === "assistant" ? m.content.text ?? "" : ""));
    expect(replies).toContain("Fallback answered cleanly.");
  });

  test("classifies NON_RETRYABLE_QUOTA_EXHAUSTED error steps and third-party quota inline banners as 429 quota", () => {
    const nonRetryable = classifyAgyErrorStep(
      '{"error":{"details":[{"reason":"NON_RETRYABLE_QUOTA_EXHAUSTED","metadata":{"quotaResetDelay":"1800s"}}]}}',
      "end_turn",
      Date.parse("2026-12-21T00:00:00.000Z")
    );
    expect(nonRetryable?.status).toBe(429);
    expect(nonRetryable?.code).toBe("QUOTA_EXHAUSTED");
    expect(nonRetryable?.resetAt).toBe("2026-12-21T00:30:00.000Z");
    expect(isQuotaLlmError(nonRetryable)).toBe(true);

    const thirdParty = detectAcpInlineErrorBanner(
      "\n⚠ Third-party quota reached for this model.",
      "agy"
    );
    expect(thirdParty?.status).toBe(429);
    expect(isQuotaLlmError(thirdParty)).toBe(true);
  });

  test("adopts per-family default thought_level when model switch updates it and sends session/close on releaseSession", async () => {
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const manager = new AcpClientManager();
    const meta: AcpSessionMeta = {
      sessionId: "sess-agy-161",
      currentModelId: "gemini-4-neon",
      availableModelIds: ["gemini-4-neon", "gemini-4-carbon"],
      configOptions: [
        {
          id: "model",
          category: "model",
          currentValue: "gemini-4-neon",
          defaultValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini Neon" },
            { value: "gemini-4-carbon", name: "Gemini Carbon" }
          ]
        },
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          defaultValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" }
          ]
        }
      ]
    };

    const managed = stub<ManagedAcpProcess>({
      config: { preset: "agy", command: "agy", args: ["acp"] },
      closed: false,
      sessionMetas: new Map([[meta.sessionId, meta]]),
      sessionCwds: new Map(),
      availableCommandsBySession: new Map(),
      droidUsageBaselines: new Map(),
      initResult: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} }
        }
      },
      connection: stub<NonNullable<ManagedAcpProcess["connection"]>>({
        agent: stub<NonNullable<ManagedAcpProcess["connection"]>["agent"]>({
          request: async (method: string, params: Record<string, unknown>) => {
            requests.push({ method, params });
            if (method === "session/set_config_option" && params.configId === "model") {
              return {
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    currentValue: params.value,
                    options: [
                      { value: "gemini-4-neon", name: "Gemini Neon" },
                      { value: "gemini-4-carbon", name: "Gemini Carbon" }
                    ]
                  },
                  {
                    id: "thought_level",
                    category: "thought_level",
                    currentValue: "medium",
                    options: [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" }
                    ]
                  }
                ]
              };
            }
            return {};
          }
        })
      })
    });

    // Switching from gemini-4-neon (default high) to gemini-4-carbon (default medium) with
    // provider-default must adopt "medium" instead of overriding it back to "high", AND
    // persist the refreshed default across session reload.
    const db = new Database(":memory:");
    openDbs.push(db);
    db.exec(
      "CREATE TABLE agent_acp_sessions (thread_id TEXT PRIMARY KEY, backend_key TEXT, acp_session_id TEXT, last_synced_seq INTEGER, synced_digest TEXT, model_id TEXT, thought_level TEXT, default_thought_level TEXT, supports_load_session INTEGER, last_context_tokens INTEGER, created_at TEXT, updated_at TEXT)"
    );
    const sessionStore = new AcpSessionStore(db);
    sessionStore.upsert({
      threadId: "thr-agy-161",
      backendKey: "agy:test",
      acpSessionId: meta.sessionId,
      lastSyncedSeq: 1,
      modelId: "gemini-4-neon",
      thoughtLevel: "high",
      defaultThoughtLevel: "high",
      supportsLoadSession: true
    });

    const applied = await manager.applyModelAndEffort(managed, meta, "gemini-4-carbon", "provider-default");
    expect(applied).toEqual({ modelId: "gemini-4-carbon", thoughtLevel: "medium" });
    const refreshedDefault = meta.configOptions.find((o) => o.id === "thought_level")?.defaultValue ?? null;
    expect(refreshedDefault).toBe("medium");
    expect(requests.map((r) => `${r.method}:${String(r.params.configId ?? "")}`)).toEqual([
      "session/set_config_option:model"
    ]);

    sessionStore.updateModel("thr-agy-161", applied.modelId, applied.thoughtLevel, refreshedDefault);
    expect(sessionStore.get("thr-agy-161")?.defaultThoughtLevel).toBe("medium");

    // Simulate reload after idle eviction/restart: loadSession receives persisted "medium" default
    // and provider-default keeps "medium" without sending a thought_level override.
    let activeModel = "gemini-4-carbon";
    let activeEffort = "medium";
    const reloadReqCountBefore = requests.length;
    const reloadManaged = stub<ManagedAcpProcess>({
      ...managed,
      sessionMetas: new Map(),
      connection: stub<NonNullable<ManagedAcpProcess["connection"]>>({
        agent: stub<NonNullable<ManagedAcpProcess["connection"]>["agent"]>({
          request: async (method: string, params: Record<string, unknown>) => {
            requests.push({ method, params });
            if (method === "session/load") {
              return {
                configOptions: [
                  {
                    id: "model",
                    category: "model",
                    currentValue: activeModel,
                    options: [
                      { value: "gemini-4-neon", name: "Gemini Neon" },
                      { value: "gemini-4-carbon", name: "Gemini Carbon" }
                    ]
                  },
                  {
                    id: "thought_level",
                    category: "thought_level",
                    currentValue: activeEffort,
                    options: [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" }
                    ]
                  }
                ]
              };
            }
            if (method === "session/set_config_option" && params.configId === "thought_level") {
              activeEffort = String(params.value);
            }
            if (method === "session/set_config_option" && params.configId === "model") {
              activeModel = String(params.value);
            }
            return {};
          }
        })
      })
    });
    const reloaded = await manager.loadSession(reloadManaged, {
      sessionId: meta.sessionId,
      cwd: makeTempDir("agy-reload-"),
      mcpServers: [],
      defaultThoughtLevel: sessionStore.get("thr-agy-161")?.defaultThoughtLevel ?? null
    });
    expect(reloaded).not.toBeNull();
    const reapplied = await manager.applyModelAndEffort(reloadManaged, reloaded!, "gemini-4-carbon", "provider-default");
    expect(reapplied).toEqual({ modelId: "gemini-4-carbon", thoughtLevel: "medium" });
    expect(requests.slice(reloadReqCountBefore).map((r) => r.method)).toEqual(["session/load"]);

    // Sticky servers that keep an explicit override unchanged across a model switch still
    // retain the prior defaultValue for provider-default restoration.
    const stickyMeta: AcpSessionMeta = {
      sessionId: "sess-sticky",
      currentModelId: "m1",
      availableModelIds: ["m1", "m2"],
      configOptions: [
        {
          id: "thought_level",
          category: "thought_level",
          currentValue: "high",
          defaultValue: "medium",
          options: [{ value: "medium" }, { value: "high" }]
        }
      ]
    };
    mergeConfigOptionsFromResponse(
      stickyMeta,
      {
        configOptions: [
          {
            id: "thought_level",
            category: "thought_level",
            currentValue: "high",
            options: [{ value: "medium" }, { value: "high" }]
          }
        ]
      },
      { resetThoughtDefault: true }
    );
    expect(stickyMeta.configOptions[0]?.defaultValue).toBe("medium");

    // Releasing an open session on an agent advertising sessionCapabilities.close sends session/close.
    manager.releaseSession(managed, meta.sessionId);
    await Promise.resolve();
    expect(requests.at(-1)).toEqual({
      method: "session/close",
      params: { sessionId: "sess-agy-161" }
    });

    // Already-closed processes do not send session/close.
    const countBefore = requests.length;
    managed.closed = true;
    manager.releaseSession(managed, "sess-after-close");
    await Promise.resolve();
    expect(requests.length).toBe(countBefore);
  });
});
