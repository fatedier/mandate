import { MessageSquareText, Mic, MicOff, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ViewState";
import { useVoiceStore } from "@/store/voice";
import { VoiceMicVisualizer } from "@/routes/voice/VoiceMicVisualizer";
import { VOICE_STATE_LABEL, voiceDisplayState } from "./voice-state-label";
import { LiveCallPanel } from "./LiveCallPanel";

/** Voice in the agent's own page, where its composer was. */
export function VoiceControlBar() {
  const stopVoice = useVoiceStore((s) => s.stopVoice);
  const connectionState = useVoiceStore((s) => s.connectionState);
  const assistantState = useVoiceStore((s) => s.assistantState);
  const micMuted = useVoiceStore((s) => s.micMuted);
  const toggleMicMuted = useVoiceStore((s) => s.toggleMicMuted);
  const panelOpen = useVoiceStore((s) => s.panelOpen);
  const togglePanelOpen = useVoiceStore((s) => s.togglePanelOpen);
  const setPanelOpen = useVoiceStore((s) => s.setPanelOpen);
  const entryCount = useVoiceStore((s) => s.callEntries.length);
  const errorMessage = useVoiceStore((s) => s.errorMessage);

  const displayState = voiceDisplayState({ connectionState, assistantState, micMuted });

  return (
    <div className="flex flex-col">
      {panelOpen && <LiveCallPanel onClose={() => setPanelOpen(false)} />}
      <div
        className="flex flex-col gap-1.5 border-t border-border-soft bg-card pt-2"
        style={{
          paddingLeft: "max(env(safe-area-inset-left), 0.5rem)",
          paddingRight: "max(env(safe-area-inset-right), 0.5rem)",
          paddingBottom: "max(env(safe-area-inset-bottom), 0.5rem)"
        }}
      >
        {connectionState === "error" && (
          <InlineError detail={errorMessage} className="px-1">Voice stopped working.</InlineError>
        )}
        {connectionState !== "error" && errorMessage && (
          <InlineError detail={errorMessage} className="px-1">Last voice turn failed — still listening.</InlineError>
        )}
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <VoiceMicVisualizer />
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={togglePanelOpen}
            aria-label={panelOpen ? "Hide live transcript" : "Show live transcript"}
            aria-pressed={panelOpen}
            className={panelOpen ? "h-9 shrink-0 gap-1.5 bg-panel px-2.5 text-xs pointer-coarse:min-h-[44px]" : "h-9 shrink-0 gap-1.5 px-2.5 text-xs pointer-coarse:min-h-[44px]"}
          >
            <MessageSquareText className="size-3.5" />
            <span>Transcript</span>
            {entryCount > 0 && (
              <span className="rounded-full bg-panel px-1.5 text-2xs text-muted-foreground">{entryCount}</span>
            )}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={toggleMicMuted}
            aria-label={micMuted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={micMuted}
            className={micMuted ? "h-9 shrink-0 gap-1.5 bg-panel px-2.5 text-xs pointer-coarse:min-h-[44px]" : "h-9 shrink-0 gap-1.5 px-2.5 text-xs pointer-coarse:min-h-[44px]"}
          >
            {micMuted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
            <span>{micMuted ? "Unmute" : "Mute"}</span>
          </Button>
          <Button
            variant="default"
            size="icon"
            onClick={() => stopVoice()}
            aria-label="Stop voice"
            className="h-9 w-9 shrink-0 bg-destructive/80 text-destructive-foreground hover:bg-destructive pointer-coarse:h-[44px] pointer-coarse:w-[44px]"
          >
            <Square className="h-4 w-4" fill="currentColor" />
          </Button>
        </div>
        <div className="text-center text-2xs text-muted-foreground">
          {VOICE_STATE_LABEL[displayState] ?? ""}
        </div>
      </div>
    </div>
  );
}
