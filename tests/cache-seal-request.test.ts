import { expect, test } from "bun:test";
import { tool, type ModelMessage } from "ai";
import { z } from "zod";
import { judgeSealWrite, sealFingerprint, sealMessages } from "../src/server/modules/agent/cache-seal/seal-request.js";
// What a seal sends, how it is told apart from the next step's prompt, and
// the two judgements.

const HOUR = { type: "ephemeral", ttl: "1h" };
const FIVE = { type: "ephemeral", ttl: "5m" };
const mark = (m: ModelMessage, cc: unknown): ModelMessage => ({ ...m, providerOptions: { anthropic: { cacheControl: cc } } } as ModelMessage);
const user = (text: string): ModelMessage => ({ role: "user", content: [{ type: "text", text }] });
const reply = (text: string, calls: string[] = []): ModelMessage => ({
  role: "assistant",
  content: [{ type: "text", text }, ...calls.map((id) => ({ type: "tool-call" as const, toolCallId: id, toolName: "read", input: { path: `notes/${id}.md` } }))]
});
const result = (id: string, value: string): ModelMessage => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value } }] });

const tools = { read: tool({ description: "Reads a file.", inputSchema: z.object({ path: z.string() }) }) };
const system = { role: "system" as const, content: "You manage the project-1 release.", providerOptions: { anthropic: { cacheControl: HOUR } } };
const callOptions = { providerOptions: {}, headers: { "x-session-id": "thr_a" }, reasoning: "high" };

// What comes after the sealed reply (its tool's result, a runtime-context
// message, the user's next message) and the marks do not change the
// fingerprint of the sealed part.
test("the fingerprint ignores marks and what follows the sealed part", async () => {
  const history = [user("Draft the notes"), reply("Reading it.", ["c1"])];
  const sealed = sealMessages(history)!;
  const next = [mark(user("Draft the notes"), FIVE), reply("Reading it.", ["c1"]), result("c1", "the changelog"), user("[Runtime context] 15:04"), mark(user("Also add the date"), FIVE)];
  const of = (messages: ModelMessage[]) => sealFingerprint({ system, tools, callOptions, messages, count: sealed.sealedCount });
  expect(await of(sealed.messages)).toBe(await of(next));
});

test("layer 1: more than 16 output tokens is output; an hour-long write passes; no write is neutral; a five-minute or unreported write is short", () => {
  expect(judgeSealWrite({ outputTokens: 17, cacheReadTokens: 20_000, cacheWriteTokens: 50, cacheWrite1h: 50 })).toBe("output");
  expect(judgeSealWrite({ outputTokens: 16, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: 53 })).toBe("pass");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: 53 })).toBe("pass");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 0, cacheWrite1h: undefined })).toBe("neutral");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: 0 })).toBe("short_write");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: undefined })).toBe("short_write");
});
