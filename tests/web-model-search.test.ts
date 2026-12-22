import { expect, test } from "bun:test";
import { loadConfig, type JsonObject } from "../src/server/config.js";
import { resolveModelSelection } from "../src/server/config/model-resolution.js";
import { replaceCindyModelApis } from "../src/server/config/cindy-model-apis.js";
import { replaceKiloModelApis } from "../src/server/config/kilo-model-apis.js";
import { replaceOpenCodeModelApis } from "../src/server/config/opencode-model-apis.js";
import { globalHttpClient } from "../src/server/platform/http/http-client.js";
import { modelSearchKind, MODEL_SEARCH_INSTRUCTIONS, searchApiOf } from "../src/server/modules/web/kinds/model-search.js";
import { webSearchSettings } from "../src/server/modules/web/web-search-settings.js";
import { SEARCH_KINDS } from "../src/server/modules/web/kinds/index.js";
import { SearchFailure, type SearchCallContext } from "../src/server/modules/web/search-kind.js";
import { mockFetch } from "./helpers/fetch.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { sseFrame } from "./helpers/sse.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
const config = loadConfig(undefined, new MemoryJsonStore<JsonObject>({
  models: {
    providers: {
      p: { type: "openai", apiKey: "not-a-real-key", models: [{ id: "m1" }] },
      k: { type: "custom", baseURL: "https://k.test/v1", apiKey: "not-a-real-key", models: [{ id: "x", protocol: "chat" }, { id: "msg", protocol: "messages" }, { id: "resp" }] },
      bare: { type: "custom", apiKey: "not-a-real-key", models: [{ id: "msg", protocol: "messages" }] },
      kilo: { type: "kilo", apiKey: "not-a-real-key", models: [{ id: "kx" }] }
    }
  }
}));

const ctx = (over: Partial<SearchCallContext> = {}): SearchCallContext => ({
  config, http: globalHttpClient, signal: new AbortController().signal, timeoutMs: 10_000, wait: async () => {},
  store: null, record: { scopeType: "agent_thread", scopeId: "thr_1" }, ...over
});

const sse = (events: unknown[]) => new Response(events.map((data) => sseFrame({ data })).join(""), { headers: { "content-type": "text/event-stream" } });
const bodyOf = (init: RequestInit | undefined) => JSON.parse(String(init!.body));

/** An OpenAI Responses stream: web search calls, then a message with its citations. */
function responsesStream(searches: Array<{ id: string; query: string; sources?: string[] }>, message?: { text: string; citations?: Array<{ url: string; title: string }> }) {
  const events: unknown[] = [{ type: "response.created", response: { id: "resp_1", created_at: 1, model: "m1" } }];
  let index = 0;
  for (const search of searches) {
    events.push({ type: "response.output_item.added", output_index: index, item: { type: "web_search_call", id: search.id, status: "in_progress" } });
    events.push({ type: "response.output_item.done", output_index: index, item: { type: "web_search_call", id: search.id, status: "completed",
      action: { type: "search", query: search.query, ...(search.sources ? { sources: search.sources.map((url) => ({ type: "url", url })) } : {}) } } });
    index += 1;
  }
  const output: unknown[] = [];
  if (message) {
    const annotations = (message.citations ?? []).map((c) => ({ type: "url_citation", url: c.url, title: c.title, start_index: 0, end_index: 4 }));
    const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: message.text, annotations }] };
    events.push({ type: "response.output_item.added", output_index: index, item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] } });
    events.push({ type: "response.output_text.delta", item_id: "msg_1", output_index: index, content_index: 0, delta: message.text });
    for (const annotation of annotations) events.push({ type: "response.output_text.annotation.added", item_id: "msg_1", output_index: index, content_index: 0, annotation_index: 0, annotation });
    events.push({ type: "response.output_item.done", output_index: index, item });
    output.push(item);
  }
  events.push({ type: "response.completed", response: { id: "resp_1", status: "completed", output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } });
  return sse(events);
}

/** An Anthropic Messages stream: a server search, its results, then text citing them. */
function messagesStream(results: Array<{ url: string; title: string; pageAge?: string }>, text: string, citations: Array<{ url: string; title: string; citedText?: string; noIndex?: true; noTitle?: true }>) {
  return sse([
    { type: "message_start", message: { id: "msg_1", model: "c1", role: "assistant", content: [], usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"kettles"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1",
      content: results.map((r) => ({ type: "web_search_result", url: r.url, title: r.title, encrypted_content: "enc", page_age: r.pageAge ?? null })) } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
    // A citation without citedText comes as some gateways send it: without
    // cited_text and encrypted_index, which Anthropic always includes; some
    // also leave out the title.
    ...citations.map((c) => ({ type: "content_block_delta", index: 2, delta: { type: "citations_delta", citation: { type: "web_search_result_location", url: c.url, ...(c.noTitle ? {} : { title: c.title }),
      ...(c.citedText === undefined ? {} : { cited_text: c.citedText, ...(c.noIndex ? {} : { encrypted_index: "ei" }) }) } } })),
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" }
  ]);
}

test("model search is first in the list, with its name, fields and instructions", () => {
  expect(SEARCH_KINDS[0]).toBe(modelSearchKind);
  expect([modelSearchKind.id, modelSearchKind.label, modelSearchKind.description]).toEqual(["model", "Model search", "A model's built-in search, through its provider."]);
  expect(modelSearchKind.fields.map((f) => [f.key, f.type, f.label, f.required])).toEqual([
    ["model", "model", "Model", true], ["api", "choice", "API", false], ["effort", "choice", "Reasoning effort", false]
  ]);
  expect(modelSearchKind.fields[0]!.description).toBe("Only models on the Responses or Messages API can search.");
  expect(modelSearchKind.fields[1]).toMatchObject({
    description: "For a custom or Cindy provider's model, which of the two it searches on. How agents call the model does not change.",
    defaultValue: "model",
    options: [{ value: "model", label: "As the model is set" }, { value: "responses", label: "Responses" }, { value: "messages", label: "Messages" }]
  });
  expect(modelSearchKind.fields[2]).toMatchObject({ defaultValue: "low" });
  expect(MODEL_SEARCH_INSTRUCTIONS).toBe("Search the web for what is asked below, once, and reply with a short summary of what you found. Name the pages you used. The agent that asked can search again with other words, so leave further searching to it. If the results hold nothing reliable, say so instead of answering from memory.");
  expect(modelSearchKind.describe({ model: "p/m1", effort: "low" })).toBe("Model search · p/m1");
});

test("a Messages citation that comes without cited_text or encrypted_index still names its page, keeping what cited text it has", async () => {
  mockFetch(() => messagesStream(
    [{ url: "https://a.test/one", title: "One" }, { url: "https://b.test/two", title: "Two" }, { url: "https://c.test/three", title: "Three" }],
    "Kettles boil at 100.",
    [{ url: "https://b.test/two", title: "Two" }, { url: "https://c.test/three", title: "Three", citedText: "at sea level", noIndex: true }]
  ));
  const found = await modelSearchKind.search({ model: "k/msg", effort: "low" }, "kettles", ctx());
  expect(found).toEqual({ answer: "Kettles boil at 100.", results: [
    { title: "Two", url: "https://b.test/two", excerpt: "" },
    { title: "Three", url: "https://c.test/three", excerpt: "at sea level" },
    { title: "One", url: "https://a.test/one", excerpt: "" }
  ] });
});

test("a Messages citation that comes without its title still names its page", async () => {
  mockFetch(() => messagesStream(
    [{ url: "https://a.test/one", title: "One" }, { url: "https://b.test/two", title: "Two" }],
    "Kettles boil at 100.",
    [{ url: "https://b.test/two", title: "Two", citedText: "at sea level", noTitle: true }]
  ));
  const found = await modelSearchKind.search({ model: "k/msg", effort: "low" }, "kettles", ctx());
  expect(found).toEqual({ answer: "Kettles boil at 100.", results: [
    { title: "Two", url: "https://b.test/two", excerpt: "at sea level" },
    { title: "One", url: "https://a.test/one", excerpt: "" }
  ] });
});

// A gateway may serve both APIs: a model its agents call on one can search on
// the other, and only the search changes.
test("a custom provider's model searches on the API the search names, whatever the model is set to", async () => {
  const calls = mockFetch(({ url }) => url.endsWith("/messages") ? messagesStream([{ url: "https://a.test", title: "A" }], "ok", []) : responsesStream([{ id: "ws_1", query: "q" }], { text: "ok" }));
  await modelSearchKind.search({ model: "k/resp", api: "messages", effort: "low" }, "q", ctx());
  expect(calls[0]!.url).toBe("https://k.test/v1/messages");
  expect(bodyOf(calls[0]!.init).tools).toEqual([{ type: "web_search_20250305", name: "web_search", max_uses: 8 }]);
  await modelSearchKind.search({ model: "k/msg", api: "responses", effort: "low" }, "q", ctx());
  expect(calls[1]!.url).toBe("https://k.test/v1/responses");
  expect(bodyOf(calls[1]!.init).tools).toEqual([expect.objectContaining({ type: "web_search" })]);
  // As the model is set: each on its own.
  await modelSearchKind.search({ model: "k/resp", api: "model", effort: "low" }, "q", ctx());
  await modelSearchKind.search({ model: "k/msg", api: "model", effort: "low" }, "q", ctx());
  expect(calls.slice(2).map((call) => call.url)).toStrictEqual(["https://k.test/v1/responses", "https://k.test/v1/messages"]);
  // How agents call the model is as it was.
  expect(searchApiOf(resolveModelSelection(config, { model: "k/resp", reasoningEffort: "low" }))).toBe("responses");
  expect(searchApiOf(resolveModelSelection(config, { model: "k/msg", reasoningEffort: "low" }))).toBe("messages");
});

/** A Responses stream of web search calls with these actions (as a provider
 *  sends them), then a message with no citations. */
function actionsStream(actions: unknown[], text: string) {
  const events: unknown[] = [{ type: "response.created", response: { id: "resp_1", created_at: 1, model: "m1" } }];
  actions.forEach((action, index) => {
    events.push({ type: "response.output_item.added", output_index: index, item: { type: "web_search_call", id: `ws_${index}`, status: "in_progress" } });
    events.push({ type: "response.output_item.done", output_index: index, item: { type: "web_search_call", id: `ws_${index}`, status: "completed", action } });
  });
  const at = actions.length;
  const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  events.push({ type: "response.output_item.added", output_index: at, item: { ...item, status: "in_progress", content: [] } });
  events.push({ type: "response.output_text.delta", item_id: "msg_1", output_index: at, content_index: 0, delta: text });
  events.push({ type: "response.output_item.done", output_index: at, item });
  events.push({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } });
  return sse(events);
}

// A provider may name its pages only in the answer's text: DeepSeek's
// Responses gives no citations and ignores `include` (no sources), and adds
// a code of its own after an address. Mandate reads what it is given.
test("pages named only in the answer's links are the results, without the codes a provider adds after an address", async () => {
  const text = "Python 3.15.0 is the latest ([python.org](https://www.python.org/downloads/)); see https://docs.python.org/3/whatsnew/3.15.html#1#1 and [the blog](https://blog.python.org/#ws_call_id=call_02), [again](https://www.python.org/downloads/#ws_call_id=call_03).";
  mockFetch(() => actionsStream([{ type: "search", queries: ["python", "ws_call_id=call_00"] }], text));
  expect(await modelSearchKind.search({ model: "p/m1", effort: "low" }, "q", ctx())).toEqual({ answer: text, results: [
    { title: "python.org", url: "https://www.python.org/downloads/", excerpt: "" },
    { title: "", url: "https://docs.python.org/3/whatsnew/3.15.html", excerpt: "" },
    { title: "the blog", url: "https://blog.python.org/", excerpt: "" }
  ] });
});

test("a Messages gateway wrapping web_search_tool_result_error in an array surfaces its error code instead of a schema error", async () => {
  mockFetch(() => sse([
    { type: "message_start", message: { id: "msg_1", model: "msg", role: "assistant", content: [], usage: { input_tokens: 10, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "call_00_1", name: "web_search", input: {} } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "call_00_1", content: [{ type: "web_search_tool_result_error", error_code: "unavailable" }] } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Search is unavailable." } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" }
  ]));
  await expect(modelSearchKind.search({ model: "k/msg", effort: "low" }, "q", ctx())).rejects.toThrow(new SearchFailure("unavailable"));
});

test("a model no longer on Responses or Messages, or taken off its provider's list, fails with its reason, before any request", async () => {
  const calls = mockFetch(() => new Response("never", { status: 500 }));
  // k serves resp and x and msg; "gone" is not on its list, whatever it once spoke.
  for (const model of ["k/x", "kilo/kx", "bare/msg", "gone/model", "k/gone"]) {
    await expect(modelSearchKind.search({ model, effort: "low" }, "q", ctx())).rejects.toThrow(new SearchFailure(`${model} is not on the Responses or Messages API`));
  }
  expect(calls).toHaveLength(0);
});

test("searchApiOf and webSearchSettings accept Responses and Messages models on Cindy, Kilo, and OpenCode while rejecting chat, gemini, and non-chat kinds", () => {
  const gatewayConfig = loadConfig(undefined, new MemoryJsonStore<JsonObject>({
    models: {
      providers: {
        cindy: {
          type: "cindy",
          models: [
            { id: "deepseek/deepseek-flash", protocol: "responses" },
            { id: "google/gemini-4-neon", protocol: "messages" },
            { id: "vendor/chat-only", protocol: "chat" },
            { id: "google/gemini-native" },
            { id: "typesafe/jev-1.16", kind: "decision" },
            { id: "text-embedding-3-small", kind: "embedding" }
          ]
        },
        kilo: {
          type: "kilo",
          apiKey: "not-a-real-key",
          models: [
            { id: "openai/gpt-resp" },
            { id: "anthropic/claude-msg" },
            { id: "x-ai/grok-chat" }
          ]
        },
        ocgo: {
          type: "opencode-go",
          apiKey: "not-a-real-key",
          models: [
            { id: "gpt-resp" },
            { id: "claude-msg" },
            { id: "deepseek-chat" },
            { id: "gemini-native" }
          ]
        }
      }
    }
  }));

  replaceCindyModelApis("cindy", { "google/gemini-native": "gemini" });
  replaceKiloModelApis("kilo", new Map([["openai/gpt-resp", "responses"], ["anthropic/claude-msg", "messages"]]));
  replaceOpenCodeModelApis("ocgo", new Map([
    ["gpt-resp", "responses"],
    ["claude-msg", "messages"],
    ["deepseek-chat", "chat"],
    ["gemini-native", "gemini"]
  ]));
  try {
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/deepseek/deepseek-flash", reasoningEffort: "low" }))).toBe("responses");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/google/gemini-4-neon", reasoningEffort: "low" }))).toBe("messages");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/google/gemini-4-neon", reasoningEffort: "low" }, { api: "responses" }))).toBe("responses");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/vendor/chat-only", reasoningEffort: "low" }))).toBeNull();
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/google/gemini-native", reasoningEffort: "low" }))).toBeNull();
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/typesafe/jev-1.16", reasoningEffort: "low" }))).toBeNull();
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "cindy/text-embedding-3-small", reasoningEffort: "low" }))).toBeNull();

    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "kilo/openai/gpt-resp", reasoningEffort: "low" }))).toBe("responses");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "kilo/anthropic/claude-msg", reasoningEffort: "low" }))).toBe("messages");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "kilo/x-ai/grok-chat", reasoningEffort: "low" }))).toBeNull();

    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "ocgo/gpt-resp", reasoningEffort: "low" }))).toBe("responses");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "ocgo/claude-msg", reasoningEffort: "low" }))).toBe("messages");
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "ocgo/deepseek-chat", reasoningEffort: "low" }))).toBeNull();
    expect(searchApiOf(resolveModelSelection(gatewayConfig, { model: "ocgo/gemini-native", reasoningEffort: "low" }))).toBeNull();

    const modelField = webSearchSettings(gatewayConfig).kinds.find((k) => k.id === "model")!.fields.find((f) => f.key === "model")!;
    expect(modelField.type).toBe("model");
    if (modelField.type === "model") {
      expect((modelField.options ?? []).map((o) => o.value)).toEqual([
        "cindy/deepseek/deepseek-flash",
        "cindy/google/gemini-4-neon",
        "kilo/openai/gpt-resp",
        "kilo/anthropic/claude-msg",
        "ocgo/gpt-resp",
        "ocgo/claude-msg"
      ]);
    }
  } finally {
    replaceCindyModelApis("cindy", null);
    replaceKiloModelApis("kilo", new Map());
    replaceOpenCodeModelApis("ocgo", new Map());
  }
});

test("a call that fails its checks is recorded with the tokens it used", async () => {
  const env = freshStoresEnv("md-model-search-usage-");
  const recorded = config;
  mockFetch(() => responsesStream([], { text: "From memory." }));
  await expect(modelSearchKind.search({ model: "p/m1", effort: "low" }, "q", ctx({ config: recorded, store: env.store }))).rejects.toThrow("the model answered without searching");
  const rows = env.store.db.prepare("select status, input_tokens, output_tokens from llm_calls").all();
  expect(rows).toEqual([{ status: "failed", input_tokens: 10, output_tokens: 5 }]);
});

test("a failed attempt is recorded with the pages it had found", async () => {
  const env = freshStoresEnv("md-model-search-sources-");
  const recorded = config;
  mockFetch(() => responsesStream([{ id: "ws_1", query: "q", sources: ["https://a.test/p"] }], { text: "Partial." }).text()
    .then((body) => new Response(body + sseFrame({ data: { type: "error", sequence_number: 99, code: "invalid_request_error", message: "Bad." } }), { headers: { "content-type": "text/event-stream" } })));
  await expect(modelSearchKind.search({ model: "p/m1", effort: "low" }, "q", ctx({ config: recorded, store: env.store }))).rejects.toThrow();
  const rows = env.store.db.prepare("select status, metadata_json from llm_calls").all() as Array<{ status: string; metadata_json: string }>;
  expect(rows.map((r) => [r.status, JSON.parse(r.metadata_json).sources])).toEqual([["failed", ["https://a.test/p"]]]);
});

test("model search records the provider-returned service_tier on llm_calls", async () => {
  const env = freshStoresEnv("md-model-search-tier-");
  const recorded = config;
  mockFetch(async () => {
    const body = await responsesStream([{ id: "ws_1", query: "q", sources: ["https://a.test"] }], { text: "A." }).text();
    const withTier = body.replace('"type":"response.completed","response":{', '"type":"response.completed","response":{"service_tier":"default",');
    expect(withTier).not.toBe(body);
    return new Response(withTier, { headers: { "content-type": "text/event-stream" } });
  });
  await modelSearchKind.search({ model: "p/m1", effort: "low" }, "q", ctx({ config: recorded, store: env.store }));
  const rows = env.store.db.prepare("select status, service_tier from llm_calls").all();
  expect(rows).toEqual([{ status: "succeeded", service_tier: "default" }]);
});

test("a search with no answer within its time fails with that reason, and is not tried again", async () => {
  const frames = [{ type: "response.created", response: { id: "resp_1", created_at: 1, model: "m1" } }].map((data) => new TextEncoder().encode(sseFrame({ data })));
  let next = 0;
  const calls = mockFetch(() => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < frames.length) controller.enqueue(frames[next++]!);
      else return new Promise(() => {});
    }
  }), { headers: { "content-type": "text/event-stream" } }));
  const error = await modelSearchKind.search({ model: "p/m1", effort: "low" }, "q", ctx({ timeoutMs: 50 })).catch((e: Error) => e);
  expect([error instanceof SearchFailure, (error as Error).message, calls.length]).toEqual([true, "no answer within 120 s", 1]);
});

test("a model search's failures and answers count for its model, named as Settings names it", async () => {
  const record = new ModelPauses();
  mockFetch(() => new Response("upstream down", { status: 503, statusText: "Service Unavailable" }));
  for (let i = 0; i < 3; i++) {
    await modelSearchKind.search({ model: "p/m1", effort: "low" }, "kettles", ctx({ modelPauses: record })).catch(() => null);
  }
  expect(record.blockedUntil("p/m1")).not.toBe(null);
});
