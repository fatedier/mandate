import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { generateText } from "ai";
import { loadConfig } from "../src/server/config.js";
import { configFileProblems } from "../src/server/config/file-check.js";
import { createAgentProvider } from "../src/server/modules/agent/llm-provider.js";
import { callTextModelForProvider } from "../src/server/modules/llm/text-model.js";
import { CallFactsCollector } from "../src/server/modules/pricing/call-facts.js";
import { usageOf } from "../src/server/modules/side-chat/side-chat-model.js";
import { runAgentCompressionLlm } from "../src/server/runtime/agent-compression-llm.js";
import { setCodexServiceTier } from "../src/server/modules/settings/config-patch-helpers.js";
import { buildProviderConfigs } from "../src/server/runtime/agent-provider-config.js";
import { createAgentRuntimeLlmRecorders } from "../src/server/runtime/agent-llm-recorders.js";
import { createAgentModelRouter } from "../src/server/runtime/agent-model-router.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { modelServiceTiers, resolveModelSelection } from "../src/server/config/model-resolution.js";
import type { ServiceTier } from "../src/shared/settings.js";
import { configJson } from "./helpers/config-file.js";
import { mockFetch } from "./helpers/fetch.js";
import { tempDir } from "./helpers/temp.js";

// A route's step may ask for a service tier. It goes out as chosen, whatever
// the model is called, on the connections whose API has the field, and
// nowhere else.

type Step = { model: string; serviceTier?: string };

/** The worker route's models, built from a config file whose default route
 *  is these steps. */
function route(providers: Record<string, Record<string, unknown>>, steps: Step[]) {
  const dir = tempDir("md-tier-");
  const [first, ...rest] = steps;
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: { default: { ...first, modelFallbacks: rest }, providers }
  }));
  return buildProviderConfigs(loadConfig(dir), "worker");
}

/** The body of the request a step's model sends, caught before it leaves. */
async function requestBody(cfg: ReturnType<typeof buildProviderConfigs>[number]): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  mockFetch((call) => {
    body = JSON.parse(String(call.init?.body ?? "{}"));
    return new Response("stop here", { status: 400 });
  });
  await generateText({ model: createAgentProvider(cfg).model, prompt: "hi", maxRetries: 0 }).catch(() => {});
  return body;
}

const GATEWAY = { type: "openai-compatible", baseURL: "http://127.0.0.1:9/gateway/v1", apiKey: "not-a-real-key" };

test("a custom provider's step sends its tier on Responses and on Chat Completions, whatever the model is called", async () => {
  const steps = route(
    { proxy: { ...GATEWAY, models: [{ id: "gpt-5.5" }, { id: "openai/gpt-5.5" }, { id: "some-model" }, { id: "chat-model", protocol: "chat" }] } },
    [
      { model: "proxy/gpt-5.5", serviceTier: "flex" },
      { model: "proxy/openai/gpt-5.5", serviceTier: "flex" },
      { model: "proxy/some-model", serviceTier: "priority" },
      { model: "proxy/chat-model", serviceTier: "flex" }
    ]
  );
  const sent: unknown[] = [];
  for (const step of steps) sent.push([step.model, (await requestBody(step)).service_tier]);
  expect(sent).toEqual([["gpt-5.5", "flex"], ["openai/gpt-5.5", "flex"], ["some-model", "priority"], ["chat-model", "flex"]]);
});

test("an OpenAI provider's step sends its tier, also for a model the SDK would not send it for", async () => {
  const steps = route(
    { direct: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "gpt-5.5" }, { id: "gpt-4o" }] } },
    [{ model: "direct/gpt-5.5", serviceTier: "priority" }, { model: "direct/gpt-4o", serviceTier: "flex" }]
  );
  expect([(await requestBody(steps[0]!)).service_tier, (await requestBody(steps[1]!)).service_tier]).toEqual(["priority", "flex"]);
});

test("a Gemini step sends its tier in the field Gemini's API reads", async () => {
  const [step] = route(
    { g: { type: "google", apiKey: "not-a-real-key", models: [{ id: "gemini-3-flash" }] } },
    [{ model: "g/gemini-3-flash", serviceTier: "flex" }]
  );
  expect((await requestBody(step!)).serviceTier).toBe("flex");
});

test("a step with no tier sends none", async () => {
  const steps = route(
    {
      proxy: { ...GATEWAY, models: [{ id: "gpt-5.5" }, { id: "some-model" }, { id: "chat-model", protocol: "chat" }] },
      direct: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "gpt-5.5" }] },
      g: { type: "google", apiKey: "not-a-real-key", models: [{ id: "gemini-3-flash" }] }
    },
    [{ model: "proxy/gpt-5.5" }, { model: "proxy/some-model" }, { model: "proxy/chat-model" }, { model: "direct/gpt-5.5" }, { model: "g/gemini-3-flash" }]
  );
  for (const step of steps) {
    const body = await requestBody(step);
    expect([step.model, "service_tier" in body, "serviceTier" in body]).toEqual([step.model, false, false]);
  }
});

test("a tier named on a step that has no such field is not sent: Anthropic, a custom provider's Messages model, Kilo, a decision model", async () => {
  const steps = route(
    {
      claude: { type: "anthropic", apiKey: "not-a-real-key", models: [{ id: "claude-sonnet-4-5" }] },
      // A decision model answers on its provider's Decisions API, which has no tier.
      proxy: { ...GATEWAY, models: [{ id: "messages-model", protocol: "messages" }, { id: "decider", kind: "decision" }] },
      kilo: { type: "kilo", apiKey: "not-a-real-key", models: [{ id: "vendor/some-model" }] }
    },
    [
      { model: "claude/claude-sonnet-4-5", serviceTier: "flex" },
      { model: "proxy/messages-model", serviceTier: "flex" },
      { model: "kilo/vendor/some-model", serviceTier: "flex" },
      { model: "proxy/decider", serviceTier: "flex" }
    ]
  );
  expect(steps.map((step) => step.serviceTier)).toEqual([undefined, undefined, undefined, undefined]);
  for (const step of steps) {
    const body = await requestBody(step);
    expect([step.model, typeof body.model, "service_tier" in body]).toEqual([step.model, "string", false]);
  }
});

test("a ChatGPT plan's step runs at its own tier; one without runs at its provider's", () => {
  const steps = route(
    { codex: { type: "codex", serviceTier: "priority" }, plain: { type: "codex" } },
    [
      { model: "codex/gpt-6.2-sol", serviceTier: "ultrafast" },
      { model: "codex/gpt-5.5" },
      { model: "plain/gpt-5.5", serviceTier: "flex" },
      { model: "plain/gpt-6.1-sol" }
    ]
  );
  expect(steps.map((step) => step.serviceTier)).toEqual(["ultrafast", "priority", "flex", undefined]);
});

test("a ChatGPT plan's provider-wide tier saved as Ultrafast is none", () => {
  for (const serviceTier of ["ultrafast", "Ultrafast"]) {
    const target: Record<string, unknown> = { serviceTier: "priority" };
    setCodexServiceTier(target, { serviceTier });
    expect(target).toEqual({});
  }
  const target: Record<string, unknown> = {};
  setCodexServiceTier(target, { serviceTier: "flex" });
  expect(target).toEqual({ serviceTier: "flex" });
});

test("Ultrafast is OpenAI's own: sent on an OpenAI provider's step, not on a custom provider's or Gemini's", async () => {
  const steps = route(
    {
      direct: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "gpt-6.2-sol" }] },
      proxy: { ...GATEWAY, models: [{ id: "gpt-6.2-sol" }] },
      g: { type: "google", apiKey: "not-a-real-key", models: [{ id: "gemini-3-flash" }] }
    },
    [
      { model: "direct/gpt-6.2-sol", serviceTier: "ultrafast" },
      { model: "proxy/gpt-6.2-sol", serviceTier: "ultrafast" },
      { model: "g/gemini-3-flash", serviceTier: "ultrafast" }
    ]
  );
  expect(steps.map((step) => step.serviceTier)).toEqual(["ultrafast", undefined, undefined]);
  const bodies: unknown[] = [];
  for (const step of steps) {
    const body = await requestBody(step);
    bodies.push([body.service_tier, body.serviceTier]);
  }
  expect(bodies).toEqual([["ultrafast", undefined], [undefined, undefined], [undefined, undefined]]);
});
test("a route of its own keeps each step's tier; one that follows the default runs at the default's", () => {
  const dir = tempDir("md-tier-routes-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "direct/gpt-5.5", serviceTier: "flex", modelFallbacks: [{ model: "direct/gpt-5-mini", serviceTier: "priority" }] },
      providers: { direct: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "gpt-5.5" }, { id: "gpt-5-mini" }] } }
    },
    agent: {
      managerModel: { model: "direct/gpt-5.5" },
      managerModelFallbacks: [{ model: "direct/gpt-5-mini", serviceTier: "flex" }]
    }
  }));
  const config = loadConfig(dir);
  const tiers = (role: "worker" | "manager") => buildProviderConfigs(config, role).map((step) => [step.model, step.serviceTier]);
  expect(tiers("worker")).toEqual([["gpt-5.5", "flex"], ["gpt-5-mini", "priority"]]);
  expect(tiers("manager")).toEqual([["gpt-5.5", undefined], ["gpt-5-mini", "flex"]]);
  // As Settings reads them back: a tier only where one is set.
  expect([config.models.default.serviceTier, config.models.default.modelFallbacks, config.agent.managerModel, config.agent.managerModelFallbacks]).toEqual([
    "flex",
    [{ model: "direct/gpt-5-mini", reasoningEffort: "provider-default", serviceTier: "priority" }],
    { model: "direct/gpt-5.5", reasoningEffort: "provider-default" },
    [{ model: "direct/gpt-5-mini", reasoningEffort: "provider-default", serviceTier: "flex" }]
  ]);
});

test("the config file takes priority, flex or ultrafast as a step's tier and names anything else", () => {
  expect(configFileProblems({
    models: { default: { model: "p/m", serviceTier: "flex", fallbacks: [{ model: "p/n", serviceTier: "priority" }, { model: "p/u", serviceTier: "ultrafast" }] } },
    agent: { routes: { worker: { model: "p/m", serviceTier: "" } } }
  })).toEqual([]);
  expect(configFileProblems({
    models: { default: { model: "p/m", serviceTier: "turbo", fallbacks: [{ model: "p/n", serviceTier: 2 }] } },
    agent: { routes: { worker: { model: "p/m", serviceTier: "fast" } } }
  })).toEqual([
    'models.default.serviceTier: must be one of "", priority, flex, ultrafast (it is "turbo")',
    'models.default.fallbacks[0].serviceTier: must be one of "", priority, flex, ultrafast (it is 2)',
    'agent.routes.worker.serviceTier: must be one of "", priority, flex, ultrafast (it is "fast")'
  ]);
});

test("the tiers a model takes, and its tier with none asked, are those its step resolves with", () => {
  const dir = tempDir("md-tier-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "direct/gpt-5.5", modelFallbacks: [] },
      providers: {
        direct: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "gpt-5.5" }] },
        plan: { type: "codex", serviceTier: "flex", models: [{ id: "gpt-5.5" }] },
        bare: { type: "codex", models: [{ id: "gpt-5.5" }] },
        proxy: { ...GATEWAY, models: [{ id: "gpt-5.5" }, { id: "chat-model", protocol: "chat" }, { id: "claude-x", protocol: "messages" }, { id: "judge", input: ["text"], kind: "decision" }] },
        claude: { type: "anthropic", apiKey: "not-a-real-key", models: [{ id: "claude-opus-5" }] },
        g: { type: "google", apiKey: "not-a-real-key", models: [{ id: "gemini-3-flash" }] },
        kilo: { type: "kilo", apiKey: "not-a-real-key", models: [{ id: "openai/gpt-5.5" }] }
      }
    }
  }));
  const config = loadConfig(dir);
  const refs = ["direct/gpt-5.5", "proxy/judge", "direct/unlisted", "plan/gpt-5.5", "bare/gpt-5.5", "proxy/gpt-5.5", "proxy/chat-model", "proxy/claude-x", "claude/claude-opus-5", "g/gemini-3-flash", "kilo/openai/gpt-5.5", "gone/gpt-5.5", "no-slash"];
  const viaSteps = refs.map((ref) => {
    const tierOf = (serviceTier?: ServiceTier) => resolveModelSelection(config, { model: ref, reasoningEffort: "high", serviceTier }).serviceTier;
    return [ref, { serviceTiers: (["priority", "flex", "ultrafast"] as const).filter((tier) => tierOf(tier) === tier), providerServiceTier: tierOf() }];
  });
  expect(refs.map((ref) => [ref, modelServiceTiers(config, ref)])).toEqual(viaSteps);
  // Not all alike: the comparison covers each kind of answer.
  expect(new Set(viaSteps.map(([, tiers]) => JSON.stringify(tiers))).size).toBeGreaterThanOrEqual(4);
});

test("AgentLlmCallRecorder and the model router record requestedServiceTier in call metadata for route steps and per-thread overrides", () => {
  const dir = tempDir("md-tier-log-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "direct/gpt-5.5", serviceTier: "flex", modelFallbacks: [{ model: "direct/gpt-5-mini", serviceTier: "priority" }] },
      providers: {
        direct: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "gpt-5.5" }, { id: "gpt-5-mini" }] },
        codex: { type: "codex", models: [{ id: "gpt-6.2-sol" }] },
        claude: { type: "anthropic", apiKey: "not-a-real-key", models: [{ id: "claude-opus-5" }] }
      }
    }
  }));
  const config = loadConfig(dir);
  const store = new MandateStore(dir);
  const agentStore = new AgentStore(store.db);
  try {
    // Provider metadata carries serviceTier only on providers that send it.
    expect(createAgentProvider({
      provider: "codex", providerType: "codex", providerName: "codex",
      model: "gpt-6.2-sol", serviceTier: "ultrafast", reasoningEffort: "high"
    }).meta.serviceTier).toBe("ultrafast");
    expect(createAgentProvider({
      provider: "anthropic", providerType: "anthropic", providerName: "claude",
      apiKey: "not-a-real-key", model: "claude-opus-5", serviceTier: "priority", reasoningEffort: "high"
    }).meta.serviceTier).toBeUndefined();

    // Direct recorder writes requestedServiceTier on start and preserves it on finish.
    const directRecorder = new AgentLlmCallRecorder({
      store, provider: "codex", providerName: "codex",
      model: "gpt-6.2-sol", baseURL: "https://api.openai.com/v1", apiMode: "streamText",
      requestedServiceTier: "priority"
    });
    const callId = directRecorder.startCall({ purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: "thr_1" });
    expect(store.getLlmCall(callId!)?.metadata).toMatchObject({ requestedServiceTier: "priority" });
    directRecorder.finishCall(callId, {
      status: "succeeded",
      metadata: { phase: "delivering" },
      result: { facts: { serviceTier: "default" } }
    });
    const finished = store.getLlmCall(callId!);
    expect(finished?.serviceTier).toBe("default");
    expect(finished?.metadata).toMatchObject({ phase: "delivering", requestedServiceTier: "priority" });

    // Router records the route's default tier and a thread's own per-thread override tier.
    const providers = createAgentRuntimeProviders(config);
    const recorders = createAgentRuntimeLlmRecorders({ config, store });
    const router = createAgentModelRouter({
      config: () => config,
      store,
      providers: () => providers,
      recorders: () => recorders,
      scopeOf: () => "manager",
      parentOf: () => undefined,
      modelOverrideOf: (threadId) => agentStore.threadModelOverride(threadId),
      modelSettingsOf: (threadId) => agentStore.threadModelSettings(threadId)
    });

    const defaultThread = agentStore.createManagerThread("default tier");
    const defaultCall = router.llmForThread(defaultThread.id).llmCallRecorder.startCall({
      purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: defaultThread.id
    });
    expect(store.getLlmCall(defaultCall!)?.metadata).toMatchObject({ requestedServiceTier: "flex" });

    const overrideThread = agentStore.createManagerThread("override tier");
    agentStore.setThreadModelOverride(overrideThread.id, "codex/gpt-6.2-sol");
    agentStore.setThreadModelSettings(overrideThread.id, { reasoningEffort: "high", serviceTier: "ultrafast" });
    const overrideCall = router.llmForThread(overrideThread.id).llmCallRecorder.startCall({
      purpose: "agent_wake_step", scopeType: "agent_thread", scopeId: overrideThread.id
    });
    expect(store.getLlmCall(overrideCall!)?.metadata).toMatchObject({ requestedServiceTier: "ultrafast" });
  } finally {
    store.db.close();
  }
});

test("callTextModelForProvider captures provider-returned service_tier from raw Chat Completions chunks", async () => {
  const dir = tempDir("md-tier-chat-stream-");
  const store = new MandateStore(dir);
  try {
    mockFetch(() => new Response(
      [
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "chat-model", service_tier: "priority", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: "chat-model", service_tier: "priority", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
        "data: [DONE]\n\n"
      ].join(""),
      { headers: { "content-type": "text/event-stream" } }
    ));
    const provider = createAgentProvider({
      provider: "openai-compatible",
      providerType: "openai-compatible",
      providerName: "proxy",
      apiKey: "not-a-real-key",
      baseURL: "https://proxy.example/v1",
      model: "chat-model",
      openaiModelApi: "chat",
      serviceTier: "flex",
      reasoningEffort: "provider-default"
    });
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: provider.meta.provider,
      providerName: provider.meta.providerName,
      providerType: provider.meta.providerType,
      model: provider.meta.model,
      baseURL: provider.meta.baseURL,
      apiMode: "streamText",
      requestedServiceTier: provider.meta.serviceTier
    });
    const callId = recorder.startCall({ purpose: "manager_request_check", scopeType: "agent_thread", scopeId: "thr_1" });
    const result = await callTextModelForProvider(provider.meta.provider, {
      model: provider.model,
      prompt: "hi"
    });
    recorder.finishCall(callId, { status: "succeeded", result });
    const saved = store.getLlmCall(callId!);
    expect(saved?.serviceTier).toBe("priority");
    expect(saved?.metadata).toMatchObject({ requestedServiceTier: "flex" });
  } finally {
    store.db.close();
  }
});

test("side-chat usageOf, failed Responses frames, and cut-off compactions preserve provider-returned service_tier", async () => {
  // 1. Side-chat usageOf forwards facts without leaking summary text.
  const kept = usageOf({
    text: "private summary",
    finishReason: "stop",
    firstOutputMs: 12,
    facts: { serviceTier: "priority" }
  });
  expect(kept.facts).toEqual({ serviceTier: "priority" });
  expect("text" in kept).toBe(false);

  // 2. CallFactsCollector reads response.service_tier on failed/incomplete Responses frames.
  const failedFacts = new CallFactsCollector();
  failedFacts.noteRaw({ type: "response.failed", response: { service_tier: "priority", error: { message: "bad" } } });
  expect(failedFacts.candidates().serviceTier).toBe("priority");

  // 3. A cut-off compaction carries facts onto the thrown error so Activity records service_tier.
  const dir = tempDir("md-tier-cutoff-");
  const store = new MandateStore(dir);
  try {
    mockFetch(() => new Response(
      [
        `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "chat-model", service_tier: "priority", choices: [{ index: 0, delta: { role: "assistant", content: "half" }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: "c2", object: "chat.completion.chunk", created: 1, model: "chat-model", service_tier: "priority", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`,
        "data: [DONE]\n\n"
      ].join(""),
      { headers: { "content-type": "text/event-stream" } }
    ));
    const provider = createAgentProvider({
      provider: "openai-compatible",
      providerType: "openai-compatible",
      providerName: "proxy",
      apiKey: "not-a-real-key",
      baseURL: "https://proxy.example/v1",
      model: "chat-model",
      openaiModelApi: "chat",
      serviceTier: "flex",
      reasoningEffort: "provider-default"
    });
    const recorder = new AgentLlmCallRecorder({
      store,
      provider: provider.meta.provider,
      providerName: provider.meta.providerName,
      providerType: provider.meta.providerType,
      model: provider.meta.model,
      baseURL: provider.meta.baseURL,
      apiMode: "streamText",
      requestedServiceTier: provider.meta.serviceTier
    });
    const callId = recorder.startCall({ purpose: "agent_compression", scopeType: "agent_thread", scopeId: "thr_1" });
    let thrown: unknown;
    try {
      await runAgentCompressionLlm({
        model: provider.model,
        provider: provider.meta.provider,
        reasoningEffort: "provider-default",
        system: "summarize",
        messages: [{ role: "user", content: "hi" }]
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    recorder.finishCall(callId, { status: "failed", error: thrown });
    const saved = store.getLlmCall(callId!);
    expect(saved?.serviceTier).toBe("priority");
    expect(saved?.metadata).toMatchObject({ requestedServiceTier: "flex" });
  } finally {
    store.db.close();
  }
});
