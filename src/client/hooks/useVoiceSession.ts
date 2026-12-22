import { useCallback, useEffect, useRef } from "react";
import { useVoiceStore } from "@/store/voice";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { arrayBufferToBase64, base64ToArrayBuffer } from "@shared/base64";
import {
  VOICE_CLIENT_MESSAGES,
  VOICE_SERVER_MESSAGES,
  type VoiceClientAudioMessage,
  type VoiceClientMuteMessage,
  type VoiceClientStopMessage,
  type VoiceServerMessage
} from "@shared/api-contracts";
import type { VoiceCallDetailResponse } from "@shared/api/voice";

const TARGET_SAMPLE_RATE = 24000;
/** Waits before reopening a socket that dropped by itself:
 *  1, 2, 5 and 10 seconds, then every 30 while voice stays on. */
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000];
const RECONNECT_EVERY_MS = 30000;
const FRAME_DURATION_MS = 100;
const FRAME_SAMPLES = (TARGET_SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
/** Max playback lookahead on full-duplex Live API: tolerates normal 300-400 ms packet
 *  bunching without clipping, while bounding backlog so barge-in yields quickly. */
const LIVE_MAX_LOOKAHEAD_S = 0.45;
const LIVE_KEEP_AHEAD_S = 0.25;

interface ScheduledPlaybackSource {
  source: AudioBufferSourceNode;
  startAt: number;
  endAt: number;
}

interface SessionRefs {
  /** Bumped by every teardown: a connect that started before it is stale. */
  generation: number;
  ws: WebSocket | null;
  /** True when the server already closed/superseded the session (do not send client `stop`). */
  serverEnded: boolean;
  /** Latest Live server `output-active` speaking signal. */
  serverOutputActive: boolean;
  audioCtx: AudioContext | null;
  mediaStream: MediaStream | null;
  micSource: MediaStreamAudioSourceNode | null;
  micProcessor: ScriptProcessorNode | AudioWorkletNode | null;
  playbackTime: number;
  /** Active AudioBufferSourceNodes scheduled for playback, with schedule timestamps. */
  scheduledSources: ScheduledPlaybackSource[];
  /** Retries since the last `ready`: picks the next wait. */
  reconnectStep: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  /** Between a drop and the next `ready`: openings say "Reconnecting…". */
  reconnecting: boolean;
}

/** "Voice stopped after 5 minutes without talking." and its siblings. */
function stopNoticeFor(reason: string, afterMs: number | undefined, message?: string): string | undefined {
  const minutes = afterMs ? Math.max(1, Math.round(afterMs / 60_000)) : null;
  const span = minutes ? `${minutes} minute${minutes === 1 ? "" : "s"}` : null;
  if (reason === "idle-timeout") return span ? `Voice stopped after ${span} without talking.` : "Voice stopped: nobody spoke for a while.";
  if (reason === "max-session-reached") return span ? `Voice stopped after ${span}.` : "Voice stopped: it reached its length limit.";
  if (reason === "provider-unavailable") return message ? `Voice stopped: ${message}` : "Voice stopped: the voice service did not come back.";
  return undefined;
}

export function useVoiceSession() {
  const voiceMode = useVoiceStore((s) => s.voiceMode);
  const sessionKey = useVoiceStore((s) => s.sessionKey);
  const micMuted = useVoiceStore((s) => s.micMuted);
  const stopVoice = useVoiceStore((s) => s.stopVoice);
  const setConnectionState = useVoiceStore((s) => s.setConnectionState);
  const setCallMeta = useVoiceStore((s) => s.setCallMeta);
  const setAssistantState = useVoiceStore((s) => s.setAssistantState);
  const setLiveActivity = useVoiceStore((s) => s.setLiveActivity);
  const appendCallEntry = useVoiceStore((s) => s.appendCallEntry);
  const mergeCallEntries = useVoiceStore((s) => s.mergeCallEntries);
  const setError = useVoiceStore((s) => s.setError);
  const appendInProgressDelta = useVoiceStore((s) => s.appendInProgressDelta);
  const clearInProgress = useVoiceStore((s) => s.clearInProgress);
  const setMicLevel = useVoiceStore((s) => s.setMicLevel);
  const setModelSpeaking = useVoiceStore((s) => s.setModelSpeaking);

  const refs = useRef<SessionRefs>({
    generation: 0,
    ws: null,
    serverEnded: false,
    serverOutputActive: false,
    audioCtx: null,
    mediaStream: null,
    micSource: null,
    micProcessor: null,
    playbackTime: 0,
    scheduledSources: [],
    reconnectStep: 0,
    reconnectTimer: null,
    reconnecting: false
  });

  const connectRef = useRef<() => Promise<void>>(async () => {});

  const teardown = useCallback((opts: { sendStop?: boolean } = {}) => {
    const r = refs.current;
    r.generation += 1;
    if (r.reconnectTimer) {
      clearTimeout(r.reconnectTimer);
      r.reconnectTimer = null;
    }
    if (r.ws) {
      if (opts.sendStop && !r.serverEnded && r.ws.readyState === WebSocket.OPEN) {
        try {
          const stopMsg: VoiceClientStopMessage = { type: VOICE_CLIENT_MESSAGES.stop };
          r.ws.send(JSON.stringify(stopMsg));
        } catch { /* ignore */ }
      }
      try { r.ws.close(1000, "client teardown"); } catch { /* ignore */ }
      r.ws = null;
    }
    r.serverEnded = false;
    r.serverOutputActive = false;
    if (r.micProcessor) {
      try { (r.micProcessor as { disconnect?: () => void }).disconnect?.(); } catch { /* ignore */ }
      r.micProcessor = null;
    }
    if (r.micSource) {
      try { r.micSource.disconnect(); } catch { /* ignore */ }
      r.micSource = null;
    }
    if (r.mediaStream) {
      for (const t of r.mediaStream.getTracks()) t.stop();
      r.mediaStream = null;
    }
    if (r.audioCtx) {
      try { void r.audioCtx.close(); } catch { /* ignore */ }
      r.audioCtx = null;
    }
    r.playbackTime = 0;
    r.scheduledSources = [];
    clearInProgress("user");
    clearInProgress("assistant");
  }, [clearInProgress]);

  const scheduleReconnect = useCallback(() => {
    const r = refs.current;
    r.reconnecting = true;
    setConnectionState("reconnecting");
    const delay = RECONNECT_DELAYS_MS[r.reconnectStep] ?? RECONNECT_EVERY_MS;
    r.reconnectStep += 1;
    r.reconnectTimer = setTimeout(() => {
      r.reconnectTimer = null;
      void connectRef.current();
    }, delay);
  }, [setConnectionState]);

  const connect = useCallback(async () => {
    const generation = refs.current.generation;
    const opening = (state: "requesting-mic" | "connecting") =>
      setConnectionState(refs.current.reconnecting ? "reconnecting" : state);
    opening("requesting-mic");
    setError(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (generation !== refs.current.generation) return;
      const refused = err instanceof Error && err.name === "NotAllowedError";
      if (refs.current.reconnecting && !refused) {
        scheduleReconnect();
        return;
      }
      setError(refused ? "Microphone permission denied. Allow access and retry." : "The microphone could not be opened.");
      setConnectionState("error");
      return;
    }
    if (generation !== refs.current.generation) {
      for (const t of stream.getTracks()) t.stop();
      return;
    }
    refs.current.mediaStream = stream;

    opening("connecting");
    const audioCtx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
    refs.current.audioCtx = audioCtx;
    refs.current.playbackTime = audioCtx.currentTime;

    const ws = new WebSocket(api.voiceWs(useVoiceStore.getState().activationId));
    refs.current.ws = ws;
    refs.current.serverEnded = false;

    const current = () => refs.current.ws === ws;
    ws.onmessage = (event) => {
      if (!current()) return;
      let msg: unknown;
      try { msg = JSON.parse(event.data); } catch { return; }
      handleServerMessage(msg as VoiceServerMessage);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (!current() || !useVoiceStore.getState().voiceMode) return;
      teardown();
      scheduleReconnect();
    };

    /** Trim only excess future-queued audio when Live playback lookahead grows
     *  too large, preserving whichever source is already playing right now. */
    function trimExcessLivePlayback(now: number) {
      const keepUntil = now + LIVE_KEEP_AHEAD_S;
      const kept: ScheduledPlaybackSource[] = [];
      for (const entry of refs.current.scheduledSources) {
        const alreadyStarted = entry.startAt <= now + 0.02;
        if (alreadyStarted || entry.startAt < keepUntil) {
          kept.push(entry);
        } else {
          try { entry.source.stop(); } catch { /* already stopped */ }
        }
      }
      refs.current.scheduledSources = kept;
      refs.current.playbackTime = kept.reduce((max, entry) => Math.max(max, entry.endAt), now);
    }

    function handleServerMessage(msg: VoiceServerMessage) {
      switch (msg.type) {
        case VOICE_SERVER_MESSAGES.ready: {
          const prevCallId = useVoiceStore.getState().callId;
          refs.current.reconnecting = false;
          refs.current.reconnectStep = 0;
          refs.current.serverOutputActive = false;
          setError(null);
          setCallMeta({ callId: msg.callId, model: msg.model, startedAtMs: msg.startedAtMs });
          setAssistantState(msg.assistantState ?? "idle");
          setLiveActivity(msg.liveActivity ?? null);
          setConnectionState("listening");
          startMicCapture();
          if (ws.readyState === WebSocket.OPEN) {
            const muteMsg: VoiceClientMuteMessage = {
              type: VOICE_CLIENT_MESSAGES.mute,
              muted: useVoiceStore.getState().micMuted
            };
            ws.send(JSON.stringify(muteMsg));
          }
          // Same-call reconnect: backfill any entries recorded while detached.
          if (msg.callId && prevCallId === msg.callId) {
            const reconnectCallId = msg.callId;
            void fetch(api.voiceCall(reconnectCallId))
              .then((res) => (res.ok ? readJson<VoiceCallDetailResponse>(res) : null))
              .then((detail) => {
                if (detail && current()) mergeCallEntries(reconnectCallId, detail.entries);
              })
              .catch(() => { /* ignore transient backfill failure */ });
          }
          break;
        }
        case VOICE_SERVER_MESSAGES.reconnecting:
          refs.current.serverOutputActive = false;
          setConnectionState("reconnecting");
          break;
        case VOICE_SERVER_MESSAGES.resumed:
          setError(null);
          setConnectionState(refs.current.serverOutputActive || refs.current.scheduledSources.length > 0 ? "speaking" : "listening");
          break;
        case VOICE_SERVER_MESSAGES.audio:
          if (useVoiceStore.getState().connectionState !== "error" && useVoiceStore.getState().errorMessage) {
            setError(null);
          }
          enqueuePlayback(msg.pcm);
          break;
        case VOICE_SERVER_MESSAGES.outputActive:
          refs.current.serverOutputActive = msg.speaking;
          if (msg.speaking && useVoiceStore.getState().connectionState !== "error" && useVoiceStore.getState().errorMessage) {
            setError(null);
          }
          setModelSpeaking(msg.speaking);
          break;
        case VOICE_SERVER_MESSAGES.assistantState:
          setAssistantState(msg.state);
          break;
        case VOICE_SERVER_MESSAGES.liveActivity:
          setLiveActivity(msg.activity);
          break;
        case VOICE_SERVER_MESSAGES.callEntry:
          appendCallEntry(msg.entry);
          break;
        case VOICE_SERVER_MESSAGES.transcript: {
          const speaker = msg.speaker;
          const text = msg.text ?? "";
          if (msg.isFinal) {
            clearInProgress(speaker);
          } else {
            appendInProgressDelta(speaker, text);
          }
          break;
        }
        case VOICE_SERVER_MESSAGES.error:
          setError(msg.message ?? "Voice service error");
          if (!msg.recoverable) {
            setConnectionState("error");
          }
          break;
        case VOICE_SERVER_MESSAGES.superseded:
          refs.current.serverEnded = true;
          teardown();
          setConnectionState("moved");
          break;
        case VOICE_SERVER_MESSAGES.closed:
          refs.current.serverEnded = true;
          stopVoice(stopNoticeFor(msg.reason, msg.afterMs, msg.message));
          break;
      }
    }

    function startMicCapture() {
      const ctx = refs.current.audioCtx;
      const src = ctx?.createMediaStreamSource(stream);
      if (!ctx || !src) return;
      refs.current.micSource = src;

      const processor = ctx.createScriptProcessor(4096, 1, 1);
      refs.current.micProcessor = processor;
      let pcmBuffer = new Float32Array(0);
      processor.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        if (useVoiceStore.getState().micMuted) {
          pcmBuffer = new Float32Array(0);
          setMicLevel(0);
          return;
        }

        let sum = 0;
        for (let i = 0; i < input.length; i++) {
          const v = input[i] ?? 0;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / input.length);
        setMicLevel(Math.min(1, rms * 4));

        const merged = new Float32Array(pcmBuffer.length + input.length);
        merged.set(pcmBuffer);
        merged.set(input, pcmBuffer.length);
        pcmBuffer = merged;

        while (pcmBuffer.length >= FRAME_SAMPLES) {
          const chunk = pcmBuffer.subarray(0, FRAME_SAMPLES);
          pcmBuffer = pcmBuffer.subarray(FRAME_SAMPLES).slice();

          const pcm16 = floatToPcm16(chunk);
          const b64 = arrayBufferToBase64(pcm16.buffer as ArrayBuffer);
          if (ws.readyState === WebSocket.OPEN) {
            const message = {
              type: VOICE_CLIENT_MESSAGES.audio,
              pcm: b64,
              sampleRate: TARGET_SAMPLE_RATE
            } satisfies VoiceClientAudioMessage;
            ws.send(JSON.stringify(message));
          }
        }
      };
      src.connect(processor);
      processor.connect(ctx.destination);
    }

    function enqueuePlayback(b64: string): void {
      const ctx = refs.current.audioCtx;
      if (!ctx) return;
      const buf = base64ToArrayBuffer(b64);
      const pcm16 = new Int16Array(buf);
      const float = new Float32Array(pcm16.length);
      for (let i = 0; i < pcm16.length; i++) float[i] = (pcm16[i] ?? 0) / 0x8000;
      const audioBuf = ctx.createBuffer(1, float.length, TARGET_SAMPLE_RATE);
      audioBuf.getChannelData(0).set(float);
      const source = ctx.createBufferSource();
      source.buffer = audioBuf;
      source.connect(ctx.destination);

      const now = ctx.currentTime;
      // On full-duplex Live API, trim only excess future-queued audio when
      // backlog exceeds the lookahead bound, never cutting the active source.
      if (refs.current.playbackTime - now > LIVE_MAX_LOOKAHEAD_S) {
        trimExcessLivePlayback(now);
      }
      const startAt = Math.max(now, refs.current.playbackTime);
      const endAt = startAt + audioBuf.duration;
      source.start(startAt);
      refs.current.playbackTime = endAt;
      const scheduled: ScheduledPlaybackSource = { source, startAt, endAt };
      refs.current.scheduledSources.push(scheduled);
      source.onended = () => {
        refs.current.scheduledSources = refs.current.scheduledSources.filter((s) => s !== scheduled);
        if (refs.current.scheduledSources.length === 0 && !refs.current.serverOutputActive) {
          setModelSpeaking(false);
        }
      };
    }
  }, [
    setConnectionState,
    setCallMeta,
    setAssistantState,
    setLiveActivity,
    appendCallEntry,
    mergeCallEntries,
    setError,
    appendInProgressDelta,
    clearInProgress,
    setMicLevel,
    setModelSpeaking,
    stopVoice,
    teardown,
    scheduleReconnect
  ]);

  useEffect(() => { connectRef.current = connect; }, [connect]);

  // Forward mute toggles to the active WebSocket (Live API sends session.input_audio.mute/unmute).
  useEffect(() => {
    const ws = refs.current.ws;
    if (!voiceMode || !ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      const msg: VoiceClientMuteMessage = { type: VOICE_CLIENT_MESSAGES.mute, muted: micMuted };
      ws.send(JSON.stringify(msg));
    } catch { /* ignore */ }
  }, [voiceMode, micMuted]);

  useEffect(() => {
    if (!voiceMode) {
      teardown({ sendStop: true });
      return;
    }
    refs.current.reconnecting = false;
    refs.current.reconnectStep = 0;
    void connect();
    return () => {
      teardown({ sendStop: !useVoiceStore.getState().voiceMode });
    };
  }, [voiceMode, sessionKey, connect, teardown]);

  return {};
}

function floatToPcm16(float: Float32Array): Int16Array {
  const out = new Int16Array(float.length);
  for (let i = 0; i < float.length; i++) {
    const s = Math.max(-1, Math.min(1, float[i] ?? 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}
