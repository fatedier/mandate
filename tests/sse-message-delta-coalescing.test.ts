import { beforeEach, describe, expect, jest, test } from "bun:test";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { SseEvent } from "../src/shared/api-contracts.js";
import type { WorkItemDto } from "../src/shared/api/work-items.js";
import { fakeClock } from "./helpers/fake-clock.js";

// The windows run on the fake clock: each test moves it by hand.
beforeEach(() => fakeClock());

/**
 * Every delta carries `totalText` — the whole reply so far — which is what lets
 * a client that joined mid-stream catch up, and what made one event per
 * fragment quadratic in the length of the reply: the events sent come to
 * many times the text they carry, and a long reply is the worst of it.
 */

const THROTTLE = 20;

function harness() {
  const seen: SseEvent[] = [];
  const emitter = new AgentSseEmitter({ messageDeltaThrottleMs: THROTTLE });
  emitter.addSink((e) => seen.push(e));
  const delta = (totalText: string, wakeId = "wake-1") =>
    emitter.emit("agentMessageDelta", {
      threadId: "thr-1",
      wakeId,
      deltaText: totalText.slice(-1),
      totalText
    });
  const texts = () =>
    seen
      .filter((e) => e.event === "agentMessageDelta")
      .map((e) => (e.data as { totalText: string }).totalText);
  return { emitter, seen, delta, texts };
}

const tick = (ms: number) => { jest.advanceTimersByTime(ms); };

describe("agentMessageDelta coalescing", () => {

  test("a burst collapses to the first and the latest", () => {
    const h = harness();
    for (const t of ["H", "He", "Hel", "Hell", "Hello"]) h.delta(t);
    expect(h.texts()).toStrictEqual(["H"]);

    tick(THROTTLE - 1);
    expect(h.texts()).toStrictEqual(["H"]);
    tick(1);
    expect(h.texts()).toStrictEqual(["H", "Hello"]);
  });

});

describe("flushMessageDelta", () => {
  // The reason the flush exists: the client clears its streaming bubble when
  // the finished message lands, and a late delta would set it again — showing
  // the finished reply twice, once as a message and once as a stream with no
  // end.
  test("sends what is still coalesced, immediately", () => {
    const h = harness();
    h.delta("Hel");
    h.delta("Hello");
    expect(h.texts()).toEqual(["Hel"]);

    h.emitter.flushMessageDelta("thr-1", "wake-1");
    expect(h.texts()).toEqual(["Hel", "Hello"]);
  });
});

describe("what coalescing must not change", () => {

  test("other events are never coalesced", () => {
    const h = harness();
    for (let i = 0; i < 3; i++) {
      h.emitter.emit("agentWakeStarted", {
        threadId: "thr-1",
        wakeId: `w${i}`,
        reason: "user",
        startedAt: "2026-10-03T00:00:00.000Z"
      });
    }
    expect(h.seen.filter((e) => e.event === "agentWakeStarted")).toHaveLength(3);
  });
});

const TEST_THROTTLE_MS = 1;

function makeItem(id: string, lastActivityAt: string): WorkItemDto {
  return {
    id, workerId: "f", projectId: "p", title: "t",
    lastActivityAt, createdAt: lastActivityAt, updatedAt: lastActivityAt,
    failedAt: null, failedMessage: null, failedKind: null
  };
}

function makeEmitter() {
  return new AgentSseEmitter({ workItemUpdateThrottleMs: TEST_THROTTLE_MS });
}

function waitForThrottleWindow() {
  jest.advanceTimersByTime(TEST_THROTTLE_MS);
}

describe("workItemUpdated throttling", () => {
  test("workItemUpdated: trailing emit after window with another burst restarts", async () => {
    const emitter = makeEmitter();
    const received: WorkItemDto[] = [];
    emitter.addSink((e) => {
      if (e.event === "workItemUpdated") received.push(e.data.item);
    });
    emitter.emit("workItemUpdated", { item: makeItem("wi-1", "a") });
    emitter.emit("workItemUpdated", { item: makeItem("wi-1", "b") });
    waitForThrottleWindow();
    expect(received.length).toBe(2);
    // After window, a new emit fires immediately again.
    emitter.emit("workItemUpdated", { item: makeItem("wi-1", "c") });
    expect(received.length).toBe(3);
  });
});

// The stall watch times every event the emitter sends, a coalesced delta and a
// throttled work item included: their sinks serialize and patch synchronously.
test("every event sent is timed for the stall watch, deltas and work items included", async () => {
  const labels: string[] = [];
  const emitter = new AgentSseEmitter({ messageDeltaThrottleMs: THROTTLE, workItemUpdateThrottleMs: THROTTLE, stall: { run: (label, fn) => { labels.push(label); return fn(); } } });
  emitter.addSink(() => {});
  emitter.emit("agentMessageDelta", { threadId: "thr-1", wakeId: "wake-1", deltaText: "a", totalText: "a" });
  emitter.emit("agentMessageDelta", { threadId: "thr-1", wakeId: "wake-1", deltaText: "b", totalText: "ab" });
  emitter.emit("workItemUpdated", { item: { id: "wi-1" } as WorkItemDto });
  emitter.emit("agentWakeFinished", { threadId: "thr-1", wakeId: "wake-1" } as never);
  jest.advanceTimersByTime(THROTTLE * 3);
  expect(labels).toEqual(["sse agentMessageDelta", "sse workItemUpdated", "sse agentMessageDelta", "sse agentWakeFinished"]);
});
