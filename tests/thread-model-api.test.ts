import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Hono } from "hono";
import { loadConfig } from "../src/server/config/load-config.js";
import type { Config } from "../src/server/config/types.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { mountAgentsRoutes } from "../src/server/modules/agent/agents-api.js";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import type { ScopeRuntime } from "../src/server/runtime/scope.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

// A thread's model as its composer shows and sets it: Default (its route's),
// or a chat model Settings lists, stored on the thread.

function configWith(): Config {
  const dir = tempDir("md-thread-model-api-config-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "main/gpt-5.5", modelFallbacks: [] },
      providers: {
        main: { type: "openai", apiKey: "main-key", models: [{ id: "gpt-5.5", input: ["text"] }, { id: "gpt-5.5-mini", input: ["text"] }] },
        backup: {
          type: "custom", apiKey: "backup-key", baseURL: "https://backup.example/v1",
          models: [{ id: "vision-1", input: ["text", "image"] }, { id: "judge-1", input: ["text"], kind: "decision" }]
        }
      }
    },
    agent: {
      managerModel: { model: "main/gpt-5.5", reasoningEffort: "high" },
      managerModelFallbacks: [{ model: "backup/vision-1", reasoningEffort: "low" }],
    }
  }));
  return loadConfig(dir);
}

function setup() {
  const env: StoresEnv = freshStoresEnv("md-thread-model-api-");
  const config = configWith();
  const providers = createAgentRuntimeProviders(config);
  const recorders = createAgentRuntimeLlmRecorders({ config, store: env.store });
  const router = createAgentModelRouter({
    config: () => config,
    providers: () => providers,
    recorders: () => recorders,
    store: env.store,
    stickyFallbackOf: (id) => env.agentStore.getThreadFallbackState(id)?.stickyModelRef ?? null,
    ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks: new BackgroundTaskStore(env.store.db) })
  });
  const events: Array<{ event: string; data: unknown }> = [];
  const models = createThreadModels({ config: () => config, agentStore: env.agentStore, router, sse: { emit: (event, data) => events.push({ event, data }) } });
  return { env, router, models, events };
}

const ref = (providerId: string, model: string, providerName = providerId) => ({
  ref: `${providerId}/${model}`,
  providerId,
  providerName,
  model
});
test("a model Settings does not list for chat, a subagent's thread and a thread that is gone are refused, and nothing is stored", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  expect(s.models.set(thread.id, "backup/judge-1")).toEqual({ ok: false, status: 400, error: "Not a chat model in Settings: backup/judge-1" });
  expect(s.models.set(thread.id, "elsewhere/model-x")).toEqual({ ok: false, status: 400, error: "Not a chat model in Settings: elsewhere/model-x" });
  const child = s.env.agentStore.createSubagentThread("task_1");
  expect(s.models.set(child.id, "main/gpt-5.5-mini")).toEqual({ ok: false, status: 400, error: "A subagent runs on the model of the agent that started it." });
  expect(s.models.set("thr_gone", null)).toEqual({ ok: false, status: 404, error: "thread not found" });
  expect([s.env.agentStore.threadModelOverride(thread.id), s.env.agentStore.threadModelOverride(child.id)]).toEqual([null, null]);
  expect(s.events).toStrictEqual([]);
});

test("the thread's model route: read it, set it, Default it; a body that is not a model is refused; none without the service", async () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  const mount = (withModels: boolean) => {
    const hono = new Hono();
    mountAgentsRoutes(hono, {
      agentStore: s.env.agentStore,
      wakeScheduler: { wake: () => "wake-1" },
      userMessageQueue: new AgentUserMessageQueue({ agentStore: s.env.agentStore, wakeScheduler: { wake: () => "wake-1" } }),
      scopes: { worker: stub<ScopeRuntime>({ verifyScopeId: () => null }) },
      ...(withModels ? { threadModels: s.models } : {})
    });
    return hono;
  };
  const hono = mount(true);
  const url = `/api/agents/threads/${thread.id}/model`;
  const put = (body: string) => hono.request(url, { method: "PUT", headers: { "content-type": "application/json" }, body });
  const read = async (res: Response) => ({ status: res.status, body: await res.json() as Record<string, unknown> });
  expect(await read(await hono.request(url))).toEqual({ status: 200, body: { model: s.models.state(thread.id) } });
  expect(await read(await put(JSON.stringify({ model: "main/gpt-5.5-mini" })))).toEqual({ status: 200, body: { model: expect.objectContaining({ override: ref("main", "gpt-5.5-mini") }) } });
  expect(await read(await put(JSON.stringify({ model: null })))).toEqual({ status: 200, body: { model: expect.objectContaining({ override: null }) } });
  expect((await put(JSON.stringify({ model: 7 }))).status).toBe(400);
  expect((await put(JSON.stringify({}))).status).toBe(400);
  expect((await put("{not json")).status).toBe(400);
  expect((await put(JSON.stringify({ model: "backup/judge-1" }))).status).toBe(400);
  expect((await hono.request(`/api/agents/threads/thr_gone/model`)).status).toBe(404);
  expect((await mount(false).request(url)).status).toBe(404);
});

test("pausedFallback resolves the next unpaused route step for Default/sticky threads, and omits it for manual overrides or when all steps are paused", () => {
  const env: StoresEnv = freshStoresEnv("md-thread-model-paused-");
  const config = configWith();
  const providers = createAgentRuntimeProviders(config);
  const recorders = createAgentRuntimeLlmRecorders({ config, store: env.store });
  const pauses = new ModelPauses();
  const router = createAgentModelRouter({
    config: () => config,
    providers: () => providers,
    recorders: () => recorders,
    store: env.store,
    stickyFallbackOf: (id) => env.agentStore.getThreadFallbackState(id)?.stickyModelRef ?? null,
    ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks: new BackgroundTaskStore(env.store.db) })
  });
  const models = createThreadModels({
    config: () => config,
    agentStore: env.agentStore,
    router,
    pausedUntil: (r) => pauses.pausedUntil(r),
    isBlocked: (r) => pauses.blockedUntil(r) !== null
  });
  const thread = env.agentStore.createManagerThread("Release");

  // Healthy primary: no pausedFallback.
  expect(models.state(thread.id)!.pausedFallback).toBeUndefined();

  // Quota-guarded primary skips to the unpaused fallback #2.
  pauses.setQuotaGuard("main/gpt-5.5", { until: Date.now() + 60_000, reason: "Weekly 13% < 15%" });
  const withFallback = models.state(thread.id)!;
  expect(withFallback.default.pausedUntil).toBeDefined();
  expect(withFallback.pausedFallback).toEqual(ref("backup", "vision-1"));

  // Manual override runs strictly on itself — never reports a pausedFallback.
  models.set(thread.id, "main/gpt-5.5");
  expect(models.state(thread.id)!.pausedFallback).toBeUndefined();

  // Returning to Default restores pausedFallback; pausing #2 too leaves no unpaused fallback.
  models.set(thread.id, null);
  expect(models.state(thread.id)!.pausedFallback).toEqual(ref("backup", "vision-1"));
  pauses.setQuotaGuard("backup/vision-1", { until: Date.now() + 60_000, reason: "Weekly 5% < 15%" });
  expect(models.state(thread.id)!.pausedFallback).toBeUndefined();

  // Sticky fallback (#2) paused while primary (#1) recovered falls back to #1.
  pauses.clearQuotaGuard("main/gpt-5.5");
  env.agentStore.setThreadFallbackState(thread.id, {
    stickyModelRef: "backup/vision-1",
    stickyFromRef: "main/gpt-5.5",
    activeFallbackRef: "backup/vision-1"
  });
  const stickyPaused = models.state(thread.id)!;
  expect(stickyPaused.stickyFallback?.ref).toBe("backup/vision-1");
  expect(stickyPaused.pausedFallback).toEqual(ref("main", "gpt-5.5"));
});

test("pausedFallback applies image eligibility before selecting a fallback and ModelPauses reports check start/abort", () => {
  const dir = tempDir("md-thread-model-image-config-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "backup/vision-1", modelFallbacks: [] },
      providers: {
        main: { type: "openai", apiKey: "main-key", models: [{ id: "text-only", input: ["text"] }] },
        backup: {
          type: "custom", apiKey: "backup-key", baseURL: "https://backup.example/v1",
          models: [{ id: "vision-1", input: ["text", "image"] }, { id: "vision-2", input: ["text", "image"] }]
        }
      }
    },
    agent: {
      managerModel: { model: "backup/vision-1", reasoningEffort: "high" },
      managerModelFallbacks: [
        { model: "main/text-only", reasoningEffort: "low" },
        { model: "backup/vision-2", reasoningEffort: "low" }
      ]
    }
  }));
  const config = loadConfig(dir);
  const env: StoresEnv = freshStoresEnv("md-thread-model-image-");
  const providers = createAgentRuntimeProviders(config);
  const recorders = createAgentRuntimeLlmRecorders({ config, store: env.store });
  let now = 1_000_000;
  const pauses = new ModelPauses({ now: () => now });
  const lifecycleEvents: string[] = [];
  const availabilityChanges: string[] = [];
  pauses.onEvent((e) => lifecycleEvents.push(e.type));
  pauses.onAvailabilityChanged((r) => availabilityChanges.push(r));

  const router = createAgentModelRouter({
    config: () => config,
    providers: () => providers,
    recorders: () => recorders,
    store: env.store,
    stickyFallbackOf: (id) => env.agentStore.getThreadFallbackState(id)?.stickyModelRef ?? null,
    ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks: new BackgroundTaskStore(env.store.db) })
  });
  const models = createThreadModels({
    config: () => config,
    agentStore: env.agentStore,
    router,
    pausedUntil: (r) => pauses.pausedUntil(r),
    isBlocked: (r) => pauses.blockedUntil(r) !== null
  });
  const thread = env.agentStore.createManagerThread("Vision thread");
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: {
      type: "text",
      text: "Check this screenshot",
      attachments: [{ type: "image", id: "img_1", name: "shot.png", mediaType: "image/png", data: "AA==", sizeBytes: 1 }]
    }
  });

  // Paused vision primary skips text-only #2 and previews vision #3.
  pauses.pause("backup/vision-1", { durationMs: 60_000 });
  expect(models.state(thread.id)!.pausedFallback).toEqual(ref("backup", "vision-2"));

  // If vision #3 is also paused, text-only #2 is NOT previewed because it cannot run images.
  pauses.pause("backup/vision-2", { durationMs: 60_000 });
  expect(models.state(thread.id)!.pausedFallback).toBeUndefined();

  // Trial check start, abort, and inconclusive error all notify availability listeners
  // without polluting failover events.
  now += 60_001;
  const eventsBefore = lifecycleEvents.length;
  availabilityChanges.length = 0;
  const ticket = pauses.begin("backup/vision-1");
  expect(ticket).not.toBeNull();
  expect(models.state(thread.id)!.pausedFallback).toEqual(ref("backup", "vision-2"));
  pauses.end("backup/vision-1", ticket, "aborted");
  expect(models.state(thread.id)!.pausedFallback).toBeUndefined();
  const ticket2 = pauses.begin("backup/vision-1");
  expect(ticket2).not.toBeNull();
  pauses.end("backup/vision-1", ticket2, { error: new Error("unclassified local glitch") });
  expect(models.state(thread.id)!.pausedFallback).toBeUndefined();
  expect(lifecycleEvents.length).toBe(eventsBefore);
  expect(availabilityChanges).toEqual(["backup/vision-1", "backup/vision-1", "backup/vision-1", "backup/vision-1"]);

  // When a paused text-only sticky model is dropped by image filtering, the remaining
  // eligible vision fallback is still previewed even though `eligible` has length 1.
  pauses.clearModel("backup/vision-1");
  pauses.clearModel("backup/vision-2");
  pauses.pause("main/text-only", { durationMs: 60_000 });
  env.agentStore.setThreadFallbackState(thread.id, {
    stickyModelRef: "main/text-only",
    stickyFromRef: "backup/vision-1",
    activeFallbackRef: "main/text-only"
  });
  expect(models.state(thread.id)!.pausedFallback).toEqual(ref("backup", "vision-1"));
});

test("pausedFallback honors acpTurnBoundaryForThread when an ACP fallback lacks image support", () => {
  const dir = tempDir("md-thread-model-acp-boundary-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "acp-vision/gemini-4-neon", modelFallbacks: [] },
      providers: {
        "acp-vision": { type: "acp", acp: { preset: "agy", command: "agy", args: ["acp"] }, models: [{ id: "gemini-4-neon", input: ["text", "image"] }] },
        "acp-text": { type: "acp", acp: { preset: "droid", command: "droid", args: ["acp"] }, models: [{ id: "t1", input: ["text"] }] }
      }
    },
    agent: {
      managerModel: { model: "acp-vision/gemini-4-neon", reasoningEffort: "high" },
      managerModelFallbacks: [{ model: "acp-text/t1", reasoningEffort: "low" }]
    }
  }));
  const config = loadConfig(dir);
  const env: StoresEnv = freshStoresEnv("md-thread-model-acp-boundary-store-");
  const providers = createAgentRuntimeProviders(config);
  const recorders = createAgentRuntimeLlmRecorders({ config, store: env.store });
  const pauses = new ModelPauses();
  const router = createAgentModelRouter({
    config: () => config,
    providers: () => providers,
    recorders: () => recorders,
    store: env.store,
    stickyFallbackOf: (id) => env.agentStore.getThreadFallbackState(id)?.stickyModelRef ?? null,
    ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks: new BackgroundTaskStore(env.store.db) })
  });
  const thread = env.agentStore.createManagerThread("ACP boundary thread");
  const imgMsg = env.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: {
      type: "text",
      text: "Pending screenshot",
      attachments: [{ type: "image", id: "img_acp", name: "shot.png", mediaType: "image/png", data: "AA==", sizeBytes: 1 }]
    }
  });
  // Follow with an assistant reply so without `acpTurnBoundary`, the screenshot
  // would look like a completed earlier turn.
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    content: { type: "text", text: "Working on it." }
  });
  pauses.pause("acp-vision/gemini-4-neon", { durationMs: 60_000 });

  const modelsWithBoundary = createThreadModels({
    config: () => config,
    agentStore: env.agentStore,
    router,
    acpTurnBoundaryForThread: () => ({ triggerMessageId: imgMsg.id }),
    pausedUntil: (r) => pauses.pausedUntil(r),
    isBlocked: (r) => pauses.blockedUntil(r) !== null
  });
  // Text-only ACP fallback is excluded by the active ACP turn boundary.
  expect(modelsWithBoundary.state(thread.id)!.pausedFallback).toBeUndefined();
});
