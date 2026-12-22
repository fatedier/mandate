import { expect, test } from "bun:test";
import { buildAgentRuntime } from "../src/server/runtime/agent-runtime.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import type { PostWakeInfo, WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";

// A sweep wake that fails before the manager reads anything (an unreachable
// provider) must not count as shown, or the sweep would never show it again.
async function failedSweepShowsAgain(
  failedWake: (env: ReturnType<typeof freshStoresEnv>, ownerThreadId: string) => { id: string }
): Promise<void> {
  const env = freshStoresEnv("md-sweep-runtime-error-");
  const armed: Array<{ ms: number; cb: () => void }> = [];
  const timers = {
    setTimeout: (cb: () => void, ms: number) => { const t = { ms, cb, unref() {} }; armed.push(t); return t; },
    clearTimeout: () => {}
  };
  let runtime: ReturnType<typeof buildAgentRuntime> | undefined;
  try {
    const projectId = seedProject(env.projects, { name: "project-1" });
    const workerId = seedWorker(env.workers, projectId, { name: "importer" });
    const owner = env.agentStore.createManagerThread("Importer rewrite");
    env.workers.setOwner(workerId, owner.id);
    const worker = env.agentStore.getOrCreateThread("worker", workerId);
    new PlanStore(env.store.db).update(workerId, { steps: [{ title: "Port the CSV reader" }] });
    runtime = testAgentRuntime(env, { managerSweep: { timers: timers as never } });
    const woken: Array<[string, string]> = [];
    (runtime.wakeScheduler as unknown as { wake: (threadId: string, reason: string) => string }).wake = (threadId, reason) => {
      woken.push([threadId, reason]);
      return `wk_${woken.length}`;
    };
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    const sweeps = () => woken.filter(([, reason]) => reason === "sweep");

    const turn = env.agentStore.createWake({ threadId: worker.id, reason: "user", triggerMessageId: null });
    env.agentStore.finishWake(turn.id, "finished");
    await deps.postWakeHook!(worker.id, stub<PostWakeInfo>({ wakeId: turn.id, status: "finished" }));
    armed.at(-1)!.cb();
    expect(sweeps()).toStrictEqual([[owner.id, "sweep"]]);

    const failed = failedWake(env, owner.id);
    env.agentStore.finishWake(failed.id, "error", "Model provider unreachable.");
    await deps.postWakeHook!(owner.id, stub<PostWakeInfo>({ wakeId: failed.id, status: "error" }));
    await deps.afterWakeReleasedHook!(owner.id);
    armed.at(-1)!.cb();
    expect(sweeps()).toStrictEqual([[owner.id, "sweep"], [owner.id, "sweep"]]);
  } finally {
    runtime?.dispose();
  }
}

test("so does a sweep recovered after a restart that ended in an error", async () => {
  await failedSweepShowsAgain((env, threadId) => env.agentStore.createWake({
    threadId,
    reason: "user",
    triggerMessageId: "msg_recovery",
    metadata: { recovery: { wakeIds: ["wake_before"], originalReason: "sweep", originalTriggerMessageId: null } }
  }));
});
