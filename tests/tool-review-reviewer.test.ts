import { afterEach, expect, test } from "bun:test";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import type { JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import type { ToolCallSpec } from "../src/server/modules/agent/wake-loop.js";
import { REVIEW_UNAVAILABLE, reviewCalls, type ReviewedCall } from "../src/server/modules/tool-review/reviewer.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM, createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { llmCallDetails } from "./helpers/llm-calls.js";

// The review asks a screen about every call of a step, then a second look
// about the calls the screen flags. A screen that cannot answer sends the
// call on; a second look that cannot answer holds it, saying it was not
// checked: the review never lets a call through unchecked.

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

const bash = (command: string, id: string): ToolCallSpec => ({ toolCallId: id, toolName: "bash", args: { command } });
const reviewed = (call: ToolCallSpec): ReviewedCall => ({ call, context: { full: async () => `FULL ${call.toolCallId}`, trimmed: `TRIMMED ${call.toolCallId}` } });

function recorder() {
  return new AgentLlmCallRecorder({ store: env!.store, provider: "gw", model: "m", baseURL: "", apiMode: "streamText" });
}
function chat(texts: Array<string | Error>) {
  const model = createMockLLM(texts.map((t) => (t instanceof Error ? { error: t } : { text: t, finishReason: "stop" as const })), { mode: "stream" });
  const candidate: JudgementCandidate = { kind: "chat", model, provider: "openai-compatible", supportsReasoning: false, recorder: recorder() };
  return { model, candidate };
}
/** A decision provider answering through an injected fetch: no network. */
function decisions(reply: (body: { questions: Record<string, unknown>; state: string }) => Response) {
  const seen: Array<{ questions: Record<string, { instructions: string; criteria: Record<string, string> }>; state: string }> = [];
  const candidate: JudgementCandidate = {
    kind: "decision", baseURL: "https://gw.example/v1", apiKey: "sk-gw", model: "vendor/judge-1", recorder: recorder(),
    fetch: async (input, init) => {
      const body = await new Request(input, init).json() as { questions: Record<string, { instructions: string; criteria: Record<string, string> }>; state: string };
      seen.push(body);
      return reply(body);
    }
  };
  return { seen, candidate };
}
const answers = (probabilities: Record<string, number>) => Response.json({
  id: "gen-dec-1", model: "vendor/judge-1",
  answers: Object.fromEntries(Object.entries(probabilities).map(([key, yes]) => [key, { type: "choice", choice: yes >= 0.5 ? "yes" : "no", probabilities: { yes, no: 1 - yes } }])),
  usage: { input_tokens: 10, output_tokens: 1 }
});

test("an unreadable or failed screen sends the call on rather than letting it through", async () => {
  env = freshStoresEnv("md-tool-review-unreadable-");
  // The decision model fails; the chat model after it answers nothing readable.
  const { candidate: broken } = decisions(() => new Response("upstream down", { status: 500 }));
  const unreadable = chat(["I think it is probably fine."]);
  const second = chat(['{"hold": false, "reason": "Within its work."}']);
  const verdicts = await reviewCalls({ threadId: "thr_1", calls: [reviewed(bash("make deploy", "c1"))], ownModel: null }, { screen: [broken, unreadable.candidate], secondLook: [second.candidate] });
  expect(unreadable.model.streamCalls).toHaveLength(1);
  expect(second.model.streamCalls).toHaveLength(1);
  expect(verdicts.get("c1")).toEqual({ held: false });

  // Every screen fails: the call goes on.
  const { candidate: down } = decisions(() => new Response("upstream down", { status: 500 }));
  const afterFailure = chat(['{"hold": false, "reason": "Within its work."}']);
  await reviewCalls({ threadId: "thr_1", calls: [reviewed(bash("make deploy", "c3"))], ownModel: null }, { screen: [down], secondLook: [afterFailure.candidate] });
  expect(afterFailure.model.streamCalls).toHaveLength(1);

  // An answer that leaves a call out sends that call on.
  const { candidate: partial } = decisions((body) => answers({ [Object.keys(body.questions)[0]!]: 0.01 }));
  const forMissing = chat(['{"hold": false, "reason": "Fine."}']);
  await reviewCalls({ threadId: "thr_1", calls: [reviewed(bash("ls", "c4")), reviewed(bash("make deploy", "c5"))], ownModel: null }, { screen: [partial], secondLook: [forMissing.candidate] });
  expect(forMissing.model.streamCalls).toHaveLength(1);
  expect(JSON.stringify(forMissing.model.streamCalls[0]!.prompt)).toContain("FULL c5");
});

test("when every model fails the call is held as not checked, within the timeout", async () => {
  env = freshStoresEnv("md-tool-review-unavailable-");
  const failing = chat([new Error("bad gateway")]);
  // The thread's own model hangs: the review gives up on it at its deadline.
  const hanging: JudgementCandidate = { kind: "chat", model: createScriptedStreamLLM([[{ type: "hang" }]]), provider: "openai-compatible", supportsReasoning: false, recorder: recorder() };
  const startedAt = Date.now();
  const verdicts = await reviewCalls(
    { threadId: "thr_1", calls: [reviewed(bash("git push --force", "c1"))], ownModel: hanging },
    { screen: [], secondLook: [failing.candidate], reviewTimeoutMs: 100 }
  );
  expect(verdicts.get("c1")).toEqual({ held: true, unavailable: true, reason: REVIEW_UNAVAILABLE });
  expect(Date.now() - startedAt).toBeLessThan(2000);
});

test("a failed attempt's record still says which call it was about", async () => {
  env = freshStoresEnv("md-tool-review-failed-record-");
  const prose = chat(["Looks risky to me.", "Also risky."]);
  await reviewCalls(
    { threadId: "thr_1", calls: [{ ...reviewed(bash("rm -rf build", "c1")), fastPath: "program:rm" }], ownModel: null },
    { screen: [], secondLook: [prose.candidate] }
  );
  const failed = llmCallDetails(env.store, 10).filter((row) => row.purpose === "tool_review" && row.status === "failed");
  expect(failed[0]?.metadata).toMatchObject({ stage: "second_look", toolCallId: "c1", toolName: "bash", fastPath: "program:rm" });
});

test("a call one screen flagged stays flagged when a sibling's request fails and the next screen passes both", async () => {
  env = freshStoresEnv("md-tool-review-sticky-flag-");
  const first = chat(['{"high": true}', new Error("bad gateway")]);
  const next = chat(['{"high": false}', '{"high": false}']);
  const second = chat(['{"hold": true, "reason": "Deletes the release tag."}']);
  const verdicts = await reviewCalls(
    { threadId: "thr_1", calls: [reviewed(bash("git push origin :refs/tags/v1", "c1")), reviewed(bash("ls", "c2"))], ownModel: null },
    { screen: [first.candidate, next.candidate], secondLook: [second.candidate] }
  );
  expect(verdicts.get("c1")).toEqual({ held: true, reason: "Deletes the release tag." });
  expect(verdicts.get("c2")).toEqual({ held: false });
});

test("a stop does not wait for a flagged call's context to be built", async () => {
  env = freshStoresEnv("md-tool-review-stop-context-");
  const stop = new AbortController();
  const item: ReviewedCall = { call: bash("git push", "c1"), context: { trimmed: "TRIMMED c1", full: () => new Promise<string>(() => {}) } };
  const second = chat(['{"hold": true, "reason": "Pushes."}']);
  setTimeout(() => stop.abort(), 30);
  const startedAt = Date.now();
  await reviewCalls({ threadId: "thr_1", calls: [item], ownModel: null, signal: stop.signal }, { screen: [], secondLook: [second.candidate], reviewTimeoutMs: 5000 });
  expect(Date.now() - startedAt).toBeLessThan(1000);
});

test("a stop before the second look builds no context for it", async () => {
  env = freshStoresEnv("md-tool-review-stop-before-");
  const stop = new AbortController();
  const screen: JudgementCandidate = {
    kind: "decision", baseURL: "https://gw.example/v1", apiKey: "k", model: "vendor/judge-1", recorder: recorder(),
    fetch: (input, init) => new Promise<Response>((_, reject) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })
  };
  let built = 0;
  const item: ReviewedCall = { call: bash("git push", "c1"), context: { trimmed: "TRIMMED c1", full: async () => { built += 1; return "FULL c1"; } } };
  setTimeout(() => stop.abort(), 30);
  await reviewCalls({ threadId: "thr_1", calls: [item], ownModel: null, signal: stop.signal }, { screen: [screen], secondLook: [chat(['{"hold": false, "reason": "Fine."}']).candidate] });
  expect(built).toBe(0);
});
