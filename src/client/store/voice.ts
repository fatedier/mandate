import { create } from "zustand";
import type { VoiceAssistantState, VoiceCallEntryDto, VoiceLiveActivityDto } from "@shared/api/voice";

/** Where voice stands: opening, listening, speaking, checking, muted,
 *  reconnecting after a drop, moved to another device (until Resume here),
 *  or failed. */
export type VoiceConnectionState =
  | "idle"
  | "requesting-mic"
  | "connecting"
  | "listening"
  | "speaking"
  | "checking"
  | "muted"
  | "reconnecting"
  | "moved"
  | "error";

export interface VoiceTranscriptLine {
  text: string;
}

interface VoiceStoreState {
  /** True while voice is on: it speaks as the personal agent, from any page. */
  voiceMode: boolean;
  connectionState: VoiceConnectionState;
  errorMessage: string | null;
  micLevel: number; // 0..1
  micMuted: boolean;
  /** Active call metadata reported on `ready`. */
  callId: string | null;
  activeModel: string | null;
  callStartedAtMs: number | null;
  /** Layer 2 assistant activity state during the call. */
  assistantState: VoiceAssistantState;
  /** Ephemeral real-time delegation progress (thinking, web search, tools, handoff). */
  liveActivity: VoiceLiveActivityDto | null;
  /** Live call transcript & activity entries streamed over WS. */
  callEntries: VoiceCallEntryDto[];
  /** Whether the Live Call Panel above VoiceControlBar is expanded. */
  panelOpen: boolean;
  /** Why voice stopped by itself (a limit, the service gone), until the next
   *  start. */
  stopNotice: string | null;
  /** Bumped by start and Resume here: the session hook opens a new socket. */
  sessionKey: number;
  /** One turn-on of voice, kept through reconnects and Resume here: the
   *  server continues its limits' clocks and says what came back meanwhile. */
  activationId: string | null;
  /** Ephemeral in-progress streaming transcripts, keyed by speaker. */
  inProgressLines: { user: VoiceTranscriptLine | null; assistant: VoiceTranscriptLine | null };

  startVoice: () => void;
  /** Takes voice back from another device. */
  resumeVoice: () => void;
  stopVoice: (notice?: string) => void;
  /** The user read why voice stopped. */
  dismissStopNotice: () => void;
  setConnectionState: (s: VoiceConnectionState) => void;
  setCallMeta: (meta: { callId?: string; model?: string; startedAtMs?: number }) => void;
  setAssistantState: (state: VoiceAssistantState) => void;
  setLiveActivity: (activity: VoiceLiveActivityDto | null) => void;
  appendCallEntry: (entry: VoiceCallEntryDto) => void;
  mergeCallEntries: (callId: string, entries: readonly VoiceCallEntryDto[]) => void;
  setPanelOpen: (open: boolean) => void;
  togglePanelOpen: () => void;
  setError: (msg: string | null) => void;
  setMicLevel: (n: number) => void;
  toggleMicMuted: () => void;
  /** The agent's audio started or ended: speaking / listening, while live. */
  setModelSpeaking: (b: boolean) => void;
  appendInProgressDelta: (speaker: "user" | "assistant", chunk: string) => void;
  clearInProgress: (speaker: "user" | "assistant") => void;
}

const initialInProgress = { user: null, assistant: null };

/** Random enough to tell turn-ons apart; getRandomValues works where
 *  randomUUID needs a secure context (plain http is not one). */
function newActivationId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const useVoiceStore = create<VoiceStoreState>((set, get) => ({
  voiceMode: false,
  connectionState: "idle",
  errorMessage: null,
  micLevel: 0,
  micMuted: false,
  callId: null,
  activeModel: null,
  callStartedAtMs: null,
  assistantState: "idle",
  liveActivity: null,
  callEntries: [],
  panelOpen: false,
  stopNotice: null,
  sessionKey: 0,
  activationId: null,
  inProgressLines: initialInProgress,

  startVoice: () => set({
    voiceMode: true,
    micMuted: false,
    callId: null,
    activeModel: null,
    callStartedAtMs: null,
    assistantState: "idle",
    liveActivity: null,
    callEntries: [],
    panelOpen: false,
    stopNotice: null,
    errorMessage: null,
    connectionState: "requesting-mic",
    sessionKey: get().sessionKey + 1,
    activationId: newActivationId()
  }),
  resumeVoice: () => set({
    connectionState: "requesting-mic",
    errorMessage: null,
    callId: null,
    callStartedAtMs: null,
    callEntries: [],
    inProgressLines: initialInProgress,
    assistantState: "idle",
    liveActivity: null,
    sessionKey: get().sessionKey + 1,
    // Fresh activationId so an explicit "Resume here" takes over cleanly while
    // automatic retries from the superseded device stay rejected under the old ID.
    activationId: newActivationId()
  }),
  // Leaving voice clears what was ephemeral; persisted messages stay.
  stopVoice: (notice) => set({
    voiceMode: false,
    connectionState: "idle",
    errorMessage: null,
    micLevel: 0,
    micMuted: false,
    callId: null,
    activeModel: null,
    callStartedAtMs: null,
    assistantState: "idle",
    liveActivity: null,
    callEntries: [],
    panelOpen: false,
    inProgressLines: initialInProgress,
    stopNotice: notice ?? null,
    activationId: null
  }),
  dismissStopNotice: () => set({ stopNotice: null }),
  setConnectionState: (connectionState) => set((s) => ({
    connectionState,
    ...(connectionState === "moved" ? { liveActivity: null } : {}),
    ...(connectionState === "listening" && s.callStartedAtMs === null ? { callStartedAtMs: Date.now() } : {})
  })),
  setCallMeta: (meta) => set((s) => {
    const nextCallId = meta.callId ?? s.callId;
    const switchedCall = Boolean(meta.callId && s.callId && meta.callId !== s.callId);
    return {
      callId: nextCallId,
      activeModel: meta.model ?? s.activeModel,
      callStartedAtMs: meta.startedAtMs ?? (switchedCall ? Date.now() : s.callStartedAtMs ?? Date.now()),
      ...(switchedCall
        ? {
            callEntries: [],
            inProgressLines: initialInProgress,
            assistantState: "idle" as VoiceAssistantState,
            liveActivity: null
          }
        : {})
    };
  }),
  setAssistantState: (assistantState) => set({ assistantState }),
  setLiveActivity: (liveActivity) => set({ liveActivity }),
  appendCallEntry: (entry) => set((s) => {
    const idx = s.callEntries.findIndex((existing) => existing.id === entry.id && existing.seq === entry.seq);
    if (idx === -1) return { callEntries: [...s.callEntries, entry] };
    const next = s.callEntries.slice();
    next[idx] = entry;
    return { callEntries: next };
  }),
  mergeCallEntries: (callId, entries) => set((s) => {
    if (s.callId !== callId || entries.length === 0) return s;
    const byKey = new Map<string, VoiceCallEntryDto>();
    for (const existing of s.callEntries) byKey.set(`${existing.id}:${existing.seq}`, existing);
    for (const incoming of entries) byKey.set(`${incoming.id}:${incoming.seq}`, incoming);
    const merged = [...byKey.values()].sort((a, b) => a.seq - b.seq || a.id - b.id);
    return { callEntries: merged };
  }),
  setPanelOpen: (panelOpen) => set({ panelOpen }),
  togglePanelOpen: () => set((s) => ({ panelOpen: !s.panelOpen })),
  setError: (errorMessage) => set({ errorMessage }),
  setMicLevel: (micLevel) => set({ micLevel }),
  toggleMicMuted: () => {
    const micMuted = !get().micMuted;
    set({ micMuted, micLevel: micMuted ? 0 : get().micLevel });
  },
  setModelSpeaking: (speaking) => {
    const state = get().connectionState;
    if (state !== "listening" && state !== "speaking") return;
    set({ connectionState: speaking ? "speaking" : "listening" });
  },
  appendInProgressDelta: (speaker, chunk) =>
    set((s) => {
      const existing = s.inProgressLines[speaker];
      const next: VoiceTranscriptLine = { text: (existing?.text ?? "") + chunk };
      return {
        inProgressLines: { ...s.inProgressLines, [speaker]: next }
      };
    }),
  clearInProgress: (speaker) =>
    set((s) => ({
      inProgressLines: { ...s.inProgressLines, [speaker]: null }
    }))
}));
