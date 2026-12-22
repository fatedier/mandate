import { memo, useState } from "react";
import { Phone } from "lucide-react";
import { MarkdownView } from "@/components/MarkdownView";
import { VoiceCallTranscriptViewer } from "@/routes/voice/VoiceCallTranscriptViewer";
import { formatCallDuration } from "@/routes/voice/voice-state-label";
import type { VoiceCallPart } from "@shared/agent-message-types";

/** Compact voice call summary card rendered inside the Personal agent chat timeline. */
export const VoiceCallSummaryCard = memo(function VoiceCallSummaryCard({ part }: {
  part: VoiceCallPart;
}) {
  const [open, setOpen] = useState(false);
  const duration = formatCallDuration(part.durationMs);
  const handoffLabel = part.handoffCount > 0
    ? `${part.handoffCount} ${part.handoffCount === 1 ? "handoff" : "handoffs"}`
    : null;

  return (
    <div
      data-slot="voice-call-summary"
      className="w-full max-w-[85%] self-end rounded-lg border border-border bg-panel px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <Phone className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-semibold text-foreground">Voice call</span>
        <span className="text-muted-foreground">· {duration}</span>
        {handoffLabel && <span className="text-muted-foreground">· {handoffLabel}</span>}
      </div>
      <div className="mt-1">
        <MarkdownView text={part.summary} dense chatProse />
      </div>
      <div className="mt-1.5 flex items-center gap-3 text-xs">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="text-muted-foreground transition-colors hover:text-foreground pointer-coarse:py-1"
        >
          View transcript
        </button>
      </div>
      <VoiceCallTranscriptViewer callId={part.callId} open={open} onOpenChange={setOpen} />
    </div>
  );
});
