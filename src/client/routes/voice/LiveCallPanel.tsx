import { useEffect, useRef } from "react";
import { ArrowUpRight, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useVoiceStore } from "@/store/voice";
import { cn } from "@/lib/utils";
import type { VoiceCallEntryDto } from "@shared/api/voice";

function EntryRow({ entry }: { entry: VoiceCallEntryDto }) {
  if (entry.kind === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-xl bg-user-bubble px-3 py-1.5 text-sm text-foreground break-words">
          {entry.text}
        </div>
      </div>
    );
  }
  if (entry.kind === "assistant") {
    return (
      <div className="flex justify-start">
        <div className="max-w-[85%] rounded-xl bg-panel px-3 py-1.5 text-sm text-foreground break-words">
          {entry.text}
        </div>
      </div>
    );
  }
  if (entry.kind === "handoff") {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-status-review/30 bg-status-review/10 px-2.5 py-1.5 text-xs text-foreground">
        <ArrowUpRight className="mt-0.5 size-3.5 shrink-0 text-status-review" />
        <div className="min-w-0 flex-1">
          <span className="font-medium">Sent to personal agent</span>
          <span className="text-muted-foreground"> · {entry.text}</span>
        </div>
      </div>
    );
  }
  if (entry.kind === "tool") {
    return (
      <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
        <Search className="size-3 shrink-0" />
        <span className="truncate">{entry.text}</span>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-border-soft bg-panel px-2.5 py-1.5 text-xs text-muted-foreground break-words">
      {entry.text}
    </div>
  );
}

/** Collapsible live transcript & Layer 2 activity panel docked above VoiceControlBar.
 *  Works on both desktop split panes (~600 px) and phone viewports with zero horizontal scroll. */
export function LiveCallPanel({ onClose }: { onClose: () => void }) {
  const entries = useVoiceStore((s) => s.callEntries);
  const inProgress = useVoiceStore((s) => s.inProgressLines);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries.length, inProgress.user?.text, inProgress.assistant?.text]);

  const hasContent = entries.length > 0 || Boolean(inProgress.user?.text) || Boolean(inProgress.assistant?.text);

  return (
    <div
      data-slot="live-call-panel"
      className="flex max-h-[38vh] min-h-0 flex-col border-t border-border-soft bg-card"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-soft px-3 py-1.5">
        <span className="text-xs font-semibold text-foreground">Live call</span>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Hide live transcript"
          onClick={onClose}
          className="pointer-coarse:size-9"
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden px-3 py-2.5"
      >
        {!hasContent && (
          <p className="py-4 text-center text-xs text-muted-foreground">
            Speak to start the conversation.
          </p>
        )}
        {entries.map((entry) => (
          <EntryRow key={`${entry.id}-${entry.seq}`} entry={entry} />
        ))}
        {inProgress.user?.text && (
          <div className="flex justify-end">
            <div className={cn("max-w-[85%] rounded-xl bg-user-bubble/60 px-3 py-1.5 text-sm text-muted-foreground break-words")}>
              {inProgress.user.text}
            </div>
          </div>
        )}
        {inProgress.assistant?.text && (
          <div className="flex justify-start">
            <div className={cn("max-w-[85%] rounded-xl bg-panel/70 px-3 py-1.5 text-sm text-muted-foreground break-words")}>
              {inProgress.assistant.text}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
