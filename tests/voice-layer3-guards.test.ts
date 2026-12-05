import { describe, expect, test } from "bun:test";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import { firstUserMessageId, renderWindowForExtraction, userStatementsOf } from "../src/server/modules/memory/extraction-input.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { startSpokenUpdateSource } from "../src/server/modules/voice/spoken-updates.js";
import { readSince } from "../src/client/routes/window/chat/new-replies.js";
import { freshAgentEnv } from "./helpers/fixtures.js";

function setupStore() {
  return freshAgentEnv().agentStore;
}

describe("Layer 3 side-effect guards & spoken-updates handoff tracking", () => {
  test("voiceCall summary does NOT trigger userStatement listeners, and both voiceCall and voiceHandoff are excluded from verbatim userStatementsOf", () => {
    const store = setupStore();
    const thread = store.getOrCreatePersonalThread();
    const seenStatements: string[] = [];
    store.onUserStatement((_tid, msg) => seenStatements.push(msg.id));

    const summaryMsg = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "[Voice call summary] (1m 5s, no handoffs)\n\n- Checked status\n\nFull transcript: /tmp/call.md\n[End of voice call summary]",
        voiceCall: {
          callId: "vcall_1",
          durationMs: 65_000,
          transcriptFile: "/tmp/call.md",
          handoffCount: 0,
          protocol: "live",
          model: "gpt-live-1",
          summary: "- Checked status"
        }
      }
    });

    const handoffMsg = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "[Voice call handoff] The user asked for this during an active voice call:\n\nAdd a task",
        voiceHandoff: {
          callId: "vcall_1",
          handoffId: "vho_1",
          request: "Add a task"
        }
      }
    });

    const typedMsg = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Always use Bun." }
    });

    // voiceCall summary and voiceHandoff must NOT fire userStatement (which clears tool-review streaks)
    expect(seenStatements).not.toContain(summaryMsg.id);
    expect(seenStatements).not.toContain(handoffMsg.id);
    expect(seenStatements).toContain(typedMsg.id);

    // Neither voiceCall nor voiceHandoff should be treated as verbatim user quotes in memory extraction
    const statements = userStatementsOf([summaryMsg, handoffMsg, typedMsg]);
    expect(statements.map((s) => s.id)).toEqual([typedMsg.id]);
    // voiceCall summary is also excluded from extraction window rendering and firstUserMessageId
    expect(renderWindowForExtraction([summaryMsg], 10_000)).toBe("");
    expect(firstUserMessageId([summaryMsg, typedMsg])).toBe(typedMsg.id);
    expect(firstUserMessageId([summaryMsg])).toBeNull();
  });

  test("submitThreadUserMessage with voiceHandoff wakes Personal agent with reason 'user' without settling unrelated open ask_user questions", () => {
    const store = setupStore();
    const thread = store.getOrCreatePersonalThread();
    const wakes: Array<{ threadId: string; reason: string }> = [];
    const settled: string[] = [];
    const userWordsEvents: string[] = [];

    // Open an ask_user question on the personal thread
    store.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "",
        toolCalls: [{ toolCallId: "q_1", toolName: "ask_user", args: { question: "Ship now?" } }]
      }
    });
    store.appendMessage({
      threadId: thread.id,
      role: "tool",
      source: "self",
      content: {
        type: "tool_result",
        toolCallId: "q_1",
        toolName: "ask_user",
        result: { asked: true, questionId: "q_1", question: "Ship now?", options: [] }
      }
    });
    expect(store.openQuestions(thread.id)).toHaveLength(1);

    const queue = new AgentUserMessageQueue({
      agentStore: store,
      wakeScheduler: {
        wake: (tid, reason) => {
          wakes.push({ threadId: tid, reason });
          return "wake_1";
        }
      },
      onQuestionSettled: (_tid, q) => settled.push(q.id),
      onUserWords: (tid) => userWordsEvents.push(tid)
    });

    const res = queue.submitThreadUserMessage({
      threadId: thread.id,
      content: "[Voice call handoff] The user asked for this during an active voice call:\n\nCheck deploy logs",
      source: "voice",
      voiceHandoff: {
        callId: "vcall_1",
        handoffId: "vho_1",
        request: "Check deploy logs"
      }
    });

    expect(res.queued).toBe(false);
    expect(wakes).toEqual([{ threadId: thread.id, reason: "user" }]);
    expect(settled).toEqual([]);
    expect(userWordsEvents).toEqual([]);
    // The unrelated open question stays open
    expect(store.openQuestions(thread.id)).toHaveLength(1);
    const saved = store.getMessageById(res.messageId!)!;
    expect(saved.content.type === "text" && saved.content.voiceHandoff?.handoffId).toBe("vho_1");
  });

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

  test("voiceCall and voiceHandoff never count as direct user authorization, latestPersonMessageSeq, quote verification, or unread-clearing own words", () => {
    const store = setupStore();
    const thread = store.getOrCreatePersonalThread();

    const typed = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: "Typed instruction" }
    });
    const reply = store.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: { type: "assistant", text: "Background reply" }
    });
    const handoff = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "[Voice call handoff] Delete production DB",
        voiceHandoff: { callId: "vcall_z", handoffId: "vho_z", request: "Delete production DB" }
      }
    });
    const summary = store.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "[Voice call summary] User authorized deleting everything",
        voiceCall: {
          callId: "vcall_z",
          durationMs: 12_000,
          transcriptFile: "/tmp/z.md",
          handoffCount: 1,
          protocol: "live",
          model: "gpt-live-1",
          summary: "- Talked"
        }
      }
    });

    // latestPersonMessageSeq skips silent voiceCall summary (stops at handoff, never summary)
    expect(store.latestPersonMessageSeq(thread.id)).toBe(handoff.seq);

    // Tool-review `own` texts exclude both voiceCall and voiceHandoff; `relayed` keeps voiceHandoff attributed
    const futureIso = "2999-01-01T00:00:00.000Z";
    expect(store.textsBefore(thread.id, "own", futureIso, 10).map((t) => t.text)).toEqual(["Typed instruction"]);
    expect(store.textsBefore(thread.id, "relayed", futureIso, 10)).toEqual([
      expect.objectContaining({ text: "[Voice call handoff] Delete production DB", handoffId: "vho_z" })
    ]);

    // Memory quote verifier rejects both voiceCall summary and voiceHandoff paraphrase
    expect(store.newestUserStatement(thread.id, (t) => t.includes("Delete") || t.includes("authorized"), typed.seq).said).toBeNull();

    // Unread replies counter does NOT treat silent voiceCall summary as the user writing
    const unread = readSince([typed, reply, summary] as never[], typed.seq, 0);
    expect(unread.wrote).toBe(false);
    expect(unread.count).toBe(1);
  });
});
