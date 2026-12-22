import { Mic, MicOff } from "lucide-react";
import { useVoiceStore } from "@/store/voice";
import { cn } from "@/lib/utils";
import { voiceDisplayState } from "./voice-state-label";

const BAR_WEIGHTS = [0.55, 0.9, 1, 0.78, 0.5] as const;
const BAR_DELAYS = ["0ms", "130ms", "260ms", "95ms", "210ms"] as const;

export function VoiceWaveform({
  compact = false,
  className
}: {
  compact?: boolean;
  className?: string;
}) {
  const micLevel = useVoiceStore((s) => s.micLevel);
  const micMuted = useVoiceStore((s) => s.micMuted);
  const connectionState = useVoiceStore((s) => s.connectionState);
  const assistantState = useVoiceStore((s) => s.assistantState);
  const liveActivity = useVoiceStore((s) => s.liveActivity);

  const displayState = voiceDisplayState({ connectionState, assistantState, micMuted, liveActivity });
  const isMuted = displayState === "muted" || micMuted;
  const isSpeaking = displayState === "speaking";
  const isWorking = displayState === "checking";
  const isListening = displayState === "listening";
  const isError = displayState === "error";
  const hasMicEnergy = isListening && micLevel > 0.04;

  const barTone = isMuted
    ? "bg-amber"
    : isError
      ? "bg-destructive"
      : isSpeaking || isWorking
        ? "bg-status-review"
        : isListening
          ? "bg-live"
          : "bg-muted-foreground";

  const animGroup = isMuted || isError
    ? ""
    : isSpeaking
      ? "voice-wave-speaking"
      : isWorking
        ? "voice-wave-working"
        : !hasMicEnergy && isListening
          ? "voice-wave-idle"
          : "";

  const heightClass = compact ? "h-3.5" : "h-4.5";

  return (
    <span
      aria-hidden
      data-slot="voice-waveform"
      className={cn("inline-flex shrink-0 items-center gap-[2.5px] px-0.5", heightClass, animGroup, className)}
    >
      {BAR_WEIGHTS.map((weight, idx) => {
        const scale = isMuted
          ? 0.22
          : hasMicEnergy
            ? Math.max(0.26, Math.min(1, 0.24 + micLevel * weight * 0.95))
            : undefined;
        return (
          <span
            key={idx}
            className={cn(
              "voice-wave-bar block h-full w-[2.5px] rounded-full transition-colors",
              barTone,
              isMuted && "opacity-75"
            )}
            style={
              scale !== undefined
                ? { transform: `scaleY(${scale.toFixed(2)})`, transition: "transform 80ms ease-out" }
                : { animationDelay: BAR_DELAYS[idx] }
            }
          />
        );
      })}
    </span>
  );
}

export function VoiceMicVisualizer({
  className,
  showWave = true,
  size = "md"
}: {
  className?: string;
  showWave?: boolean;
  size?: "sm" | "md";
} = {}) {
  const micMuted = useVoiceStore((s) => s.micMuted);
  const toggleMicMuted = useVoiceStore((s) => s.toggleMicMuted);
  const connectionState = useVoiceStore((s) => s.connectionState);
  const assistantState = useVoiceStore((s) => s.assistantState);
  const liveActivity = useVoiceStore((s) => s.liveActivity);

  const displayState = voiceDisplayState({ connectionState, assistantState, micMuted, liveActivity });
  const isError = displayState === "error";
  const isActive = displayState === "listening" || displayState === "speaking" || displayState === "checking";

  const circleTone = micMuted
    ? "border-amber/35 bg-amber/15 text-amber hover:bg-amber/20"
    : isError
      ? "border-destructive/35 bg-destructive/15 text-destructive hover:bg-destructive/20"
      : isActive
        ? "border-live/35 bg-live/15 text-live hover:bg-live/20"
        : "border-border bg-background text-muted-foreground hover:bg-sel";

  const sizeClass = size === "sm"
    ? "size-7"
    : "size-9";
  const iconClass = size === "sm" ? "size-3.5" : "size-4";

  return (
    <div className={cn("inline-flex shrink-0 items-center gap-2", className)}>
      <button
        type="button"
        className={cn(
          "hit relative grid shrink-0 place-items-center rounded-full border transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          sizeClass,
          circleTone
        )}
        aria-label={micMuted ? "Unmute microphone" : "Mute microphone"}
        aria-pressed={micMuted}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          toggleMicMuted();
        }}
      >
        {micMuted ? (
          <MicOff className={iconClass} aria-hidden />
        ) : (
          <Mic className={iconClass} aria-hidden />
        )}
      </button>
      {showWave && <VoiceWaveform compact={size === "sm"} />}
    </div>
  );
}
