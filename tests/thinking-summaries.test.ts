import { expect, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { createTestWakeScheduler, MANAGER_SCOPE } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import type { WakeLlmCandidate } from "../src/server/modules/agent/wake-llm-attempts.js";
import { createAiSdkLanguageModel } from "../src/server/modules/llm/ai-sdk-model-factory.js";
import { sseFrame } from "./helpers/sse.js";
import { allMessages } from "./helpers/thread-messages.js";
import { testStore } from "./helpers/test-store.js";

// Thinking summaries: OpenAI-style calls ask for the reasoning
// summary; each step keeps it, unshown; the page hears only the heading the
// summary has reached, for its working line.

function fresh() {
  const store = testStore(tempDir("md-thinking-"));
  onCleanup(() => store.db.close());
  return { agentStore: new AgentStore(store.db) };
}
/** What the wake loop reads of a candidate's model. */
type CandidateMeta = NonNullable<WakeLlmCandidate["meta"]>;

function run(provider: string, turns: Parameters<typeof createMockLLM>[0], modelProvider = "openai.responses", meta: CandidateMeta = {}) {
  const { agentStore } = fresh();
  const thread = agentStore.createManagerThread("project-1 3.22 release");
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Draft the notes" } });
  const llm = createMockLLM(turns, { provider: modelProvider, modelId: "gpt-5.5" });
  const events: Array<{ name: string; data: any }> = [];
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    llmModel: llm,
    llmForThread: () => ({ model: llm, candidates: [{ model: llm, meta: { provider, model: "gpt-5.5", baseURL: "https://proxy.example/v1", ...meta } }] }),
    sse: { emit: (name, data) => events.push({ name, data }) },
    buildToolScope: MANAGER_SCOPE
  });
  return { agentStore, thread, ask, llm, events, wake: () => wakeAndWait(thread.id, "user", ask.id), wakeOn: (id: string) => wakeAndWait(thread.id, "user", id) };
}

test("a ChatGPT plan's refusal is not sent again without the summary: it names its cause", async () => {
  for (const refusal of [
    Object.assign(new Error("You have reached your plan's usage limit. (subscription_sharing_usage_limit_exceeded)"), { statusCode: 429 }),
    // Failed before any output: the SDK's words without the code, the code in its parsed answer.
    Object.assign(new Error("Rate limit exceeded"), { statusCode: 500, data: { response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } } })
  ]) {
    const r = run("codex", [{ error: refusal }, { text: "ok", finishReason: "stop" }], "openai.responses");
    expect(r.agentStore.getWakeById(await r.wake())?.status).toBe("error");
    expect([refusal.message, r.llm.streamCalls.map((call) => call.providerOptions?.openai?.reasoningSummary)]).toStrictEqual([refusal.message, ["auto"]]);
  }
});

test("the summary is not replayed to the model: the next step gets the reasoning's encrypted state only", async () => {
  const r = run("openai-compatible", [
    { reasoning: ["**Gathering merged changes**\n\nI need what merged since 3.21."], toolCalls: [{ toolCallId: "c1", toolName: "read", args: { path: "CHANGELOG.md" } }], finishReason: "tool-calls" },
    { text: "Here is a draft.", finishReason: "stop" }
  ]);
  await r.wake();
  const first = allMessages(r.agentStore, r.thread.id).find((m) => m.role === "assistant")!;
  expect((first.content as { reasoning?: { text: string } }).reasoning?.text).toContain("I need what merged");
  const kept = JSON.stringify((first.content as { sdkAssistantMessages?: unknown }).sdkAssistantMessages);
  expect(kept).toContain("enc-mock");
  expect(kept).not.toContain("I need what merged");
  expect(JSON.stringify(r.llm.calls[1]!.options.prompt)).not.toContain("I need what merged");
});

// The real OpenAI SDK model, a fake gateway: what goes on the wire.
const sse = (events: object[]) => new Response(events.map((e) => sseFrame({ data: e })).join(""), { headers: { "content-type": "text/event-stream" } });
function reply(id: string, text: string): object[] {
  const message = { type: "message", id: `msg_${id}`, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: { id: `resp_${id}`, created_at: 1, model: "gpt-5.5" } },
    { type: "response.output_item.added", output_index: 0, item: { ...message, content: [] } },
    { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: text },
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response: { id: `resp_${id}`, status: "completed", output: [message], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } }
  ];
}
test("a candidate that was never asked for a summary keeps the normal policy: a hard failure falls back at once", async () => {
  const { agentStore } = fresh();
  const thread = agentStore.createManagerThread("project-1 3.22 release");
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Draft the notes" } });
  const forbidden = Object.assign(new Error("Forbidden"), { statusCode: 403 });
  const primary = createMockLLM([{ error: forbidden }, { text: "primary", finishReason: "stop" }], { provider: "anthropic.messages", modelId: "claude" });
  const fallback = createMockLLM([{ text: "fallback", finishReason: "stop" }], { provider: "google.generative-ai", modelId: "gemini" });
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    llmModel: primary,
    llmForThread: () => ({ model: primary, candidates: [
      { model: primary, meta: { provider: "anthropic", model: "claude", baseURL: "" } },
      { model: fallback, meta: { provider: "google", model: "gemini", baseURL: "" } }
    ] }),
    buildToolScope: MANAGER_SCOPE
  });
  const wakeId = await wakeAndWait(thread.id, "user", ask.id);
  expect(agentStore.getWakeById(wakeId)?.status).toBe("finished");
  expect([primary.streamCalls.length, fallback.streamCalls.length]).toEqual([1, 1]);
});

/** A non-reasoning Responses model on the wire (the SDK drops the summary
 *  option for it), with a fallback model behind it. */
function nonReasoningWithFallback(answer: (n: number) => Response | null) {
  const { agentStore } = fresh();
  const thread = agentStore.createManagerThread("project-1 3.22 release");
  const bodies: any[] = [];
  const primary = createAiSdkLanguageModel({
    provider: "openai-compatible", model: "gpt-4.1", apiKey: "k", baseURL: "https://gateway.example/v1",
    fetch: (async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return answer(bodies.length) ?? sse(reply(String(bodies.length), "primary"));
    }) as unknown as typeof fetch
  })!;
  const fallback = createMockLLM([{ text: "fallback", finishReason: "stop" }, { text: "fallback", finishReason: "stop" }], { provider: "google.generative-ai", modelId: "gemini" });
  const { wakeAndWait } = createTestWakeScheduler({
    agentStore,
    llmModel: primary,
    llmForThread: () => ({ model: primary, candidates: [
      { model: primary, meta: { provider: "openai-compatible", model: "gpt-4.1", baseURL: "https://gateway.example/v1", supportsReasoning: false } },
      { model: fallback, meta: { provider: "google", model: "gemini", baseURL: "" } }
    ] }),
    buildToolScope: MANAGER_SCOPE
  });
  const say = async (text: string) => {
    const m = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text } });
    return agentStore.getWakeById(await wakeAndWait(thread.id, "user", m.id))?.status;
  };
  return { bodies, fallback, say };
}

test("on the wire: a model with reasoning off keeps the normal policy on a hard failure", async () => {
  const forbidden = () => new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403, headers: { "content-type": "application/json" } });
  const g = nonReasoningWithFallback((n) => (n === 1 ? forbidden() : null));
  expect(await g.say("Draft the notes")).toBe("finished");
  expect(g.bodies.map((body) => body.reasoning?.summary ?? null)).toStrictEqual([null]);
  expect(g.fallback.streamCalls).toHaveLength(1);
});
