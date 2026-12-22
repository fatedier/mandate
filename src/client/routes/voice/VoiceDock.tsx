import { useEffect, useState } from "react";
import { Loader2, Mic, MicOff, PhoneOff, X } from "lucide-react";
import { useLocation } from "react-router";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { useVoiceStore } from "@/store/voice";
import { VoiceMicVisualizer, VoiceWaveform } from "./VoiceMicVisualizer";
import { formatElapsedClock, voiceStatusSummary } from "./voice-state-label";
import { cn } from "@/lib/utils";

/** Desktop: while voice is on, a compact live studio card above Settings on
 *  every page except the agent's (which renders VoiceControlBar). Shows the
 *  exact active delegation step, waveform, Mute, and Stop. */
export function VoiceDock({ collapsed }: { collapsed: boolean }) {
  const voiceMode = useVoiceStore((s) => s.voiceMode);
  const state = useVoiceStore((s) => s.connectionState);
  const assistantState = useVoiceStore((s) => s.assistantState);
  const liveActivity = useVoiceStore((s) => s.liveActivity);
  const muted = useVoiceStore((s) => s.micMuted);
  const callStartedAtMs = useVoiceStore((s) => s.callStartedAtMs);
  const inProgressUser = useVoiceStore((s) => s.inProgressLines.user?.text ?? null);
  const inProgressAssistant = useVoiceStore((s) => s.inProgressLines.assistant?.text ?? null);
  const stopVoice = useVoiceStore((s) => s.stopVoice);
  const stopNotice = useVoiceStore((s) => s.stopNotice);
  const dismiss = useVoiceStore((s) => s.dismissStopNotice);
  const pathname = useLocation().pathname;

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!voiceMode || callStartedAtMs === null) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [voiceMode, callStartedAtMs]);

  // The agent's page has voice's bar, and says why voice stopped above it.
  if (pathname === "/agent") return null;
  if (!voiceMode) {
    // Stopped by itself (a limit, the service gone): why, where it stopped,
    // until read.
    if (!stopNotice) return null;
    return collapsed ? (
      <button type="button" data-slot="voice-stopped-notice" title={stopNotice} aria-label={`${stopNotice} Dismiss`} onClick={dismiss}
        className="mx-auto flex size-9 items-center justify-center rounded-lg border border-border bg-panel text-muted-foreground">
        <MicOff className="size-4" />
      </button>
    ) : (
      <div data-slot="voice-stopped-notice" role="status" className="mb-1 flex items-start gap-1.5 rounded-lg border border-border bg-panel px-2.5 py-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{stopNotice}</span>
        <Button size="icon-xs" variant="ghost" aria-label="Dismiss" onClick={dismiss} className="-my-1 shrink-0"><X className="size-3.5" /></Button>
      </div>
    );
  }

  const status = voiceStatusSummary({
    connectionState: state,
    assistantState,
    micMuted: muted,
    liveActivity,
    inProgressUser,
    inProgressAssistant
  });
  const elapsedLabel = callStartedAtMs !== null ? formatElapsedClock(nowMs - callStartedAtMs) : null;

  const borderTone = state === "reconnecting" || status.displayState === "muted"
    ? "border-amber/40"
    : state === "moved"
      ? "border-border"
      : status.displayState === "listening"
        ? "border-live/35"
        : "border-status-review/40";

  const dotTone = status.displayState === "listening"
    ? "bg-live"
    : status.displayState === "muted" || state === "reconnecting"
      ? "bg-amber"
      : state === "moved"
        ? "bg-muted-foreground"
        : "bg-status-review animate-live";

  if (collapsed) {
    return (
      <NavButton
        to="/agent"
        data-slot="voice-dock"
        aria-label={`Voice on: ${status.headline}`}
        className={cn("mx-auto flex size-9 items-center justify-center rounded-lg border bg-background", borderTone)}
      >
        {status.isWorking ? <Loader2 className="size-4 animate-spin text-status-review" /> : <Mic className="size-4" />}
      </NavButton>
    );
  }

  return (
    <div
      data-slot="voice-dock"
      className={cn(
        "mb-1 flex flex-col gap-1.5 rounded-xl border bg-background px-2.5 py-2 text-xs transition-colors",
        borderTone
      )}
    >
      <NavButton to="/agent" className="flex w-full items-center justify-between gap-1.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dotTone)} />
          <span className="truncate font-semibold text-foreground">{status.headline}</span>
        </span>
        {elapsedLabel && (
          <span className="num shrink-0 font-mono text-2xs text-faint">{elapsedLabel}</span>
        )}
      </NavButton>

      {status.ticker && (
        <div
          data-slot="voice-dock-ticker"
          className="flex min-w-0 items-start gap-1.5 text-2xs leading-snug text-muted-foreground"
        >
          {status.isWorking && <Loader2 className="mt-0.5 size-3 shrink-0 animate-spin text-status-review" aria-hidden />}
          <span className="min-w-0 flex-1 line-clamp-2 [overflow-wrap:anywhere]">{status.ticker}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <VoiceWaveform compact />
        <div className="flex shrink-0 items-center gap-1.5 pointer-coarse:gap-[18px]">
          <VoiceMicVisualizer showWave={false} size="sm" />
          <button
            type="button"
            aria-label="Stop voice"
            onClick={() => stopVoice()}
            className="hit relative grid size-7 shrink-0 place-items-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PhoneOff className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}
