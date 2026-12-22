import { expect, test } from "bun:test";
import { slowChatReply } from "./helpers/model-stub-server.js";
import { TOOL_INPUT_SCHEMAS } from "../src/server/modules/agent/tool-schema-catalog.js";
import { buildToolSet } from "../src/server/modules/agent/tool-set.js";
import { WakeLlmAttempts } from "../src/server/modules/agent/wake-llm-attempts.js";
import { PATHS, TOOLS, candidateFor, env, portsHere, ready, releaseEnvsAfterEach, rows, sleep, step } from "./helpers/model-call-equivalence.js";

// A wake step's model call stopped, run beside another, or cut off behaves
// the same with its stream on the model-call worker as on this thread; a
// lost worker fails the stream as a dropped connection does. Requests and
// retries: model-call-equivalence.test.ts.

releaseEnvsAfterEach();

test("a worker lost after text was shown fails the step as a dropped stream does", async () => {
  const e = env();
  const c = candidateFor(e.store, PATHS(e.stub.url)[2]![1]);
  await ready(e, c);
  e.stub.next(() => slowChatReply(40, 40));
  setTimeout(() => e.workers[0]!.terminate(), 300);
  const r = await step(e, c, { worker: true });
  expect(!r.ok && (r.error as Error).message).toContain("model worker was lost");
  const [row] = rows(e.store);
  expect([row!.status, row!.hasTtft]).toEqual(["failed", true]);
}, 30_000);

test("a server shutting down leaves the step as a process exit does: not ended (so a restart resumes it), nothing more tried", async () => {
  const e = env();
  const primary = candidateFor(e.store, PATHS(e.stub.url)[2]![1]);
  const fallback = candidateFor(e.store, { ...PATHS(e.stub.url)[2]![1], model: "m-fallback" });
  await ready(e, primary);
  e.stub.next(() => slowChatReply(40, 40));
  const runner = new WakeLlmAttempts({ sse: { emit: () => {} }, llmTimeout: () => ({}), streamIdleTimeoutMs: () => 60_000, modelCalls: e.host });
  const signal = new AbortController().signal;
  setTimeout(() => void e.host.dispose(), 250);
  let outcome = "pending";
  void runner.run({
    candidates: [primary, fallback], threadId: "thr_1", wakeId: "wake_1", purpose: "agent_wake_step", metadata: {}, callId: null,
    streamArgs: { tools: buildToolSet(TOOLS, TOOL_INPUT_SCHEMAS), toolSpecs: TOOLS, messages: [{ role: "user", content: "hi" }], abortSignal: signal },
    signal, onAttemptFailed: () => {}
  }).then(() => { outcome = "answered"; }, () => { outcome = "failed"; });
  await sleep(1_000);
  expect(outcome).toBe("pending");
  expect(e.stub.bodies.map((b) => JSON.parse(b.body).model)).toEqual(["m-chat"]);
  expect(portsHere.size).toBe(0);
}, 30_000);
