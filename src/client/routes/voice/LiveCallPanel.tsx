import { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowUpRight, Check, Loader2, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useVoiceStore } from "@/store/voice";
import { cn } from "@/lib/utils";
import type { VoiceCallEntryDto, VoiceLiveActivityDto } from "@shared/api/voice";
import { formatStepDuration } from "./voice-state-label";

const BOTTOM_STICK_THRESHOLD_PX = 48;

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

function LiveDelegationCard({ activity }: { activity: VoiceLiveActivityDto }) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!activity.active) return;
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, [activity.active]);

  const hasError = activity.failed ?? activity.steps.some((step) => step.status === "error");
  const totalElapsed = formatStepDuration(activity.startedAtMs, activity.finishedAtMs, nowMs);
  const title = activity.active
    ? activity.model
      ? `Delegating to ${activity.model}`
      : "Working on request"
    : hasError
      ? `Delegation failed · ${totalElapsed}`
      : `Completed ${activity.steps.length} ${activity.steps.length === 1 ? "step" : "steps"} · ${totalElapsed}`;

  return (
    <div
      data-slot="voice-live-delegation"
      data-active={activity.active ? "true" : "false"}
      className={cn(
        "flex flex-col gap-2 rounded-xl border px-3 py-2.5 transition-colors",
        activity.active
          ? "border-status-review/35 bg-pick"
          : "border-border-soft bg-panel"
      )}
    >
      <div className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
        <div className="flex min-w-0 items-center gap-2">
          {activity.active ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-status-review" aria-hidden />
          ) : hasError ? (
            <AlertCircle className="size-3.5 shrink-0 text-destructive" aria-hidden />
          ) : (
            <span className="grid size-3.5 shrink-0 place-items-center rounded-full bg-live/15 text-live" aria-hidden>
              <Check className="size-2.5" strokeWidth={2.5} />
            </span>
          )}
          <span className="truncate">{title}</span>
        </div>
        <span className="shrink-0 rounded-xs bg-sel px-1.5 py-0.5 font-mono text-2xs font-normal text-muted-foreground">
          {activity.mode}
        </span>
      </div>

      <div className="flex flex-col gap-1.5 pl-0.5">
        {activity.steps.map((step, idx) => {
          const isLatest = idx === activity.steps.length - 1;
          const isDone = step.status === "done";
          const isFailed = step.status === "error";
          return (
            <div
              key={step.id}
              data-slot="voice-live-step"
              className={cn(
                "flex items-start gap-2 text-xs leading-snug",
                isLatest && "voice-step-enter"
              )}
            >
              <span className="mt-0.5 grid size-3.5 shrink-0 place-items-center" aria-hidden>
                {step.status === "running" ? (
                  <Loader2 className="size-3 animate-spin text-status-review" />
                ) : isFailed ? (
                  <AlertCircle className="size-3 text-destructive" />
                ) : (
                  <span className="grid size-3.5 place-items-center rounded-full bg-live/15 text-live">
                    <Check className="size-2.5" strokeWidth={2.5} />
                  </span>
                )}
              </span>

              <div className="min-w-0 flex-1">
                <div className={cn(isDone ? "text-muted-foreground" : isFailed ? "text-destructive" : "font-medium text-foreground")}>
                  {step.label}
                </div>
                {step.reasoning && (
                  <p className="mt-1 border-l-2 border-status-review/40 pl-2 text-2xs italic text-muted-foreground break-words">
                    {step.reasoning}
                  </p>
                )}
                {step.detail && (
                  <div className="mt-1 truncate rounded-xs bg-sel px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                    {step.detail}
                  </div>
                )}
              </div>

              <span className="num shrink-0 font-mono text-2xs text-faint">
                {formatStepDuration(step.startedAtMs, step.finishedAtMs, nowMs)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Collapsible live transcript & real-time delegation activity panel docked above VoiceControlBar.
 *  Auto-scrolls to follow new steps/transcripts unless the user manually scrolled up. */
export function LiveCallPanel({ onClose }: { onClose: () => void }) {
  const entries = useVoiceStore((s) => s.callEntries);
  const inProgress = useVoiceStore((s) => s.inProgressLines);
  const liveActivity = useVoiceStore((s) => s.liveActivity);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  const retainedStepIds = liveActivity
    ? new Set(liveActivity.steps.map((step) => step.id))
    : null;
  const visibleEntries = liveActivity && retainedStepIds
    ? entries.filter((entry) => {
        if (entry.kind !== "tool") return true;
        if (typeof entry.meta?.delegationId !== "string" || entry.meta.delegationId !== liveActivity.delegationId) {
          return true;
        }
        if (typeof entry.meta.activityStepId === "string") {
          return !retainedStepIds.has(entry.meta.activityStepId);
        }
        // Fallback when an entry lacks an explicit activityStepId: hide only if a
        // retained step still represents it so pruned steps remain visible here.
        const isWebSearch = entry.meta.tool === "web_search";
        const stillRepresented = liveActivity.steps.some((step) =>
          (isWebSearch && step.phase === "web-search") || step.label === entry.text
        );
        return !stillRepresented;
      })
    : entries;

  // Place the delegation card after the triggering user turn and before the first
  // assistant reply segment that followed it, so multi-segment replies (split by
  // pause flushes) never push the card into the middle of the answer.
  let activityInsertIndex = visibleEntries.length;
  if (liveActivity && visibleEntries.length > 0) {
    let anchorAfterIdx = -1;
    for (let i = visibleEntries.length - 1; i >= 0; i -= 1) {
      if (visibleEntries[i]!.kind === "user") {
        anchorAfterIdx = i;
        break;
      }
    }
    for (let i = anchorAfterIdx + 1; i < visibleEntries.length; i += 1) {
      const entry = visibleEntries[i]!;
      const ts = Date.parse(entry.createdAt);
      if (entry.kind === "assistant" && (Number.isNaN(ts) || ts >= liveActivity.startedAtMs)) {
        activityInsertIndex = i;
        break;
      }
    }
  }

  const lastStep = liveActivity?.steps.at(-1);
  const scrollKey = [
    visibleEntries.length,
    inProgress.user?.text ?? "",
    inProgress.assistant?.text ?? "",
    liveActivity?.delegationId ?? "",
    liveActivity?.active ? "1" : "0",
    liveActivity?.steps.length ?? 0,
    lastStep?.status ?? "",
    lastStep?.label ?? "",
    lastStep?.detail ?? "",
    lastStep?.reasoning ?? ""
  ].join("|");

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollKey]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distanceFromBottom <= BOTTOM_STICK_THRESHOLD_PX;
  };

  const hasContent =
    visibleEntries.length > 0 ||
    Boolean(liveActivity) ||
    Boolean(inProgress.user?.text) ||
    Boolean(inProgress.assistant?.text);

  const beforeEntries = visibleEntries.slice(0, activityInsertIndex);
  const afterEntries = visibleEntries.slice(activityInsertIndex);

  return (
    <div
      data-slot="live-call-panel"
      className="flex max-h-[38vh] min-h-0 flex-col border-t border-border-soft bg-background"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-soft px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-xs font-semibold text-foreground">Live call</span>
          {liveActivity?.active && (
            <span className="inline-flex items-center gap-1 rounded-full bg-pick px-2 py-0.5 text-2xs font-medium text-status-review">
              <Loader2 className="size-2.5 animate-spin" aria-hidden />
              <span>Live</span>
            </span>
          )}
        </div>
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
        onScroll={handleScroll}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden px-3 py-2.5"
      >
        {!hasContent && (
          <p className="py-4 text-center text-xs text-muted-foreground">
            Speak to start the conversation.
          </p>
        )}
        {beforeEntries.map((entry) => (
          <EntryRow key={`${entry.id}-${entry.seq}`} entry={entry} />
        ))}
        {liveActivity && <LiveDelegationCard activity={liveActivity} />}
        {afterEntries.map((entry) => (
          <EntryRow key={`${entry.id}-${entry.seq}`} entry={entry} />
        ))}
        {inProgress.user?.text && (
          <div className="flex justify-end">
            <div className="max-w-[85%] rounded-xl border border-dashed border-border bg-user-bubble/60 px-3 py-1.5 text-sm text-muted-foreground break-words">
              {inProgress.user.text}
            </div>
          </div>
        )}
        {inProgress.assistant?.text && (
          <div className="flex justify-start">
            <div className="max-w-[85%] rounded-xl border border-dashed border-border bg-panel/70 px-3 py-1.5 text-sm text-muted-foreground break-words">
              {inProgress.assistant.text}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
