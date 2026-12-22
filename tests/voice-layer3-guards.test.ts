import { describe, expect, test } from "bun:test";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { startSpokenUpdateSource } from "../src/server/modules/voice/spoken-updates.js";
import { freshAgentEnv } from "./helpers/fixtures.js";

function setupStore() {
  return freshAgentEnv().agentStore;
}

describe("Layer 3 side-effect guards & spoken-updates handoff tracking", () => {
  test("spoken-updates announces tracked voiceHandoff wake outcomes and mid-call ask_user / toolReview pauses", () => {
    const sse = new AgentSseEmitter();
    const heard: Array<{ text: string; key?: string }> = [];
    const trackedWakes = new Set<string>(["wake_h1"]);

    let allowAgentPauses = true;
    const subscribe = startSpokenUpdateSource({
      sse,
      waiting: () => [],
      personalThreadId: () => "thr_personal",
      saidAfter: (query) => {
        if ("wakeId" in query && query.wakeId === "wake_h1") {
          return [{ key: "said:wake_h1", text: "I added the task to your board." }];
        }
        return [];
      },
      announceAgentPauses: true,
      isTrackedHandoffWake: (wakeId) => trackedWakes.has(wakeId),
      shouldAnnounceAgentPauses: () => allowAgentPauses
    });

    const stop = subscribe((text, key) => heard.push({ text, key }));

    // 1. Tracked handoff wake finishes -> spoken back!
    sse.emit(SSE_EVENTS.agentWakeFinished, { threadId: "thr_personal", wakeId: "wake_h1", status: "finished" });
    expect(heard).toEqual([{ text: "I added the task to your board.", key: "said:wake_h1" }]);

    // 2. Personal agent asks a question mid-call (isAgentQuestion: kind="agent", threadId=null)
    sse.emit(SSE_EVENTS.threadStatus, {
      threads: [],
      waiting: [{
        key: "agent:agent:input",
        kind: "agent",
        waiting: "input",
        threadId: null,
        threadTitle: null,
        workerId: null,
        workerName: null,
        text: "Should I merge the PR?",
        place: null
      }]
    });
    expect(heard.at(-1)?.text).toBe("The personal agent has a question waiting for you on screen: Should I merge the PR?");

    // 3. Personal agent pauses on a tool-call review hold mid-call (isAgentHeld: kind="agent", waiting="input", threadId!=null)
    sse.emit(SSE_EVENTS.threadStatus, {
      threads: [],
      waiting: [{
        key: "agent:held:thr_personal",
        kind: "agent",
        waiting: "input",
        threadId: "thr_personal",
        threadTitle: null,
        workerId: null,
        workerName: null,
        text: "Held back 3 times in a row by the tool-call review. Last: needs approval",
        place: null
      }]
    });
    expect(heard.at(-1)?.text).toBe("The personal agent paused a tool call for your review on screen.");

    // 4. Unrelated Personal agent turn (shouldAnnounceAgentPauses = false) suppresses agent pauses
    allowAgentPauses = false;
    const countBefore = heard.length;
    sse.emit(SSE_EVENTS.threadStatus, {
      threads: [],
      waiting: [{
        key: "agent:agent:input:2",
        kind: "agent",
        waiting: "input",
        threadId: null,
        threadTitle: null,
        workerId: null,
        workerName: null,
        text: "Unrelated question?",
        place: null
      }]
    });
    expect(heard.length).toBe(countBefore);
    stop();
  });

  test("wakeConsumedVoiceHandoff distinguishes a queued handoff's wake from an earlier active typed turn", () => {
    const store = setupStore();
    const thread = store.getOrCreatePersonalThread();

    // Active typed turn W1
    const typed1 = store.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Typed question" } });
    const w1 = store.createWake({ threadId: thread.id, reason: "user", triggerMessageId: typed1.id });
    store.appendMessage({ threadId: thread.id, wakeId: w1.id, role: "assistant", source: "self", content: { type: "assistant", text: "Typed reply" } });
    store.finishWake(w1.id, "finished");

    // Queued handoff flushes AFTER W1 finished, triggering W2
    const handoff = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "[Voice call handoff] Add task",
        voiceHandoff: { callId: "vcall_42", handoffId: "vho_1", request: "Add task" }
      }
    });
    const w2 = store.createWake({ threadId: thread.id, reason: "user", triggerMessageId: handoff.id });
    store.appendMessage({ threadId: thread.id, wakeId: w2.id, role: "assistant", source: "self", content: { type: "assistant", text: "Task added." } });
    store.finishWake(w2.id, "finished");

    // Subsequent unrelated typed turn W3
    const typed2 = store.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Thanks" } });
    const w3 = store.createWake({ threadId: thread.id, reason: "user", triggerMessageId: typed2.id });

    expect(store.wakeConsumedVoiceHandoff(thread.id, w1.id, "vcall_42")).toBe(false);
    expect(store.wakeConsumedVoiceHandoff(thread.id, w2.id, "vcall_42")).toBe(true);
    expect(store.wakeConsumedVoiceHandoff(thread.id, w2.id, "vcall_other")).toBe(false);
    expect(store.wakeConsumedVoiceHandoff(thread.id, w3.id, "vcall_42")).toBe(false);

    // Mid-wake handoff flushed between step 1 and step 2 of an already-running typed wake W3
    store.appendMessage({ threadId: thread.id, wakeId: w3.id, role: "assistant", source: "self", content: { type: "assistant", text: "Step 1" } });
    store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "[Voice call handoff] Mid-step request",
        voiceHandoff: { callId: "vcall_mid", handoffId: "vho_mid", request: "Mid-step request" }
      }
    });
    // Still running (e.g. pausing on ask_user / toolReview): already attributed to W3
    expect(store.wakeConsumedVoiceHandoff(thread.id, w3.id, "vcall_mid")).toBe(true);
    // After step 2 writes final reply and finishes: still attributed to W3
    store.appendMessage({ threadId: thread.id, wakeId: w3.id, role: "assistant", source: "self", content: { type: "assistant", text: "Step 2 done." } });
    store.finishWake(w3.id, "finished");
    expect(store.wakeConsumedVoiceHandoff(thread.id, w3.id, "vcall_mid")).toBe(true);
  });
});
