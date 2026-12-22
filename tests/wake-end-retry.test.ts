import { expect, spyOn, test } from "bun:test";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { WakeLock } from "../src/server/modules/agent/wake-lock.js";
import { createTestWakeScheduler } from "./helpers/wake-scheduler.js";
import { createMockLLM } from "./helpers/mock-llm.js";
import { onCleanup } from "./helpers/cleanup.js";
import { tempDir } from "./helpers/temp.js";
import { testStore } from "./helpers/test-store.js";

// The database can refuse the write that ends a turn: an outside writer (an
// agent running sqlite3 on Mandate's database) holding it past the busy
// timeout. The turn then stayed "running" with nothing left to end it, and
// the failure surfaced as an unhandled rejection.


function fresh() {
  const store = testStore(tempDir("md-wake-end-"));
  onCleanup(() => store.db.close());
  return new AgentStore(store.db);
}

/** finishWake refused `refusals` times, as SQLite refuses a locked database;
 *  `onRefuse` runs at each refusal (a person pressing Stop meanwhile). */
function refuseFinish(agentStore: AgentStore, refusals: number, onRefuse?: (wakeId: string) => void) {
  const real = agentStore.finishWake.bind(agentStore);
  let left = refusals;
  const finish = spyOn(agentStore, "finishWake").mockImplementation((...args: Parameters<AgentStore["finishWake"]>) => {
    if (left > 0) {
      left--;
      onRefuse?.(args[0]);
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    }
    return real(...args);
  });
  onCleanup(() => finish.mockRestore());
  return finish;
}

async function runWake(
  agentStore: AgentStore,
  turns: Parameters<typeof createMockLLM>[0] = [{ text: "Done.", finishReason: "stop" }],
  hooks: { scheduler?: { cancelWake(wakeId: string): unknown }; ended?: string[] } = {}
) {
  const thread = agentStore.getOrCreateThread("worker", `wkr-${Math.random().toString(36).slice(2)}`);
  const ask = agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "go" } });
  const events: Array<{ name: string; data: { status?: string } }> = [];
  const lock = new WakeLock();
  const { wakeAndWait, scheduler } = createTestWakeScheduler({
    agentStore, lock,
    postWakeHook: (_threadId, info) => { hooks.ended?.push(info.status); },
    llmModel: createMockLLM(turns),
    sse: { emit: (name, data) => events.push({ name, data: data as { status?: string } }) },
    wakeEndRetryDelaysMs: [1, 1, 1, 1]
  });
  hooks.scheduler = scheduler;
  const wakeId = await wakeAndWait(thread.id, "user", ask.id);
  return { thread, wakeId, events, lock };
}

test("a turn whose end the database refuses for a while still ends: the row is finished and the page hears it once", async () => {
  const agentStore = fresh();
  const finish = refuseFinish(agentStore, 2);
  const { wakeId, events } = await runWake(agentStore);
  expect(finish).toHaveBeenCalledTimes(3);
  expect(agentStore.getWakeById(wakeId)?.status).toBe("finished");
  expect(events.filter((e) => e.name === "agentWakeFinished").map((e) => e.data.status)).toStrictEqual(["finished"]);
});

test("a turn whose end the database keeps refusing is logged, not thrown, and its thread is let go", async () => {
  const agentStore = fresh();
  const finish = refuseFinish(agentStore, Number.POSITIVE_INFINITY);
  const logged = spyOn(console, "error").mockImplementation(() => {});
  onCleanup(() => logged.mockRestore());
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  onCleanup(() => process.off("unhandledRejection", onUnhandled));

  const { thread, lock } = await runWake(agentStore);
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Five tries in all; then the log says so, and nothing escapes.
  expect(finish).toHaveBeenCalledTimes(5);
  expect(unhandled).toStrictEqual([]);
  expect(logged.mock.calls.some((call) => String(call[0]).includes("could not be ended"))).toBe(true);
  // The thread is not held: Stop, or the next start, closes the row.
  expect(lock.isHeld(thread.id)).toBe(false);
});
