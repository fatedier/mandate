import { createHash } from "node:crypto";
import { asSchema, type ModelMessage, type SystemModelMessage, type ToolSet } from "ai";
import { withAnthropicMark, withoutAnthropicCacheMarks } from "../../llm/anthropic-cache.js";

/** What stands for a tool's result that the seal does not send. */
export const SEAL_PLACEHOLDER_RESULT = "(pending)";
/** What follows a reply with no tool calls: a request may not end on the
 *  model's own message (a prefill, refused). */
const SEAL_PLACEHOLDER_USER_TEXT = ".";
/** A seal asks for one token; more than this and it cost more than it should. */
const SEAL_MAX_OUTPUT_TOKENS = 16;

const FIVE_MINUTES = 300_000;
const ONE_HOUR = 3_600_000;
/** The share of the sealed prompt the next step must read after a pause, and
 *  of what its step wrote for five minutes that a seal must read. */
const SEALED_READ_SHARE = 0.8;
/** At the boundary a renewing seal reads a few tokens short of all its step
 *  cached. */
const SEAL_READ_SLACK = 16;
/** A rewriting model's try passes only on this much that its step wrote for
 *  five minutes. */
const SEAL_PROOF_MIN_WRITE = 256;

/**
 * A seal of a step's prompt (as the next step would send it): every mark
 * off, cut after the last assistant message, that message marked for an hour,
 * then a pending result for each of its tool calls — or, after a reply with
 * no tool calls, a user message with a dot. Both come after the mark, so they
 * are never cached. Null when there is no assistant message to seal.
 */
export function sealMessages(stepMessages: readonly ModelMessage[]): { messages: ModelMessage[]; sealedCount: number } | null {
  const plain = withoutAnthropicCacheMarks(stepMessages);
  const last = plain.findLastIndex((message) => message.role === "assistant");
  if (last < 0) return null;
  const reply = plain[last]!;
  const calls = Array.isArray(reply.content) ? reply.content.flatMap((part) => (part.type === "tool-call" ? [part] : [])) : [];
  const tail: ModelMessage[] = calls.length > 0
    ? [{ role: "tool", content: calls.map((call) => ({ type: "tool-result" as const, toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text" as const, value: SEAL_PLACEHOLDER_RESULT } })) }]
    : [{ role: "user", content: [{ type: "text", text: SEAL_PLACEHOLDER_USER_TEXT }] }];
  return { messages: [...plain.slice(0, last), withAnthropicMark(reply, "1h"), ...tail], sealedCount: last + 1 };
}

/**
 * A hash of the part of a request a seal keeps: the system instruction, the
 * tools (name, description, input schema), the call options and the first
 * `count` messages, every cache mark taken off. Built the same way for the
 * seal and for the next step, it is equal exactly when the next step sends
 * the sealed part again byte for byte.
 */
export async function sealFingerprint(input: {
  system: string | SystemModelMessage;
  tools: ToolSet;
  callOptions: { providerOptions?: unknown; headers?: unknown; reasoning?: unknown };
  messages: readonly ModelMessage[];
  count: number;
}): Promise<string> {
  const system = typeof input.system === "string" ? input.system : withoutAnthropicCacheMarks([input.system as ModelMessage])[0];
  const tools = await toolsAsSent(input.tools);
  const messages = withoutAnthropicCacheMarks(input.messages.slice(0, input.count));
  const text = JSON.stringify({ system, tools, callOptions: input.callOptions, messages });
  return createHash("sha256").update(text).digest("hex");
}

/** A hash of the system instruction alone, its mark taken off: a step whose
 *  instruction was refreshed on purpose is excused, not a failed seal. */
export function systemFingerprint(system: string | SystemModelMessage): string {
  const plain = typeof system === "string" ? system : withoutAnthropicCacheMarks([system as ModelMessage])[0];
  return createHash("sha256").update(JSON.stringify(plain)).digest("hex");
}

/** A hash of the tools offered alone: a step whose tools changed on purpose
 *  (web search switched on or off) is excused, not a failed seal. */
export function toolSetFingerprint(tools: ToolSet): Promise<string> {
  // Once per set: a registry offers the same set object until its tools change.
  let fingerprint = fingerprints.get(tools);
  if (!fingerprint) {
    fingerprint = toolsAsSent(tools).then((sent) => createHash("sha256").update(JSON.stringify(sent)).digest("hex"));
    fingerprints.set(tools, fingerprint);
  }
  return fingerprint;
}

const fingerprints = new WeakMap<ToolSet, Promise<string>>();

/** Each tool as it reaches the request: name, description, input schema. */
async function toolsAsSent(tools: ToolSet) {
  return Promise.all(Object.keys(tools).sort().map(async (name) => {
    const tool = tools[name]!;
    return { name, description: tool.description ?? null, schema: tool.inputSchema ? await asSchema(tool.inputSchema).jsonSchema : null };
  }));
}

/** Layer 1: what the seal's own response says about its write. `step`: what
 *  the sealed step's prompt read from the cache, and wrote to it for an hour
 *  and for five minutes, when it is known. A seal renews all of that for an
 *  hour by reading it; one that read less wrote it again at the hour's price,
 *  as where an hour-long read does not renew five-minute entries — there,
 *  steps marked for an hour cost less. What is cached for an hour is read on
 *  any backend, so a seal that reads past it and through most of the five
 *  minutes' write has renewed that.
 *  `proving`: the seal is the try of a model paused for rewriting. It passes
 *  only on at least 256 tokens its step wrote for five minutes; with fewer, or
 *  no step to compare with, it is unproven, neither a pass nor a failure. A
 *  read short of what the step cached fails it at any size. */
export function judgeSealWrite(
  r: { outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cacheWrite1h: number | undefined },
  step?: { readTokens: number; hourWriteTokens: number; fiveMinuteWriteTokens: number },
  opts: { proving?: boolean } = {}
): "pass" | "neutral" | "unproven" | "short_write" | "rewrote" | "output" {
  if (r.outputTokens > SEAL_MAX_OUTPUT_TOKENS) return "output";
  if ((r.cacheWrite1h ?? 0) <= 0) return r.cacheWriteTokens <= 0 ? "neutral" : "short_write";
  if (step && r.cacheReadTokens < step.readTokens + step.hourWriteTokens + SEALED_READ_SHARE * step.fiveMinuteWriteTokens - SEAL_READ_SLACK) return "rewrote";
  if (opts.proving && (!step || step.fiveMinuteWriteTokens < SEAL_PROOF_MIN_WRITE)) return "unproven";
  return "pass";
}

/** Layer 2: what the thread's next step found of the seal. */
export function judgeNextStep(r: {
  sealedFingerprint: string;
  stepFingerprint: string;
  excused: boolean;
  gapMs: number;
  sealedTokens: number;
  cacheReadTokens: number;
}): "pass" | "excused" | "not_read" | "prefix_changed" {
  if (r.excused) return "excused";
  if (r.sealedFingerprint !== r.stepFingerprint) return "prefix_changed";
  const judged = r.gapMs >= FIVE_MINUTES && r.gapMs <= ONE_HOUR;
  if (judged && r.cacheReadTokens < SEALED_READ_SHARE * r.sealedTokens) return "not_read";
  return "pass";
}
