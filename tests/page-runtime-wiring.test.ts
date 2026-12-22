import { expect, spyOn, test } from "bun:test";
import type { buildAgentRuntime } from "../src/server/runtime/agent-runtime.js";
import type { PostWakeInfo, WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";

// The runtime publishes Personal agent's page when the personal agent's turn ends, and
// only then: a manager's turn never touches it.

/** A page whose publisher is the test's; its subagent hooks do nothing. */
function pageOf(publisher: { afterAgentTurn: () => void }) {
  return { dir: "/nonexistent/page", publisher: { afterSubagent: () => false, writeStarted: () => {}, ...publisher } };
}

function postWakeHookOf(runtime: ReturnType<typeof buildAgentRuntime>) {
  const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
  return deps.postWakeHook!;
}

test("a page that cannot be published never fails the personal agent's turn", async () => {
  const env = freshStoresEnv("md-page-runtime-throw-");
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    runtime = testAgentRuntime(env, { page: pageOf({ afterAgentTurn: () => { throw new Error("disk full"); } }) });
    const personal = env.agentStore.getOrCreatePersonalThread();
    const wake = env.agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: null });
    env.agentStore.finishWake(wake.id, "finished");
    await postWakeHookOf(runtime)(personal.id, stub<PostWakeInfo>({ wakeId: wake.id, status: "finished" }));
    expect(warn.mock.calls.map((c) => String(c[0]))).toContain("[page] publishing after the personal agent's turn failed: disk full");
  } finally {
    warn.mockRestore();
    runtime?.dispose();
  }
});
