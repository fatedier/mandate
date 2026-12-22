import { expect, test } from "bun:test";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { estimateTextTokens } from "../src/server/modules/agent/compression.js";
import { renderReviewOpening, renderTranscript, REVIEW_OPENING_BUDGET_TOKENS, type ReviewOpeningInput } from "../src/server/modules/skills/skill-review-input.js";

let seq = 0;
function msg(role: AgentMessage["role"], source: AgentMessage["source"], content: AgentMessage["content"]): AgentMessage {
  seq += 1;
  return { id: `msg_${seq}`, threadId: "thr_w", seq, role, source, sourceThreadId: null, wakeId: null, content, createdAt: "2026-11-16T10:00:00.000Z" } as AgentMessage;
}
const user = (text: string) => msg("user", "user", { type: "text", text });
const call = (toolName: string, args: unknown, text?: string) => msg("assistant", "self", { type: "assistant", ...(text ? { text } : {}), toolCalls: [{ toolCallId: `c${seq + 1}`, toolName, args }] } as AgentMessage["content"]);
const result = (toolName: string, value: unknown) => msg("tool", "self", { type: "tool_result", toolCallId: `c${seq}`, toolName, result: value } as AgentMessage["content"]);
const reply = (text: string) => msg("assistant", "self", { type: "assistant", text });

function input(messages: AgentMessage[], over: Partial<ReviewOpeningInput> = {}): ReviewOpeningInput {
  return {
    conversation: { threadId: "thr_w", title: "cert renewal", kind: "worker", workerName: "cert renewal", projectNames: ["bakery"] },
    requestedBy: "Bakery",
    focus: "the renewal order that worked",
    fromSeq: messages[0]!.seq,
    toSeq: messages.at(-1)!.seq,
    messages,
    subagents: [{ threadId: "thr_sub", title: "check the oven" }],
    skills: [{ name: "cert-renewal", description: "Renew the shop's certificates.", where: "project bakery", status: "available", revision: 3, uses90: 4, lastUsedAt: "2026-11-10T08:00:00.000Z" }],
    ...over
  };
}

test("past 40,000 tokens the middle turns are one line each, the request and the last turns whole, and it says where", () => {
  seq = 0;
  const messages = [user("Renew the certificates on every node.")];
  for (let i = 0; i < 150; i++) messages.push(call("bash", { command: `step ${i}` }), result("bash", `output ${i} `.repeat(200)));
  messages.push(reply("All nodes renewed; the reload order was the fix."));
  const opening = renderReviewOpening(input(messages));
  expect(estimateTextTokens(opening)).toBeLessThanOrEqual(REVIEW_OPENING_BUDGET_TOKENS);
  expect(opening).toContain("#1 user: Renew the certificates on every node.");
  expect(opening).toContain(`#${seq} agent: All nodes renewed; the reload order was the fix.`);
  // The last result is whole (within its cut); an early one is one line.
  expect(opening).toContain(`#${seq - 1} result of bash: output 149 output 149`);
  expect(opening).toContain("#3 result of bash: ok");
  expect(opening).toMatch(/Shortened: messages 2 to \d+ are one line each here\./);
});

test("a transcript page holds results up to 20,000 characters and says where it goes on", () => {
  seq = 0;
  const messages = [user("Go."), call("read", { path: "a" }), result("read", "y".repeat(25_000)), reply("Done.")];
  const whole = renderTranscript(messages, { resultChars: 20_000, pageChars: 100_000 });
  expect(whole.text).toContain("y".repeat(20_000));
  expect(whole.text).not.toContain("y".repeat(20_001));
  expect(whole.nextSeq).toBeNull();
  const paged = renderTranscript(messages, { resultChars: 20_000, pageChars: 1_000 });
  expect(paged.text).toContain("#2 agent called read");
  expect(paged.text).not.toContain("#4 agent: Done.");
  expect(paged.nextSeq).toBe(3);
});

test("a cut never splits a character in two", () => {
  seq = 0;
  // 20,001 code units of two-unit characters: a cut at 20,000 falls inside one.
  const page = renderTranscript([user(`x${"😀".repeat(15_000)}`)], { resultChars: 20_000, pageChars: 60_000 });
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(page.text)).toBe(false);
});
