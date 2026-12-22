import { expect, test } from "bun:test";
import { CallFactsCollector, resolveCallFacts } from "../src/server/modules/pricing/call-facts.js";

test("openrouter byok adds the upstream cost", () => {
  expect(resolveCallFacts({ usageCost: 0.0032, isByok: true, upstreamCost: 0.0642 }, "openai-compatible"))
    .toMatchObject({ reportedMicros: 67_400, reportedField: "usage.cost+upstream_inference_cost" });
});

test.each([
  ["", null],
  ["  ", null],
  ["0.0", 0],
  ["0.0042", 4_200],
  ["abc", null],
  ["-1", null]
])("litellm header %p", (header, micros) => {
  expect(resolveCallFacts({ litellmHeader: header }, "anthropic").reportedMicros).toBe(micros);
});

test("the collector reads a non-streaming result: metadata, headers, raw usage, a decisions cost", () => {
  const c = new CallFactsCollector();
  c.noteResult({
    providerMetadata: { openai: { serviceTier: "priority" }, anthropic: { usage: { cache_creation: { ephemeral_1h_input_tokens: 70, ephemeral_5m_input_tokens: 30 } } } },
    response: { headers: { "X-LiteLLM-Response-Cost": "0.0042" } },
    usage: { raw: { cost: 0.01, is_byok: false } }
  });
  expect(c.candidates()).toMatchObject({ serviceTier: "priority", cacheWrite1h: 70, cacheWrite5m: 30, litellmHeader: "0.0042", usageCost: 0.01, isByok: false });
});

test("a reported amount at a half micro-dollar rounds up, without float error", () => {
  expect(resolveCallFacts({ usageCost: 0.0001245 }, "openai-compatible").reportedMicros).toBe(125);
  expect(resolveCallFacts({ litellmHeader: "0.0002445" }, "openai-compatible").reportedMicros).toBe(245);
});

// Kilo reports what the upstream charged in every API's usage: Messages (in
// the message events or the provider metadata), Responses (the completed
// response), Chat (the final chunk, as OpenRouter's SDK passes it on).
test("Kilo's upstream cost is read on Messages, Responses and Chat", () => {
  const KILO = "https://gateway.kilo.ai/api/gateway";
  const kiloUsage = { cost: 0.03, is_byok: false, cost_details: { upstream_inference_cost: 0.0312 } };
  const fromRaw = (raw: unknown) => {
    const c = new CallFactsCollector();
    c.noteRaw(raw);
    return resolveCallFacts(c.candidates(), "anthropic", KILO);
  };
  expect(fromRaw({ type: "message_start", message: { usage: { input_tokens: 4, ...kiloUsage } } })).toMatchObject({ reportedField: "upstream_inference_cost", reportedMicros: 31_200 });
  expect(fromRaw({ type: "message_delta", usage: { output_tokens: 9, ...kiloUsage } })).toMatchObject({ reportedField: "upstream_inference_cost", reportedMicros: 31_200 });
  expect(fromRaw({ type: "response.completed", response: { usage: { input_tokens: 4, output_tokens: 9, ...kiloUsage } } })).toMatchObject({ reportedMicros: 31_200 });
  expect(fromRaw({ choices: [{ index: 0, delta: {} }], usage: { prompt_tokens: 4, completion_tokens: 9, ...kiloUsage } })).toMatchObject({ reportedMicros: 31_200 });
  const meta = new CallFactsCollector();
  meta.noteResult({ providerMetadata: { anthropic: { usage: { input_tokens: 4, ...kiloUsage } } } });
  expect(resolveCallFacts(meta.candidates(), "anthropic", KILO)).toMatchObject({ reportedField: "upstream_inference_cost", reportedMicros: 31_200 });
});
