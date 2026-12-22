import { expect, test } from "bun:test";
import { loadConfig } from "../src/server/config.js";
import { FailoverEventStore } from "../src/server/modules/activity/failover-store.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { modelSwitchOf } from "../src/shared/model-switch.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { onCleanup } from "./helpers/cleanup.js";
import { mockFetch } from "./helpers/fetch.js";
import { stub } from "./helpers/typed.js";

// The server's one pause record, as the runtime holds it.

function paused(ref: string) {
  const record = new ModelPauses();
  for (let i = 0; i < 3; i++) record.end(ref, null, { error: new Error("The operation timed out.") });
  return record;
}

test("saving Settings ends every pause: the runtime's config reload clears the record", () => {
  const env = freshStoresEnv("md-pauses-reload-");
  const record = paused("main/gpt-5.5");
  const runtime = testAgentRuntime(env, { modelPauses: record });
  onCleanup(() => runtime.dispose());
  expect(record.blockedUntil("main/gpt-5.5")).not.toBe(null);
  runtime.reloadConfig(loadConfig(env.dir));
  expect(record.blockedUntil("main/gpt-5.5")).toBe(null);
});

test("the thread's model menu reads the same record", () => {
  const env = freshStoresEnv("md-pauses-menu-");
  const record = new ModelPauses();
  const runtime = testAgentRuntime(env, { modelPauses: record });
  onCleanup(() => runtime.dispose());
  const thread = env.agentStore.createManagerThread("Release");
  const routeModel = runtime.threadModels.state(thread.id)!.default.ref;
  for (let i = 0; i < 3; i++) record.end(routeModel, null, { error: new Error("The operation timed out.") });
  expect(runtime.threadModels.state(thread.id)!.default.pausedUntil).toBe(new Date(record.pausedUntil(routeModel)!).toISOString());
});

test("manual switch from sticky fallback appends a transcript notice and failover return event, while normal manual switches do not", () => {
  const env = freshStoresEnv("md-sticky-manual-return-");
  const cfg = loadConfig(env.dir, {
    read: () => ({
      models: {
        providers: {
          primary: {
            type: "acp",
            name: "Droid",
            acp: { command: "droid", args: ["exec"] },
            models: [{ id: "opus", input: ["text"] }]
          },
          fallback: {
            type: "acp",
            name: "Agy",
            acp: { command: "agy", args: ["acp"] },
            models: [{ id: "gemini", input: ["text"] }]
          },
          api: {
            type: "custom",
            name: "OpenAI",
            baseURL: "http://127.0.0.1:9/v1",
            apiKey: "test-key",
            models: [{ id: "gpt-5", input: ["text"] }]
          }
        },
        default: {
          model: "primary/opus",
          reasoningEffort: "provider-default",
          fallbacks: [
            { model: "fallback/gemini", reasoningEffort: "provider-default" },
            { model: "api/gpt-5", reasoningEffort: "provider-default" }
          ]
        }
      }
    }),
    write: () => {}
  });

  const failoverEvents = new FailoverEventStore(env.store.db);
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const sse = stub<AgentSseEmitter>({
    emit: (event, payload) => { emitted.push({ event, payload }); },
    addSink: () => () => {}
  });
  const runtime = testAgentRuntime(env, { config: cfg, failoverEvents, sse });
  onCleanup(() => runtime.dispose());

  const thread = env.agentStore.getOrCreateThread("personal", null);

  // 1. Normal manual switch (no sticky fallback) emits no model-switch notice.
  const normalSwitch = runtime.threadModels.set(thread.id, "api/gpt-5");
  expect(normalSwitch.ok).toBe(true);
  expect(env.agentStore.getMessagesSince(thread.id, 0).filter((m) => m.source === "model-switch")).toHaveLength(0);
  runtime.threadModels.set(thread.id, null);

  // 2. Sticky fallback -> manual reset to Default appends "Returned to Droid/opus (manual)".
  env.agentStore.setThreadFallbackState(thread.id, {
    stickyModelRef: "fallback/gemini",
    stickyFromRef: "primary/opus",
    activeFallbackRef: "fallback/gemini"
  });
  const resetRes = runtime.threadModels.set(thread.id, null);
  expect(resetRes.ok).toBe(true);

  const switchesAfterReset = env.agentStore.getMessagesSince(thread.id, 0).filter((m) => m.source === "model-switch");
  expect(switchesAfterReset).toHaveLength(1);
  expect(switchesAfterReset[0]!.content).toMatchObject({ type: "text", text: "Returned to Droid/opus (manual)" });
  expect(modelSwitchOf(switchesAfterReset[0]!.content)).toEqual({
    fromRef: "fallback/gemini",
    toRef: "primary/opus",
    fromLabel: "Agy/gemini",
    toLabel: "Droid/opus",
    fromKind: "acp",
    toKind: "acp",
    reason: "manual",
    sticky: false,
    returned: true
  });
  expect(emitted.some((e) => e.event === SSE_EVENTS.agentMessageAppended && (e.payload as { message?: { id?: string } }).message?.id === switchesAfterReset[0]!.id)).toBe(true);

  // 3. Sticky fallback -> explicit switch to a different model appends "Switched from Agy/gemini to OpenAI/gpt-5 (manual)".
  env.agentStore.setThreadFallbackState(thread.id, {
    stickyModelRef: "fallback/gemini",
    stickyFromRef: "primary/opus",
    activeFallbackRef: "fallback/gemini"
  });
  const overrideRes = runtime.threadModels.set(thread.id, "api/gpt-5");
  expect(overrideRes.ok).toBe(true);

  const switchesAfterOverride = env.agentStore.getMessagesSince(thread.id, 0).filter((m) => m.source === "model-switch");
  expect(switchesAfterOverride).toHaveLength(2);
  expect(switchesAfterOverride[1]!.content).toMatchObject({ type: "text", text: "Switched from Agy/gemini to OpenAI/gpt-5 (manual)" });
  expect(modelSwitchOf(switchesAfterOverride[1]!.content)).toEqual({
    fromRef: "fallback/gemini",
    toRef: "api/gpt-5",
    fromLabel: "Agy/gemini",
    toLabel: "OpenAI/gpt-5",
    fromKind: "acp",
    toKind: "native",
    reason: "manual",
    sticky: false
  });

  const listed = failoverEvents.list({ days: 7 });
  expect(listed.events).toHaveLength(2);
  expect(listed.events.map((e) => [e.kind, e.reason, e.modelRef])).toEqual([
    ["return", "manual model switch", "api/gpt-5"],
    ["return", "manual reset to Default", "primary/opus"]
  ]);
});

test("compaction unlocking sticky fallback appends Returned notice right after the summary message and records a failover return event", async () => {
  mockFetch(() => {
    const createdAt = Math.floor(Date.now() / 1000);
    const item = {
      type: "message",
      id: "msg_compact",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "Compacted summary of prior conversation." }]
    };
    const events = [
      { type: "response.created", response: { id: "resp_compact", created_at: createdAt, model: "gpt-5" } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_compact", output_index: 0, content_index: 0, delta: "Compacted summary of prior conversation." },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_compact",
          status: "completed",
          incomplete_details: null,
          output: [item],
          usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 }
        }
      }
    ];
    const body = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  });

  const env = freshStoresEnv("md-sticky-compaction-return-");
  const cfg = loadConfig(env.dir, {
    read: () => ({
      models: {
        providers: {
          api: {
            type: "custom",
            name: "OpenAI",
            baseURL: "https://example.invalid/v1",
            apiKey: "test-key",
            models: [{ id: "gpt-5", input: ["text"] }]
          },
          fallback: {
            type: "acp",
            name: "Agy",
            acp: { command: "agy", args: ["acp"] },
            models: [{ id: "gemini", input: ["text"] }]
          }
        },
        default: {
          model: "api/gpt-5",
          reasoningEffort: "provider-default",
          fallbacks: [{ model: "fallback/gemini", reasoningEffort: "provider-default" }]
        }
      }
    }),
    write: () => {}
  });

  const failoverEvents = new FailoverEventStore(env.store.db);
  const appendedIds: Array<{ id: string; source: string }> = [];
  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const sse = stub<AgentSseEmitter>({
    emit: (event, payload) => {
      if (event === SSE_EVENTS.agentMessageAppended) {
        const msg = (payload as { message: { id: string; source: string } }).message;
        appendedIds.push({ id: msg.id, source: msg.source });
      } else if (event === SSE_EVENTS.agentCompressionFinished) {
        resolveDone();
      } else if (event === SSE_EVENTS.agentCompressionFailed) {
        rejectDone(new Error(String((payload as { errorMessage?: string }).errorMessage ?? "compression failed")));
      }
    },
    addSink: () => () => {}
  });
  const runtime = testAgentRuntime(env, { config: cfg, failoverEvents, sse });
  onCleanup(() => runtime.dispose());

  const thread = env.agentStore.getOrCreateThread("personal", null);
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "First question" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "First answer" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Second question" } });
  env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "Second answer" } });

  env.agentStore.setThreadFallbackState(thread.id, {
    stickyModelRef: "fallback/gemini",
    stickyFromRef: "api/gpt-5",
    activeFallbackRef: "fallback/gemini"
  });

  const outcome = runtime.compaction.start(thread.id);
  expect(outcome).toBe("started");
  await done;
  expect(env.agentStore.getThreadFallbackState(thread.id)).toBeNull();

  const timeline = env.agentStore.getMessagesSince(thread.id, 0);
  const summaryIdx = timeline.findIndex((m) => m.source === "compression");
  const returnIdx = timeline.findIndex((m) => m.source === "model-switch");
  expect(summaryIdx).toBeGreaterThanOrEqual(0);
  expect(returnIdx).toBeGreaterThan(summaryIdx);

  const returnMsg = timeline[returnIdx]!;
  expect(returnMsg.content).toMatchObject({ type: "text", text: "Returned to OpenAI/gpt-5 (after compaction)" });
  expect(modelSwitchOf(returnMsg.content)).toEqual({
    fromRef: "fallback/gemini",
    toRef: "api/gpt-5",
    fromLabel: "Agy/gemini",
    toLabel: "OpenAI/gpt-5",
    fromKind: "acp",
    toKind: "native",
    reason: "after compaction",
    sticky: false,
    returned: true
  });

  // Live SSE stream delivers the compaction summary strictly before the Returned notice.
  expect(appendedIds.map((item) => item.source)).toEqual(["compression", "model-switch"]);

  const listed = failoverEvents.list({ days: 7 });
  expect(listed.events).toHaveLength(1);
  expect(listed.events[0]).toMatchObject({
    kind: "return",
    group: "switch",
    fromRef: "fallback/gemini",
    fromLabel: "Agy/gemini",
    modelRef: "api/gpt-5",
    modelLabel: "OpenAI/gpt-5",
    reason: "after compaction",
    detail: "sticky unlocked",
    sticky: false,
    scopeLabel: "Personal agent",
    link: { to: "agent" }
  });
});
