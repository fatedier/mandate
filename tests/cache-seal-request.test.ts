import { expect, test } from "bun:test";
import { tool, type ModelMessage } from "ai";
import { z } from "zod";
import { judgeNextStep, judgeSealWrite, sealFingerprint, sealMessages } from "../src/server/modules/agent/cache-seal/seal-request.js";
import { sealParticipates } from "../src/server/modules/agent/cache-seal/seal-family.js";

// What a seal sends, how it is told apart from the next step's prompt, and
// the two judgements.

const HOUR = { type: "ephemeral", ttl: "1h" };
const FIVE = { type: "ephemeral", ttl: "5m" };
const mark = (m: ModelMessage, cc: unknown): ModelMessage => ({ ...m, providerOptions: { anthropic: { cacheControl: cc } } } as ModelMessage);
const markOf = (m: ModelMessage | undefined) => (m?.providerOptions?.anthropic as { cacheControl?: unknown } | undefined)?.cacheControl ?? null;
const user = (text: string): ModelMessage => ({ role: "user", content: [{ type: "text", text }] });
const reply = (text: string, calls: string[] = []): ModelMessage => ({
  role: "assistant",
  content: [{ type: "text", text }, ...calls.map((id) => ({ type: "tool-call" as const, toolCallId: id, toolName: "read", input: { path: `notes/${id}.md` } }))]
});
const result = (id: string, value: string): ModelMessage => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value } }] });

const tools = { read: tool({ description: "Reads a file.", inputSchema: z.object({ path: z.string() }) }) };
const system = { role: "system" as const, content: "You manage the project-1 release.", providerOptions: { anthropic: { cacheControl: HOUR } } };
const callOptions = { providerOptions: {}, headers: { "x-session-id": "thr_a" }, reasoning: "high" };

test("a seal is the prompt through the last reply, marked for an hour, with a pending result for each of its tool calls", () => {
  const sealed = sealMessages([mark(user("Draft the notes"), FIVE), reply("Reading both.", ["c1", "c2"]), result("c1", "ok")])!;
  expect(sealed.sealedCount).toBe(2);
  expect(sealed.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  expect(sealed.messages.map(markOf)).toEqual([null, HOUR, null]);
  expect(sealed.messages[2]!.content).toEqual([
    { type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "text", value: "(pending)" } },
    { type: "tool-result", toolCallId: "c2", toolName: "read", output: { type: "text", value: "(pending)" } }
  ]);
});

test("after a reply with no tool calls, a user message with a dot", () => {
  const sealed = sealMessages([user("Draft the notes"), reply("Done: the notes are in the canvas.")])!;
  expect(sealed.messages.slice(-2).map(markOf)).toEqual([HOUR, null]);
  expect(sealed.messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "." }] });
  expect(sealed.sealedCount).toBe(2);
});

test("no assistant message, no seal", () => {
  expect(sealMessages([user("Draft the notes")])).toBeNull();
});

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

test("the fingerprint changes with the system, a tool's schema, the effort or a sealed message", async () => {
  const messages = [user("Draft the notes"), reply("Reading it.", ["c1"])];
  const base = { system, tools, callOptions, messages, count: 2 };
  const fp = await sealFingerprint(base);
  const others = await Promise.all([
    sealFingerprint({ ...base, system: { ...system, content: "You manage the project-2 release." } }),
    sealFingerprint({ ...base, tools: { read: tool({ description: "Reads a file.", inputSchema: z.object({ path: z.string(), lines: z.number() }) }) } }),
    sealFingerprint({ ...base, callOptions: { ...callOptions, reasoning: "low" } }),
    sealFingerprint({ ...base, messages: [user("Draft the notes!"), messages[1]!] })
  ]);
  for (const other of others) expect(other).not.toBe(fp);
});

test("layer 1: more than 16 output tokens is output; an hour-long write passes; no write is neutral; a five-minute or unreported write is short", () => {
  expect(judgeSealWrite({ outputTokens: 17, cacheReadTokens: 20_000, cacheWriteTokens: 50, cacheWrite1h: 50 })).toBe("output");
  expect(judgeSealWrite({ outputTokens: 16, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: 53 })).toBe("pass");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: 53 })).toBe("pass");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 0, cacheWrite1h: undefined })).toBe("neutral");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: 0 })).toBe("short_write");
  expect(judgeSealWrite({ outputTokens: 1, cacheReadTokens: 20_000, cacheWriteTokens: 53, cacheWrite1h: undefined })).toBe("short_write");
});

// A backend on which an hour-long read does not renew five-minute entries:
// the seal reads only what was already cached for an hour and writes the
// rest of the prompt again, at the hour's price. A seal that renews reads all
// its step read and all it wrote (a few tokens short at the boundary).
const stepOf = (readTokens: number, hourWriteTokens: number, fiveMinuteWriteTokens: number) => ({ readTokens, hourWriteTokens, fiveMinuteWriteTokens });
const sealWrote = (cacheReadTokens: number, written: number) => ({ outputTokens: 1, cacheReadTokens, cacheWriteTokens: written, cacheWrite1h: written });

test("layer 1: a seal that did not read all its step read and wrote for an hour, and most of what it wrote for five minutes, rewrote", () => {
  const step = stepOf(65_301, 0, 992);
  expect(judgeSealWrite(sealWrote(24_345, 42_981), step)).toBe("rewrote");
  // Renewed: what the step cached read, only its reply written.
  expect(judgeSealWrite(sealWrote(66_293, 1_040), step)).toBe("pass");
  expect(judgeSealWrite(sealWrote(66_289, 1_044), step)).toBe("pass");
  // The line: all of the read, 80% of the five minutes' write, less 16 tokens.
  expect(judgeSealWrite(sealWrote(66_079, 1_254), step)).toBe("pass");
  expect(judgeSealWrite(sealWrote(66_078, 1_255), step)).toBe("rewrote");
  // A first step read nothing, wrote the system part for an hour and the rest
  // for five minutes: the seal must read the hour's and most of the rest.
  expect(judgeSealWrite(sealWrote(24_345, 39_583), stepOf(0, 24_345, 39_583))).toBe("rewrote");
  expect(judgeSealWrite(sealWrote(63_924, 1_000), stepOf(0, 24_345, 39_583))).toBe("pass");
  // What it wrote for an hour must be read whole: 80% of it is not enough.
  expect(judgeSealWrite(sealWrote(24_000 * 0.9, 3_400), stepOf(0, 24_000, 0))).toBe("rewrote");
  // Too much output, or no hour-long write, is told as before.
  expect(judgeSealWrite({ ...sealWrote(24_345, 42_981), outputTokens: 17 }, step)).toBe("output");
  expect(judgeSealWrite({ ...sealWrote(24_345, 42_981), cacheWrite1h: 0 }, step)).toBe("short_write");
  // What the step cached is not known: not judged.
  expect(judgeSealWrite(sealWrote(24_345, 42_981))).toBe("pass");
});

// The try of a model paused for rewriting: what its steps before the try (and
// a cold system part) wrote for an hour is read on any backend. Only what the
// step wrote for five minutes can show a renewal.
test("layer 1, a rewriting model's try: it passes only on what the step wrote for five minutes; with too little of that, or no step to compare with, it is unproven", () => {
  const proving = { proving: true };
  // 66,000 still cached for an hour, 1,000 new for five minutes: read the
  // hour's, wrote the five minutes' again.
  expect(judgeSealWrite(sealWrote(66_000, 1_000), stepOf(66_000, 0, 1_000), proving)).toBe("rewrote");
  expect(judgeSealWrite(sealWrote(67_000, 40), stepOf(66_000, 0, 1_000), proving)).toBe("pass");
  // A cold system part written for an hour does not stand for the renewal.
  expect(judgeSealWrite(sealWrote(24_000, 1_040), stepOf(0, 24_000, 1_000), proving)).toBe("rewrote");
  expect(judgeSealWrite(sealWrote(24_200, 40), stepOf(0, 24_000, 200), proving)).toBe("unproven");
  // Too little written for five minutes to pass on, or no step to compare with.
  expect(judgeSealWrite(sealWrote(66_255, 40), stepOf(66_000, 0, 255), proving)).toBe("unproven");
  expect(judgeSealWrite(sealWrote(66_256, 40), stepOf(66_000, 0, 256), proving)).toBe("pass");
  expect(judgeSealWrite(sealWrote(0, 67_000), undefined, proving)).toBe("unproven");
  // A read short of what the step cached shows the rewrite at any size.
  expect(judgeSealWrite(sealWrote(66_000, 140), stepOf(66_000, 0, 100), proving)).toBe("rewrote");
  // Out of a try, no step is no judgement, as before.
  expect(judgeSealWrite(sealWrote(0, 67_000), undefined, { proving: false })).toBe("pass");
});

test("layer 2: excused first, then the fingerprint, then the read inside 5-60 minutes", () => {
  const same = { sealedFingerprint: "a", stepFingerprint: "a", excused: false, sealedTokens: 20_000 };
  expect(judgeNextStep({ ...same, stepFingerprint: "b", excused: true, gapMs: 400_000, cacheReadTokens: 0 })).toBe("excused");
  expect(judgeNextStep({ ...same, stepFingerprint: "b", gapMs: 400_000, cacheReadTokens: 20_000 })).toBe("prefix_changed");
  expect(judgeNextStep({ ...same, gapMs: 400_000, cacheReadTokens: 15_000 })).toBe("not_read");
  expect(judgeNextStep({ ...same, gapMs: 400_000, cacheReadTokens: 16_000 })).toBe("pass");
  expect(judgeNextStep({ ...same, gapMs: 300_000, cacheReadTokens: 0 })).toBe("not_read");
  expect(judgeNextStep({ ...same, gapMs: 3_600_000, cacheReadTokens: 0 })).toBe("not_read");
  expect(judgeNextStep({ ...same, gapMs: 200_000, cacheReadTokens: 0 })).toBe("pass");
  expect(judgeNextStep({ ...same, gapMs: 4_000_000, cacheReadTokens: 0 })).toBe("pass");
});

test("Claude 5.5 takes part; a fixed-budget Claude, an unknown id with reasoning on, or another family does not; reasoning off takes part", () => {
  const takes = (meta: Record<string, unknown>) => sealParticipates({ meta } as never);
  expect(takes({ provider: "anthropic", model: "anthropic/claude-sonnet-5-5" })).toBe(true);
  expect(takes({ provider: "anthropic", model: "anthropic/claude-opus-5.5" })).toBe(true);
  expect(takes({ provider: "anthropic", model: "anthropic/claude-sonnet-4-5" })).toBe(false);
  expect(takes({ provider: "anthropic", model: "vendor/some-alias" })).toBe(false);
  expect(takes({ provider: "anthropic", model: "vendor/some-alias", supportsReasoning: false })).toBe(true);
  expect(takes({ provider: "openai-compatible", model: "anthropic/claude-sonnet-5-5" })).toBe(false);
});

test("a tool set's fingerprint is worked out once for the set", async () => {
  const { toolSetFingerprint } = await import("../src/server/modules/agent/cache-seal/seal-request.js");
  const tools = { read_notes: tool({ description: "Reads the notes.", inputSchema: z.object({ path: z.string() }) }) };
  const first = toolSetFingerprint(tools);
  expect(toolSetFingerprint(tools)).toBe(first);
  expect(await toolSetFingerprint({ ...tools })).toBe(await first);
});
