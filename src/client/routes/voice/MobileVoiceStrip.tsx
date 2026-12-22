import { Loader2, PhoneOff, X } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import { Button } from "@/components/ui/button";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useVoiceStore } from "@/store/voice";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { displayPersonalAgentName } from "@shared/personal-agent-name";
import { VoiceMicVisualizer, VoiceWaveform } from "./VoiceMicVisualizer";
import { voiceStatusSummary } from "./voice-state-label";
import { cn } from "@/lib/utils";

function dotColor(state: string): string {
  switch (state) {
    case "listening":
      return "bg-live";
    case "speaking":
    case "checking":
      return "bg-status-review animate-live";
    case "connecting":
    case "requesting-mic":
    case "reconnecting":
    case "muted":
      return "bg-amber";
    case "error":
      return "bg-destructive";
    default:
      return "bg-muted-foreground";
  }
}

/** Phone only: a compact live strip under the top bar on every page except the
 *  agent's while voice is on — displays live delegation progress and returns
 *  to `/agent` on tap. */
export function MobileVoiceStrip() {
  const isMobile = useIsMobile();
  const voiceMode = useVoiceStore((s) => s.voiceMode);
  const stopVoice = useVoiceStore((s) => s.stopVoice);
  const connectionState = useVoiceStore((s) => s.connectionState);
  const assistantState = useVoiceStore((s) => s.assistantState);
  const liveActivity = useVoiceStore((s) => s.liveActivity);
  const micMuted = useVoiceStore((s) => s.micMuted);
  const agent = usePersonalAgentStore((s) => s.agent);
  const stopNotice = useVoiceStore((s) => s.stopNotice);
  const dismiss = useVoiceStore((s) => s.dismissStopNotice);
  const pathname = useLocation().pathname;
  const navigate = useNavigate();

  // The agent's page has voice's bar where its composer was, and says why
  // voice stopped above it: one control, one notice.
  if (!isMobile || pathname === "/agent") return null;
  if (!voiceMode) {
    // Stopped by itself: why, where it stopped, until read.
    if (!stopNotice) return null;
    return (
      <div data-slot="voice-stopped-notice" role="status" className="flex h-10 shrink-0 items-center gap-2 border-b border-border-soft bg-panel pl-3.5 pr-2 text-xs text-muted-foreground pointer-coarse:h-[45px]">
        <span className="min-w-0 flex-1 truncate">{stopNotice}</span>
        <Button size="icon-xs" variant="ghost" aria-label="Dismiss" onClick={dismiss} className="shrink-0"><X className="size-3.5" /></Button>
      </div>
    );
  }

  const name = agent?.named ? displayPersonalAgentName(agent.name) : null;
  const status = voiceStatusSummary({
    connectionState,
    assistantState,
    micMuted,
    liveActivity
  });
  const detailText = status.isWorking && liveActivity?.active
    ? status.ticker
    : status.headline;

  const stripTone = status.isWorking
    ? "border-status-review/30 bg-pick"
    : status.displayState === "muted" || connectionState === "reconnecting"
      ? "border-amber/30 bg-panel"
      : "border-border-soft bg-panel";

  return (
    <div
      data-slot="voice-strip"
      className={cn(
        "flex h-11 shrink-0 items-center gap-2 border-b pr-2.5 text-xs transition-colors pointer-coarse:h-[46px]",
        stripTone
      )}
    >
      <button
        type="button"
        data-slot="voice-strip-back"
        onClick={() => navigate("/agent")}
        className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        {status.isWorking ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin text-status-review" aria-hidden />
        ) : (
          <span aria-hidden className={cn("size-2 shrink-0 rounded-full", dotColor(status.displayState))} />
        )}
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className="flex min-w-0 items-center gap-1 truncate text-2xs font-semibold text-foreground">
            <span className="shrink-0">Voice on</span>
            {name && <>{" "}<span className="min-w-0 truncate font-medium text-muted-foreground">{name}</span></>}
          </span>
          {" "}
          <span className="truncate text-2xs text-muted-foreground">
            {detailText}
          </span>
        </span>
      </button>
      <VoiceWaveform compact />
      <div className="flex shrink-0 items-center gap-2 pointer-coarse:gap-[18px]">
        <VoiceMicVisualizer showWave={false} size="sm" />
        <button
          type="button"
          onClick={() => stopVoice()}
          aria-label="Stop voice"
          className="hit relative grid size-7 shrink-0 place-items-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PhoneOff className="size-3.5" aria-hidden />
        </button>
      </div>
    </div>
  );
}
