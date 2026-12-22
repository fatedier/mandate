import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { LoadingLine } from "@/components/ViewState";
import { api } from "@/lib/api-paths";
import { readJson } from "@/lib/api-json";
import { formatDateTime, formatDateTimeTitle } from "@/lib/format";
import { formatCallDuration } from "./voice-state-label";
import type { VoiceCallDetailResponse } from "@shared/api/voice";

type LoadState = {
  callId: string;
  detail: VoiceCallDetailResponse | null;
  failed: boolean;
};

/** Displays the full persisted transcript & activity log for a finished voice call. */
export function VoiceCallTranscriptViewer({
  callId,
  open,
  onOpenChange
}: {
  callId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [loaded, setLoaded] = useState<LoadState | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetch(api.voiceCall(callId))
      .then((res) => readJson<VoiceCallDetailResponse>(res))
      .then((data) => {
        if (!cancelled) setLoaded({ callId, detail: data, failed: false });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ callId, detail: null, failed: true });
      });
    return () => { cancelled = true; };
  }, [callId, open, attempt]);

  const current = loaded?.callId === callId ? loaded : null;
  const loading = open && !current;
  const detail = current?.detail ?? null;
  const failed = current?.failed ?? false;
  const startedAtTitle = detail ? formatDateTimeTitle(detail.call.startedAt) : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[min(85vh,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
        {...(!detail ? { "aria-describedby": undefined } : {})}
      >
        <DialogHeader className="border-b border-border-soft py-4 pl-5 pr-12 text-left">
          <DialogTitle className="text-base">Voice call transcript</DialogTitle>
          {detail && (
            <DialogDescription className="truncate text-xs">
              {formatCallDuration(detail.call.durationMs)} · {detail.call.model}
              {startedAtTitle && (
                <time className="ml-2 tabular-nums" dateTime={detail.call.startedAt} title={startedAtTitle}>
                  {formatDateTime(detail.call.startedAt)}
                </time>
              )}
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overflow-x-hidden px-5 py-4">
          {loading && <LoadingLine />}
          {!loading && failed && (
            <div className="flex flex-col items-center gap-2 py-6 text-center">
              <p className="text-xs text-muted-foreground">Couldn&apos;t load transcript.</p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => {
                  setLoaded(null);
                  setAttempt((n) => n + 1);
                }}
              >
                Retry
              </Button>
            </div>
          )}
          {!loading && !failed && (!detail || detail.entries.length === 0) && (
            <p className="py-6 text-center text-xs text-muted-foreground">Transcript unavailable.</p>
          )}
          {!loading && detail?.entries.map((entry) => {
            if (entry.kind === "user") {
              return (
                <div key={`${entry.id}-${entry.seq}`} className="flex justify-end">
                  <div className="max-w-[85%] rounded-xl bg-user-bubble px-3 py-1.5 text-sm text-foreground break-words">
                    {entry.text}
                  </div>
                </div>
              );
            }
            if (entry.kind === "assistant") {
              return (
                <div key={`${entry.id}-${entry.seq}`} className="flex justify-start">
                  <div className="max-w-[85%] rounded-xl bg-panel px-3 py-1.5 text-sm text-foreground break-words">
                    {entry.text}
                  </div>
                </div>
              );
            }
            if (entry.kind === "handoff") {
              return (
                <div
                  key={`${entry.id}-${entry.seq}`}
                  className="flex items-start gap-2 rounded-lg border border-status-review/30 bg-status-review/10 px-2.5 py-1.5 text-xs text-foreground"
                >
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
                <div key={`${entry.id}-${entry.seq}`} className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
                  <Search className="size-3 shrink-0" />
                  <span className="truncate">{entry.text}</span>
                </div>
              );
            }
            return (
              <div
                key={`${entry.id}-${entry.seq}`}
                className="rounded-lg border border-border-soft bg-panel px-2.5 py-1.5 text-xs text-muted-foreground break-words"
              >
                {entry.text}
              </div>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}
