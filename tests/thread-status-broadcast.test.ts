import { afterEach, expect, test } from "bun:test";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { startThreadStatusBroadcast } from "../src/server/modules/personal/thread-status-broadcast.js";
import { SSE_EVENTS, type SseEvent } from "../src/shared/api-contracts.js";
import type { ThreadStatusSnapshotDto } from "../src/shared/api/thread-status.js";
import { readSse } from "./helpers/sse.js";
import { createStatusHolder } from "../src/server/modules/personal/thread-status-broadcast.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import type { WakeScheduler } from "../src/server/modules/agent/wake-loop.js";
const stops: Array<() => void> = [];
const streams: Array<ReturnType<typeof readSse>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await Promise.all(streams.splice(0).map((stream) => stream.close()));
});

const quiet: ThreadStatusSnapshotDto = { threads: [{ threadId: "t1", state: "idle" }], waiting: [] };
const working: ThreadStatusSnapshotDto = { threads: [{ threadId: "t1", state: "working" }], waiting: [] };
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function start(compute: () => ThreadStatusSnapshotDto, over: { minIntervalMs?: number; scopeOf?: (threadId: string) => string | null } = {}) {
  const sse = new AgentSseEmitter();
  const sent: ThreadStatusSnapshotDto[] = [];
  stops.push(sse.addSink((e: SseEvent) => { if (e.event === SSE_EVENTS.threadStatus) sent.push(e.data as ThreadStatusSnapshotDto); }));
  const broadcast = startThreadStatusBroadcast({ sse, compute, minIntervalMs: 0, ...over });
  stops.push(broadcast.stop);
  return { sse, sent, broadcast };
}

const wakeStarted = { threadId: "t1", wakeId: "w1", scope: "manager", reason: "user", startedAt: "2026-09-27T12:00:00.000Z" };

test("a changed snapshot is sent once; an unchanged one is not sent again", async () => {
  let next = quiet;
  const { sse, sent, broadcast } = start(() => next);
  next = working;
  sse.emit(SSE_EVENTS.agentWakeStarted, wakeStarted as never);
  await settle();
  sse.emit(SSE_EVENTS.agentWakeStarted, wakeStarted as never);
  await settle();
  expect(sent).toStrictEqual([working]);
  expect(broadcast.current()).toEqual(working);
});

test("a holder is quiet until a broadcast is attached, then pokes it", async () => {
  const holder = createStatusHolder();
  holder.poke();
  let next = quiet;
  const { sent, broadcast } = start(() => next);
  holder.attach(broadcast);
  next = working;
  holder.poke();
  await settle();
  expect(sent).toStrictEqual([working]);
});

// A subagent's turn writes many rows a second into its own hidden thread;
// none of them is a thread's state or something waiting on the user (its
// parent hears of it through its task's own events).
test("a subagent's own messages and turns do not recompute", async () => {
  let computes = 0;
  const { sse } = start(() => { computes++; return quiet; }, { scopeOf: (id) => (id === "sub_1" ? "subagent" : "manager") });
  sse.emit(SSE_EVENTS.agentMessageAppended, { threadId: "sub_1", message: {} } as never);
  sse.emit(SSE_EVENTS.agentWakeStarted, { ...wakeStarted, threadId: "sub_1", scope: "subagent" } as never);
  await settle();
  expect(computes).toBe(1);
  sse.emit(SSE_EVENTS.agentMessageAppended, { threadId: "t1", message: {} } as never);
  await settle();
  expect(computes).toBe(2);
});

test("stopping cancels a recompute that was due, and schedules no more", async () => {
  let computes = 0;
  const { sse, broadcast } = start(() => { computes++; return quiet; });
  sse.emit(SSE_EVENTS.agentWakeStarted, wakeStarted as never);
  broadcast.stop();
  broadcast.poke();
  await settle();
  expect(computes).toBe(1);
});

// Every try to start what a message queued failed: nothing will run, and
// nothing else says so.
test("the runtime pokes the status when it gives up starting a thread's next turn", async () => {
  const env = freshStoresEnv("md-status-abandoned-");
  let pokes = 0;
  const runtime = testAgentRuntime(env, { status: { poke: () => { pokes++; } } });
  try {
    const thread = env.agentStore.createManagerThread("Release notes");
    const deps = (runtime.wakeScheduler as unknown as { deps: ConstructorParameters<typeof WakeScheduler>[0] }).deps;
    deps.onFollowUpAbandoned!(thread.id);
    expect(pokes).toBe(1);
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});

test("a change to a waiting queue is published: a manager's thread, or the personal agent's card and the status (its questions answered or skipped behind its turn)", async () => {
  const { publishQueueChange } = await import("../src/server/modules/personal/personal-agent-service.js");
  const calls: string[] = [];
  const scopes: Record<string, string> = { m1: "manager", g1: "personal" };
  const onChange = publishQueueChange({
    managerThreads: { publish: (threadId: string) => { calls.push(`thread ${threadId}`); return scopes[threadId] === "manager"; } },
    agentStore: { getThreadById: (threadId: string) => (scopes[threadId] ? { scope: scopes[threadId] } : null) } as never,
    personalAgent: { publish: () => { calls.push("agent"); return {} as never; } },
    status: { poke: () => { calls.push("status"); } }
  });
  onChange("m1");
  expect(calls).toStrictEqual(["thread m1"]);
  calls.length = 0;
  onChange("g1");
  expect(calls).toStrictEqual(["thread g1", "agent", "status"]);
});
