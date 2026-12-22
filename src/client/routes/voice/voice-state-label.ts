import type { VoiceConnectionState } from "@/store/voice";
import type { VoiceAssistantState, VoiceDelegationPhase, VoiceLiveActivityDto } from "@shared/api/voice";

/** What voice is doing, in the words the dock, the strip and the bar use. */
export const VOICE_STATE_LABEL: Partial<Record<VoiceConnectionState, string>> = {
  "requesting-mic": "Connecting…",
  connecting: "Connecting…",
  listening: "Listening",
  speaking: "Speaking",
  checking: "Checking…",
  muted: "Muted",
  reconnecting: "Reconnecting…",
  moved: "Moved to another device",
  error: "Voice error"
};

const PHASE_HEADLINES: Record<VoiceDelegationPhase, string> = {
  thinking: "Thinking…",
  "web-search": "Searching web…",
  tool: "Checking tools…",
  handoff: "Handing off…",
  responding: "Preparing reply…"
};

/** Derives the single user-facing status key from connection, Layer 2 activity, and mic mute. */
export function voiceDisplayState(input: {
  connectionState: VoiceConnectionState;
  assistantState: VoiceAssistantState;
  micMuted: boolean;
  liveActivity?: VoiceLiveActivityDto | null;
}): VoiceConnectionState {
  const { connectionState, assistantState, micMuted, liveActivity } = input;
  if (connectionState === "listening" || connectionState === "speaking") {
    if (liveActivity?.active || assistantState === "checking" || assistantState === "handing-off") {
      return "checking";
    }
    if (micMuted && connectionState === "listening") return "muted";
  }
  return connectionState;
}

export interface VoiceStatusSummary {
  displayState: VoiceConnectionState;
  headline: string;
  ticker: string;
  isWorking: boolean;
}

/** Single source of truth for headline + live ticker across VoiceControlBar,
 *  VoiceDock, and MobileVoiceStrip. */
export function voiceStatusSummary(input: {
  connectionState: VoiceConnectionState;
  assistantState: VoiceAssistantState;
  micMuted: boolean;
  liveActivity?: VoiceLiveActivityDto | null;
  inProgressUser?: string | null;
  inProgressAssistant?: string | null;
}): VoiceStatusSummary {
  const displayState = voiceDisplayState(input);
  const activeActivity = input.liveActivity?.active ? input.liveActivity : null;

  if (displayState === "checking") {
    if (activeActivity) {
      const headline = PHASE_HEADLINES[activeActivity.phase] ?? "Checking…";
      const ticker = activeActivity.detail
        ? `${activeActivity.label} · ${activeActivity.detail}`
        : activeActivity.label;
      return { displayState, headline, ticker, isWorking: true };
    }
    if (input.assistantState === "handing-off") {
      return {
        displayState,
        headline: "Handing off…",
        ticker: "Sending action to personal agent…",
        isWorking: true
      };
    }
    return {
      displayState,
      headline: VOICE_STATE_LABEL.checking ?? "Checking…",
      ticker: "Working on your request…",
      isWorking: true
    };
  }

  if (displayState === "speaking") {
    const snippet = input.inProgressAssistant?.trim();
    return {
      displayState,
      headline: VOICE_STATE_LABEL.speaking ?? "Speaking",
      ticker: snippet ? `“${snippet}”` : "Speaking response",
      isWorking: false
    };
  }

  if (displayState === "listening") {
    const snippet = input.inProgressUser?.trim();
    return {
      displayState,
      headline: VOICE_STATE_LABEL.listening ?? "Listening",
      ticker: snippet ? `“${snippet}”` : "Speak anytime — full duplex active",
      isWorking: false
    };
  }

  if (displayState === "muted") {
    return {
      displayState,
      headline: VOICE_STATE_LABEL.muted ?? "Muted",
      ticker: "Microphone muted — tap mic to resume",
      isWorking: false
    };
  }

  return {
    displayState,
    headline: VOICE_STATE_LABEL[displayState] ?? "Voice",
    ticker: displayState === "reconnecting" ? "Restoring live voice session…" : "",
    isWorking: false
  };
}

export function formatCallDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}

export function formatElapsedClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

export function formatStepDuration(startedAtMs: number, finishedAtMs?: number, nowMs?: number): string {
  const end = finishedAtMs ?? nowMs ?? startedAtMs;
  const ms = Math.max(0, end - startedAtMs);
  if (ms < 1000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.floor((ms % 60_000) / 1000);
  return `${min}m ${sec}s`;
}
