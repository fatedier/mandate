import { useEffect, useState } from "react";
import { Activity, Loader2, PhoneOff } from "lucide-react";
import { InlineError } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { useVoiceStore } from "@/store/voice";
import { VoiceMicVisualizer } from "@/routes/voice/VoiceMicVisualizer";
import { formatElapsedClock, voiceStatusSummary } from "./voice-state-label";
import { LiveCallPanel } from "./LiveCallPanel";

function statusDotTone(displayState: string): string {
  switch (displayState) {
    case "listening":
      return "bg-live";
    case "speaking":
    case "checking":
      return "bg-status-review animate-live";
    case "muted":
    case "reconnecting":
    case "connecting":
    case "requesting-mic":
      return "bg-amber";
    case "error":
      return "bg-destructive";
    default:
      return "bg-muted-foreground";
  }
}

/** Voice Studio Bar in the agent's own page, replacing the text composer while
 *  a live call is active. Displays real-time delegation steps inline even when
 *  the collapsible LiveCallPanel above it is closed. */
export function VoiceControlBar() {
  const stopVoice = useVoiceStore((s) => s.stopVoice);
  const connectionState = useVoiceStore((s) => s.connectionState);
  const assistantState = useVoiceStore((s) => s.assistantState);
  const liveActivity = useVoiceStore((s) => s.liveActivity);
  const micMuted = useVoiceStore((s) => s.micMuted);
  const panelOpen = useVoiceStore((s) => s.panelOpen);
  const togglePanelOpen = useVoiceStore((s) => s.togglePanelOpen);
  const setPanelOpen = useVoiceStore((s) => s.setPanelOpen);
  const entryCount = useVoiceStore((s) => s.callEntries.length);
  const inProgressUser = useVoiceStore((s) => s.inProgressLines.user?.text ?? null);
  const inProgressAssistant = useVoiceStore((s) => s.inProgressLines.assistant?.text ?? null);
  const callStartedAtMs = useVoiceStore((s) => s.callStartedAtMs);
  const errorMessage = useVoiceStore((s) => s.errorMessage);

  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (callStartedAtMs === null) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [callStartedAtMs]);

  const status = voiceStatusSummary({
    connectionState,
    assistantState,
    micMuted,
    liveActivity,
    inProgressUser,
    inProgressAssistant
  });

  const badgeCount = entryCount + (liveActivity?.active ? liveActivity.steps.length : 0);
  const elapsedLabel = callStartedAtMs !== null ? formatElapsedClock(nowMs - callStartedAtMs) : null;

  const dockBorder = status.isWorking
    ? "border-status-review/40"
    : status.displayState === "muted"
      ? "border-amber/40"
      : status.displayState === "error"
        ? "border-destructive/40"
        : "border-border";

  return (
    <div className="flex flex-col">
      {panelOpen && <LiveCallPanel onClose={() => setPanelOpen(false)} />}
      <div
        className="flex flex-col gap-1.5 border-t border-border-soft bg-background pt-2"
        style={{
          paddingLeft: "max(env(safe-area-inset-left), 0.625rem)",
          paddingRight: "max(env(safe-area-inset-right), 0.625rem)",
          paddingBottom: "max(env(safe-area-inset-bottom), 0.625rem)"
        }}
      >
        {connectionState === "error" && (
          <InlineError detail={errorMessage} className="px-1">Voice stopped working.</InlineError>
        )}
        {connectionState !== "error" && errorMessage && (
          <InlineError detail={errorMessage} className="px-1">Last voice turn failed — still listening.</InlineError>
        )}

        <div
          data-slot="voice-studio-bar"
          className={cn(
            "flex items-center gap-2.5 rounded-2xl border bg-panel px-2.5 py-2 shadow-composer transition-colors",
            dockBorder
          )}
        >
          <VoiceMicVisualizer />

          <button
            type="button"
            onClick={togglePanelOpen}
            aria-label="Toggle live call activity"
            className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 rounded-lg px-1 py-0.5 text-left transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:min-h-[44px]"
          >
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span
                aria-hidden
                className={cn("size-2 shrink-0 rounded-full", statusDotTone(status.displayState))}
              />
              <span className="truncate">{status.headline}</span>
              {elapsedLabel && (
                <span className="num shrink-0 font-mono text-2xs font-normal text-faint">
                  {elapsedLabel}
                </span>
              )}
            </span>
            {status.ticker && (
              <span
                data-slot="voice-live-ticker"
                className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground"
              >
                {status.isWorking && (
                  <Loader2 className="size-3 shrink-0 animate-spin text-status-review" aria-hidden />
                )}
                <span className="truncate">{status.ticker}</span>
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={togglePanelOpen}
            aria-label={panelOpen ? "Hide live transcript" : "Show live transcript"}
            aria-pressed={panelOpen}
            className={cn(
              "hit relative inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors pointer-coarse:min-h-9 pointer-coarse:min-w-9",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              panelOpen
                ? "border-ring bg-pick text-foreground"
                : "border-border bg-background text-muted-foreground hover:bg-sel hover:text-foreground"
            )}
          >
            <Activity className="size-3.5 shrink-0" aria-hidden />
            <span className="hidden sm:inline">Activity</span>
            {badgeCount > 0 && (
              <span className="num rounded-full bg-sel px-1.5 font-mono text-2xs text-foreground">
                {badgeCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => stopVoice()}
            aria-label="Stop voice"
            className="grid size-9 shrink-0 place-items-center rounded-full bg-destructive text-destructive-foreground transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <PhoneOff className="size-4" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}
