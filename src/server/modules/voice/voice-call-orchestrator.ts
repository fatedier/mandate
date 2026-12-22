import { errorText } from "../../../shared/error-text.js";
import type { VoiceAssistantState, VoiceCallEntryDto, VoiceLiveActivityDto } from "../../../shared/api/voice.js";
import { SSE_EVENTS } from "../../../shared/api-contracts.js";
import type { AgentStore } from "../agent/agent-store.js";
import type { AgentSseEmitter } from "../sse/sse-events.js";
import type { VoiceDelegationMode } from "../../../shared/settings.js";
import type {
  VoiceAudioFrame,
  VoiceFrontDelegation,
  VoiceFrontEvents,
  VoiceFrontFunctionCall,
  VoiceFrontResponseUsage,
  VoiceFrontSession,
  VoiceReplayTurn,
  VoiceTranscriptDelta
} from "./voice-front.js";
import type { HandleDelegationInput, HandleDelegationOutput } from "./voice-assistant-runner.js";
import type { VoiceCallStore } from "./voice-call-store.js";
import { writeVoiceCallArchive } from "./voice-transcript-archive.js";
import type { SpokenUpdatesFrom } from "./spoken-updates.js";
import {
  formatVoiceDuration,
  HANDOFF_TOOL_NAME,
  voiceCallFallbackSummary,
  voiceCallSummaryMessage
} from "./voice-texts.js";
import { VoiceLiveActivityTracker, voiceToolDoneLabel } from "./voice-live-activity.js";

const DEFAULT_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000];
const DEFAULT_FAST_ACK_THRESHOLD_MS = 400;
const DELEGATION_TRANSCRIPT_WAIT_MS = 350;
const LIVE_MUTE_SILENCE_INTERVAL_MS = 100;
/** 100 ms of 24 kHz mono PCM16LE silence to keep GPT-Live input paced while muted. */
const LIVE_MUTE_SILENCE_BYTES = 24_000 * 2 * (LIVE_MUTE_SILENCE_INTERVAL_MS / 1000);
const REPLAY_TURN_LIMIT = 8;

export interface VoiceCallClientEvents {
  onAudio: (frame: VoiceAudioFrame) => void;
  onTranscript: (delta: VoiceTranscriptDelta) => void;
  onOutputActive: (speaking: boolean) => void;
  onAssistantState: (state: VoiceAssistantState) => void;
  onLiveActivity?: (activity: VoiceLiveActivityDto | null) => void;
  onCallEntry: (entry: VoiceCallEntryDto) => void;
  onError: (message: string, opts?: { recoverable?: boolean }) => void;
  onClose: (reason: string, afterMs?: number) => void;
  onReconnecting: () => void;
  onResumed: () => void;
}

export interface VoiceCallOrchestratorDeps {
  activationId: string | null;
  personalThreadId: string;
  agentStore: AgentStore;
  callStore: VoiceCallStore;
  sse: AgentSseEmitter;
  archiveDir: string;
  timeZone: string;
  model: string;
  voice: string;
  idleTimeoutMs: number;
  maxSessionMs: number;
  openFront: (
    events: VoiceFrontEvents,
    replayTurns?: readonly VoiceReplayTurn[],
    signal?: AbortSignal
  ) => Promise<VoiceFrontSession>;
  handleDelegation: (input: HandleDelegationInput) => Promise<HandleDelegationOutput>;
  /** Delegation strategy for this call ("client" = VoiceAssistantRunner, "responses" = server-side Responses API). */
  delegationMode?: VoiceDelegationMode;
  /** Optional server delegation model label shown in live progress UI. */
  delegationModel?: string;
  /** Executes a single custom `function_call` emitted by server-side Responses delegation. */
  executeServerToolCall?: (
    call: VoiceFrontFunctionCall,
    signal: AbortSignal
  ) => Promise<{ ok: boolean; output: string }>;
  /** Records token/tool usage from a completed server-side delegated response. */
  onServerDelegationUsage?: (usage: VoiceFrontResponseUsage) => void;
  summarizeCall: (input: {
    entries: readonly VoiceCallEntryDto[];
    durationMs: number;
    handoffCount: number;
  }) => Promise<string>;
  abortAssistant?: (opts?: { force?: boolean }) => void;
  subscribeSpokenUpdates?: (cb: (text: string, key?: string) => void, from: SpokenUpdatesFrom) => () => void;
  reconnectDelaysMs?: number[];
  fastAckThresholdMs?: number;
  now?: () => number;
}

/** Activation-scoped three-layer voice call orchestrator.
 *  Owns the SQLite `voice_calls` row, bridges Layer 1 (GPT-Live) <-> Layer 2 <-> Layer 3,
 *  survives transient browser WS drops across reconnects, and posts ONE silent
 *  summary card to the Personal agent thread when the call ends. */
export class VoiceCallOrchestrator {
  readonly callId: string;
  private activeModel: string;
  private readonly startedAtMs: number;
  private lastSpeechAtMs: number;
  private readonly now: () => number;
  private readonly heardUpdates = new Set<string>();

  private front: VoiceFrontSession | null = null;
  private closingFront: VoiceFrontSession | null = null;
  private closingFrontPromise: Promise<void> | null = null;
  private clientEvents: VoiceCallClientEvents | null = null;
  private muted = false;
  private closing = false;
  private ended = false;
  private finalizing: Promise<void> | null = null;
  private completedSessionUsageSeconds = 0;
  private currentSessionUsageSeconds = 0;
  private hasUsage = false;
  private hasOpenedOnce = false;
  private delegationSeq = 0;
  private activeServerDelegationId: string | null = null;
  private activeServerDelegationRunning = false;
  private serverToolAbort: AbortController | null = null;
  private foregroundTools: {
    front: VoiceFrontSession;
    abort: AbortController;
    queue: Promise<void>;
    pending: number;
  } | null = null;
  private readonly pendingServerToolCallIds = new Set<string>();
  private pendingServerContinuation: { front: VoiceFrontSession; seq: number } | null = null;
  private currentAssistantState: VoiceAssistantState = "idle";
  private readonly liveActivity: VoiceLiveActivityTracker;
  private pendingSpokenUpdates: Array<{ text: string; key?: string }> = [];
  private readonly closingListeners: Array<(reason: string) => void> = [];
  private readonly endedListeners: Array<(reason: string) => void> = [];

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private maxTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectGeneration = 0;
  private liveMutePacerTimer: ReturnType<typeof setInterval> | null = null;
  private lastLiveAudioForwardedAtMs = 0;
  private openAbort: AbortController | null = null;
  private stopUpdates: (() => void) | null = null;

  private partialUserText = "";
  private userUtteranceOpen = false;
  private lastUserEntrySeq = 0;
  private lastAssistantEntrySeq = 0;
  private lastDelegatedUserSeq = 0;
  private userTranscriptWaiters: Array<() => void> = [];
  private unackedDelegatedCommentary: {
    front: VoiceFrontSession;
    seq: number;
    text: string;
  } | null = null;

  constructor(private readonly deps: VoiceCallOrchestratorDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.startedAtMs = this.now();
    this.lastSpeechAtMs = this.startedAtMs;
    this.activeModel = deps.model;
    const created = deps.callStore.createCall({
      activationId: deps.activationId,
      personalThreadId: deps.personalThreadId,
      model: deps.model,
      voice: deps.voice,
      startedAt: new Date(this.startedAtMs).toISOString()
    });
    this.callId = created.id;
    this.liveActivity = new VoiceLiveActivityTracker({
      now: this.now,
      onEmit: (activity) => {
        if (!this.ended && !this.closing) {
          this.clientEvents?.onLiveActivity?.(activity);
        }
      }
    });
  }

  get model(): string {
    return this.activeModel;
  }

  get isEnded(): boolean {
    return this.ended || this.closing;
  }

  /** Subscribes to terminal shutdown start (fires immediately when closing begins). */
  onClosing(listener: (reason: string) => void): () => void {
    this.closingListeners.push(listener);
    return () => {
      const idx = this.closingListeners.indexOf(listener);
      if (idx !== -1) this.closingListeners.splice(idx, 1);
    };
  }

  /** Subscribes to call termination regardless of whether a browser socket is attached. */
  onEnded(listener: (reason: string) => void): () => void {
    this.endedListeners.push(listener);
    return () => {
      const idx = this.endedListeners.indexOf(listener);
      if (idx !== -1) this.endedListeners.splice(idx, 1);
    };
  }

  private setAssistantState(state: VoiceAssistantState): void {
    this.currentAssistantState = state;
    this.clientEvents?.onAssistantState(state);
  }

  private wakeUserTranscriptWaiters(): void {
    const waiters = this.userTranscriptWaiters.splice(0);
    for (const w of waiters) w();
  }

  private get totalUsageSeconds(): number | undefined {
    return this.hasUsage ? this.completedSessionUsageSeconds + this.currentSessionUsageSeconds : undefined;
  }

  /** Record a handoff entry created by Layer 2's `handoff_to_personal` tool
   *  and stream it to the attached browser's Live Call Panel. */
  recordHandoff(input: { handoffId: string; request: string; status: "started" | "queued" }): VoiceCallEntryDto {
    const entry = this.deps.callStore.appendEntry(this.callId, {
      kind: "handoff",
      text: input.request,
      meta: { handoffId: input.handoffId, status: input.status }
    });
    this.clientEvents?.onCallEntry(entry);
    return entry;
  }

  /** Attach (or re-attach after a transient drop) a browser WebSocket and open Layer 1. */
  async attach(events: VoiceCallClientEvents): Promise<{
    callId: string;
    model: string;
    startedAtMs: number;
    assistantState: VoiceAssistantState;
    liveActivity: VoiceLiveActivityDto | null;
  }> {
    if (this.ended || this.closing) throw new Error("voice call already ended");
    this.clientEvents = events;
    this.cancelReconnect();

    if (this.closingFrontPromise) {
      await this.closingFrontPromise;
      if (this.ended || this.closing) throw new Error("voice call already ended");
    }

    if (this.front) {
      await this.closeFrontTracked(this.front, "client-replaced");
      if (this.ended || this.closing) throw new Error("voice call already ended");
    }

    if (!this.stopUpdates && this.deps.subscribeSpokenUpdates) {
      this.stopUpdates = this.deps.subscribeSpokenUpdates(
        (text, key) => { this.handleSpokenUpdate(text, key); },
        { since: new Date(this.startedAtMs).toISOString(), heard: this.heardUpdates }
      );
    }

    const replayTurns = this.hasOpenedOnce
      ? this.deps.callStore.recentDialogueTurns(this.callId, REPLAY_TURN_LIMIT)
      : undefined;

    const openedFront = await this.openLayer1(replayTurns);
    if (this.ended || this.closing) throw new Error("voice call already ended");
    this.hasOpenedOnce = true;
    this.armLimitTimers();
    if (this.muted) openedFront?.setMuted(true);
    this.flushPendingSpokenUpdates();

    return {
      callId: this.callId,
      model: this.activeModel,
      startedAtMs: this.startedAtMs,
      assistantState: this.currentAssistantState,
      liveActivity: this.liveActivity.snapshot
    };
  }

  private requeueUnackedCommentaryFor(droppedFront: VoiceFrontSession): void {
    const pending = this.unackedDelegatedCommentary;
    if (!pending || pending.front !== droppedFront) return;
    this.unackedDelegatedCommentary = null;
    if (!this.ended && !this.closing && pending.seq === this.delegationSeq && pending.text) {
      this.queueOrDeliverSpokenUpdate({ text: pending.text });
    }
  }

  private clearServerDelegationState(): void {
    this.activeServerDelegationId = null;
    this.activeServerDelegationRunning = false;
    this.serverToolAbort?.abort();
    this.serverToolAbort = null;
    this.foregroundTools?.abort.abort();
    this.foregroundTools = null;
    this.pendingServerToolCallIds.clear();
    this.pendingServerContinuation = null;
    if (this.deps.delegationMode === "responses") {
      this.liveActivity.clear();
      this.setAssistantState("idle");
    }
  }

  private maybeTriggerServerContinuation(originFront: VoiceFrontSession): void {
    if (this.ended || this.closing || this.front !== originFront) return;
    if (this.pendingServerToolCallIds.size > 0) return;
    const pending = this.pendingServerContinuation;
    if (!pending || pending.front !== originFront || pending.seq !== this.delegationSeq) return;
    this.pendingServerContinuation = null;
    this.liveActivity.noteContinuation();
    this.setAssistantState("checking");
    originFront.submitToolOutputs?.([], { triggerResponse: true });
  }

  private closeFrontTracked(target: VoiceFrontSession, reason: string): Promise<void> {
    if (this.front === target) {
      this.front = null;
      this.clearServerDelegationState();
      this.stopLiveMutePacer();
    }
    this.requeueUnackedCommentaryFor(target);
    this.closingFront = target;
    let p!: Promise<void>;
    p = (async () => {
      try {
        const res = await target.close(reason);
        this.commitCurrentSessionUsage(res.usageSeconds);
      } catch {
        this.commitCurrentSessionUsage();
      } finally {
        if (this.closingFront === target) this.closingFront = null;
        if (this.closingFrontPromise === p) this.closingFrontPromise = null;
      }
    })();
    this.closingFrontPromise = p;
    return p;
  }

  /** Browser WS dropped without explicit `stop`: close Layer 1 and pause until
   *  reconnect or grace expiry. */
  async detach(): Promise<void> {
    this.clientEvents = null;
    this.stopLiveMutePacer();
    this.cancelReconnect();
    this.openAbort?.abort();
    this.openAbort = null;
    const f = this.front;
    if (f) {
      await this.closeFrontTracked(f, "client-detached");
    }
  }

  sendAudio(frame: VoiceAudioFrame): void {
    if (this.ended || this.closing || !this.front) return;
    if (this.muted) {
      // GPT-Live requires a continuous paced audio stream to emit replies;
      // zero-fill incoming frames while muted instead of dropping them.
      if (frame.pcm.byteLength > 0) {
        this.lastLiveAudioForwardedAtMs = this.now();
        this.front.sendAudio({
          pcm: new ArrayBuffer(frame.pcm.byteLength),
          sampleRate: frame.sampleRate,
          channels: frame.channels
        });
      }
      return;
    }
    if (frame.pcm.byteLength > 0) {
      this.lastLiveAudioForwardedAtMs = this.now();
    }
    this.front.sendAudio(frame);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    this.front?.setMuted(muted);
    this.syncLiveMutePacer();
  }

  private syncLiveMutePacer(): void {
    if (this.muted && !this.ended && !this.closing && this.front) {
      if (!this.liveMutePacerTimer) {
        this.liveMutePacerTimer = setInterval(() => {
          if (!this.muted || this.ended || this.closing || !this.front) {
            this.stopLiveMutePacer();
            return;
          }
          // Skip if client frames already forwarded silence recently.
          if (this.now() - this.lastLiveAudioForwardedAtMs < LIVE_MUTE_SILENCE_INTERVAL_MS * 0.8) {
            return;
          }
          this.lastLiveAudioForwardedAtMs = this.now();
          this.front.sendAudio({
            pcm: new ArrayBuffer(LIVE_MUTE_SILENCE_BYTES),
            sampleRate: 24_000,
            channels: 1
          });
        }, LIVE_MUTE_SILENCE_INTERVAL_MS);
      }
    } else {
      this.stopLiveMutePacer();
    }
  }

  private stopLiveMutePacer(): void {
    if (this.liveMutePacerTimer) {
      clearInterval(this.liveMutePacerTimer);
      this.liveMutePacerTimer = null;
    }
  }

  /** Permanently end this call, archive transcript + post summary (if >=1
   *  user utterance), and notify attached client. Idempotent. */
  async endCall(reason: string, afterMs?: number, opts?: { summaryBudgetMs?: number }): Promise<void> {
    if (this.finalizing) return this.finalizing;
    this.finalizing = this.doEndCall(reason, afterMs, opts?.summaryBudgetMs);
    return this.finalizing;
  }

  private async doEndCall(reason: string, afterMs?: number, summaryBudgetMs?: number): Promise<void> {
    // Enter `closing` BEFORE calling `front.close()` so pending final transcripts
    // flushed by Layer 1 are still persisted to `voice_call_entries` before we
    // count user turns and archive.
    this.closing = true;
    this.delegationSeq += 1;
    this.activeServerDelegationId = null;
    this.activeServerDelegationRunning = false;
    this.serverToolAbort?.abort();
    this.serverToolAbort = null;
    this.foregroundTools?.abort.abort();
    this.foregroundTools = null;
    this.pendingServerToolCallIds.clear();
    this.pendingServerContinuation = null;
    this.unackedDelegatedCommentary = null;
    this.userUtteranceOpen = false;
    this.liveActivity.clear();
    this.currentAssistantState = "idle";
    this.wakeUserTranscriptWaiters();
    for (const listener of [...this.closingListeners]) {
      try { listener(reason); } catch { /* ignore */ }
    }
    this.clearLimitTimers();
    this.stopLiveMutePacer();
    this.cancelReconnect();
    this.openAbort?.abort();
    this.openAbort = null;
    this.stopUpdates?.();
    this.stopUpdates = null;
    this.pendingSpokenUpdates = [];
    // Terminal shutdown: force-abort any in-flight Layer 2 LLM stream so it
    // stops consuming tokens immediately (already-submitted Layer 3 wakes run independently).
    this.deps.abortAssistant?.({ force: true });

    // Notify the browser immediately so the UI stops mic capture instead of
    // waiting on the hang-up summary LLM call.
    const events = this.clientEvents;
    this.clientEvents = null;
    events?.onClose(reason, afterMs);

    if (this.closingFrontPromise) {
      await this.closingFrontPromise;
    }
    const f = this.front;
    if (f) {
      await this.closeFrontTracked(f, reason);
    }

    if (this.partialUserText.trim()) {
      this.deps.callStore.appendEntry(this.callId, {
        kind: "user",
        text: this.partialUserText.trim(),
        meta: null
      });
      this.partialUserText = "";
    }

    this.ended = true;

    const durationMs = Math.max(0, this.now() - this.startedAtMs);
    const userTurns = this.deps.callStore.countEntriesByKind(this.callId, "user");
    const status = reason === "provider-unavailable" ? "error" : "ended";

    if (userTurns === 0) {
      this.deps.callStore.finalizeCall(this.callId, {
        status,
        endReason: reason,
        durationMs,
        usageSeconds: this.totalUsageSeconds ?? null
      });
    } else {
      await this.finalizeSubstantiveCall(status, reason, durationMs, summaryBudgetMs);
    }

    for (const listener of [...this.endedListeners]) {
      try { listener(reason); } catch { /* ignore */ }
    }
  }

  private async finalizeSubstantiveCall(
    status: "ended" | "error",
    reason: string,
    durationMs: number,
    summaryBudgetMs?: number
  ): Promise<void> {
    this.deps.callStore.updateUsage(this.callId, { durationMs, usageSeconds: this.totalUsageSeconds });
    const detail = this.deps.callStore.getCall(this.callId);
    if (!detail) return;

    const handoffCount = this.deps.callStore.countEntriesByKind(this.callId, "handoff");
    const durationLabel = formatVoiceDuration(durationMs);

    let transcriptFile: string | null = null;
    try {
      transcriptFile = writeVoiceCallArchive(this.deps.archiveDir, detail.call, detail.entries, this.deps.timeZone);
    } catch {
      transcriptFile = null;
    }

    let summary: string;
    try {
      const summaryTask = this.deps.summarizeCall({ entries: detail.entries, durationMs, handoffCount });
      const rawSummary = summaryBudgetMs !== undefined
        ? await Promise.race([
            summaryTask,
            new Promise<string>((resolve) => setTimeout(() => resolve(""), summaryBudgetMs))
          ])
        : await summaryTask;
      summary = rawSummary.trim() || voiceCallFallbackSummary(durationLabel);
    } catch {
      summary = voiceCallFallbackSummary(durationLabel);
    }

    const text = voiceCallSummaryMessage({
      summary,
      transcriptFile: transcriptFile ?? "(unavailable)",
      durationLabel,
      handoffCount
    });

    // Commit the Personal summary card and call finalization atomically so a
    // crash between writes can never cause startup recovery to post a duplicate.
    const appended = this.deps.callStore.runInTransaction(() => {
      const existingId = this.deps.callStore.findSummaryMessageIdByCallId(this.deps.personalThreadId, this.callId);
      const inserted = existingId
        ? null
        : this.deps.agentStore.appendMessage({
            threadId: this.deps.personalThreadId,
            role: "user",
            source: "voice",
            content: {
              type: "text",
              text,
              voiceCall: {
                callId: this.callId,
                durationMs,
                transcriptFile: transcriptFile ?? "",
                handoffCount,
                protocol: "live",
                model: this.activeModel,
                summary
              }
            }
          });
      this.deps.callStore.finalizeCall(this.callId, {
        status,
        endReason: reason,
        durationMs,
        usageSeconds: this.totalUsageSeconds ?? null,
        summary,
        transcriptFile,
        summaryMessageId: inserted?.id ?? existingId
      });
      return inserted;
    });

    if (appended) {
      this.deps.sse.emit(SSE_EVENTS.agentMessageAppended, {
        threadId: this.deps.personalThreadId,
        message: appended
      });
    }
  }

  private async openLayer1(replayTurns?: readonly VoiceReplayTurn[]): Promise<VoiceFrontSession | null> {
    this.openAbort?.abort();
    const controller = new AbortController();
    this.openAbort = controller;
    let thisSession: VoiceFrontSession | null = null;
    const isStaleSession = () => thisSession !== null && this.front !== thisSession;

    const frontEvents: VoiceFrontEvents = {
      onAudio: (frame) => {
        if (isStaleSession()) return;
        if (!this.ended && !this.closing) this.clientEvents?.onAudio(frame);
      },
      onTranscript: (delta) => {
        if (this.ended) return;
        const isFlushingClose = thisSession !== null && this.closingFront === thisSession;
        if (isStaleSession() && !(isFlushingClose && delta.isFinal)) return;
        if ((this.closing || isFlushingClose) && !delta.isFinal) return;
        if (!this.closing) {
          this.clientEvents?.onTranscript({
            speaker: delta.speaker,
            text: delta.text,
            isFinal: delta.isFinal
          });
        }
        if (delta.speaker === "user") {
          const hasText = delta.text.trim().length > 0;
          if (!this.closing) this.noteUserSpeech();
          if (delta.isFinal) {
            const wasOpen = this.userUtteranceOpen;
            this.userUtteranceOpen = false;
            const trimmed = delta.text.trim();
            this.partialUserText = "";
            if (!this.closing && hasText && !wasOpen) {
              // Standalone final user transcript (no preceding partial) starts a new turn.
              this.liveActivity.clearIfCompleted();
            }
            if (trimmed) {
              const entry = this.deps.callStore.appendEntry(this.callId, {
                kind: "user",
                text: trimmed,
                meta: delta.startMs !== undefined || delta.endMs !== undefined
                  ? { startMs: delta.startMs, endMs: delta.endMs }
                  : null
              });
              this.lastUserEntrySeq = entry.seq;
              if (!this.closing) this.clientEvents?.onCallEntry(entry);
            }
          } else {
            if (!this.closing && hasText && !this.userUtteranceOpen) {
              this.userUtteranceOpen = true;
              this.liveActivity.clearIfCompleted();
            }
            this.partialUserText += delta.text;
          }
          this.wakeUserTranscriptWaiters();
        } else if (delta.isFinal && delta.text.trim()) {
          const wasInterrupted = Boolean(delta.interrupted);
          const text = wasInterrupted ? `${delta.text.trim()} [interrupted]` : delta.text.trim();
          const meta: Record<string, unknown> = {};
          if (delta.startMs !== undefined) meta.startMs = delta.startMs;
          if (delta.endMs !== undefined) meta.endMs = delta.endMs;
          if (wasInterrupted) meta.interrupted = true;
          const entry = this.deps.callStore.appendEntry(this.callId, {
            kind: "assistant",
            text,
            meta: Object.keys(meta).length > 0 ? meta : null
          });
          this.lastAssistantEntrySeq = entry.seq;
          if (!this.closing) this.clientEvents?.onCallEntry(entry);
        }
      },
      onDelegation: (delegation) => {
        if (isStaleSession()) return;
        if (this.ended || this.closing) return;
        if (this.deps.delegationMode === "responses" || delegation.target === "responses") {
          this.delegationSeq += 1;
          this.activeServerDelegationId = delegation.delegationId;
          this.activeServerDelegationRunning = true;
          this.pendingServerContinuation = null;
          this.serverToolAbort?.abort();
          this.serverToolAbort = null;
          this.setAssistantState("checking");
          this.liveActivity.start({
            delegationId: delegation.delegationId,
            mode: "responses",
            model: this.deps.delegationModel
          });
          return;
        }
        void this.runDelegation(delegation);
      },
      onDelegationProgress: (event) => {
        if (isStaleSession() || this.ended || this.closing) return;
        if (this.deps.delegationMode !== "responses") return;
        const isForegroundProgress = event.kind === "function-call-started" && event.foreground === true;
        if (
          !isForegroundProgress &&
          this.activeServerDelegationId &&
          event.delegationId &&
          event.delegationId !== this.activeServerDelegationId
        ) {
          return;
        }
        if (!this.liveActivity.snapshot?.active) {
          this.liveActivity.start({
            delegationId: event.delegationId || this.activeServerDelegationId || `del_${this.delegationSeq}`,
            mode: "responses",
            model: event.kind === "response-started" ? (event.model ?? this.deps.delegationModel) : this.deps.delegationModel
          });
        }
        this.liveActivity.applyServerProgress(event);
      },
      onFunctionCalls: ({ delegationId, calls, cancelled, cancelReason, foreground }) => {
        if (isStaleSession() || this.ended || this.closing) return;
        if (this.deps.delegationMode !== "responses" || !this.deps.executeServerToolCall) return;
        const originFront = thisSession;
        if (!originFront) return;
        if (foreground) {
          if (cancelled) {
            const reason = cancelReason ?? "Foreground tool call cancelled.";
            originFront.submitToolOutputs?.(
              calls.map((c) => ({
                callId: c.callId,
                output: JSON.stringify({ cancelled: true, reason })
              })),
              { triggerResponse: false }
            );
            for (const call of calls) {
              this.liveActivity.noteToolEnd({ toolName: call.name, callId: call.callId, ok: false });
            }
            if ((!this.foregroundTools || this.foregroundTools.pending === 0) && !this.activeServerDelegationRunning) {
              this.liveActivity.complete(false);
              this.setAssistantState("idle");
            }
            return;
          }
          this.enqueueForegroundToolCalls(originFront, delegationId, calls);
          return;
        }
        for (const call of calls) {
          this.pendingServerToolCallIds.add(call.callId);
        }
        // If the response terminated incomplete/failed or was already superseded
        // while the session is still open, resolve pending call_ids with
        // cancellation outputs without executing tools or triggering response.create.
        const superseded = Boolean(
          this.activeServerDelegationId && delegationId && delegationId !== this.activeServerDelegationId
        );
        if (cancelled || superseded) {
          const reason = cancelled
            ? (cancelReason ?? "Delegated response did not complete.")
            : "Superseded by a newer user turn.";
          originFront.submitToolOutputs?.(
            calls.map((c) => ({
              callId: c.callId,
              output: JSON.stringify({ cancelled: true, reason })
            })),
            { triggerResponse: false }
          );
          for (const call of calls) {
            this.pendingServerToolCallIds.delete(call.callId);
          }
          this.maybeTriggerServerContinuation(originFront);
          return;
        }
        void this.runServerToolCalls(originFront, delegationId, calls);
      },
      onDelegationResponseComplete: (usage) => {
        const isFlushingClose = thisSession !== null && this.closingFront === thisSession;
        if (isStaleSession() && !isFlushingClose) return;
        try {
          this.deps.onServerDelegationUsage?.(usage);
        } catch {
          // Usage recording must never disrupt an active voice call.
        }
        if (this.ended || this.closing || isFlushingClose) return;
        if ((usage.hostedWebSearchCalls ?? 0) > 0 || usage.webSearchRequests > 0) {
          const webSearchStepId = this.liveActivity.latestStepIdForPhase("web-search");
          const entry = this.deps.callStore.appendEntry(this.callId, {
            kind: "tool",
            text: voiceToolDoneLabel("web_search"),
            meta: {
              tool: "web_search",
              ok: usage.status === "completed",
              serverBuiltIn: true,
              ...(usage.delegationId ? { delegationId: usage.delegationId } : {}),
              ...(webSearchStepId ? { activityStepId: webSearchStepId } : {})
            }
          });
          this.clientEvents?.onCallEntry(entry);
        }
        if (
          !usage.hasFunctionCalls &&
          (!this.activeServerDelegationId || !usage.delegationId || usage.delegationId === this.activeServerDelegationId)
        ) {
          this.activeServerDelegationRunning = false;
          if (!this.foregroundTools || this.foregroundTools.pending === 0) {
            this.liveActivity.complete(usage.status === "completed");
            this.setAssistantState("idle");
          }
        }
      },
      onOutputActiveChange: (speaking) => {
        if (isStaleSession()) return;
        if (!this.ended && !this.closing) this.clientEvents?.onOutputActive(speaking);
      },
      onUsage: ({ seconds }) => {
        if (isStaleSession()) return;
        if (seconds !== undefined) this.recordUsage(seconds);
      },
      onError: (err) => {
        if (isStaleSession() || this.ended || this.closing) return;
        const recoverable = err.kind === "protocol" || err.kind === "rate-limit";
        if (recoverable) {
          const notice = this.deps.callStore.appendEntry(this.callId, {
            kind: "notice",
            text: err.message,
            meta: { recoverable: true, kind: err.kind }
          });
          this.clientEvents?.onCallEntry(notice);
        }
        this.clientEvents?.onError(err.message, { recoverable });
      },
      onClose: (reason) => {
        if (isStaleSession() || this.ended || this.closing || !this.clientEvents) return;
        const dropped = thisSession;
        this.front = null;
        this.clearServerDelegationState();
        this.stopLiveMutePacer();
        if (dropped) this.requeueUnackedCommentaryFor(dropped);
        this.commitCurrentSessionUsage();
        this.scheduleProviderReconnect(0, this.reconnectGeneration, reason === "reasoning-summary-refused");
      }
    };

    const opened = await this.deps.openFront(frontEvents, replayTurns, controller.signal);
    if (controller.signal.aborted || this.ended || this.closing) {
      try { await opened.close("cancelled"); } catch { /* ignore */ }
      return null;
    }

    thisSession = opened;
    this.front = opened;
    this.activeModel = opened.model;
    this.syncLiveMutePacer();
    if (this.clientEvents && !this.idleTimer) {
      this.armIdleTimer();
    }
    return opened;
  }

  private hasFreshUserInput(): boolean {
    if (this.partialUserText.trim()) return true;
    return this.lastUserEntrySeq > this.lastDelegatedUserSeq && this.lastUserEntrySeq > this.lastAssistantEntrySeq;
  }

  /** Runs foreground session tool calls (such as Qwen Live `session.tools`) in a
   *  session-scoped sequential queue independent of backend Responses delegation
   *  IDs so sibling calls never abort each other, backend delegations never
   *  falsely supersede foreground lookups, and reconnecting detaches obsolete work. */
  private enqueueForegroundToolCalls(
    originFront: VoiceFrontSession,
    delegationId: string,
    calls: readonly VoiceFrontFunctionCall[]
  ): void {
    const execute = this.deps.executeServerToolCall;
    if (!execute || calls.length === 0) return;
    if (!this.foregroundTools || this.foregroundTools.front !== originFront) {
      this.foregroundTools = {
        front: originFront,
        abort: new AbortController(),
        queue: Promise.resolve(),
        pending: 0
      };
    }
    const state = this.foregroundTools;
    state.pending += calls.length;

    const runBatch = async () => {
      const isSessionGone = () =>
        this.ended ||
        this.closing ||
        this.front !== originFront ||
        this.foregroundTools !== state ||
        state.abort.signal.aborted;
      const outputs: Array<{ callId: string; output: string }> = [];
      let allOk = true;
      for (const call of calls) {
        if (isSessionGone()) {
          state.pending = Math.max(0, state.pending - 1);
          continue;
        }
        if (!this.liveActivity.snapshot?.active) {
          this.liveActivity.start({
            delegationId: delegationId || call.callId,
            mode: "responses",
            model: this.deps.delegationModel
          });
        }
        this.setAssistantState(call.name === HANDOFF_TOOL_NAME ? "handing-off" : "checking");
        const stepId = this.liveActivity.noteToolStart({
          toolName: call.name,
          callId: call.callId,
          args: call.argumentsJson
        });
        let ok = false;
        let output: string;
        try {
          const res = await execute(call, state.abort.signal);
          ok = res.ok;
          output = res.output;
        } catch (err) {
          ok = false;
          output = JSON.stringify({ error: errorText(err) });
        }
        if (!ok) allOk = false;
        if (!isSessionGone()) {
          this.liveActivity.noteToolEnd({ stepId, toolName: call.name, callId: call.callId, ok });
        }
        if (!this.ended && !this.closing && this.foregroundTools === state && call.name !== HANDOFF_TOOL_NAME) {
          const label = voiceToolDoneLabel(call.name);
          const entry = this.deps.callStore.appendEntry(this.callId, {
            kind: "tool",
            text: ok ? label : `${label} (failed)`,
            meta: {
              tool: call.name,
              ok,
              ...(delegationId ? { delegationId } : {}),
              ...(stepId ? { activityStepId: stepId } : {})
            }
          });
          this.clientEvents?.onCallEntry(entry);
        }
        outputs.push({ callId: call.callId, output });
        state.pending = Math.max(0, state.pending - 1);
      }

      if (isSessionGone()) return;
      if (outputs.length > 0) {
        originFront.submitToolOutputs?.(outputs, { triggerResponse: false });
      }
      if (state.pending === 0 && !this.activeServerDelegationRunning) {
        this.liveActivity.complete(allOk);
        this.setAssistantState("idle");
      }
    };

    state.queue = state.queue.then(runBatch, runBatch);
  }

  private async runServerToolCalls(
    originFront: VoiceFrontSession,
    delegationId: string,
    calls: readonly VoiceFrontFunctionCall[]
  ): Promise<void> {
    const execute = this.deps.executeServerToolCall;
    if (!execute || calls.length === 0) return;

    const mySeq = this.delegationSeq;
    const controller = new AbortController();
    this.serverToolAbort?.abort();
    this.serverToolAbort = controller;

    const isSessionGone = () => this.ended || this.closing || this.front !== originFront;
    const isSuperseded = () =>
      mySeq !== this.delegationSeq ||
      (Boolean(this.activeServerDelegationId) && Boolean(delegationId) && delegationId !== this.activeServerDelegationId);

    // Execute sequentially (matching VoiceAssistantRunner) so duplicate
    // handoffs deduplicate cleanly. If superseded while the same session stays
    // open, skip remaining tools and still emit cancellation outputs so every
    // call_id is resolved on the Responses backend.
    const outputs: Array<{ callId: string; output: string }> = [];
    for (const call of calls) {
      if (isSessionGone()) {
        if (this.serverToolAbort === controller) {
          this.serverToolAbort = null;
        }
        return;
      }
      if (isSuperseded()) {
        outputs.push({
          callId: call.callId,
          output: JSON.stringify({ cancelled: true, reason: "Superseded by a newer user turn." })
        });
        continue;
      }
      if (call.name === HANDOFF_TOOL_NAME) {
        this.setAssistantState("handing-off");
      }
      const stepId = this.liveActivity.noteToolStart({
        toolName: call.name,
        callId: call.callId,
        args: call.argumentsJson
      });
      let ok = false;
      let output: string;
      try {
        const res = await execute(call, controller.signal);
        ok = res.ok;
        output = res.output;
      } catch (err) {
        ok = false;
        output = JSON.stringify({ error: errorText(err) });
      }
      if (!isSessionGone() && !isSuperseded()) {
        this.liveActivity.noteToolEnd({ stepId, toolName: call.name, callId: call.callId, ok });
      }
      if (!this.ended && !this.closing && call.name !== HANDOFF_TOOL_NAME) {
        const label = voiceToolDoneLabel(call.name);
        const entry = this.deps.callStore.appendEntry(this.callId, {
          kind: "tool",
          text: ok ? label : `${label} (failed)`,
          meta: {
            tool: call.name,
            ok,
            ...(delegationId ? { delegationId } : {}),
            ...(stepId ? { activityStepId: stepId } : {})
          }
        });
        this.clientEvents?.onCallEntry(entry);
      }
      outputs.push({ callId: call.callId, output });
    }

    if (this.serverToolAbort === controller) {
      this.serverToolAbort = null;
    }
    if (isSessionGone()) {
      for (const call of calls) this.pendingServerToolCallIds.delete(call.callId);
      return;
    }
    for (const o of outputs) {
      this.pendingServerToolCallIds.delete(o.callId);
    }
    if (isSuperseded()) {
      originFront.submitToolOutputs?.(outputs, { triggerResponse: false });
      this.maybeTriggerServerContinuation(originFront);
      return;
    }

    // Only request `response.create` once every pending call_id on this live
    // session (including any superseded non-abortable tool still finishing) has
    // an output submitted; otherwise defer continuation until the last one lands.
    if (this.pendingServerToolCallIds.size === 0) {
      this.pendingServerContinuation = null;
      this.liveActivity.noteContinuation();
      this.setAssistantState("checking");
      originFront.submitToolOutputs?.(outputs, { triggerResponse: true });
    } else {
      this.pendingServerContinuation = { front: originFront, seq: mySeq };
      originFront.submitToolOutputs?.(outputs, { triggerResponse: false });
    }
  }

  private async runDelegation(delegation: VoiceFrontDelegation): Promise<void> {
    const originFront = this.front;
    const startedAt = this.now();

    // `session.delegation.created` carries no task text; if ASR has not emitted
    // the triggering utterance yet, wait briefly before deciding whether to run.
    if (!this.hasFreshUserInput()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, DELEGATION_TRANSCRIPT_WAIT_MS);
        this.userTranscriptWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      if (this.ended || this.closing || !this.hasFreshUserInput()) {
        return;
      }
    }

    if (this.ended || this.closing) return;
    this.delegationSeq += 1;
    const mySeq = this.delegationSeq;
    this.unackedDelegatedCommentary = null;
    this.deps.abortAssistant?.();

    this.lastDelegatedUserSeq = this.lastUserEntrySeq;

    const recent = this.deps.callStore.recentDialogueTurns(this.callId, 6).map((t) => ({
      speaker: t.role,
      text: t.text
    }));
    if (this.partialUserText.trim()) {
      recent.push({ speaker: "user", text: this.partialUserText.trim() });
    }

    this.setAssistantState("checking");
    this.liveActivity.start({ delegationId: delegation.delegationId, mode: "client" });
    const activeToolSteps: Array<{ toolName: string; stepId: string }> = [];
    try {
      const result = await this.deps.handleDelegation({
        delegationId: delegation.delegationId,
        transcriptWindow: recent,
        beforeHandoff: async () => !this.ended && !this.closing && mySeq === this.delegationSeq,
        onToolStart: (toolName, args) => {
          if (this.ended || this.closing || mySeq !== this.delegationSeq) return;
          if (toolName === HANDOFF_TOOL_NAME) {
            this.setAssistantState("handing-off");
          }
          const stepId = this.liveActivity.noteToolStart({ toolName, args });
          activeToolSteps.push({ toolName, stepId });
        },
        onToolEnd: (toolName, ok) => {
          if (this.ended || this.closing) return;
          let matchedStepId: string | undefined;
          if (mySeq === this.delegationSeq) {
            const matchIdx = activeToolSteps.findIndex((item) => item.toolName === toolName);
            const matched = matchIdx !== -1 ? activeToolSteps.splice(matchIdx, 1)[0] : undefined;
            matchedStepId = matched?.stepId;
            this.liveActivity.noteToolEnd({ stepId: matchedStepId, toolName, ok });
          }
          if (toolName === HANDOFF_TOOL_NAME) return;
          const label = voiceToolDoneLabel(toolName);
          const entry = this.deps.callStore.appendEntry(this.callId, {
            kind: "tool",
            text: ok ? label : `${label} (failed)`,
            meta: {
              tool: toolName,
              ok,
              delegationId: delegation.delegationId,
              ...(matchedStepId ? { activityStepId: matchedStepId } : {})
            }
          });
          this.clientEvents?.onCallEntry(entry);
        }
      });

      if (this.ended || this.closing || mySeq !== this.delegationSeq) return;
      if (result.stale) {
        this.liveActivity.clear();
        this.setAssistantState("idle");
        return;
      }
      this.liveActivity.complete(!result.failed);
      this.setAssistantState("idle");

      const f = this.front;
      // If Layer 1 disconnected or was replaced while Layer 2 was running, NEVER
      // submit the old delegationId to a different session; deliver as a normal
      // spoken update once a session is attached.
      if (!f || f !== originFront) {
        if (result.spokenText.trim()) {
          this.queueOrDeliverSpokenUpdate({ text: result.spokenText.trim() });
        }
        return;
      }

      const shouldAbort = () => this.ended || this.closing || mySeq !== this.delegationSeq || this.front !== originFront;
      const elapsed = this.now() - startedAt;
      if (elapsed < (this.deps.fastAckThresholdMs ?? DEFAULT_FAST_ACK_THRESHOLD_MS)) {
        await f.deliverThinking({ text: "", delegationId: delegation.delegationId, shouldAbort });
        if (this.ended || this.closing || mySeq !== this.delegationSeq) return;
        if (this.front !== originFront) {
          if (result.spokenText.trim()) {
            this.queueOrDeliverSpokenUpdate({ text: result.spokenText.trim() });
          }
          return;
        }
      }

      const trimmedSpoken = result.spokenText.trim();
      let delivered = false;
      if (trimmedSpoken && originFront) {
        this.unackedDelegatedCommentary = { front: originFront, seq: mySeq, text: trimmedSpoken };
      }
      try {
        await f.deliverCommentary({
          text: result.spokenText,
          delegationId: delegation.delegationId,
          shouldAbort,
          onDelivered: () => {
            delivered = true;
            if (
              this.unackedDelegatedCommentary?.front === originFront &&
              this.unackedDelegatedCommentary?.seq === mySeq
            ) {
              this.unackedDelegatedCommentary = null;
            }
          }
        });
      } catch {
        delivered = false;
      }
      if (
        !delivered &&
        !this.ended &&
        !this.closing &&
        mySeq === this.delegationSeq &&
        this.front !== originFront &&
        trimmedSpoken &&
        this.unackedDelegatedCommentary?.front === originFront &&
        this.unackedDelegatedCommentary?.seq === mySeq
      ) {
        this.unackedDelegatedCommentary = null;
        this.queueOrDeliverSpokenUpdate({ text: trimmedSpoken });
      }
    } catch (err) {
      if (!this.ended && !this.closing && mySeq === this.delegationSeq) {
        this.liveActivity.complete(false);
        this.setAssistantState("idle");
        const message = errorText(err);
        const notice = this.deps.callStore.appendEntry(this.callId, {
          kind: "notice",
          text: message,
          meta: { recoverable: true }
        });
        this.clientEvents?.onCallEntry(notice);
        this.clientEvents?.onError(message, { recoverable: true });
      }
    }
  }

  private handleSpokenUpdate(text: string, key?: string): void {
    const trimmed = text.trim();
    if (this.ended || this.closing || !trimmed) return;
    if (key && this.heardUpdates.has(key)) return;
    if (key && this.pendingSpokenUpdates.some((u) => u.key === key)) return;
    const entry = this.deps.callStore.appendEntry(this.callId, {
      kind: "update",
      text: trimmed,
      meta: key ? { key } : null
    });
    this.clientEvents?.onCallEntry(entry);
    this.queueOrDeliverSpokenUpdate({ text: trimmed, key });
  }

  private queueOrDeliverSpokenUpdate(item: { text: string; key?: string }): void {
    this.pendingSpokenUpdates.push(item);
    if (this.pendingSpokenUpdates.length > 6) {
      this.pendingSpokenUpdates.shift();
    }
    const f = this.front;
    if (f && !this.ended && !this.closing) {
      this.dispatchPendingUpdate(f, item);
    }
  }

  private dispatchPendingUpdate(front: VoiceFrontSession, item: { text: string; key?: string }): void {
    let marked = false;
    const markDelivered = () => {
      if (marked) return;
      marked = true;
      if (item.key) this.heardUpdates.add(item.key);
      const idx = this.pendingSpokenUpdates.indexOf(item);
      if (idx !== -1) this.pendingSpokenUpdates.splice(idx, 1);
    };
    void front
      .deliverCommentary({
        text: item.text,
        delegationId: null,
        shouldAbort: () => this.ended || this.closing || this.front !== front,
        onDelivered: markDelivered
      })
      .catch(() => { /* leave item pending for retry on replacement session */ });
  }

  private flushPendingSpokenUpdates(): void {
    const f = this.front;
    if (!f || this.ended || this.closing || this.pendingSpokenUpdates.length === 0) return;
    for (const item of [...this.pendingSpokenUpdates]) {
      this.dispatchPendingUpdate(f, item);
    }
  }

  private recordUsage(seconds: number): void {
    this.hasUsage = true;
    this.currentSessionUsageSeconds = Math.max(this.currentSessionUsageSeconds, seconds);
    this.deps.callStore.updateUsage(this.callId, {
      usageSeconds: this.totalUsageSeconds,
      durationMs: Math.max(0, this.now() - this.startedAtMs)
    });
  }

  private commitCurrentSessionUsage(finalSeconds?: number): void {
    if (finalSeconds !== undefined) {
      this.hasUsage = true;
      this.currentSessionUsageSeconds = Math.max(this.currentSessionUsageSeconds, finalSeconds);
    }
    this.completedSessionUsageSeconds += this.currentSessionUsageSeconds;
    this.currentSessionUsageSeconds = 0;
    if (this.hasUsage) {
      this.deps.callStore.updateUsage(this.callId, {
        usageSeconds: this.totalUsageSeconds,
        durationMs: Math.max(0, this.now() - this.startedAtMs)
      });
    }
  }

  private noteUserSpeech(): void {
    this.lastSpeechAtMs = this.now();
    this.armIdleTimer();
  }

  private armLimitTimers(): void {
    this.armIdleTimer();
    if (this.deps.maxSessionMs > 0 && !this.maxTimer) {
      const remaining = Math.max(0, this.startedAtMs + this.deps.maxSessionMs - this.now());
      this.maxTimer = setTimeout(() => {
        this.maxTimer = null;
        void this.endCall("max-session-reached", this.deps.maxSessionMs);
      }, remaining);
    }
  }

  private armIdleTimer(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.deps.idleTimeoutMs <= 0 || this.ended || this.closing) return;
    const remaining = Math.max(0, this.lastSpeechAtMs + this.deps.idleTimeoutMs - this.now());
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.endCall("idle-timeout", this.deps.idleTimeoutMs);
    }, remaining);
  }

  private clearLimitTimers(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.maxTimer) { clearTimeout(this.maxTimer); this.maxTimer = null; }
  }

  private scheduleProviderReconnect(attempt = 0, gen = this.reconnectGeneration, immediate = false): void {
    if (this.ended || this.closing || !this.clientEvents || gen !== this.reconnectGeneration) return;
    const delays = this.deps.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    if (attempt >= delays.length) {
      void this.endCall("provider-unavailable");
      return;
    }
    if (attempt === 0) this.clientEvents.onReconnecting();
    const delayMs = immediate && attempt === 0 ? 0 : delays[attempt]!;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      if (this.ended || this.closing || !this.clientEvents || gen !== this.reconnectGeneration) return;
      try {
        const replayTurns = this.deps.callStore.recentDialogueTurns(this.callId, REPLAY_TURN_LIMIT);
        const opened = await this.openLayer1(replayTurns);
        if (!opened || gen !== this.reconnectGeneration) return;
        if (!this.ended && !this.closing && this.clientEvents) {
          if (this.muted) this.front?.setMuted(true);
          this.clientEvents.onResumed();
          this.flushPendingSpokenUpdates();
        }
      } catch {
        if (gen !== this.reconnectGeneration) return;
        this.scheduleProviderReconnect(attempt + 1, gen);
      }
    }, delayMs);
  }

  private cancelReconnect(): void {
    this.reconnectGeneration += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
