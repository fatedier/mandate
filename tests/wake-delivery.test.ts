import { expect, test } from "bun:test";
import { deliverWakeMessage, type WakeDeliveryDeps, eventField } from "../src/server/modules/agent/wake-delivery.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";

function deps(env: ReturnType<typeof freshStoresEnv>, over: Partial<WakeDeliveryDeps> = {}) {
  const wakes: Array<{ threadId: string; reason: string; messageId: string | null }> = [];
  const d: WakeDeliveryDeps = {
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    onWake: (threadId, reason, messageId) => { wakes.push({ threadId, reason, messageId }); return "wake-1"; },
    isThreadBusy: () => false,
    ...over
  };
  return { d, wakes };
}

test("a retired thread is reported, a missing one is gone, and stillWanted false abandons", async () => {
  const env = freshStoresEnv("md-deliver-gone-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const retired = deps(env, { isThreadRetired: () => true }).d;
  expect(await deliverWakeMessage(retired, { threadId: thread.id, reason: "command-monitor", source: "command-monitor", messageId: null, render: () => "x" })).toEqual({ status: "retired" });
  const { d } = deps(env);
  expect(await deliverWakeMessage(d, { threadId: thread.id, reason: "command-monitor", source: "command-monitor", messageId: null, render: () => "x", stillWanted: () => false })).toEqual({ status: "abandoned" });
  expect(await deliverWakeMessage(d, { threadId: "thr_missing", reason: "command-monitor", source: "command-monitor", messageId: null, render: () => "x" })).toEqual({ status: "gone" });
});

// Every line break any reader honours: JS regexes (LF, CR, U+2028, U+2029)
// and splitlines-style readers (VT, FF, FS/GS/RS, NEL).
const LINE_BREAKS = /[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

test("an event field is one line whatever its value holds, its breaks left visible", () => {
  const value = "a\nb\r\nc\rd\ve\ff\x1cg\x1dh\x1ei\x85j\u2028k\u2029l";
  const out = eventField(value);
  expect(LINE_BREAKS.test(out)).toBe(false);
  expect(out).toBe("a\\nb\\nc\\nd\\u000be\\u000cf\\u001cg\\u001dh\\u001ei\\u0085j\\u2028k\\u2029l");
  expect(eventField("plain value")).toBe("plain value");
});
