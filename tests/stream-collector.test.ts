import { expect, test } from "bun:test";
import { collectStream } from "../src/server/modules/agent/stream-collector.js";
async function* iter(parts: any[]): AsyncIterable<any> {
  for (const p of parts) yield p;
}

test("collectStream: keeps the reasoning summary, a paragraph per part, and how long it took; never the encrypted state", async () => {
  const totals: string[] = [];
  const meta = (encrypted: string) => ({ openai: { itemId: "rs_1", reasoningEncryptedContent: encrypted } });
  const r = await collectStream(iter([
    { type: "reasoning-start", id: "rs_1:0", providerMetadata: meta("encrypted-v1") },
    { type: "reasoning-delta", id: "rs_1:0", text: "**Gathering**\n\n" },
    { type: "reasoning-delta", id: "rs_1:0", text: "I need what merged." },
    { type: "reasoning-end", id: "rs_1:0", providerMetadata: meta("encrypted-v2") },
    { type: "reasoning-start", id: "rs_1:1", providerMetadata: meta("encrypted-v2") },
    { type: "reasoning-delta", id: "rs_1:1", delta: "**Checking**\n\nKeep the shape." },
    { type: "reasoning-end", id: "rs_1:1", providerMetadata: meta("encrypted-v3") },
    { type: "text-delta", text: "done" },
    { type: "finish", usage: { inputTokens: 3, outputTokens: 2 } }
  ]), { onReasoningHeading: (heading) => totals.push(heading ?? "") });

  expect(r.text).toBe("done");
  expect(r.reasoning?.text).toBe("**Gathering**\n\nI need what merged.\n\n**Checking**\n\nKeep the shape.");
  expect(r.reasoning?.ms).toBeGreaterThanOrEqual(0);
  expect(totals).toStrictEqual(["Gathering", "Gathering", "Checking"]);
  expect(JSON.stringify(r)).not.toContain("encrypted-v");
});

// Streams that fail the step, and what the rejection names.
const rejectedStreams: { name: string; parts: unknown[]; error: RegExp }[] = [
  { name: "throws on `error` events with the provider message", parts: [{ type: "error", error: { message: "rate limited" } }], error: /rate limited/ },
  {
    name: "formats nested provider error events",
    parts: [{
      type: "error",
      error: {
        type: "error",
        sequence_number: 2,
        error: {
          type: "service_unavailable_error",
          code: "server_is_overloaded",
          message: "Our servers are currently overloaded. Please try again later.",
          param: null
        }
      }
    }],
    error: /server_is_overloaded/
  },
  { name: "throws on abort events with the abort reason", parts: [{ type: "abort", reason: "The operation timed out." }], error: /timed out/ },
  { name: "rejects empty streams that end without finish", parts: [{ type: "start" }, { type: "text-start" }], error: /without a finish event or content/ }
];

test.each(rejectedStreams)("collectStream: $name", async ({ parts, error }) => {
  await expect(collectStream(iter(parts))).rejects.toThrow(error);
});

test("collectStream: defaults to zero usage when finish has no usage shape", async () => {
  const r = await collectStream(iter([{ type: "text-delta", text: "ok" }]));
  expect(r.usage).toEqual({ promptTokens: 0, completionTokens: 0 });
});

test("collectStream: a step the provider finished with an error fails, even without the error itself", async () => {
  await expect(collectStream(iter([
    { type: "finish-step", finishReason: "other", rawFinishReason: "error" },
    { type: "finish", totalUsage: { inputTokens: 5, outputTokens: 0 } }
  ]))).rejects.toThrow("The provider ended the response with an error");
});

test("a failed chat stream after its usage chunk keeps that usage", async () => {
  const err = (await collectStream(iter([
    { type: "raw", rawValue: { id: "x", choices: [], usage: { prompt_tokens: 300, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 200 } } } },
    { type: "error", error: new Error("boom") }
  ])).catch((e: unknown) => e)) as Error & { usageSoFar?: unknown };
  expect(err.usageSoFar).toEqual({ inputTokens: 300, outputTokens: 20, inputTokenDetails: { cacheReadTokens: 200 } });
});
