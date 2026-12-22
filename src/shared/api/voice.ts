export const VOICE_CLIENT_MESSAGES = {
  audio: "audio",
  mute: "mute",
  stop: "stop"
} as const;

export const VOICE_SERVER_MESSAGES = {
  ready: "ready",
  audio: "audio",
  transcript: "transcript",
  outputActive: "output-active",
  assistantState: "assistant-state",
  liveActivity: "live-activity",
  callEntry: "call-entry",
  error: "error",
  superseded: "superseded",
  closed: "closed",
  /** The provider dropped; the server is opening a new session. */
  reconnecting: "reconnecting",
  resumed: "resumed"
} as const;

export type VoiceSpeaker = "user" | "assistant";
export type VoiceAssistantState = "idle" | "checking" | "handing-off";
export type VoiceDelegationPhase = "thinking" | "web-search" | "tool" | "handoff" | "responding";
export type VoiceLiveStepStatus = "running" | "done" | "error";
export type VoiceCallEntryKind = "user" | "assistant" | "tool" | "handoff" | "update" | "notice";
export type VoiceCallStatus = "active" | "ended" | "error";

export interface VoiceLiveActivityStepDto {
  id: string;
  phase: VoiceDelegationPhase;
  label: string;
  detail?: string;
  reasoning?: string;
  status: VoiceLiveStepStatus;
  startedAtMs: number;
  finishedAtMs?: number;
}

export interface VoiceLiveActivityDto {
  delegationId: string;
  mode: "client" | "responses";
  model?: string;
  phase: VoiceDelegationPhase;
  label: string;
  detail?: string;
  active: boolean;
  failed?: boolean;
  startedAtMs: number;
  finishedAtMs?: number;
  steps: VoiceLiveActivityStepDto[];
}

export interface VoiceCallDto {
  id: string;
  activationId: string | null;
  personalThreadId: string;
  /** New calls always use `"live"`; `"realtime"` is retained when reading historical rows. */
  protocol: "live" | "realtime";
  model: string;
  voice: string;
  status: VoiceCallStatus;
  endReason: string | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  usageSeconds: number | null;
  summary: string | null;
  transcriptFile: string | null;
  summaryMessageId: string | null;
}

export interface VoiceCallEntryDto {
  id: number;
  callId: string;
  seq: number;
  kind: VoiceCallEntryKind;
  text: string;
  meta: Record<string, unknown> | null;
  createdAt: string;
}

export interface VoiceCallDetailResponse {
  call: VoiceCallDto;
  entries: VoiceCallEntryDto[];
}

export interface VoiceClientAudioMessage {
  type: typeof VOICE_CLIENT_MESSAGES.audio;
  pcm: string;
  sampleRate: number;
  channels?: 1;
}

export interface VoiceClientMuteMessage {
  type: typeof VOICE_CLIENT_MESSAGES.mute;
  muted: boolean;
}

export interface VoiceClientStopMessage {
  type: typeof VOICE_CLIENT_MESSAGES.stop;
}

export type VoiceClientMessage =
  | VoiceClientAudioMessage
  | VoiceClientMuteMessage
  | VoiceClientStopMessage;

export type VoiceServerMessage =
  | {
      type: typeof VOICE_SERVER_MESSAGES.ready;
      callId?: string;
      model?: string;
      startedAtMs?: number;
      assistantState?: VoiceAssistantState;
      liveActivity?: VoiceLiveActivityDto | null;
    }
  | {
      type: typeof VOICE_SERVER_MESSAGES.audio;
      pcm: string;
      sampleRate: number;
      channels: 1;
    }
  | {
      type: typeof VOICE_SERVER_MESSAGES.transcript;
      speaker: VoiceSpeaker;
      text: string;
      isFinal: boolean;
    }
  | { type: typeof VOICE_SERVER_MESSAGES.outputActive; speaking: boolean }
  | { type: typeof VOICE_SERVER_MESSAGES.assistantState; state: VoiceAssistantState }
  | { type: typeof VOICE_SERVER_MESSAGES.liveActivity; activity: VoiceLiveActivityDto | null }
  | { type: typeof VOICE_SERVER_MESSAGES.callEntry; entry: VoiceCallEntryDto }
  | { type: typeof VOICE_SERVER_MESSAGES.error; message: string; recoverable?: boolean }
  | { type: typeof VOICE_SERVER_MESSAGES.superseded }
  /** `afterMs`: the limit that stopped voice (idle-timeout, max-session-reached). */
  | { type: typeof VOICE_SERVER_MESSAGES.closed; reason: string; afterMs?: number; message?: string }
  | { type: typeof VOICE_SERVER_MESSAGES.reconnecting }
  | { type: typeof VOICE_SERVER_MESSAGES.resumed };
