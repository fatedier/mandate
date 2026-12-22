import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-paths";
import { useVoiceStore } from "@/store/voice";
import { arrayBufferToBase64, base64ToArrayBuffer } from "@shared/base64";
import { errorText } from "@shared/error-text";
import {
  VOICE_CLIENT_MESSAGES,
  VOICE_SERVER_MESSAGES,
  type VoiceClientAudioMessage,
  type VoiceClientMuteMessage,
  type VoiceClientStopMessage,
  type VoiceServerMessage
} from "@shared/api-contracts";
import type { VoiceProviderType } from "@shared/settings";

const TARGET_SAMPLE_RATE = 24000;
const FRAME_DURATION_MS = 100;
const FRAME_SAMPLES = (TARGET_SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const LIVE_MAX_LOOKAHEAD_S = 0.45;
const LIVE_KEEP_AHEAD_S = 0.25;

export type VoiceTestCallPhase =
  | "idle"
  | "requesting-mic"
  | "connecting"
  | "listening"
  | "speaking"
  | "error";

interface ScheduledPlaybackSource {
  source: AudioBufferSourceNode;
  startAt: number;
  endAt: number;
}

interface TestCallRefs {
  generation: number;
  active: boolean;
  ws: WebSocket | null;
  serverEnded: boolean;
  muted: boolean;
  audioCtx: AudioContext | null;
  mediaStream: MediaStream | null;
  micSource: MediaStreamAudioSourceNode | null;
  micProcessor: ScriptProcessorNode | null;
  playbackTime: number;
  scheduledSources: ScheduledPlaybackSource[];
}

function floatToPcm16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function closedNoticeFor(reason: string, message?: string): string | null {
  if (reason === "user-stop") return null;
  if (reason === "idle-timeout") return "Test call ended after inactivity.";
  if (reason === "max-session-reached") return "Test call ended (60s limit).";
  if (message) return message;
  return "Test call ended.";
}

/** Manages an ephemeral, isolated live voice test call inside Settings -> Voice.
 *  Never writes to SQLite, never touches Personal Agent history, and tears down
 *  automatically when the page unmounts or the user navigates away. */
export function useVoiceTestCall(provider: VoiceProviderType, model: string, voice: string) {
  const currentKey = `${provider}::${model.trim()}::${voice.trim()}`;
  const [trackedKey, setTrackedKey] = useState(currentKey);
  const [phase, setPhase] = useState<VoiceTestCallPhase>("idle");
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [userText, setUserText] = useState("");
  const [assistantText, setAssistantText] = useState("");

  // Reset UI state immediately when provider/model/voice changes so a test call
  // never keeps displaying a different voice than the one currently connected.
  if (trackedKey !== currentKey) {
    setTrackedKey(currentKey);
    if (phase !== "idle") setPhase("idle");
    if (muted) setMuted(false);
    if (micLevel !== 0) setMicLevel(0);
    if (error !== null) setError(null);
    if (notice !== null) setNotice(null);
    if (userText !== "") setUserText("");
    if (assistantText !== "") setAssistantText("");
  }

  const refs = useRef<TestCallRefs>({
    generation: 0,
    active: false,
    ws: null,
    serverEnded: false,
    muted: false,
    audioCtx: null,
    mediaStream: null,
    micSource: null,
    micProcessor: null,
    playbackTime: 0,
    scheduledSources: []
  });

  const teardownHardwareAndSocket = useCallback((opts: { sendStop?: boolean } = {}) => {
    const r = refs.current;
    r.generation += 1;
    r.active = false;
    if (r.ws) {
      if (opts.sendStop && !r.serverEnded && r.ws.readyState === WebSocket.OPEN) {
        try {
          const stopMsg: VoiceClientStopMessage = { type: VOICE_CLIENT_MESSAGES.stop };
          r.ws.send(JSON.stringify(stopMsg));
        } catch {
          // Ignore send errors during teardown.
        }
      }
      try { r.ws.close(1000, "test-call-stop"); } catch { /* ignore */ }
      r.ws = null;
    }
    r.serverEnded = false;
    if (r.micProcessor) {
      try { r.micProcessor.disconnect(); } catch { /* ignore */ }
      r.micProcessor = null;
    }
    if (r.micSource) {
      try { r.micSource.disconnect(); } catch { /* ignore */ }
      r.micSource = null;
    }
    if (r.mediaStream) {
      for (const track of r.mediaStream.getTracks()) track.stop();
      r.mediaStream = null;
    }
    for (const entry of r.scheduledSources) {
      try { entry.source.stop(); } catch { /* ignore */ }
    }
    r.scheduledSources = [];
    if (r.audioCtx) {
      try { void r.audioCtx.close(); } catch { /* ignore */ }
      r.audioCtx = null;
    }
    r.playbackTime = 0;
  }, []);

  useEffect(() => () => {
    teardownHardwareAndSocket({ sendStop: true });
    refs.current.muted = false;
  }, [currentKey, teardownHardwareAndSocket]);

  // Enforce strict mutual exclusion with the app-wide Personal Agent voice
  // call: if Personal Agent voice starts while a test call is active, tear
  // down the test call immediately so both never capture the mic simultaneously.
  useEffect(() => {
    return useVoiceStore.subscribe((next, prev) => {
      if (next.voiceMode && !prev.voiceMode && refs.current.active) {
        teardownHardwareAndSocket({ sendStop: true });
        refs.current.muted = false;
        setMuted(false);
        setMicLevel(0);
        setNotice("Test call ended because a Personal Agent voice call started.");
        setPhase("idle");
      }
    });
  }, [teardownHardwareAndSocket]);

  const stop = useCallback(() => {
    teardownHardwareAndSocket({ sendStop: true });
    refs.current.muted = false;
    setMuted(false);
    setMicLevel(0);
    setPhase("idle");
  }, [teardownHardwareAndSocket]);

  const toggleMute = useCallback(() => {
    const next = !refs.current.muted;
    refs.current.muted = next;
    setMuted(next);
    if (next) setMicLevel(0);
    const ws = refs.current.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      const msg: VoiceClientMuteMessage = { type: VOICE_CLIENT_MESSAGES.mute, muted: next };
      try { ws.send(JSON.stringify(msg)); } catch { /* ignore */ }
    }
  }, []);

  const start = useCallback(() => {
    if (useVoiceStore.getState().voiceMode) {
      setError("End the active Personal Agent voice call before starting a test call.");
      setPhase("error");
      return;
    }
    teardownHardwareAndSocket({ sendStop: true });
    const generation = refs.current.generation;
    refs.current.active = true;
    refs.current.muted = false;
    setMuted(false);
    setMicLevel(0);
    setError(null);
    setNotice(null);
    setUserText("");
    setAssistantText("");
    setPhase("requesting-mic");

    void (async () => {
      let stream: MediaStream;
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Microphone access is not available in this browser.");
        }
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (err) {
        if (generation !== refs.current.generation) return;
        const refused = err instanceof Error && err.name === "NotAllowedError";
        setError(refused ? "Microphone permission denied. Allow access and retry." : "The microphone could not be opened.");
        setPhase("error");
        return;
      }
      if (generation !== refs.current.generation) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      refs.current.mediaStream = stream;
      setPhase("connecting");

      let audioCtx: AudioContext;
      let ws: WebSocket;
      try {
        audioCtx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE });
        refs.current.audioCtx = audioCtx;
        refs.current.playbackTime = audioCtx.currentTime;

        ws = new WebSocket(
          api.settingsVoiceTestWs({
            provider,
            ...(voice.trim() ? { voice: voice.trim() } : {}),
            ...(model.trim() ? { model: model.trim() } : {})
          })
        );
        refs.current.ws = ws;
        refs.current.serverEnded = false;
      } catch (err) {
        if (generation !== refs.current.generation) return;
        teardownHardwareAndSocket();
        setMicLevel(0);
        setError(errorText(err) || "Couldn't initialize voice test audio.");
        setPhase("error");
        return;
      }

      const isCurrent = () => generation === refs.current.generation && refs.current.ws === ws;

      const trimExcessLivePlayback = (now: number) => {
        const keepUntil = now + LIVE_KEEP_AHEAD_S;
        const kept: ScheduledPlaybackSource[] = [];
        for (const entry of refs.current.scheduledSources) {
          const alreadyStarted = entry.startAt <= now + 0.02;
          if (alreadyStarted || entry.startAt < keepUntil) {
            kept.push(entry);
          } else {
            try { entry.source.stop(); } catch { /* ignore */ }
          }
        }
        refs.current.scheduledSources = kept;
        refs.current.playbackTime = kept.reduce((max, entry) => Math.max(max, entry.endAt), now);
      };

      const enqueuePlayback = (b64: string, sampleRate: number) => {
        const ctx = refs.current.audioCtx;
        if (!ctx) return;
        const buf = base64ToArrayBuffer(b64);
        const pcm16 = new Int16Array(buf);
        if (pcm16.length === 0) return;
        const float = new Float32Array(pcm16.length);
        for (let i = 0; i < pcm16.length; i += 1) {
          float[i] = (pcm16[i] ?? 0) / 0x8000;
        }
        const audioBuf = ctx.createBuffer(1, float.length, sampleRate || TARGET_SAMPLE_RATE);
        audioBuf.getChannelData(0).set(float);
        const source = ctx.createBufferSource();
        source.buffer = audioBuf;
        source.connect(ctx.destination);

        const now = ctx.currentTime;
        if (refs.current.playbackTime - now > LIVE_MAX_LOOKAHEAD_S) {
          trimExcessLivePlayback(now);
        }
        const startAt = Math.max(now, refs.current.playbackTime);
        const endAt = startAt + audioBuf.duration;
        refs.current.playbackTime = endAt;
        const entry: ScheduledPlaybackSource = { source, startAt, endAt };
        refs.current.scheduledSources.push(entry);
        source.onended = () => {
          refs.current.scheduledSources = refs.current.scheduledSources.filter((item) => item !== entry);
        };
        source.start(startAt);
      };

      const startMicCapture = () => {
        const ctx = refs.current.audioCtx;
        const src = ctx?.createMediaStreamSource(stream);
        if (!ctx || !src) return;
        refs.current.micSource = src;
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        refs.current.micProcessor = processor;
        let pcmBuffer = new Float32Array(0);
        processor.onaudioprocess = (e) => {
          if (!isCurrent()) return;
          const input = e.inputBuffer.getChannelData(0);
          if (refs.current.muted) {
            pcmBuffer = new Float32Array(0);
            setMicLevel(0);
            return;
          }
          let sum = 0;
          for (let i = 0; i < input.length; i += 1) {
            const v = input[i] ?? 0;
            sum += v * v;
          }
          setMicLevel(Math.min(1, Math.sqrt(sum / input.length) * 4));

          const merged = new Float32Array(pcmBuffer.length + input.length);
          merged.set(pcmBuffer);
          merged.set(input, pcmBuffer.length);
          pcmBuffer = merged;

          while (pcmBuffer.length >= FRAME_SAMPLES) {
            const chunk = pcmBuffer.subarray(0, FRAME_SAMPLES);
            pcmBuffer = pcmBuffer.subarray(FRAME_SAMPLES).slice();
            const pcm16 = floatToPcm16(chunk);
            if (ws.readyState === WebSocket.OPEN) {
              const message: VoiceClientAudioMessage = {
                type: VOICE_CLIENT_MESSAGES.audio,
                pcm: arrayBufferToBase64(pcm16.buffer as ArrayBuffer),
                sampleRate: TARGET_SAMPLE_RATE
              };
              ws.send(JSON.stringify(message));
            }
          }
        };
        src.connect(processor);
        processor.connect(ctx.destination);
      };

      let userTurnFinalized = true;
      let assistantTurnFinalized = true;

      ws.onmessage = (event) => {
        if (!isCurrent()) return;
        let msg: VoiceServerMessage;
        try {
          msg = JSON.parse(String(event.data)) as VoiceServerMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case VOICE_SERVER_MESSAGES.ready:
            setError(null);
            setNotice(null);
            setPhase("listening");
            startMicCapture();
            break;
          case VOICE_SERVER_MESSAGES.audio:
            enqueuePlayback(msg.pcm, msg.sampleRate);
            break;
          case VOICE_SERVER_MESSAGES.outputActive:
            setPhase(msg.speaking ? "speaking" : "listening");
            break;
          case VOICE_SERVER_MESSAGES.transcript: {
            const text = msg.text ?? "";
            if (msg.speaker === "user") {
              if (msg.isFinal) {
                userTurnFinalized = true;
                setUserText(text);
              } else {
                const startNewTurn = userTurnFinalized;
                userTurnFinalized = false;
                setUserText((prev) => (startNewTurn ? text : prev + text));
              }
            } else {
              if (msg.isFinal) {
                assistantTurnFinalized = true;
                setAssistantText(text);
              } else {
                const startNewTurn = assistantTurnFinalized;
                assistantTurnFinalized = false;
                setAssistantText((prev) => (startNewTurn ? text : prev + text));
              }
            }
            break;
          }
          case VOICE_SERVER_MESSAGES.error:
            setError(msg.message ?? "Voice test call failed.");
            if (!msg.recoverable) {
              refs.current.serverEnded = true;
              teardownHardwareAndSocket();
              setMicLevel(0);
              setPhase("error");
            }
            break;
          case VOICE_SERVER_MESSAGES.closed: {
            refs.current.serverEnded = true;
            const reasonNotice = closedNoticeFor(msg.reason, msg.message);
            teardownHardwareAndSocket();
            setMicLevel(0);
            if (msg.reason === "open-failed" || msg.reason === "not-configured" || msg.reason === "provider-error" || msg.reason === "invalid-request") {
              setError((prev) => prev ?? msg.message ?? "Voice test call failed.");
              setPhase("error");
            } else {
              if (reasonNotice) setNotice(reasonNotice);
              setPhase("idle");
            }
            break;
          }
        }
      };

      ws.onerror = () => {
        if (!isCurrent()) return;
        setError("Couldn't connect to the voice test session.");
        teardownHardwareAndSocket();
        setMicLevel(0);
        setPhase("error");
      };

      ws.onclose = () => {
        if (!isCurrent()) return;
        teardownHardwareAndSocket();
        setMicLevel(0);
        setPhase((prev) => (prev === "error" ? "error" : "idle"));
      };
    })();
  }, [model, provider, teardownHardwareAndSocket, voice]);

  const active =
    phase === "requesting-mic" || phase === "connecting" || phase === "listening" || phase === "speaking";

  return {
    phase,
    active,
    muted,
    micLevel,
    error,
    notice,
    userText,
    assistantText,
    start,
    stop,
    toggleMute
  };
}
