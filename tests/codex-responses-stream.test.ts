import { expect, test } from "bun:test";
import { streamText } from "ai";
import { collectStream } from "../src/server/modules/agent/stream-collector.js";
import { isRetryableLlmError } from "../src/server/modules/llm/retry-policy.js";
import { codexEvents, codexSse, codexTestModel } from "./helpers/codex.js";

for (const endTurn of [false, true, undefined, "false", 0]) {
  test(`Codex stream exposes only boolean completed end_turn: ${String(endTurn)}`, async () => {
    const model = codexTestModel({
      async fetch() { return codexSse(codexEvents({ text: "hello 中文", endTurn }), 7); }
    });
    const stream = streamText({ model, prompt: "hello", maxRetries: 0 });
    const result = await collectStream(stream.fullStream);
    expect(result.text).toBe("hello 中文");
    expect(result.endTurn).toBe(typeof endTurn === "boolean" ? endTurn : undefined);
    expect(result.usage).toMatchObject({ promptTokens: 12, completionTokens: 4 });
    const metadata = await stream.providerMetadata;
    expect(metadata?.codex?.endTurn).toBe(typeof endTurn === "boolean" ? endTurn : undefined);
  });
}

for (const text of [undefined, "partial response"]) {
  test(`Codex stream rejects EOF without a terminal event (${text ?? "empty"})`, async () => {
    const model = codexTestModel({
      async fetch() { return codexSse(codexEvents({ text }).slice(0, -1)); }
    });
    const stream = streamText({ model, prompt: "hello", maxRetries: 0 });
    await expect(collectStream(stream.fullStream)).rejects.toThrow(/before a terminal response event/);
  });
}

test("Codex stream rejects a failed terminal response even without an error body", async () => {
  const model = codexTestModel({
    async fetch() { return codexSse(codexEvents({ terminalType: "response.failed" })); }
  });
  await expect(collectStream(streamText({ model, prompt: "hello", maxRetries: 0 }).fullStream))
    .rejects.toThrow(/stream failed/);
});

test("Codex stream reports a failed response's own code and words", async () => {
  const model = codexTestModel({
    async fetch() {
      const events = codexEvents({ text: "partial", terminalType: "response.failed" });
      const terminal = events.at(-1)!;
      terminal.response = {
        ...(terminal.response as object), status: "failed",
        error: { code: "subscription_sharing_usage_limit_exceeded", message: "You have reached your plan's usage limit." }
      };
      return codexSse(events);
    }
  });
  const failure = await collectStream(streamText({ model, prompt: "hello", maxRetries: 0, onError() {} }).fullStream)
    .then(() => null, (error: unknown) => error);
  expect(String(failure)).toContain("You have reached your plan's usage limit.");
  expect(String(failure)).toContain("subscription_sharing_usage_limit_exceeded");
  // The code is what tells the retry policy not to send the request again.
  expect(isRetryableLlmError(failure)).toBe(false);
});

test("Codex terminal output backfills phase and encrypted reasoning before SDK history is finalized", async () => {
  const model = codexTestModel({
    async fetch() {
      const events = codexEvents({ text: "Checking", phase: "commentary", encryptedReasoning: "terminal-cipher" });
      for (const event of events) {
        if (event.item) {
          event.item = { ...(event.item as object), phase: undefined, encrypted_content: null };
        }
      }
      return codexSse(events);
    }
  });
  const stream = streamText({ model, prompt: "hello", maxRetries: 0 });
  await collectStream(stream.fullStream);
  const messages = await stream.responseMessages;
  const assistant = messages.find(message => message.role === "assistant")!;
  expect(assistant.content).toMatchObject([
    { type: "reasoning", providerOptions: { openai: { reasoningEncryptedContent: "terminal-cipher" } } },
    { type: "text", text: "Checking", providerOptions: { openai: { phase: "commentary" } } }
  ]);
});

test("Codex rejects a terminal response with an unfinished tool call", async () => {
  const model = codexTestModel({
    async fetch() {
      const events = codexEvents({ toolCall: { name: "lookup", callId: "call_lookup", args: '{"query":' } });
      return codexSse(events.filter(event => event.type !== "response.output_item.done"));
    }
  });
  await expect(collectStream(streamText({ model, prompt: "hello", maxRetries: 0, onError() {} }).fullStream))
    .rejects.toThrow(/unresolved tool calls/);
});
