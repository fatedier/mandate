import { useRef } from "react";
import { X } from "lucide-react";
import type { CalendarEntryDto, CalendarTimeDto } from "@shared/api/calendar";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { BottomSheet, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { shortDayOf } from "./calendar-dates";
import { timeKey } from "./calendar-times";
import { CalendarRow } from "./CalendarList";

/** Inline overflow list opened from "+N more" in Month or Week: lists every
 *  reminder for that day or time slot without leaving the current view. */
export function DayTimesPopover({ day, times, entries, anchor, phone, now, onOpen, onOpenDay, onClose }: {
  day: Date;
  times: readonly CalendarTimeDto[];
  entries: ReadonlyMap<string, CalendarEntryDto>;
  anchor: HTMLElement | null;
  phone: boolean;
  now: number;
  onOpen: (time: CalendarTimeDto) => void;
  onOpenDay: (day: Date) => void;
  onClose: () => void;
}) {
  const pressedOutside = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const label = shortDayOf(day);
  const header = (
    <div className="flex shrink-0 items-center gap-2 border-b border-border-soft px-3.5 py-2.5 pointer-coarse:gap-4">
      <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-foreground">{label}</span>
      <button
        type="button"
        onClick={() => onOpenDay(day)}
        className="hit relative shrink-0 rounded-sm px-1.5 py-0.5 text-2xs font-medium text-status-review hover:bg-sel focus-visible:outline-2 focus-visible:outline-ring"
      >
        Day view
      </button>
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="hit relative shrink-0 rounded-sm p-0.5 text-faint hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <X className="size-4" />
      </button>
    </div>
  );
  const rows = (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-2">
      {times.map((time) => (
        <CalendarRow
          key={timeKey(time)}
          time={time}
          entry={entries.get(time.entryId)}
          phone
          now={now}
          onOpen={(picked) => onOpen(picked)}
        />
      ))}
    </div>
  );

  if (phone) {
    return (
      <BottomSheet
        open
        onOpenChange={(open) => { if (!open) onClose(); }}
        slot="calendar-day-sheet"
        bodyClassName="flex min-h-0 flex-col overflow-hidden p-0"
        returnFocus={() => (anchor?.isConnected ? anchor : null)}
        header={<BottomSheetTitle className="sr-only">{label}</BottomSheetTitle>}
      >
        <div data-slot="calendar-day-popover" className="flex min-h-0 flex-1 flex-col">
          {header}
          {rows}
        </div>
      </BottomSheet>
    );
  }

  const beside = {
    getBoundingClientRect: () => (anchor ?? document.body).getBoundingClientRect(),
    contextElement: anchor ?? undefined
  };
  return (
    <Popover open onOpenChange={(open) => { if (!open) onClose(); }}>
      <PopoverAnchor virtualRef={{ current: beside }} />
      <PopoverContent
        ref={contentRef}
        tabIndex={-1}
        data-slot="calendar-day-popover"
        aria-label={label}
        side="bottom"
        align="start"
        sideOffset={4}
        collisionPadding={12}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus({ preventScroll: true });
        }}
        onInteractOutside={() => { pressedOutside.current = true; }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const holder = document.activeElement;
          if (pressedOutside.current || (holder && holder !== document.body)) return;
          if (anchor?.isConnected) anchor.focus();
        }}
        className="flex max-h-[min(360px,var(--radix-popover-content-available-height))] w-[min(320px,calc(100vw-32px))] flex-col overflow-hidden p-0"
      >
        {header}
        {rows}
      </PopoverContent>
    </Popover>
  );
}
