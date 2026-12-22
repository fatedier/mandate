import { expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { threadEventsSince } from "../src/server/modules/manager-checks/context.js";
import { requestOutcomeFromDecision } from "../src/server/modules/manager-checks/request/answer.js";
import { readChatChoice } from "../src/server/modules/manager-checks/answer.js";
import { judgementCandidatesOf, type JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import { judgeManagerRequest, MANAGER_REQUEST_CHOICE } from "../src/server/modules/manager-checks/request/manager-request-check.js";
import type { ResolvedProviderConfig } from "../src/server/config.js";
let env: StoresEnv | null = null;
type AppendInput = Parameters<StoresEnv["agentStore"]["appendMessage"]>[0];

// ---- the context the judge reads ----

test("thread events: manager text and tool calls, results, workers' words, the agent's other requests and the user's own; no runtime context", () => {
  env = freshStoresEnv("md-request-check-events-");
  const thread = env.agentStore.createManagerThread("Release");
  const add = (input: AppendInput) => env!.agentStore.appendMessage(input);
  const request = add({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Merge #41", relay: { by: "personal", spoken: false, handoffId: "hof_1", name: "Juno" } } });
  add({ threadId: thread.id, role: "user", source: "runtime-context", content: { type: "text", text: "[runtime_context] digest" } });
  add({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "On it.", toolCalls: [{ toolCallId: "c1", toolName: "message_worker", args: { workerId: "wkr_1", message: "Merge #41" } }] } });
  add({ threadId: thread.id, role: "tool", source: "self", content: { type: "tool_result", toolCallId: "c1", toolName: "message_worker", result: { status: "started" } } });
  add({ threadId: thread.id, role: "user", source: "worker-report", content: { type: "text", text: "[Worker report] merged" } });
  add({ threadId: thread.id, role: "user", source: "worker-message", content: { type: "text", text: "Pipeline green." } });
  add({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Also tag it", relay: { by: "personal", spoken: false, handoffId: "hof_2", name: "Juno" } } });
  add({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "never mind the tag" } });
  add({ threadId: thread.id, role: "user", source: "command-result", content: { type: "text", text: "exit 0" } });
  const reply = add({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "Merged.", toolCalls: [] } });
  const lines = threadEventsSince(env.agentStore, thread.id, request.seq, reply.seq).map((event) => event.line);
  expect(lines).toEqual([
    "Manager: On it.",
    "Manager called message_worker({\"workerId\":\"wkr_1\",\"message\":\"Merge #41\"})",
    "message_worker result: {\"status\":\"started\"}",
    "Worker report: [Worker report] merged",
    "Worker message: Pipeline green.",
    "Another request from the agent: Also tag it",
    "User: never mind the tag",
    "Command result: exit 0"
  ]);
});

// ---- reading the answer ----

const chatAnswers: { text: string; outcome: string | null }[] = [
  { text: "{\"status\": \"done\"}", outcome: "done" },
  { text: "```json\n{\"status\": \"cannot\"}\n```", outcome: "cannot" },
  { text: "Sure. {\"status\":\"working\"} Hope that helps.", outcome: "working" },
  { text: "The work is done.", outcome: null },
  { text: "{\"status\": \"finished\"}", outcome: null }
];
// The request check reads a chat model's answer with its own options.
test.each(chatAnswers)("a chat answer $text is $outcome", ({ text, outcome }) => {
  expect(readChatChoice(text, MANAGER_REQUEST_CHOICE.options)).toBe(outcome as never);
});

const decisions: { probabilities: Record<string, number>; outcome: string }[] = [
  { probabilities: { done: 0.9, cannot: 0.05, working: 0.05 }, outcome: "done" },
  { probabilities: { done: 0.5, cannot: 0.35, working: 0.15 }, outcome: "done" },
  { probabilities: { done: 0.1, cannot: 0.82, working: 0.08 }, outcome: "cannot" },
  { probabilities: { done: 0.4, cannot: 0.3, working: 0.3 }, outcome: "working" },
  { probabilities: { done: 0.2, cannot: 0.1, working: 0.7 }, outcome: "working" }
];
test.each(decisions)("requestOutcomeFromDecision($probabilities) is $outcome", ({ probabilities, outcome }) => {
  expect(requestOutcomeFromDecision(probabilities)).toBe(outcome as never);
});

// ---- asking the models ----

/** The reply and request a judgement is about, as its call keeps them. */
const SUBJECT = { replySeq: 412, replyAt: "2026-07-14T09:05:00.000Z", handoffId: "hnd_qwerty1234", requestAt: "2026-07-14T08:50:00.000Z" };

function recorder() {
  return new AgentLlmCallRecorder({ store: env!.store, provider: "gw", model: "m", baseURL: "", apiMode: "streamText" });
}
function chat(texts: Array<string | Error>): { candidate: JudgementCandidate; model: ReturnType<typeof createMockLLM> } {
  const model = createMockLLM(texts.map((t) => (t instanceof Error ? { error: t } : { text: t, finishReason: "stop" as const })), { mode: "stream" });
  return { model, candidate: { kind: "chat", model, provider: "openai-compatible", supportsReasoning: false, recorder: recorder() } };
}
test("prose from a chat model moves on to the next candidate; when every one fails the answer is null", async () => {
  env = freshStoresEnv("md-request-check-prose-");
  const first = chat(["The work is done."]);
  const second = chat(["{\"status\": \"working\"}"]);
  expect((await judgeManagerRequest([first.candidate, second.candidate], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT }))?.answer).toBe("working");
  const only = chat(["No idea."]);
  expect(await judgeManagerRequest([only.candidate], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT })).toBeNull();
  expect(await judgeManagerRequest([], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT })).toBeNull();
});

test("a decision step whose address cannot be read fails as its own attempt; the other steps still answer", async () => {
  env = freshStoresEnv("md-request-check-bad-url-");
  const step = { kind: "decision", baseURL: "", apiKey: "k", model: "vendor/judge-1" } as unknown as ResolvedProviderConfig;
  const [broken] = judgementCandidatesOf([step], () => recorder());
  expect((await judgeManagerRequest([chat(["{\"status\": \"done\"}"]).candidate, broken!], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT }))?.answer).toBe("done");
  expect((await judgeManagerRequest([broken!, chat(["{\"status\": \"working\"}"]).candidate], { threadId: "thr_1", context: "CONTEXT", subject: SUBJECT }))?.answer).toBe("working");
});
