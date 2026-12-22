import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-paths";
import { base64ToArrayBuffer } from "@shared/base64";
import { errorText } from "@shared/error-text";
import type { VoicePreviewResponseEnvelope } from "@shared/api/settings";
import type { VoiceProviderType } from "@shared/settings";
import { readJson } from "./settings-api";

type PreviewState =
  | { phase: "idle" }
  | { phase: "loading"; key: string }
  | { phase: "playing"; key: string; transcript?: string }
  | { phase: "error"; key: string; message: string };

interface CachedPreview {
  wavBytes: ArrayBuffer;
  transcript?: string;
}

/** Plays a short server-generated WAV sample for the selected voice provider,
 *  model, and voice (including unsaved draft values). Unlocks playback
 *  synchronously during the click gesture so Safari/iOS/Tauri autoplay policies
 *  never block playback after the synthesis request completes. */
export function useVoicePreview(
  provider: VoiceProviderType,
  model: string,
  voice: string,
  connectionKey = ""
) {
  const currentKey = `${provider}::${model.trim()}::${voice.trim()}::${connectionKey}`;
  const [trackedKey, setTrackedKey] = useState(currentKey);
  const [state, setState] = useState<PreviewState>({ phase: "idle" });

  // Reset preview state immediately when switching provider/model/voice so
  // returning to a previously aborted selection never restores a stale spinner.
  if (trackedKey !== currentKey) {
    setTrackedKey(currentKey);
    if (state.phase !== "idle") {
      setState({ phase: "idle" });
    }
  }

  const abortRef = useRef<AbortController | null>(null);
  const playTokenRef = useRef(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const bufferSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const htmlAudioRef = useRef<HTMLAudioElement | null>(null);
  const htmlAudioUrlRef = useRef<string | null>(null);
  const cacheRef = useRef<Map<string, CachedPreview>>(new Map());

  const stopPlaybackOnly = useCallback(() => {
    playTokenRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;

    const src = bufferSourceRef.current;
    if (src) {
      src.onended = null;
      try { src.stop(); } catch { /* already stopped */ }
      try { src.disconnect(); } catch { /* ignore */ }
      bufferSourceRef.current = null;
    }

    const audio = htmlAudioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      try {
        audio.pause();
        audio.currentTime = 0;
      } catch {
        // Ignore teardown errors on mocked Audio elements.
      }
      htmlAudioRef.current = null;
    }
    if (htmlAudioUrlRef.current) {
      try { URL.revokeObjectURL(htmlAudioUrlRef.current); } catch { /* ignore */ }
      htmlAudioUrlRef.current = null;
    }
  }, []);

  // Abort in-flight requests and stop active audio whenever selection changes.
  useEffect(() => () => {
    stopPlaybackOnly();
  }, [currentKey, stopPlaybackOnly]);

  // Close the unlocked AudioContext and clear cached buffers on unmount.
  useEffect(() => {
    const cache = cacheRef.current;
    return () => {
      stopPlaybackOnly();
      if (audioCtxRef.current) {
        try { void audioCtxRef.current.close(); } catch { /* ignore */ }
        audioCtxRef.current = null;
      }
      cache.clear();
    };
  }, [stopPlaybackOnly]);

  const stop = useCallback(() => {
    stopPlaybackOnly();
    setState({ phase: "idle" });
  }, [stopPlaybackOnly]);

  /** Unlocks a reusable Web Audio context synchronously inside the user's click
   *  handler so audio decoded after an async fetch can play without hitting
   *  browser autoplay restrictions. */
  const unlockAudioContext = useCallback((): AudioContext | null => {
    if (typeof AudioContext === "undefined") return null;
    try {
      let ctx = audioCtxRef.current;
      if (!ctx || ctx.state === "closed") {
        ctx = new AudioContext();
        audioCtxRef.current = ctx;
      }
      if (ctx.state === "suspended") {
        void ctx.resume().catch(() => {});
      }
      return ctx;
    } catch {
      return null;
    }
  }, []);

  const playEntry = useCallback((key: string, entry: CachedPreview, unlockedCtx: AudioContext | null) => {
    stopPlaybackOnly();

    const ctx = unlockedCtx ?? audioCtxRef.current;
    if (ctx && ctx.state !== "closed" && typeof ctx.decodeAudioData === "function") {
      const token = playTokenRef.current;
      setState({ phase: "playing", key, ...(entry.transcript ? { transcript: entry.transcript } : {}) });
      void ctx
        .decodeAudioData(entry.wavBytes.slice(0))
        .then((decoded) => {
          // Ensure this play call wasn't stopped or superseded while decoding.
          if (playTokenRef.current !== token || audioCtxRef.current !== ctx) return;
          const source = ctx.createBufferSource();
          source.buffer = decoded;
          source.connect(ctx.destination);
          bufferSourceRef.current = source;
          source.onended = () => {
            if (bufferSourceRef.current === source) bufferSourceRef.current = null;
            setState((prev) => (prev.phase === "playing" && prev.key === key ? { phase: "idle" } : prev));
          };
          source.start(0);
        })
        .catch((err) => {
          if (playTokenRef.current !== token) return;
          setState({ phase: "error", key, message: errorText(err) });
        });
      return;
    }

    // Fallback for environments without Web Audio API (e.g. minimal DOM mocks).
    const blob = new Blob([entry.wavBytes], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    htmlAudioUrlRef.current = url;
    const audio = new Audio(url);
    htmlAudioRef.current = audio;
    audio.onended = () => {
      if (htmlAudioRef.current === audio) {
        htmlAudioRef.current = null;
        if (htmlAudioUrlRef.current === url) {
          try { URL.revokeObjectURL(url); } catch { /* ignore */ }
          htmlAudioUrlRef.current = null;
        }
      }
      setState((prev) => (prev.phase === "playing" && prev.key === key ? { phase: "idle" } : prev));
    };
    audio.onerror = () => {
      if (htmlAudioRef.current === audio) htmlAudioRef.current = null;
      setState({ phase: "error", key, message: "Browser could not play the preview audio." });
    };
    setState({ phase: "playing", key, ...(entry.transcript ? { transcript: entry.transcript } : {}) });
    const playPromise = audio.play();
    if (playPromise && typeof playPromise.catch === "function") {
      void playPromise.catch((err) => {
        if (htmlAudioRef.current === audio) htmlAudioRef.current = null;
        setState({ phase: "error", key, message: errorText(err) });
      });
    }
  }, [stopPlaybackOnly]);

  const toggle = useCallback(() => {
    const trimmedVoice = voice.trim();
    const trimmedModel = model.trim();
    if (!trimmedVoice) {
      setState({ phase: "error", key: currentKey, message: "Select or enter a voice first." });
      return;
    }

    if ((state.phase === "playing" || state.phase === "loading") && state.key === currentKey) {
      stop();
      return;
    }

    // Unlock audio synchronously inside the click gesture before any async work.
    const unlockedCtx = unlockAudioContext();

    const cached = cacheRef.current.get(currentKey);
    if (cached) {
      playEntry(currentKey, cached, unlockedCtx);
      return;
    }

    stopPlaybackOnly();
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ phase: "loading", key: currentKey });

    void (async () => {
      try {
        const res = await fetch(api.settingsVoicePreview, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            provider,
            voice: trimmedVoice,
            ...(trimmedModel ? { model: trimmedModel } : {})
          }),
          signal: controller.signal
        });
        const body = await readJson<Extract<VoicePreviewResponseEnvelope, { ok: true }>>(res);
        if (controller.signal.aborted) return;

        if (body.result === "ok") {
          const wavBytes = base64ToArrayBuffer(body.audioBase64);
          const entry: CachedPreview = {
            wavBytes,
            ...(body.transcript ? { transcript: body.transcript } : {})
          };
          if (cacheRef.current.size >= 16) {
            const oldestKey = cacheRef.current.keys().next().value;
            if (oldestKey !== undefined) cacheRef.current.delete(oldestKey);
          }
          cacheRef.current.set(currentKey, entry);
          playEntry(currentKey, entry, unlockedCtx);
          return;
        }

        if (body.result === "unchecked") {
          const msg =
            body.reason === "no-key"
              ? "Save an API key first to preview voices."
              : body.reason === "no-model"
                ? "Set a voice model first."
                : "Select or enter a voice first.";
          setState({ phase: "error", key: currentKey, message: msg });
          return;
        }

        setState({ phase: "error", key: currentKey, message: body.message });
      } catch (err) {
        if (controller.signal.aborted) return;
        setState({ phase: "error", key: currentKey, message: errorText(err) });
      }
    })();
  }, [currentKey, model, playEntry, provider, state, stop, stopPlaybackOnly, unlockAudioContext, voice]);

  const loading = state.phase === "loading" && state.key === currentKey;
  const playing = state.phase === "playing" && state.key === currentKey;
  const error = state.phase === "error" && state.key === currentKey ? state.message : null;
  const transcript = state.phase === "playing" && state.key === currentKey ? state.transcript ?? null : null;

  return { loading, playing, error, transcript, toggle, stop };
}
