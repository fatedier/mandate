import { useRef, useState, type ReactNode } from "react";
import { Clock, Pause, Play, Repeat2, Trash2, X } from "lucide-react";
import type { CalendarEntryDto, CalendarTimeDto } from "@shared/api/calendar";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { BottomSheet, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Button } from "@/components/ui/button";
import { MarkdownView } from "@/components/MarkdownView";
import { useCalendarStore } from "@/store/calendar";
import { cn } from "@/lib/utils";
import { errorText } from "@shared/error-text";
import { clockOf, shortDayOf } from "./calendar-dates";
import { entryTone, isPast, repeatText, statusBadgeText } from "./calendar-times";

/** What one time of an entry holds, and what the user may do with it: fixed
 *  header (title, time, status, repeat), scrollable Markdown note body, and
 *  fixed footer for pause/resume and delete confirmation. */
function Details({ time, entry, agentName, now, onClose }: {
  time: CalendarTimeDto;
  entry: CalendarEntryDto;
  agentName: string;
  now: number;
  onClose: () => void;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const store = useCalendarStore.getState;
  const repeating = entry.repeat !== null;
  const past = isPast(time, now);
  // A time still to come may be skipped; one passed (or skipped already) cannot.
  const skippable = repeating && !past && time.outcome !== "skipped";
  const words = repeatText(entry);
  const tone = entryTone(time);
  const status = statusBadgeText(time);
  const hasFooter = asking || repeating || !past;
  const act = async (run: () => Promise<void>, close: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run();
      if (close) onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-slot="calendar-details" className="flex min-h-0 flex-1 flex-col text-[13px]">
      <div className="shrink-0 border-b border-border-soft px-4 pb-3 pt-3.5">
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden
            className={cn(
              "mt-1.5 size-2.5 shrink-0 rounded-[3px]",
              tone === "paused" ? "bg-faint" : tone === "repeat" ? "bg-phase-verifying" : "bg-status-review"
            )}
          />
          <h3 data-slot="calendar-details-title" className="m-0 min-w-0 flex-1 break-words text-[15px] font-semibold leading-snug">{entry.title}</h3>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="hit relative shrink-0 rounded-full p-1 text-faint hover:bg-sel hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <X className="size-4" />
          </button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 pl-5 text-[12.5px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Clock aria-hidden className="size-3 shrink-0" />
            <span>{shortDayOf(time.at)} · {clockOf(time.at)}</span>
          </span>
          {status ? (
            <span
              data-slot="calendar-details-status"
              className={cn(
                "rounded-full px-2 py-0.5 text-[11px] font-semibold leading-none",
                status.kind === "delivered" ? "bg-live/15 text-live" : "bg-destructive/15 text-destructive"
              )}
            >
              {status.label}
            </span>
          ) : null}
          {entry.paused ? (
            <span className="rounded-full bg-sel px-2 py-0.5 text-[11px] font-semibold leading-none text-muted-foreground">Paused</span>
          ) : null}
          {words ? (
            <span className="inline-flex items-center gap-1.5">
              <Repeat2 aria-hidden className={cn("size-3 shrink-0", tone === "repeat" && "text-phase-verifying")} />
              <span data-slot="calendar-details-repeat">{words}</span>
            </span>
          ) : null}
        </div>
      </div>

      <div data-slot="calendar-details-body" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
        <span className="mb-1.5 block text-2xs font-semibold text-faint">{agentName}&apos;s note</span>
        <div data-slot="calendar-details-note" className="min-w-0 break-words">
          <MarkdownView text={entry.note} dense breaks />
        </div>
      </div>

      {hasFooter ? (
        <div data-slot="calendar-details-footer" className="shrink-0 border-t border-border-soft px-4 py-2.5">
          {error ? (
            <p role="alert" data-slot="calendar-details-error" className="mb-2 text-xs text-destructive">
              {error}
            </p>
          ) : null}
          {asking ? (
            <div data-slot="calendar-details-ask" className="flex flex-col gap-2">
              <p className="m-0 text-[13px]">{repeating ? `Delete "${entry.title}"?` : `Delete "${entry.title}"? This can't be undone.`}</p>
              <div className="flex flex-wrap justify-end gap-2 pointer-coarse:gap-3">
                <Button variant="outline" size="sm" disabled={busy} onClick={() => { setAsking(false); setError(null); }}>Cancel</Button>
                {repeating && skippable ? <Button variant="outline" size="sm" className="text-destructive" disabled={busy} onClick={() => void act(() => store().skip(entry.id, time.at), true)}>Only this one</Button> : null}
                <Button variant="destructive" size="sm" disabled={busy} onClick={() => void act(() => store().remove(entry.id), true)}>{repeating ? "All of them" : "Delete"}</Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap justify-end gap-2 pointer-coarse:gap-3">
              {repeating ? (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void act(() => (entry.paused ? store().resume(entry.id) : store().pause(entry.id)), false)}>
                  {entry.paused ? <Play className="size-3" /> : <Pause className="size-3" />}
                  {entry.paused ? "Resume" : "Pause"}
                </Button>
              ) : null}
              {repeating || !past ? (
                <Button variant="outline" size="sm" className="text-destructive" disabled={busy} onClick={() => { setAsking(true); setError(null); }}>
                  <Trash2 className="size-3" />
                  Delete
                </Button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The details of a time clicked: an anchored 440px popover on desktop, a full
 *  sheet on a phone so fixed footer actions are always reachable. */
export function EntryDetails({ time, entry, anchor, phone, agentName, now, onClose }: {
  time: CalendarTimeDto;
  entry: CalendarEntryDto;
  anchor: HTMLElement | null;
  phone: boolean;
  agentName: string;
  now: number;
  onClose: () => void;
}) {
  const pressedOutside = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  // The block itself is the anchor's context: its grid or list, scrolled,
  // moves the details with it.
  const beside = { getBoundingClientRect: () => startOf(anchor ?? document.body), contextElement: anchor ?? undefined };
  const body: ReactNode = <Details key={`${time.entryId}@${time.at}`} time={time} entry={entry} agentName={agentName} now={now} onClose={onClose} />;
  if (phone) {
    return (
      <BottomSheet
        open
        fullOnly
        onOpenChange={(open) => { if (!open) onClose(); }}
        slot="calendar-details-sheet"
        bodyClassName="flex min-h-0 flex-col overflow-hidden p-0"
        returnFocus={() => (anchor?.isConnected ? anchor : null)}
        header={<BottomSheetTitle className="sr-only">{entry.title}</BottomSheetTitle>}
      >
        {body}
      </BottomSheet>
    );
  }
  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose(); }}>
      <PopoverAnchor virtualRef={{ current: beside }} />
      <PopoverContent
        ref={contentRef}
        tabIndex={-1}
        data-slot="calendar-details-popover"
        aria-label={entry.title}
        side="right"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        // Focus the popover surface itself rather than the Close icon button,
        // avoiding an unsolicited focus ring on mouse click while keeping
        // Escape working immediately.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        onInteractOutside={() => { pressedOutside.current = true; }}
        // What opened it is a block or a row, not a trigger of its own: closed
        // from the keyboard or by Close, the focus goes back there as it would
        // to a trigger; after a press elsewhere, or with something else holding
        // it by then (the next details), it stays where it is.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const holder = document.activeElement;
          if (pressedOutside.current || (holder && holder !== document.body)) return;
          if (anchor?.isConnected) anchor.focus();
        }}
        className="flex max-h-[min(620px,var(--radix-popover-content-available-height))] w-[min(440px,calc(100vw-32px))] flex-col overflow-hidden p-0"
      >
        {body}
      </PopoverContent>
    </Popover>
  );
}

/** Where the details stand beside: a block or row as wide as the day leaves
 *  no room on either side of it, so they stand beside its start instead. */
const BESIDE = 160;
function startOf(el: Element): DOMRect {
  const box = el.getBoundingClientRect();
  return box.width <= BESIDE ? box : new DOMRect(box.left, box.top, BESIDE, box.height);
}
