import type { WSContext } from "hono/ws";
import {
  API_ROUTES,
  VOICE_CLIENT_MESSAGES,
  VOICE_SERVER_MESSAGES,
  type VoiceClientMessage,
  type VoiceServerMessage
} from "../../../shared/api-contracts.js";
import type { VoiceCallClientEvents, VoiceCallOrchestrator } from "./voice-call-orchestrator.js";
import { isRecord } from "../../../shared/guards.js";
import { errorText } from "../../../shared/error-text.js";
import { arrayBufferToBase64, base64ToArrayBuffer } from "../../../shared/base64.js";

export const VOICE_PATH = API_ROUTES.voiceWs;
const DEFAULT_DISCONNECT_GRACE_MS = 15_000;

export interface VoiceRouteDeps {
  /** Activation-scoped three-layer call factory. */
  buildCall: (input: { activationId: string | null }) => VoiceCallOrchestrator;
  /** Disconnect grace window before a dropped browser socket finalizes the call. Default 15 000 ms. */
  disconnectGraceMs?: number;
  /** Persisted lookup for terminal activation IDs after a server restart. */
  lookupEndedActivation?: (activationId: string) => "superseded" | "ended" | null;
}

interface CallActivation {
  id: string | null;
  call: VoiceCallOrchestrator;
  ws: WSContext | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

export class VoiceSessionGateway {
  private activeCall: CallActivation | null = null;
  /** Bounded set of recently ended activation IDs so automatic reconnect
   *  retries from a superseded or grace-expired device never hijack the new
   *  device or create a second call under the old ID. */
  private readonly endedActivations = new Map<string, "superseded" | "ended">();

  constructor(private readonly deps: VoiceRouteDeps) {}

  private rememberEndedActivation(id: string | null, outcome: "superseded" | "ended"): void {
    if (!id) return;
    this.endedActivations.delete(id);
    this.endedActivations.set(id, outcome);
    if (this.endedActivations.size > 64) {
      const oldest = this.endedActivations.keys().next().value;
      if (oldest !== undefined) this.endedActivations.delete(oldest);
    }
  }

  createHandlers(options: { activationId?: string | null } = {}) {
    const activationId = options.activationId ?? null;
    let myWs: WSContext | null = null;
    let attached: CallActivation | null = null;
    let goneReason: string | null = null;
    let explicitStop = false;

    return {
      onOpen: async (_event: unknown, ws: WSContext) => {
        myWs = ws;
        const entry = await this.openCall(ws, activationId, {
          onBound: (bound) => { attached = bound; },
          isStopped: () => explicitStop,
          isGone: () => goneReason !== null
        });
        if (goneReason) {
          if (entry && entry.ws === ws) {
            attached = null;
            await this.handleCallSocketClosed(entry, ws, explicitStop, goneReason);
          }
          return;
        }
        attached = entry;
      },
      onMessage: async (event: { data: unknown }) => {
        const msg = parseJsonMessage(event.data) as Partial<VoiceClientMessage> | null;
        if (!isRecord(msg)) return;
        if (msg.type === VOICE_CLIENT_MESSAGES.stop) {
          explicitStop = true;
          if (attached && (!myWs || attached.ws === myWs) && !attached.call.isEnded) {
            const target = attached;
            attached = null;
            this.clearGrace(target);
            this.rememberEndedActivation(target.id, "ended");
            if (this.activeCall === target) this.activeCall = null;
            if (!myWs || target.ws === myWs) target.ws = null;
            await target.call.endCall("user-stop");
          }
          return;
        }
        if (!attached || (myWs && attached.ws !== myWs) || attached.call.isEnded) return;
        if (msg.type === VOICE_CLIENT_MESSAGES.audio && typeof msg.pcm === "string") {
          attached.call.sendAudio({
            pcm: base64ToArrayBuffer(msg.pcm),
            sampleRate: typeof msg.sampleRate === "number" ? msg.sampleRate : 24000,
            channels: 1
          });
        } else if (msg.type === VOICE_CLIENT_MESSAGES.mute && typeof msg.muted === "boolean") {
          attached.call.setMuted(msg.muted);
        }
      },
      onClose: async () => {
        goneReason ??= "client-closed";
        if (attached) {
          const target = attached;
          attached = null;
          await this.handleCallSocketClosed(target, myWs, explicitStop, goneReason);
        }
      },
      onError: async () => {
        goneReason ??= "ws-error";
        if (attached) {
          const target = attached;
          attached = null;
          await this.handleCallSocketClosed(target, myWs, explicitStop, goneReason);
        }
      }
    };
  }

  private async openCall(
    ws: WSContext,
    activationId: string | null,
    lifecycle: { onBound: (entry: CallActivation) => void; isStopped: () => boolean; isGone: () => boolean }
  ): Promise<CallActivation | null> {
    // Reject stale auto-reconnect retries from an activation that was already
    // superseded or ended (in memory OR persisted in SQLite across restarts).
    if (activationId && !(this.activeCall?.id === activationId && !this.activeCall.call.isEnded)) {
      let endedOutcome: "superseded" | "ended" | null = this.endedActivations.get(activationId) ?? null;
      if (!endedOutcome && this.activeCall?.id === activationId && this.activeCall.call.isEnded) {
        endedOutcome = "ended";
      }
      if (!endedOutcome && this.deps.lookupEndedActivation) {
        endedOutcome = this.deps.lookupEndedActivation(activationId);
        if (endedOutcome) this.rememberEndedActivation(activationId, endedOutcome);
      }
      if (endedOutcome) {
        if (endedOutcome === "superseded") {
          sendJson(ws, { type: VOICE_SERVER_MESSAGES.superseded });
          closeWs(ws, 1000, "superseded");
        } else {
          sendJson(ws, { type: VOICE_SERVER_MESSAGES.closed, reason: "activation-ended" });
          closeWs(ws, 1000, "activation-ended");
        }
        return null;
      }
    }

    const resuming = Boolean(
      activationId &&
      this.activeCall &&
      this.activeCall.id === activationId &&
      !this.activeCall.call.isEnded
    );

    let entry: CallActivation;
    let toSupersede: CallActivation | null = null;
    if (resuming && this.activeCall) {
      entry = this.activeCall;
      this.clearGrace(entry);
      const prevWs = entry.ws;
      entry.ws = ws;
      if (prevWs && prevWs !== ws) {
        closeWs(prevWs, 1000, "reconnected");
      }
    } else {
      // Reserve ownership of `activeCall` synchronously BEFORE awaiting the
      // superseded call's finalization/summary.
      toSupersede = this.activeCall;
      const call = this.deps.buildCall({ activationId });
      entry = { id: activationId, call, ws, graceTimer: null };
      const markTerminal = (reason: string) => {
        this.clearGrace(entry);
        this.rememberEndedActivation(entry.id, reason === "superseded" ? "superseded" : "ended");
        if (this.activeCall === entry) this.activeCall = null;
      };
      call.onClosing(markTerminal);
      call.onEnded(markTerminal);
      this.activeCall = entry;
    }

    lifecycle.onBound(entry);

    if (toSupersede) {
      await this.finalizeSupersededCall(toSupersede);
    }

    if (this.activeCall !== entry) {
      if (!entry.call.isEnded) {
        try { await entry.call.endCall("superseded"); } catch { /* ignore */ }
      }
      return null;
    }
    if (entry.ws !== ws) {
      return null;
    }

    if (lifecycle.isStopped() || lifecycle.isGone()) {
      this.clearGrace(entry);
      this.rememberEndedActivation(entry.id, "ended");
      if (this.activeCall === entry) this.activeCall = null;
      if (entry.ws === ws) entry.ws = null;
      await entry.call.endCall(lifecycle.isStopped() ? "user-stop" : "client-closed");
      return null;
    }

    const clientEvents: VoiceCallClientEvents = {
      onAudio: (frame) => {
        if (entry.ws !== ws) return;
        sendJson(ws, {
          type: VOICE_SERVER_MESSAGES.audio,
          pcm: arrayBufferToBase64(frame.pcm),
          sampleRate: frame.sampleRate,
          channels: frame.channels
        });
      },
      onTranscript: (delta) => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.transcript, ...delta });
      },
      onOutputActive: (speaking) => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.outputActive, speaking });
      },
      onAssistantState: (state) => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.assistantState, state });
      },
      onLiveActivity: (activity) => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.liveActivity, activity });
      },
      onCallEntry: (callEntry) => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.callEntry, entry: callEntry });
      },
      onError: (message, opts) => {
        if (entry.ws !== ws) return;
        sendJson(ws, {
          type: VOICE_SERVER_MESSAGES.error,
          message,
          ...(opts?.recoverable ? { recoverable: true } : {})
        });
      },
      onClose: (reason, afterMs) => {
        this.clearGrace(entry);
        this.rememberEndedActivation(entry.id, reason === "superseded" ? "superseded" : "ended");
        if (this.activeCall === entry) this.activeCall = null;
        if (entry.ws === ws) {
          entry.ws = null;
          sendJson(ws, { type: VOICE_SERVER_MESSAGES.closed, reason, ...(afterMs !== undefined ? { afterMs } : {}) });
          closeWs(ws, 1000, reason);
        }
      },
      onReconnecting: () => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.reconnecting });
      },
      onResumed: () => {
        if (entry.ws !== ws) return;
        sendJson(ws, { type: VOICE_SERVER_MESSAGES.resumed });
      }
    };

    try {
      const ready = await entry.call.attach(clientEvents);
      if (entry.ws !== ws || entry.call.isEnded || lifecycle.isStopped() || lifecycle.isGone()) {
        return entry;
      }
      sendJson(ws, {
        type: VOICE_SERVER_MESSAGES.ready,
        callId: ready.callId,
        model: ready.model,
        startedAtMs: ready.startedAtMs,
        assistantState: ready.assistantState,
        liveActivity: ready.liveActivity
      });
      return entry;
    } catch (err) {
      if (entry.call.isEnded || lifecycle.isStopped() || entry.ws !== ws) {
        return null;
      }
      const message = errorText(err);
      this.clearGrace(entry);
      this.rememberEndedActivation(entry.id, "ended");
      if (this.activeCall === entry) this.activeCall = null;
      entry.ws = null;
      sendJson(ws, { type: VOICE_SERVER_MESSAGES.closed, reason: "provider-unavailable", message });
      closeWs(ws, 1000, "provider-unavailable");
      try { await entry.call.endCall("provider-unavailable"); } catch { /* ignore */ }
      return null;
    }
  }

  private async handleCallSocketClosed(
    entry: CallActivation,
    ws: WSContext | null,
    explicitStop: boolean,
    reason: string
  ): Promise<void> {
    if (entry.call.isEnded) return;
    if (ws && entry.ws !== ws) return;
    entry.ws = null;

    if (explicitStop || !entry.id) {
      this.clearGrace(entry);
      this.rememberEndedActivation(entry.id, "ended");
      if (this.activeCall === entry) this.activeCall = null;
      await entry.call.endCall(explicitStop ? "user-stop" : reason);
      return;
    }

    // Transient browser WS drop with activationId: detach Layer 1 and wait grace window.
    await entry.call.detach();
    this.clearGrace(entry);
    const graceMs = this.deps.disconnectGraceMs ?? DEFAULT_DISCONNECT_GRACE_MS;
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (entry.ws || entry.call.isEnded) return;
      this.rememberEndedActivation(entry.id, "ended");
      if (this.activeCall === entry) this.activeCall = null;
      void entry.call.endCall(reason);
    }, graceMs);
  }

  private async finalizeSupersededCall(prev: CallActivation): Promise<void> {
    this.clearGrace(prev);
    this.rememberEndedActivation(prev.id, "superseded");
    const prevWs = prev.ws;
    prev.ws = null;
    if (prevWs) {
      sendJson(prevWs, { type: VOICE_SERVER_MESSAGES.superseded });
      closeWs(prevWs, 1000, "superseded");
    }
    try { await prev.call.endCall("superseded"); } catch { /* ignore */ }
  }

  private clearGrace(entry: CallActivation): void {
    if (entry.graceTimer) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
  }
}

function parseJsonMessage(data: unknown): unknown {
  try {
    if (typeof data === "string") return JSON.parse(data);
    if (data instanceof ArrayBuffer) return JSON.parse(Buffer.from(data).toString("utf8"));
    if (ArrayBuffer.isView(data)) return JSON.parse(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8"));
  } catch {
    return null;
  }
  return null;
}

function sendJson(ws: WSContext, payload: VoiceServerMessage): void {
  try { ws.send(JSON.stringify(payload)); } catch { /* ws gone */ }
}

function closeWs(ws: WSContext, code: number, reason: string): void {
  try { ws.close(code, reason); } catch { /* ws gone */ }
}
