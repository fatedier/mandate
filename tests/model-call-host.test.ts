import { afterEach, expect, test } from "bun:test";
import { createAgentProvider, type AgentProviderSnapshot } from "../src/server/modules/agent/llm-provider.js";
import { openAttemptStreamState, streamModelOnce } from "../src/server/modules/agent/model-stream.js";
import { buildToolSet } from "../src/server/modules/agent/tool-set.js";
import { TOOL_INPUT_SCHEMAS } from "../src/server/modules/agent/tool-schema-catalog.js";
import { mockFetch } from "./helpers/fetch.js";
import { disposeHosts, PROBE_WORKER, anthropic, recording, ready, request, setup, snapshot, TOOLS, MESSAGES } from "./helpers/model-call-host.js";

// A model stream run by the model-call worker: what it sends and returns is
// what the same stream does on this thread, the worker logs at this thread's
// level, and an attempt's end brings back the worker's diagnostics. Stop and
// a lost, stuck or late worker are in model-call-host-stop, the watchdog's
// bound and clock in model-call-host-watchdog: the three files run side by
// side. The harness is tests/helpers/model-call-host.ts.

afterEach(disposeHosts);

async function inProcess(snap: AgentProviderSnapshot, fetchHere: typeof fetch) {
  // This thread's fetch is closed to the network in tests: its requests go
  // to the stub's handler directly (the worker's go over loopback).
  mockFetch((call) => fetchHere(call.url, call.init));
  const model = createAgentProvider(snap).model;
  const state = openAttemptStreamState({ model, timeout: {}, idleMs: 60_000, diagnostics: { startedAt: Date.now(), callId: null, wakeId: "wake_1", candidateIndex: 0, attempt: 1, idleTimeoutMs: 60_000 } });
  const { seen, hooks } = recording();
  try {
    const output = await streamModelOnce({ model, tools: buildToolSet(TOOLS, TOOL_INPUT_SCHEMAS), system: "Be brief.", messages: MESSAGES, callOptions: { providerOptions: undefined, headers: undefined, reasoning: undefined }, askSummary: false }, state, hooks);
    return { output, seen };
  } finally {
    state.idle.cleanup();
  }
}

test("reasoning is heard once, as on this thread", async () => {
  const { provider, host } = setup();
  const req = request(anthropic(provider.url));
  await ready(host, req.candidate);
  const { seen, hooks } = recording();
  expect((await host.stream(req, hooks)).ok).toBe(true);
  expect(seen.reasoning).toBe((await inProcess(anthropic(provider.url), provider.fetchHere)).seen.reasoning);
  expect(seen.reasoning).toBe(1);
});

test("an attempt's end waits for a worker slow to answer it, and gets its diagnostics", async () => {
  const { provider, host } = setup({ spawn: (_spec, options) =>
    new Worker(PROBE_WORKER, { ...options, env: { ...options.env as Record<string, string>, MODEL_WORKER_PROBE_END_DELAY_MS: "2500" } }) });
  const req = request(snapshot(provider.url));
  await ready(host, req.candidate);
  expect((await host.stream(req, recording().hooks)).ok).toBe(true);
  const diagnostics = await host.endAttempt(req.attemptId, "succeeded");
  expect(diagnostics?.summary.status).toBe("succeeded");
  expect(diagnostics?.ttftMs).not.toBeNull();
}, 20_000);
