import { expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import { withoutAnthropicCacheMarks } from "../src/server/modules/llm/anthropic-cache.js";
// Anthropic caches a prompt only up to a block marked for it. A wake step
// marks the system instruction, the end of the previous step's prompt (the
// message before the latest assistant message) and its last message, each for
// an hour. Other models cache by prefix on their own and get no marks.

const HOUR = { type: "ephemeral", ttl: "1h" };
const user = (text: string): ModelMessage => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string): ModelMessage => ({ role: "assistant", content: [{ type: "text", text }] });

// A seal re-marks a step's prompt its own way: every mark comes off first.
test("taking the marks off leaves the other provider options", () => {
  const both: ModelMessage = { ...user("a"), providerOptions: { anthropic: { cacheControl: HOUR, other: 1 }, openai: { x: 2 } } };
  const markOnly: ModelMessage = { ...assistant("b"), providerOptions: { anthropic: { cacheControl: HOUR } } };
  const [first, second] = withoutAnthropicCacheMarks([both, markOnly]);
  expect(first!.providerOptions).toEqual({ anthropic: { other: 1 }, openai: { x: 2 } });
  // Nothing left: no provider options at all, as a message never marked.
  expect("providerOptions" in second!).toBe(false);
});
