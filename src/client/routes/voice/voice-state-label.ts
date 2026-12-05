import type { VoiceConnectionState } from "@/store/voice";
import type { VoiceAssistantState } from "@shared/api/voice";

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

/** Derives the single user-facing status key from connection, Layer 2 activity, and mic mute. */
export function voiceDisplayState(input: {
  connectionState: VoiceConnectionState;
  assistantState: VoiceAssistantState;
  micMuted: boolean;
}): VoiceConnectionState {
  const { connectionState, assistantState, micMuted } = input;
  if (connectionState === "listening" || connectionState === "speaking") {
    if (assistantState === "checking" || assistantState === "handing-off") return "checking";
    if (micMuted && connectionState === "listening") return "muted";
  }
  return connectionState;
}

export function formatCallDuration(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m ${sec}s` : `${sec}s`;
}
