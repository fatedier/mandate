import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../src/server/config/load-config.js";
import type { Config } from "../src/server/config/types.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentModelRouter, threadRouteSources } from "../src/server/runtime/agent-model-router.js";
import { createThreadModels } from "../src/server/runtime/thread-models.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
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
    ? { type: "custom", apiKey: "main-key", baseURL: "https://main.example/v1" }
    : { type: "openai", apiKey: "main-key" };
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "main/gpt-5.5", modelFallbacks: [] },
      providers: {
        main: { ...main, models: [{ id: "gpt-5.5", input: ["text"] }, { id: "gpt-5.5-mini", input: ["text"] }] },
        backup: {
          type: "custom", apiKey: "backup-key", baseURL: "https://backup.example/v1",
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
