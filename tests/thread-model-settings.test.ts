import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Hono } from "hono";
import { loadConfig } from "../src/server/config/load-config.js";
import type { Config } from "../src/server/config/types.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { mountAgentsRoutes } from "../src/server/modules/agent/agents-api.js";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";
import type { ScopeRuntime } from "../src/server/runtime/scope.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

// A thread's own reasoning effort and service tier, set in its composer for
// the model it runs first. Unset, each is its route's: the route's step for
// that model, else (effort) the route's first step.

/** `reloaded`: Settings since made main a custom provider (no Ultrafast) and
 *  gave the route's first step Priority. */
function configWith(reloaded = false): Config {
  const dir = tempDir("md-thread-model-settings-config-");
  const main = reloaded
    ? { type: "openai-compatible", apiKey: "main-key", baseURL: "https://main.example/v1" }
    : { type: "openai", apiKey: "main-key" };
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "main/gpt-5.5", modelFallbacks: [] },
      providers: {
        main: { ...main, models: [{ id: "gpt-5.5", input: ["text"] }, { id: "gpt-5.5-mini", input: ["text"] }] },
        backup: {
          type: "openai-compatible", apiKey: "backup-key", baseURL: "https://backup.example/v1",
          models: [{ id: "vision-1", input: ["text", "image"] }, { id: "claude-x", input: ["text"], protocol: "messages" }]
        }
      }
    },
    agent: {
      managerModel: { model: "main/gpt-5.5", reasoningEffort: "high", ...(reloaded ? { serviceTier: "priority" } : {}) },
      managerModelFallbacks: [{ model: "backup/vision-1", reasoningEffort: "low", serviceTier: "priority" }],
    }
  }));
  return loadConfig(dir);
}

function setup() {
  const env = freshStoresEnv("md-thread-model-settings-");
  let config = configWith();
  let providers = createAgentRuntimeProviders(config);
  const recorders = createAgentRuntimeLlmRecorders({ config, store: env.store });
  const reload = (next: Config) => { config = next; providers = createAgentRuntimeProviders(next); };
  const backgroundTasks = new BackgroundTaskStore(env.store.db);
  const router = createAgentModelRouter({
    config: () => config,
    providers: () => providers,
    recorders: () => recorders,
    store: env.store,
    ...threadRouteSources({ agentStore: env.agentStore, backgroundTasks })
  });
  const models = createThreadModels({ config: () => config, agentStore: env.agentStore, router });
  return { env, router, models, get providers() { return providers; }, backgroundTasks, reload };
}

/** Each model the thread runs on, in order, with the effort and tier it asks for. */
const chain = (s: ReturnType<typeof setup>, threadId: string) =>
  s.router.llmForThread(threadId).candidates.map((c) => [`${c.meta.providerName}/${c.meta.model}`, c.meta.reasoningEffort, c.construction?.serviceTier ?? ""]);

test("a thread starts with neither set: its state says what Default runs at and which tiers the model has", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  expect(s.models.state(thread.id)).toMatchObject({
    reasoningEffort: null,
    serviceTier: null,
    routeReasoningEffort: "high",
    routeServiceTier: "",
    serviceTiers: ["priority", "flex", "ultrafast"]
  });
  expect(chain(s, thread.id)).toEqual([["main/gpt-5.5", "high", ""], ["backup/vision-1", "low", "priority"]]);
});

test("an effort and a tier set on a thread run its first model at them; its fallbacks keep the route's; Default puts the route's back", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  expect(s.models.update(thread.id, { reasoningEffort: "max", serviceTier: "ultrafast" })).toMatchObject({ ok: true, state: { reasoningEffort: "max", serviceTier: "ultrafast" } });
  expect(chain(s, thread.id)).toEqual([["main/gpt-5.5", "max", "ultrafast"], ["backup/vision-1", "low", "priority"]]);
  expect(s.router.compressionForThread(thread.id).reasoningEffort).toBe("max");
  // Kept with the thread, not in memory.
  expect(new AgentStore(s.env.store.db).threadModelSettings(thread.id)).toEqual({ reasoningEffort: "max", serviceTier: "ultrafast" });
  expect(s.models.update(thread.id, { reasoningEffort: null, serviceTier: null })).toMatchObject({ ok: true, state: { reasoningEffort: null, serviceTier: null } });
  // The route's own model again, not one built like it.
  expect(s.router.llmForThread(thread.id).candidates[0]!.model).toBe(s.providers.managerProvider.candidates[0]!.model);
});

test("a pick that is a step of the route runs at that step's effort and tier, unless the thread sets its own", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  s.models.update(thread.id, { model: "backup/vision-1" });
  expect(chain(s, thread.id)).toEqual([["backup/vision-1", "low", "priority"], ["main/gpt-5.5", "high", ""]]);
  expect(s.models.state(thread.id)).toMatchObject({ routeReasoningEffort: "low", routeServiceTier: "priority", serviceTiers: ["priority", "flex"] });
  s.models.update(thread.id, { serviceTier: "flex" });
  expect(chain(s, thread.id)[0]).toEqual(["backup/vision-1", "low", "flex"]);
  // One not in the route: the route's first effort, no tier.
  s.models.update(thread.id, { model: "main/gpt-5.5-mini", serviceTier: null });
  expect(chain(s, thread.id)[0]).toEqual(["main/gpt-5.5-mini", "high", ""]);
});

test("a tier the model has not is refused; a model switched to one that lacks the thread's tier drops it and keeps the effort", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  s.models.update(thread.id, { reasoningEffort: "xhigh", serviceTier: "ultrafast" });
  expect(s.models.update(thread.id, { model: "backup/vision-1" })).toMatchObject({ ok: true, state: { reasoningEffort: "xhigh", serviceTier: null } });
  expect(s.models.update(thread.id, { serviceTier: "ultrafast" })).toEqual({ ok: false, status: 400, error: "backup/vision-1 has no service tier ultrafast" });
  // A Messages model has no tier at all.
  expect(s.models.update(thread.id, { model: "backup/claude-x" })).toMatchObject({ ok: true, state: { serviceTiers: [], serviceTier: null } });
  expect(s.models.update(thread.id, { serviceTier: "priority" })).toEqual({ ok: false, status: 400, error: "backup/claude-x has no service tier priority" });
  expect(s.models.update(thread.id, { reasoningEffort: "extreme" })).toEqual({ ok: false, status: 400, error: "Not a reasoning effort: extreme" });
  expect(s.env.agentStore.threadModelSettings(thread.id)).toEqual({ reasoningEffort: "xhigh", serviceTier: null });
});

test("a saved tier its model no longer has is Default, as shown and as run: the route's tier", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  s.models.update(thread.id, { serviceTier: "ultrafast" });
  s.reload(configWith(true));
  expect(s.models.state(thread.id)).toMatchObject({ serviceTier: null, routeServiceTier: "priority", serviceTiers: ["priority", "flex"] });
  expect(chain(s, thread.id)[0]).toEqual(["main/gpt-5.5", "high", "priority"]);
  // The route's own model: nothing of the thread's own is left to run.
  expect(s.router.llmForThread(thread.id).candidates[0]!.model).toBe(s.providers.managerProvider.candidates[0]!.model);
});

test("a subagent on its parent's route runs at the parent's settings", () => {
  const s = setup();
  const parent = s.env.agentStore.createManagerThread("Release");
  const child = s.env.agentStore.createSubagentThread("task_1");
  s.backgroundTasks.create({ id: "task_1", parentThreadId: parent.id, childThreadId: child.id, type: "general", title: "probe", task: "probe" });
  s.models.update(parent.id, { reasoningEffort: "minimal" });
  expect(chain(s, child.id)[0]).toEqual(["main/gpt-5.5", "minimal", ""]);
  expect(s.models.update(child.id, { reasoningEffort: "max" })).toEqual({ ok: false, status: 400, error: "A subagent runs on the model of the agent that started it." });
});

test("a thread's settings go with it when it is deleted", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  s.models.update(thread.id, { reasoningEffort: "max", serviceTier: "ultrafast" });
  expect(s.env.agentStore.threadModelSettings(thread.id)).toEqual({ reasoningEffort: "max", serviceTier: "ultrafast" });
  s.env.store.db.prepare("delete from agent_threads where id = ?").run(thread.id);
  expect(s.env.agentStore.threadModelSettings(thread.id)).toEqual({ reasoningEffort: null, serviceTier: null });
  const splitTable = s.env.store.db.prepare("select name from sqlite_master where type = 'table' and name = 'agent_thread_model_settings'").get();
  expect(splitTable).toBeNull();
});

test("the model route takes an effort and a tier as well as a model, together or alone", async () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  const hono = new Hono();
  mountAgentsRoutes(hono, {
    agentStore: s.env.agentStore,
    wakeScheduler: { wake: () => "wake-1" },
    userMessageQueue: new AgentUserMessageQueue({ agentStore: s.env.agentStore, wakeScheduler: { wake: () => "wake-1" } }),
    scopes: { worker: stub<ScopeRuntime>({ verifyScopeId: () => null }) },
    threadModels: s.models
  });
  const put = async (body: unknown) => {
    const res = await hono.request(`/api/agents/threads/${thread.id}/model`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as { model?: Record<string, unknown>; error?: string } };
  };
  expect(await put({ reasoningEffort: "max" })).toMatchObject({ status: 200, body: { model: { reasoningEffort: "max", serviceTier: null, override: null } } });
  expect(await put({ model: "backup/vision-1", serviceTier: "flex" })).toMatchObject({ status: 200, body: { model: { reasoningEffort: "max", serviceTier: "flex" } } });
  expect(await put({ serviceTier: null })).toMatchObject({ status: 200, body: { model: { serviceTier: null } } });
  expect((await put({ reasoningEffort: 3 })).status).toBe(400);
  expect((await put({ serviceTier: "turbo" })).status).toBe(400);
  expect((await put({})).status).toBe(400);
});

test("a pick that is a route's step, at that step's settings, is the route's own model; a model and a tier sent together are checked as one", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  s.models.update(thread.id, { model: "backup/vision-1" });
  expect(s.router.llmForThread(thread.id).candidates[0]!.model).toBe(s.providers.managerProvider.candidates[1]!.model);
  // The route's own settings set on the thread are still the route's model.
  s.models.update(thread.id, { model: null, reasoningEffort: "high" });
  expect(s.router.llmForThread(thread.id).candidates[0]!.model).toBe(s.providers.managerProvider.candidates[0]!.model);
  // From a model with no tiers to one with them, in one change.
  s.models.update(thread.id, { model: "backup/claude-x", reasoningEffort: null });
  expect(s.models.update(thread.id, { model: "main/gpt-5.5", serviceTier: "ultrafast" })).toMatchObject({ ok: true, state: { override: { ref: "main/gpt-5.5" }, serviceTier: "ultrafast" } });
  // And a refused one changes nothing.
  expect(s.models.update(thread.id, { model: "backup/claude-x", serviceTier: "flex" })).toMatchObject({ ok: false, status: 400 });
  expect([s.env.agentStore.threadModelOverride(thread.id), s.env.agentStore.threadModelSettings(thread.id)]).toEqual(["main/gpt-5.5", { reasoningEffort: null, serviceTier: "ultrafast" }]);
});
