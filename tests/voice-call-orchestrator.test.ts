import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { VoiceCallStore } from "../src/server/modules/voice/voice-call-store.js";
import { VoiceCallOrchestrator, type VoiceCallClientEvents } from "../src/server/modules/voice/voice-call-orchestrator.js";
import { reconcileAbandonedVoiceCalls } from "../src/server/app/voice.js";
import { VoiceSessionGateway } from "../src/server/modules/voice/voice-gateway.js";
import type { VoiceFrontEvents, VoiceFrontSession, VoiceReplayTurn } from "../src/server/modules/voice/voice-front.js";
import { VoiceLiveActivityTracker } from "../src/server/modules/voice/voice-live-activity.js";
import { VOICE_CLIENT_MESSAGES, VOICE_SERVER_MESSAGES } from "../src/shared/api/voice.js";
import { tempDir } from "./helpers/temp.js";

function noopClientEvents(overrides: Partial<VoiceCallClientEvents> = {}): VoiceCallClientEvents {
  return {
    onAudio: () => {},
    onTranscript: () => {},
    onOutputActive: () => {},
    onAssistantState: () => {},
    onCallEntry: () => {},
    onError: () => {},
    onClose: () => {},
    onReconnecting: () => {},
    onResumed: () => {},
    ...overrides
  };
}

function makeFakeFront() {
  let lastEvents: VoiceFrontEvents | null = null;
  let lastReplayTurns: readonly VoiceReplayTurn[] | undefined;
  const commentary: Array<{ text: string; delegationId?: string | null }> = [];
  const thinking: Array<{ text: string; delegationId?: string | null }> = [];
  const toolOutputs: Array<{ outputs: ReadonlyArray<{ callId: string; output: string }>; triggerResponse: boolean }> = [];
  const mutedCalls: boolean[] = [];
  let openCount = 0;

  const openFront = async (
    events: VoiceFrontEvents,
    replayTurns?: readonly VoiceReplayTurn[]
  ): Promise<VoiceFrontSession> => {
    openCount += 1;
    lastEvents = events;
    lastReplayTurns = replayTurns;
    return {
      model: "gpt-live-1",
      sendAudio: () => {},
      setMuted: (m) => mutedCalls.push(m),
      deliverCommentary: async (c) => {
        commentary.push({ text: c.text, delegationId: c.delegationId });
        c.onDelivered?.();
      },
      deliverThinking: async (t) => { thinking.push({ text: t.text, delegationId: t.delegationId }); },
      submitToolOutputs: (outputs, opts) => {
        toolOutputs.push({ outputs, triggerResponse: opts?.triggerResponse !== false });
      },
      close: async () => ({ usageSeconds: 14.2 })
    };
  };

  return {
    openFront,
    commentary,
    thinking,
    toolOutputs,
    mutedCalls,
    getEvents: () => lastEvents!,
    getReplayTurns: () => lastReplayTurns,
    getOpenCount: () => openCount
  };
}

function makeMockWs() {
  const sent: Array<Record<string, unknown>> = [];
  let closed = false;
  return {
    sent,
    isClosed: () => closed,
    ws: {
      send: (raw: string) => sent.push(JSON.parse(raw) as Record<string, unknown>),
      close: () => { closed = true; }
    } as never
  };
}

describe("VoiceCallOrchestrator & activation-scoped VoiceSessionGateway (Live-only)", () => {
  function voiceEnv(prefix: string) {
    const { store, agentStore } = freshAgentEnv();
    const callStore = new VoiceCallStore(store.db);
    const archiveDir = tempDir(prefix);
    const thread = agentStore.getOrCreatePersonalThread();
    const defaults = {
      personalThreadId: thread.id, agentStore, callStore, archiveDir, sse: new AgentSseEmitter(),
      timeZone: "UTC", model: "gpt-live-1", voice: "marin", idleTimeoutMs: 0, maxSessionMs: 0
    };
    return { store, thread, agentStore, callStore, archiveDir, defaults };
  }

  function buildEnv(opts: { assistantAnswer?: string; disconnectGraceMs?: number } = {}) {
    const { defaults, agentStore, thread } = voiceEnv("md-voice-orch-");
    const fakeFront = makeFakeFront();

    const gateway = new VoiceSessionGateway({
      disconnectGraceMs: opts.disconnectGraceMs ?? 120,
      buildCall: ({ activationId }) => {
        return new VoiceCallOrchestrator({
          activationId,
          ...defaults,
          openFront: (events, replayTurns) => fakeFront.openFront(events, replayTurns),
          handleDelegation: async (input) => {
            input.onToolStart?.("waiting_on_you", {});
            input.onToolEnd?.("waiting_on_you", true, "Nothing waiting");
            return {
              spokenText: opts.assistantAnswer ?? "Nothing is waiting on you right now.",
              stale: false,
              hadHandoff: false
            };
          },
          summarizeCall: async () => "- Checked waiting items",
          fastAckThresholdMs: 400
        });
      }
    });

    return { agentStore, fakeFront, thread, gateway };
  }

  test("Live delegation records call entries (NOT agent_messages), suppresses auto-ack on fast answer, and posts ONE silent summary on explicit stop", async () => {
    const env = buildEnv();
    const sock = makeMockWs();
    const handlers = env.gateway.createHandlers({ activationId: "act_1" });
    await handlers.onOpen({}, sock.ws);

    const ready = sock.sent.find((m) => m.type === VOICE_SERVER_MESSAGES.ready)!;
    const callId = ready.callId as string;
    expect(callId.startsWith("vcall_")).toBe(true);
    expect(ready.model).toBe("gpt-live-1");

    // Mute forwards to Layer 1
    await handlers.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.mute, muted: true }) });
    expect(env.fakeFront.mutedCalls).toEqual([true]);

    // User speaks & Layer 1 delegates
    env.fakeFront.getEvents().onTranscript({ speaker: "user", text: "What is waiting on me?", isFinal: true });
    env.fakeFront.getEvents().onDelegation({ delegationId: "del_1" });
    await new Promise((r) => setTimeout(r, 30));

    // Fast reply suppresses Live auto-ack with empty thinking append + commentary
    expect(env.fakeFront.thinking).toEqual([{ text: "", delegationId: "del_1" }]);
    expect(env.fakeFront.commentary).toEqual([{ text: "Nothing is waiting on you right now.", delegationId: "del_1" }]);

    // During call, raw transcript is NOT written to Personal agent main thread
    expect(env.agentStore.getActiveMessages(env.thread.id)).toHaveLength(0);

    // Explicit stop triggers immediate archive + 1 silent Voice call summary card
    await handlers.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.stop }) });
    await new Promise((r) => setTimeout(r, 30));

    const msgs = env.agentStore.getActiveMessages(env.thread.id);
    expect(msgs).toHaveLength(1);
    const content = msgs[0]!.content;
    expect(content.type).toBe("text");
    if (content.type === "text") {
      expect(content.voiceCall?.callId).toBe(callId);
      expect(content.voiceCall?.summary).toBe("- Checked waiting items");
      expect(fs.existsSync(content.voiceCall!.transcriptFile)).toBe(true);
    }
  });

  test("transient WS drop without stop keeps the same callId across reconnect within grace window and replays recent turns", async () => {
    const env = buildEnv({ disconnectGraceMs: 200 });
    const sock1 = makeMockWs();
    const h1 = env.gateway.createHandlers({ activationId: "act_reconn" });
    await h1.onOpen({}, sock1.ws);
    const callId1 = sock1.sent.find((m) => m.type === VOICE_SERVER_MESSAGES.ready)!.callId as string;

    env.fakeFront.getEvents().onTranscript({ speaker: "user", text: "Check open tasks", isFinal: true });
    env.fakeFront.getEvents().onTranscript({ speaker: "assistant", text: "You have two open tasks.", isFinal: true });

    // Network blip: onClose WITHOUT explicit stop
    await h1.onClose();
    await new Promise((r) => setTimeout(r, 40));
    expect(env.agentStore.getActiveMessages(env.thread.id)).toHaveLength(0);

    // Reconnect with same activationId -> same callId + replay turns seeded into Layer 1
    const sock2 = makeMockWs();
    const h2 = env.gateway.createHandlers({ activationId: "act_reconn" });
    await h2.onOpen({}, sock2.ws);
    const callId2 = sock2.sent.find((m) => m.type === VOICE_SERVER_MESSAGES.ready)!.callId as string;
    expect(callId2).toBe(callId1);
    expect(env.fakeFront.getReplayTurns()).toEqual([
      { role: "user", text: "Check open tasks" },
      { role: "assistant", text: "You have two open tasks." }
    ]);

    await h2.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.stop }) });
    await new Promise((r) => setTimeout(r, 30));
    expect(env.agentStore.getActiveMessages(env.thread.id)).toHaveLength(1);
  });

  test("hang-up flushes buffered user transcripts before counting/summarizing, queues spoken updates across detach, and sums cumulative usage", async () => {
    const { defaults, agentStore, callStore, thread } = voiceEnv("md-voice-flush-");

    let sessionNum = 0;
    let currentEvents: VoiceFrontEvents | null = null;
    const deliveredUpdates: string[] = [];
    let emitSpokenUpdate: ((text: string, key?: string) => void) | null = null;

    const gateway = new VoiceSessionGateway({
      disconnectGraceMs: 200,
      buildCall: ({ activationId }) => new VoiceCallOrchestrator({
        activationId,
        ...defaults,
        openFront: async (events) => {
          sessionNum += 1;
          currentEvents = events;
          const myNum = sessionNum;
          return {
            model: "gpt-live-1",
            sendAudio: () => {},
            setMuted: () => {},
            deliverCommentary: async ({ text, onDelivered }) => {
              deliveredUpdates.push(text);
              onDelivered?.();
            },
            deliverThinking: async () => {},
            close: async () => {
              if (myNum === 3) {
                events.onTranscript({ speaker: "user", text: "Last second request", isFinal: true });
              }
              return { usageSeconds: myNum === 1 ? 60 : 5 };
            }
          };
        },
        handleDelegation: async () => ({ spokenText: "Ok", stale: false, hadHandoff: false }),
        summarizeCall: async () => "- Handled last-second request",
        subscribeSpokenUpdates: (cb) => {
          emitSpokenUpdate = cb;
          return () => { emitSpokenUpdate = null; };
        }
      })
    });

    const sock1 = makeMockWs();
    const h1 = gateway.createHandlers({ activationId: "act_flush" });
    await h1.onOpen({}, sock1.ws);
    const callId = sock1.sent.find((m) => m.type === VOICE_SERVER_MESSAGES.ready)!.callId as string;

    // Replacement socket opens before old socket closes; late close of sock1 must NOT detach sock2
    const sock2 = makeMockWs();
    const h2 = gateway.createHandlers({ activationId: "act_flush" });
    await h2.onOpen({}, sock2.ws);
    await h1.onClose();

    // Detach sock2, emit spoken update during grace, then reattach sock3 -> delivered on resume
    await h2.onClose();
    emitSpokenUpdate!("Handoff finished while reconnecting.", "said:w_reconn");
    expect(deliveredUpdates).toEqual([]);

    const sock3 = makeMockWs();
    const h3 = gateway.createHandlers({ activationId: "act_flush" });
    await h3.onOpen({}, sock3.ws);
    expect(deliveredUpdates).toEqual(["Handoff finished while reconnecting."]);

    currentEvents!.onTranscript({ speaker: "user", text: "Last second ", isFinal: false });
    await h3.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.stop }) });

    const detail = callStore.getCall(callId)!;
    expect(detail.call.status).toBe("ended");
    expect(detail.call.endReason).toBe("user-stop");
    expect(detail.call.usageSeconds).toBe(70);
    expect(detail.entries.some((e) => e.kind === "user" && e.text === "Last second request")).toBe(true);
    expect(agentStore.getActiveMessages(thread.id)).toHaveLength(1);
  });

  test("Stop during handshake cancels immediately, and stale delegation awaiting deliverThinking is dropped when superseded", async () => {
    const { defaults, store } = voiceEnv("md-voice-race-");

    // 1. Stop during pending openFront handshake ends call immediately as user-stop
    let releaseHandshake!: () => void;
    let resolveEntered!: () => void;
    const handshakeEntered = new Promise<void>((res) => { resolveEntered = res; });
    let handshakeAborted = false;
    const gwStop = new VoiceSessionGateway({
      disconnectGraceMs: 5_000,
      buildCall: ({ activationId }) => new VoiceCallOrchestrator({
        activationId,
        ...defaults,
        openFront: async (_events, _replay, signal) => {
          signal?.addEventListener("abort", () => { handshakeAborted = true; });
          const wait = new Promise<void>((res) => { releaseHandshake = res; });
          resolveEntered();
          await wait;
          throw new Error("aborted");
        },
        handleDelegation: async () => ({ spokenText: "", stale: false, hadHandoff: false }),
        summarizeCall: async () => ""
      })
    });

    const sockPending = makeMockWs();
    const hPending = gwStop.createHandlers({ activationId: "act_stop_mid_open" });
    const opening = hPending.onOpen({}, sockPending.ws);
    await handshakeEntered;
    await hPending.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.stop }) });
    releaseHandshake();
    await opening;
    expect(handshakeAborted).toBe(true);
    const latestCalls = store.db.prepare("select end_reason, status from voice_calls where activation_id = ?").get("act_stop_mid_open") as { end_reason: string; status: string };
    expect(latestCalls).toEqual({ end_reason: "user-stop", status: "ended" });

    // 2. Stale delegation awaiting deliverThinking ack never emits commentary out of order
    const commentaryOrder: string[] = [];
    let releaseFirstThinking!: () => void;
    let firstThinkingStarted = false;
    let frontEventsRef: VoiceFrontEvents | null = null;
    const orch = new VoiceCallOrchestrator({
      activationId: "act_order",
      ...defaults,
      fastAckThresholdMs: 10_000,
      openFront: async (events) => {
        frontEventsRef = events;
        return {
          model: "gpt-live-1",
          sendAudio: () => {},
          setMuted: () => {},
          deliverThinking: async ({ delegationId }) => {
            if (delegationId === "del_1") {
              firstThinkingStarted = true;
              await new Promise<void>((res) => { releaseFirstThinking = res; });
            }
          },
          deliverCommentary: async ({ text, onDelivered }) => {
            commentaryOrder.push(text);
            onDelivered?.();
          },
          close: async () => ({})
        };
      },
      handleDelegation: async ({ delegationId }) => ({
        spokenText: delegationId === "del_1" ? "First stale answer" : "Second fresh answer",
        stale: false,
        hadHandoff: false
      }),
      summarizeCall: async () => ""
    });

    await orch.attach(noopClientEvents());
    frontEventsRef!.onTranscript({ speaker: "user", text: "First question", isFinal: true });
    frontEventsRef!.onDelegation({ delegationId: "del_1" });
    await new Promise((r) => setTimeout(r, 15));
    expect(firstThinkingStarted).toBe(true);
    frontEventsRef!.onTranscript({ speaker: "user", text: "Second question", isFinal: true });
    frontEventsRef!.onDelegation({ delegationId: "del_2" });
    await new Promise((r) => setTimeout(r, 15));
    releaseFirstThinking();
    await new Promise((r) => setTimeout(r, 15));
    expect(commentaryOrder).toEqual(["Second fresh answer"]);
    await orch.endCall("user-stop");
  });

  test("ended activationId retries never hijack active call, mid-reconnect delegation delivers as update, and persisted ended activation rejects stale device after restart", async () => {
    const { defaults, callStore, thread } = voiceEnv("md-voice-takeover-");

    let attachCount = 0;
    const gw = new VoiceSessionGateway({
      disconnectGraceMs: 200,
      buildCall: ({ activationId }) => new VoiceCallOrchestrator({
        activationId,
        ...defaults,
        openFront: async () => {
          attachCount += 1;
          return {
            model: "gpt-live-1",
            sendAudio: () => {},
            setMuted: () => {},
            deliverCommentary: async () => {},
            deliverThinking: async () => {},
            close: async () => ({})
          };
        },
        handleDelegation: async () => ({ spokenText: "", stale: false, hadHandoff: false }),
        summarizeCall: async () => ""
      })
    });

    const phoneSock = makeMockWs();
    const hPhone = gw.createHandlers({ activationId: "act_phone" });
    await hPhone.onOpen({}, phoneSock.ws);

    const deskSock = makeMockWs();
    const hDesk = gw.createHandlers({ activationId: "act_desk" });
    await hDesk.onOpen({}, deskSock.ws);
    expect(phoneSock.sent.some((m) => m.type === VOICE_SERVER_MESSAGES.superseded)).toBe(true);

    // Phone auto-retries with old ended activationId -> rejected, desktop untouched
    const phoneRetrySock = makeMockWs();
    const hPhoneRetry = gw.createHandlers({ activationId: "act_phone" });
    await hPhoneRetry.onOpen({}, phoneRetrySock.ws);
    expect(phoneRetrySock.sent.some((m) => m.type === VOICE_SERVER_MESSAGES.superseded)).toBe(true);
    expect(deskSock.isClosed()).toBe(false);
    expect(attachCount).toBe(2);

    // Delegation finishing across reconnect delivers as ordinary update (delegationId: null)
    let releaseLookup!: () => void;
    let firstEvents: VoiceFrontEvents | null = null;
    const session2Commentaries: Array<{ text: string; delegationId?: string | null }> = [];
    let sessionNo = 0;
    const orch = new VoiceCallOrchestrator({
      activationId: "act_reconn_del",
      ...defaults,
      openFront: async (events) => {
        sessionNo += 1;
        if (sessionNo === 1) firstEvents = events;
        const myNo = sessionNo;
        return {
          model: "gpt-live-1",
          sendAudio: () => {},
          setMuted: () => {},
          deliverCommentary: async (c) => {
            if (myNo === 2) {
              session2Commentaries.push({ text: c.text, delegationId: c.delegationId });
              c.onDelivered?.();
            }
          },
          deliverThinking: async () => {},
          close: async () => ({})
        };
      },
      handleDelegation: async () => {
        await new Promise<void>((res) => { releaseLookup = res; });
        return { spokenText: "Three tasks are open.", stale: false, hadHandoff: false };
      },
      summarizeCall: async () => ""
    });

    await orch.attach(noopClientEvents());
    firstEvents!.onTranscript({ speaker: "user", text: "Check tasks", isFinal: true });
    firstEvents!.onDelegation({ delegationId: "old_del_1" });
    await new Promise((r) => setTimeout(r, 10));
    await orch.detach();
    await orch.attach(noopClientEvents());
    releaseLookup();
    await new Promise((r) => setTimeout(r, 15));
    expect(session2Commentaries).toEqual([{ text: "Three tasks are open.", delegationId: null }]);
    await orch.endCall("user-stop");
    await hDesk.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.stop }) });

    // Persisted terminal activation ID rejects stale device retry in a fresh gateway after restart
    const endedCall = callStore.createCall({
      activationId: "act_stale_after_restart",
      personalThreadId: thread.id,
      model: "gpt-live-1",
      voice: "marin"
    });
    callStore.finalizeCall(endedCall.id, { status: "ended", endReason: "superseded", durationMs: 5_000 });
    expect(callStore.getLatestActivationOutcome("act_stale_after_restart")).toBe("superseded");

    let builtFresh = 0;
    const freshGw = new VoiceSessionGateway({
      buildCall: () => {
        builtFresh += 1;
        throw new Error("should not build call for persisted superseded activation");
      },
      lookupEndedActivation: (id) => callStore.getLatestActivationOutcome(id)
    });
    const staleWs = makeMockWs();
    const staleHandler = freshGw.createHandlers({ activationId: "act_stale_after_restart" });
    await staleHandler.onOpen({}, staleWs.ws);
    expect(builtFresh).toBe(0);
    expect(staleWs.sent.some((m) => m.type === VOICE_SERVER_MESSAGES.superseded)).toBe(true);
  });

  test("stale delegation without new user speech is skipped; superseded delegation blocks handoff; Live mute zeroes PCM; unacked commentary retries on reconnect; recoverable errors keep call alive", async () => {
    const { defaults } = voiceEnv("md-voice-live-");

    const sessionEvents: VoiceFrontEvents[] = [];
    const sentAudioBySession: Array<Array<Uint8Array>> = [];
    const deliveredCommentary: Array<{ sessionIdx: number; delegationId: string | null | undefined; text: string }> = [];
    const clientErrors: Array<{ message: string; recoverable?: boolean }> = [];
    const dispatches: string[] = [];
    let ackOnSession0 = true;
    let releaseFirstHandoff: (() => void) | null = null;
    let enteredFirstHandoff: (() => void) | null = null;
    let holdNextHandoff = false;

    const orch = new VoiceCallOrchestrator({
      activationId: "act_live_invariants",
      ...defaults,
      fastAckThresholdMs: 0,
      openFront: async (events) => {
        const idx = sessionEvents.length;
        sessionEvents.push(events);
        const audioLog: Uint8Array[] = [];
        sentAudioBySession.push(audioLog);
        return {
          model: "gpt-live-1",
          sendAudio: (frame) => { audioLog.push(new Uint8Array(frame.pcm)); },
          setMuted: () => {},
          deliverCommentary: async ({ text, delegationId, onDelivered }) => {
            deliveredCommentary.push({ sessionIdx: idx, delegationId, text });
            if (idx > 0 || ackOnSession0) onDelivered?.();
          },
          deliverThinking: async () => {},
          close: async () => ({})
        };
      },
      handleDelegation: async ({ transcriptWindow, beforeHandoff }) => {
        const lastUser = [...transcriptWindow].reverse().find((t) => t.speaker === "user")?.text ?? "";
        dispatches.push(`handled:${lastUser}`);
        if (holdNextHandoff) {
          holdNextHandoff = false;
          enteredFirstHandoff?.();
          await new Promise<void>((r) => { releaseFirstHandoff = r; });
          if (await beforeHandoff?.()) {
            dispatches.push(`handoff:${lastUser}`);
          }
          return { spokenText: "Handed off.", hadHandoff: false, stale: false };
        }
        return { spokenText: `Reply: ${lastUser}`, hadHandoff: false, stale: false };
      },
      summarizeCall: async () => "- Summary"
    });

    const clientEvents = noopClientEvents({
      onError: (message, opts) => { clientErrors.push({ message, recoverable: opts?.recoverable }); }
    });
    await orch.attach(clientEvents);

    // 1. Greeting + assistant reply followed by delegation arriving before next transcript waits for new speech
    sessionEvents[0]!.onTranscript({ speaker: "user", text: "Hello", isFinal: true });
    sessionEvents[0]!.onTranscript({ speaker: "assistant", text: "Hi there!", isFinal: true });
    sessionEvents[0]!.onDelegation({ delegationId: "del_cal" });
    await new Promise((r) => setTimeout(r, 15));
    expect(dispatches).not.toContain("handled:Hello");
    sessionEvents[0]!.onTranscript({ speaker: "user", text: "Check my calendar", isFinal: true });
    await new Promise((r) => setTimeout(r, 25));
    expect(dispatches).toContain("handled:Check my calendar");

    // 2. Duplicate delegation with no fresh user speech is skipped
    const countBefore = dispatches.length;
    sessionEvents[0]!.onDelegation({ delegationId: "del_dup" });
    await new Promise((r) => setTimeout(r, 400));
    expect(dispatches.length).toBe(countBefore);

    // 3. Newer delegation supersedes in-flight handoff via simplified beforeHandoff gate
    holdNextHandoff = true;
    const firstEntered = new Promise<void>((r) => { enteredFirstHandoff = r; });
    sessionEvents[0]!.onTranscript({ speaker: "user", text: "Send note to A", isFinal: true });
    sessionEvents[0]!.onDelegation({ delegationId: "del_a" });
    await firstEntered;
    sessionEvents[0]!.onTranscript({ speaker: "user", text: "Actually send to B", isFinal: true });
    sessionEvents[0]!.onDelegation({ delegationId: "del_b" });
    releaseFirstHandoff!();
    await new Promise((r) => setTimeout(r, 30));
    expect(dispatches).not.toContain("handoff:Send note to A");
    expect(dispatches).toContain("handled:Actually send to B");

    // 4. Muting on Live zeroes incoming PCM frames instead of dropping them
    orch.setMuted(true);
    const nonZero = new Uint8Array(64);
    nonZero.fill(7);
    orch.sendAudio({ pcm: nonZero.buffer, sampleRate: 24_000, channels: 1 });
    expect(sentAudioBySession[0]!.length).toBeGreaterThanOrEqual(1);
    expect(sentAudioBySession[0]![0]!.every((b) => b === 0)).toBe(true);
    orch.setMuted(false);

    // 5. Unacked Live commentary on session 0 retries on replacement session 1
    ackOnSession0 = false;
    sessionEvents[0]!.onTranscript({ speaker: "user", text: "Check status", isFinal: true });
    sessionEvents[0]!.onDelegation({ delegationId: "del_unacked" });
    await new Promise((r) => setTimeout(r, 20));
    expect(deliveredCommentary.some((c) => c.sessionIdx === 0 && c.text === "Reply: Check status")).toBe(true);
    await orch.detach();
    await orch.attach(clientEvents);
    await new Promise((r) => setTimeout(r, 20));
    expect(deliveredCommentary.some((c) => c.sessionIdx === 1 && c.delegationId === null && c.text === "Reply: Check status")).toBe(true);

    // 6. Stale session 0 onClose cannot kill replacement session 1
    sessionEvents[0]!.onClose("late-old-close");
    orch.sendAudio({ pcm: new ArrayBuffer(100), sampleRate: 24_000, channels: 1 });
    expect(sentAudioBySession[1]!.length).toBe(1);

    // 7. Recoverable protocol error notifies client without ending the call
    sessionEvents[1]!.onError({ kind: "protocol", message: "Rate limit exceeded" });
    expect(clientErrors.at(-1)).toEqual({ message: "Rate limit exceeded", recoverable: true });
    expect(orch.isEnded).toBe(false);

    await orch.endCall("user-stop");
  });

  test("server-ended call notifies client before slow summary, summaryBudgetMs bounds shutdown, reconnect generation guard prevents stale retry, and startup reconciliation is idempotent", async () => {
    const { defaults, store, agentStore, callStore, thread, archiveDir } = voiceEnv("md-voice-lifecycle-");

    const sessionEvents: VoiceFrontEvents[] = [];
    let openCalls = 0;
    let enteredOpen2!: () => void;
    const open2Entered = new Promise<void>((r) => { enteredOpen2 = r; });

    const orch = new VoiceCallOrchestrator({
      activationId: "act_lifecycle",
      ...defaults,
      reconnectDelaysMs: [10, 10],
      openFront: async (events, _replay, signal) => {
        openCalls += 1;
        if (openCalls === 2) {
          enteredOpen2();
          await new Promise<void>((_res, rej) => {
            signal?.addEventListener("abort", () => rej(new Error("aborted by reattach")));
          });
        }
        sessionEvents.push(events);
        return {
          model: "gpt-live-1",
          sendAudio: () => {},
          setMuted: () => {},
          deliverCommentary: async ({ onDelivered }) => { onDelivered?.(); },
          deliverThinking: async () => {},
          close: async () => ({})
        };
      },
      handleDelegation: async () => ({ spokenText: "OK", hadHandoff: false, stale: false }),
      summarizeCall: async () => {
        await new Promise((r) => setTimeout(r, 200));
        return "- Too slow";
      }
    });

    let closeNotified = false;
    await orch.attach(noopClientEvents({ onClose: () => { closeNotified = true; } }));
    sessionEvents[0]!.onTranscript({ speaker: "user", text: "Check deploy", isFinal: true });

    // Trigger provider disconnect -> reconnect attempt 2 blocks -> reattach cancels stale reconnect generation
    sessionEvents[0]!.onClose("network-drop");
    await open2Entered;
    await orch.attach(noopClientEvents({ onClose: () => { closeNotified = true; } }));
    await new Promise((r) => setTimeout(r, 40));
    expect(openCalls).toBe(3);

    // Shutdown with tight summaryBudgetMs notifies client immediately and falls back deterministically
    const t0 = Date.now();
    await orch.endCall("server-shutdown", undefined, { summaryBudgetMs: 25 });
    expect(closeNotified).toBe(true);
    expect(Date.now() - t0).toBeLessThan(150);
    expect(callStore.getCallHeader(orch.callId)?.status).toBe("ended");

    // Startup reconciliation archives & summarizes abandoned active calls idempotently (and reuses existing card)
    const abandoned = callStore.createCall({
      activationId: "act_abandoned",
      personalThreadId: thread.id,
      model: "gpt-live-1",
      voice: "marin"
    });
    callStore.appendEntry(abandoned.id, { kind: "user", text: "Did the build pass?" });
    expect(reconcileAbandonedVoiceCalls({ callStore, agentStore, archiveDir, timeZone: "UTC" })).toBe(1);
    const finalized = callStore.getCallHeader(abandoned.id)!;
    expect(finalized.status).toBe("ended");
    expect(finalized.endReason).toBe("server-restart");
    expect(finalized.transcriptFile).toBeTruthy();
    expect(finalized.summaryMessageId).toBeTruthy();
    expect(reconcileAbandonedVoiceCalls({ callStore, agentStore, archiveDir, timeZone: "UTC" })).toBe(0);

    // Reuse pre-existing card on partial-crash call without duplicating
    const partialCrashCall = callStore.createCall({
      activationId: "act_crash_dup",
      personalThreadId: thread.id,
      model: "gpt-live-1",
      voice: "marin"
    });
    callStore.appendEntry(partialCrashCall.id, { kind: "user", text: "Check deploy" });
    const preCard = agentStore.appendMessage({
      threadId: thread.id,
      role: "user",
      source: "voice",
      content: {
        type: "text",
        text: "Voice call summary",
        voiceCall: {
          callId: partialCrashCall.id,
          durationMs: 1000,
          transcriptFile: "",
          handoffCount: 0,
          protocol: "live",
          model: "gpt-live-1",
          summary: "- Pre-existing"
        }
      }
    });
    reconcileAbandonedVoiceCalls({ callStore, agentStore, archiveDir, timeZone: "UTC" });
    expect(callStore.getCallHeader(partialCrashCall.id)?.summaryMessageId).toBe(preCard.id);
    const cardsForCall = store.db.prepare(
      "SELECT COUNT(*) AS n FROM agent_messages WHERE thread_id = ? AND source = 'voice' AND json_extract(content, '$.voiceCall.callId') = ?"
    ).get(thread.id, partialCrashCall.id) as { n: number };
    expect(cardsForCall.n).toBe(1);
  });

  test("server (responses) delegation executes local function calls, logs tool & web_search entries, submits outputs, and drops superseded turns", async () => {
    const { defaults } = voiceEnv("md-voice-server-del-");
    const fakeFront = makeFakeFront();
    const responseCall = {
      ...defaults,
      model: "gpt-live-1.1",
      idleTimeoutMs: 60_000,
      maxSessionMs: 300_000,
      delegationMode: "responses" as const
    };

    const states: string[] = [];
    const entryKinds: Array<{ kind: string; text: string }> = [];
    let clientDelegations = 0;
    const executedCalls: string[] = [];
    const usages: number[] = [];

    let releaseSlowTool!: () => void;
    const slowToolGate = new Promise<void>((r) => { releaseSlowTool = r; });

    const orch = new VoiceCallOrchestrator({
      activationId: "act_server_del",
      ...responseCall,
      openFront: fakeFront.openFront,
      handleDelegation: async () => {
        clientDelegations += 1;
        return { spokenText: "should not run", hadHandoff: false, stale: false };
      },
      executeServerToolCall: async (call) => {
        executedCalls.push(call.name);
        if (call.name === "memory") {
          await slowToolGate;
        }
        return { ok: true, output: JSON.stringify({ ok: true, tool: call.name }) };
      },
      onServerDelegationUsage: (u) => { usages.push(u.totalTokens); },
      summarizeCall: async () => "- Server delegation call"
    });

    await orch.attach(
      noopClientEvents({
        onAssistantState: (s) => states.push(s),
        onCallEntry: (e) => entryKinds.push({ kind: e.kind, text: e.text })
      })
    );

    const events = fakeFront.getEvents();
    // 1. Server delegation starts -> skips handleDelegation, transitions to checking.
    events.onDelegation({ delegationId: "del_srv_1", target: "responses" });
    expect(clientDelegations).toBe(0);
    expect(states.at(-1)).toBe("checking");

    // 2. Custom function_call arrives -> executes locally and submits tool outputs.
    events.onFunctionCalls?.({
      delegationId: "del_srv_1",
      calls: [{ delegationId: "del_srv_1", callId: "call_t1", name: "threads", argumentsJson: "{\"action\":\"list\"}" }]
    });
    await Bun.sleep(20);
    expect(executedCalls).toEqual(["threads"]);
    expect(fakeFront.toolOutputs).toEqual([
      {
        outputs: [{ callId: "call_t1", output: "{\"ok\":true,\"tool\":\"threads\"}" }],
        triggerResponse: true
      }
    ]);
    expect(entryKinds.some((e) => e.kind === "tool" && e.text === "Checked threads")).toBe(true);

    // 3. Final response completes with hosted web_search_call (even when billable webSearchRequests is 0) -> logs web search and resets to idle.
    events.onDelegationResponseComplete?.({
      delegationId: "del_srv_1",
      model: "gpt-6-luna",
      serviceTier: "priority",
      status: "completed",
      hasFunctionCalls: false,
      inputTokens: 500,
      cachedInputTokens: 400,
      cacheWriteTokens: 0,
      outputTokens: 20,
      reasoningTokens: 5,
      totalTokens: 520,
      webSearchRequests: 0,
      hostedWebSearchCalls: 1
    });
    expect(usages).toEqual([520]);
    expect(entryKinds.some((e) => e.kind === "tool" && e.text === "Searched the web")).toBe(true);
    expect(states.at(-1)).toBe("idle");

    // 4. Duplicate handoffs in one server response execute sequentially (so dedupe works) and superseding drops remaining calls.
    const handoffOrder: string[] = [];
    let releaseFirstHandoff!: () => void;
    const firstHandoffGate = new Promise<void>((r) => { releaseFirstHandoff = r; });
    const orch2 = new VoiceCallOrchestrator({
      activationId: "act_server_del_2",
      ...responseCall,
      openFront: async (frontEvents) => {
        const base = await fakeFront.openFront(frontEvents);
        return {
          ...base,
          close: async () => {
            // Simulate a late response.completed arriving while the closing handshake is in flight.
            frontEvents.onDelegationResponseComplete?.({
              delegationId: "del_closing",
              model: "gpt-6-luna",
              status: "completed",
              hasFunctionCalls: false,
              inputTokens: 100,
              cachedInputTokens: 0,
              cacheWriteTokens: 0,
              outputTokens: 15,
              reasoningTokens: 0,
              totalTokens: 115,
              webSearchRequests: 1
            });
            return { usageSeconds: 8 };
          }
        };
      },
      handleDelegation: async () => ({ spokenText: "", hadHandoff: false, stale: false }),
      executeServerToolCall: async (call) => {
        handoffOrder.push(`start:${call.callId}`);
        if (call.callId === "call_h1") {
          await firstHandoffGate;
        }
        handoffOrder.push(`end:${call.callId}`);
        return { ok: true, output: JSON.stringify({ ok: true }) };
      },
      onServerDelegationUsage: (u) => { usages.push(u.totalTokens); },
      summarizeCall: async () => "- Closed call"
    });
    const orch2Entries: string[] = [];
    await orch2.attach(noopClientEvents({ onCallEntry: (e) => orch2Entries.push(e.text) }));
    const events2 = fakeFront.getEvents();
    events2.onDelegation({ delegationId: "del_h", target: "responses" });
    events2.onFunctionCalls?.({
      delegationId: "del_h",
      calls: [
        { delegationId: "del_h", callId: "call_h1", name: "handoff_to_personal", argumentsJson: "{\"request\":\"Ship\"}" },
        { delegationId: "del_h", callId: "call_h2", name: "handoff_to_personal", argumentsJson: "{\"request\":\"Ship\"}" }
      ]
    });
    await Bun.sleep(10);
    // Second call must NOT have started while the first handoff is still in flight.
    expect(handoffOrder).toEqual(["start:call_h1"]);
    releaseFirstHandoff();
    await Bun.sleep(20);
    expect(handoffOrder).toEqual(["start:call_h1", "end:call_h1", "start:call_h2", "end:call_h2"]);

    // Ending the call while a final response.completed arrives during close() still records usage, without emitting UI entries.
    const entriesBeforeClose = orch2Entries.length;
    await orch2.endCall("user-stop");
    expect(usages).toContain(115);
    expect(orch2Entries.length).toBe(entriesBeforeClose);

    // 5. Detaching mid-server-delegation aborts the in-flight tool and resets assistantState to idle on reattach.
    let detachedToolAborted = false;
    const orchDetach = new VoiceCallOrchestrator({
      activationId: "act_server_detach",
      ...responseCall,
      openFront: fakeFront.openFront,
      handleDelegation: async () => ({ spokenText: "", hadHandoff: false, stale: false }),
      executeServerToolCall: async (_call, signal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            detachedToolAborted = true;
            resolve();
          }, { once: true });
        });
        return { ok: false, output: JSON.stringify({ error: "aborted" }) };
      },
      summarizeCall: async () => "- Detached call"
    });
    await orchDetach.attach(noopClientEvents());
    const detachEvents = fakeFront.getEvents();
    detachEvents.onDelegation({ delegationId: "del_detach_1", target: "responses" });
    detachEvents.onFunctionCalls?.({
      delegationId: "del_detach_1",
      calls: [{ delegationId: "del_detach_1", callId: "call_detach", name: "memory", argumentsJson: "{\"action\":\"search\",\"query\":\"x\"}" }]
    });
    await Bun.sleep(10);
    await orchDetach.detach();
    expect(detachedToolAborted).toBe(true);
    const reattached = await orchDetach.attach(noopClientEvents());
    expect(reattached.assistantState).toBe("idle");
    await orchDetach.endCall("user-stop");

    // 6. Superseded delegation on a still-open session resolves every pending call_id
    // without executing later obsolete calls or triggering a stale response.create.
    events.onDelegation({ delegationId: "del_srv_2", target: "responses" });
    events.onFunctionCalls?.({
      delegationId: "del_srv_2",
      calls: [
        { delegationId: "del_srv_2", callId: "call_slow", name: "memory", argumentsJson: "{\"action\":\"search\",\"query\":\"x\"}" },
        { delegationId: "del_srv_2", callId: "call_skipped_handoff", name: "handoff_to_personal", argumentsJson: "{\"request\":\"Do obsolete thing\"}" }
      ]
    });
    await Bun.sleep(10);
    events.onDelegation({ delegationId: "del_srv_3", target: "responses" });
    releaseSlowTool();
    await Bun.sleep(20);
    // The second call (obsolete handoff) must NOT have executed.
    expect(executedCalls).not.toContain("handoff_to_personal");
    // Both pending call_ids were resolved via response.item.create with triggerResponse: false.
    const resolvedBatch = fakeFront.toolOutputs.at(-1)!;
    expect(resolvedBatch.triggerResponse).toBe(false);
    expect(resolvedBatch.outputs.map((o) => o.callId)).toEqual(["call_slow", "call_skipped_handoff"]);
    expect(JSON.parse(resolvedBatch.outputs[1]!.output)).toMatchObject({ cancelled: true });

    // An onFunctionCalls arriving AFTER a newer delegation already superseded it also resolves immediately without executing.
    events.onFunctionCalls?.({
      delegationId: "del_srv_2",
      calls: [{ delegationId: "del_srv_2", callId: "call_late", name: "handoff_to_personal", argumentsJson: "{\"request\":\"Late\"}" }]
    });
    expect(executedCalls).not.toContain("handoff_to_personal");
    expect(fakeFront.toolOutputs.at(-1)).toEqual({
      outputs: [{ callId: "call_late", output: expect.stringContaining("\"cancelled\":true") }],
      triggerResponse: false
    });

    // Incomplete-response cancelled calls also resolve without executing tools or sending response.create.
    events.onFunctionCalls?.({
      delegationId: "del_srv_3",
      cancelled: true,
      cancelReason: "Delegated response ended incomplete.",
      calls: [{ delegationId: "del_srv_3", callId: "call_inc_cancel", name: "handoff_to_personal", argumentsJson: "{\"request\":\"Partial\"}" }]
    });
    expect(executedCalls).not.toContain("handoff_to_personal");
    expect(fakeFront.toolOutputs.at(-1)).toEqual({
      outputs: [{ callId: "call_inc_cancel", output: JSON.stringify({ cancelled: true, reason: "Delegated response ended incomplete." }) }],
      triggerResponse: false
    });

    // 7. Overlapping batches: if a newer delegation finishes its fast tool while a
    // superseded non-abortable tool is still running, continuation (response.create)
    // is deferred until the older tool's call_id is also resolved.
    let releaseOverlapSlow!: () => void;
    const overlapSlowGate = new Promise<void>((r) => { releaseOverlapSlow = r; });
    const overlapFront = makeFakeFront();
    const orchOverlap = new VoiceCallOrchestrator({
      activationId: "act_server_overlap",
      ...responseCall,
      openFront: overlapFront.openFront,
      handleDelegation: async () => ({ spokenText: "", hadHandoff: false, stale: false }),
      executeServerToolCall: async (call) => {
        if (call.callId === "call_overlap_slow") {
          await overlapSlowGate;
        }
        return { ok: true, output: JSON.stringify({ ok: true, id: call.callId }) };
      },
      summarizeCall: async () => "- Overlap call"
    });
    await orchOverlap.attach(noopClientEvents());
    const overlapEvents = overlapFront.getEvents();

    overlapEvents.onDelegation({ delegationId: "del_ov_1", target: "responses" });
    overlapEvents.onFunctionCalls?.({
      delegationId: "del_ov_1",
      calls: [{ delegationId: "del_ov_1", callId: "call_overlap_slow", name: "chat_history", argumentsJson: "{\"action\":\"search\",\"query\":\"foo\"}" }]
    });
    await Bun.sleep(10);

    // Newer delegation supersedes del_ov_1 and finishes its fast tool before call_overlap_slow settles.
    overlapEvents.onDelegation({ delegationId: "del_ov_2", target: "responses" });
    overlapEvents.onFunctionCalls?.({
      delegationId: "del_ov_2",
      calls: [{ delegationId: "del_ov_2", callId: "call_overlap_fast", name: "threads", argumentsJson: "{\"action\":\"list\"}" }]
    });
    await Bun.sleep(20);
    // call_overlap_fast submitted its output WITHOUT triggering response.create yet.
    expect(overlapFront.toolOutputs).toEqual([
      { outputs: [{ callId: "call_overlap_fast", output: "{\"ok\":true,\"id\":\"call_overlap_fast\"}" }], triggerResponse: false }
    ]);

    // Once the older non-abortable tool resolves, its output is sent and deferred continuation fires response.create.
    releaseOverlapSlow();
    await Bun.sleep(20);
    expect(overlapFront.toolOutputs).toEqual([
      { outputs: [{ callId: "call_overlap_fast", output: "{\"ok\":true,\"id\":\"call_overlap_fast\"}" }], triggerResponse: false },
      { outputs: [{ callId: "call_overlap_slow", output: "{\"ok\":true,\"id\":\"call_overlap_slow\"}" }], triggerResponse: false },
      { outputs: [], triggerResponse: true }
    ]);
    await orchOverlap.endCall("user-stop");

    await orch.endCall("user-stop");
  });

  test("streams live-activity frames for server (responses) & client delegations, redacts secrets, and clears completed activity on next user speech", async () => {
    const { defaults } = voiceEnv("md-voice-live-act-");
    const fakeFront = makeFakeFront();
    let nowMs = 1_700_000_000_000;

    const gateway = new VoiceSessionGateway({
      disconnectGraceMs: 200,
      buildCall: ({ activationId }) =>
        new VoiceCallOrchestrator({
          activationId,
          ...defaults,
          model: "gpt-live-1.1",
          delegationMode: "responses",
          delegationModel: "gpt-6-luna",
          now: () => nowMs,
          openFront: (events, replayTurns) => fakeFront.openFront(events, replayTurns),
          handleDelegation: async () => ({ spokenText: "", hadHandoff: false, stale: false }),
          executeServerToolCall: async () => ({ ok: true, output: "{\"items\":[]}" }),
          summarizeCall: async () => "- Live activity test"
        })
    });

    const sock = makeMockWs();
    const handlers = gateway.createHandlers({ activationId: "act_live_act" });
    await handlers.onOpen({}, sock.ws);

    const ready = sock.sent.find((m) => m.type === VOICE_SERVER_MESSAGES.ready)!;
    expect(ready.startedAtMs).toBe(1_700_000_000_000);
    expect(ready.liveActivity).toBeNull();

    const events = fakeFront.getEvents();
    const liveFrames = () =>
      sock.sent
        .filter((m) => m.type === VOICE_SERVER_MESSAGES.liveActivity)
        .map((m) => m.activity as Record<string, unknown> | null);

    // 1. Server delegation starts -> Thinking…
    events.onDelegation({ delegationId: "del_live_1", target: "responses" });
    expect(liveFrames().at(-1)).toMatchObject({
      delegationId: "del_live_1",
      mode: "responses",
      model: "gpt-6-luna",
      phase: "thinking",
      label: "Thinking…",
      active: true
    });

    // 2. Reasoning deltas preserve trailing whitespace across chunks + web search + function call execution
    nowMs += 300;
    events.onDelegationProgress?.({ kind: "reasoning-delta", delegationId: "del_live_1", delta: "Check " });
    nowMs += 200;
    events.onDelegationProgress?.({ kind: "reasoning-delta", delegationId: "del_live_1", delta: "board " });
    nowMs += 200;
    events.onDelegationProgress?.({ kind: "reasoning-delta", delegationId: "del_live_1", delta: "and web." });
    expect(liveFrames().at(-1)).toMatchObject({
      phase: "thinking",
      steps: [expect.objectContaining({ reasoning: "Check board and web." })]
    });

    nowMs += 400;
    events.onDelegationProgress?.({ kind: "web-search-started", delegationId: "del_live_1", itemId: "ws_1", query: "codex clientInfo" });
    expect(liveFrames().at(-1)).toMatchObject({
      phase: "web-search",
      label: "Searching the web…",
      detail: "\"codex clientInfo\""
    });

    nowMs += 500;
    events.onDelegationProgress?.({ kind: "web-search-done", delegationId: "del_live_1", itemId: "ws_1", query: "codex clientInfo" });
    events.onFunctionCalls?.({
      delegationId: "del_live_1",
      calls: [
        {
          delegationId: "del_live_1",
          callId: "call_tb_1",
          name: "task_board",
          argumentsJson: JSON.stringify({ action: "list", query: "sk-proj-secret1234567890abcdef" })
        }
      ]
    });
    await Bun.sleep(20);

    // Tool step ran with redacted secret detail and returned to continuation thinking
    const frames = liveFrames();
    const toolRunning = frames.find(
      (f) => f && f.phase === "tool" && f.label === "Checking task board…"
    )!;
    expect(toolRunning).toBeDefined();
    expect(String(toolRunning.detail)).not.toContain("sk-proj-secret1234567890abcdef");

    // 3. Final server response completes while triggering user utterance is still open -> finalizing it must NOT clear completed activity
    events.onTranscript({ speaker: "user", text: "Check board and ", isFinal: false });
    events.onDelegation({ delegationId: "del_live_2", target: "responses" });
    nowMs += 300;
    events.onDelegationResponseComplete?.({
      delegationId: "del_live_2",
      status: "completed",
      hasFunctionCalls: false,
      inputTokens: 100,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 20,
      reasoningTokens: 0,
      totalTokens: 120,
      webSearchRequests: 1,
      hostedWebSearchCalls: 1
    });
    expect(liveFrames().at(-1)).toMatchObject({
      delegationId: "del_live_2",
      active: false,
      failed: false,
      finishedAtMs: nowMs
    });

    // Delayed 1.2s pause flush of the SAME utterance must keep completed activity visible
    events.onTranscript({ speaker: "user", text: "Check board and web.", isFinal: true });
    expect(liveFrames().at(-1)).toMatchObject({
      delegationId: "del_live_2",
      active: false
    });

    // 4. Starting a genuinely new user utterance clears completed live activity
    events.onTranscript({ speaker: "user", text: "Thanks, next question.", isFinal: false });
    expect(liveFrames().at(-1)).toBeNull();

    await handlers.onMessage({ data: JSON.stringify({ type: VOICE_CLIENT_MESSAGES.stop }) });

    // 5. Client-mode delegation returning failed: true propagates failed outcome to live-activity
    const clientFront = makeFakeFront();
    const clientActivities: Array<Record<string, unknown> | null> = [];
    const clientOrch = new VoiceCallOrchestrator({
      activationId: "act_client_fail",
      ...defaults,
      model: "gpt-live-1.1",
      delegationMode: "client",
      openFront: clientFront.openFront,
      handleDelegation: async () => ({
        spokenText: "I couldn't complete that check: provider timeout",
        stale: false,
        hadHandoff: false,
        failed: true
      }),
      summarizeCall: async () => "- Client fail"
    });
    await clientOrch.attach(
      noopClientEvents({
        onLiveActivity: (a) => clientActivities.push(a ? { ...a } : null)
      })
    );
    clientFront.getEvents().onTranscript({ speaker: "user", text: "Check status", isFinal: true });
    clientFront.getEvents().onDelegation({ delegationId: "del_cli_fail" });
    await Bun.sleep(25);
    expect(clientActivities.at(-1)).toMatchObject({
      delegationId: "del_cli_fail",
      mode: "client",
      active: false,
      failed: true,
      label: "Failed"
    });
    await clientOrch.endCall("user-stop");

    // 6. After >12 previews are pruned, noteToolStart never steals another call's explicit call:* preview
    let t = 1000;
    const tracker = new VoiceLiveActivityTracker({ now: () => t, onEmit: () => {} });
    tracker.start({ delegationId: "del_many", mode: "responses" });
    for (let i = 1; i <= 13; i += 1) {
      tracker.applyServerProgress({
        kind: "function-call-started",
        delegationId: "del_many",
        callId: `call_${i}`,
        name: "threads"
      });
    }
    const firstId = tracker.noteToolStart({ toolName: "threads", callId: "call_1", args: { action: "get", id: "t1" } });
    tracker.noteToolEnd({ stepId: firstId, toolName: "threads", callId: "call_1", ok: true });
    const secondId = tracker.noteToolStart({ toolName: "threads", callId: "call_2", args: { action: "get", id: "t2" } });
    expect(firstId).toBe("call:call_1");
    expect(secondId).toBe("call:call_2");
    expect(firstId).not.toBe(secondId);
  });
});
