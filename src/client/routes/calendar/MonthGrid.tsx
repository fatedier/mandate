import { useEffect, useRef, useState } from "react";
import { Repeat2 } from "lucide-react";
import type { CalendarEntryDto, CalendarTimeDto } from "@shared/api/calendar";
import { cn } from "@/lib/utils";
import { clockOf, dayCellLabel, dayName, sameDay, shortDayOf } from "./calendar-dates";
import { entryTone, isPast, timeKey } from "./calendar-times";
import { CalendarRow } from "./CalendarList";

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const COMPACT_ROW_PX = 112;
const NARROW_CELL_PX = 105;

/** Month: weeks from Monday, stretching to fill the view on desktop; each day
 *  shows its times up to the row capacity, then "+N more" opening an inline
 *  popover. On a phone, dots, and the tapped day's times under the grid. */
export function MonthGrid({ days, month, times, entries, now, phone, picked, onPick, onOpenDay, onOpen, onOpenMore }: {
  days: readonly Date[];
  /** The month drawn (0–11): days of the months around it are dimmed. */
  month: number;
  times: readonly CalendarTimeDto[];
  entries: ReadonlyMap<string, CalendarEntryDto>;
  now: number;
  phone: boolean;
  /** The phone's day tapped. */
  picked: Date;
  onPick: (day: Date) => void;
  /** A day opened in Day view. */
  onOpenDay: (day: Date) => void;
  onOpen: (time: CalendarTimeDto, el: HTMLElement) => void;
  onOpenMore: (day: Date, dayTimes: readonly CalendarTimeDto[], el: HTMLElement) => void;
}) {
  const gridRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const weeks = Math.max(1, Math.ceil(days.length / 7));

  useEffect(() => {
    const el = gridRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setSize({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const rowHeight = size.h > 0 ? (size.h - 26) / weeks : 0;
  const maxShown = rowHeight > 0 && rowHeight < COMPACT_ROW_PX ? 3 : 4;
  const narrow = !phone && size.w > 0 && size.w / 7 < NARROW_CELL_PX;

  const ofDay = (day: Date) => times.filter((t) => sameDay(t.at, day));
  const pickedTimes = ofDay(picked);

  return (
    <div data-slot="calendar-month" className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain", phone ? "px-2 pt-2.5 pb-4" : "px-4 pt-2.5 pb-3")}>
      <div
        ref={gridRef}
        className={cn("grid grid-cols-7 border-l border-t border-border-soft", !phone && "flex-1")}
        style={phone ? undefined : { gridTemplateRows: `auto repeat(${weeks}, minmax(96px, 1fr))` }}
      >
        {WEEKDAYS.map((name) => <div key={name} className="border-b border-r border-border-soft px-1.5 py-1 text-2xs font-semibold text-faint">{name}</div>)}
        {days.map((day) => {
          const mine = ofDay(day);
          const today = sameDay(day, now);
          const out = day.getMonth() !== month;
          const weekend = day.getDay() === 0 || day.getDay() === 6;
          const label = shortDayOf(day);
          const cellText = dayCellLabel(day);
          if (phone) {
            return (
              <button
                key={day.getTime()}
                type="button"
                data-slot="calendar-day-cell"
                data-today={today || undefined}
                data-outside-month={out || undefined}
                aria-label={label}
                aria-pressed={sameDay(day, picked)}
                onClick={() => onPick(day)}
                className={cn("flex min-h-[52px] min-w-0 flex-col items-center gap-1 border-b border-r border-border-soft pt-1", sameDay(day, picked) && "bg-sel", out && "text-faint")}
              >
                <span className={cn("inline-flex min-w-5 items-center justify-center rounded-full px-1 text-2xs leading-5 tabular-nums", today && "bg-status-review font-semibold text-background", out && !today && "opacity-50")}>{cellText}</span>
                <span data-slot="calendar-dots" className="flex gap-[3px]">
                  {mine.slice(0, 4).map((t) => {
                    const tone = entryTone(t);
                    return (
                      <i
                        key={timeKey(t)}
                        data-repeating={t.repeating || undefined}
                        className={cn(
                          "block size-[5px] rounded-full",
                          tone === "paused" ? "bg-faint" : tone === "repeat" ? "bg-phase-verifying" : "bg-status-review",
                          isPast(t, now) && "opacity-45"
                        )}
                      />
                    );
                  })}
                </span>
              </button>
            );
          }
          const crowded = mine.length > maxShown;
          const shown = crowded ? mine.slice(0, maxShown - 1) : mine;
          return (
            <div
              key={day.getTime()}
              data-slot="calendar-day-cell"
              data-today={today || undefined}
              data-outside-month={out || undefined}
              onClick={(event) => {
                if (!(event.target as HTMLElement).closest("[data-slot='calendar-chip'], [data-slot='calendar-more']")) onOpenDay(day);
              }}
              className={cn(
                "flex min-w-0 cursor-pointer flex-col gap-0.5 border-b border-r border-border-soft p-[3px] hover:bg-sel/50",
                out ? "bg-sidebar/40" : weekend && "bg-sidebar/60"
              )}
            >
              <button
                type="button"
                aria-label={label}
                onClick={(event) => { event.stopPropagation(); onOpenDay(day); }}
                className={cn(
                  "ml-0.5 inline-flex h-5 min-w-5 self-start items-center justify-center rounded-full px-1 text-2xs tabular-nums text-muted-foreground",
                  today && "bg-status-review font-semibold text-background",
                  out && !today && "opacity-50"
                )}
              >
                {cellText}
              </button>
              {shown.map((time) => {
                const tone = entryTone(time);
                const paused = tone === "paused";
                const repeating = tone === "repeat";
                const past = isPast(time, now);
                const clock = clockOf(time.at);
                const hideExactHour = narrow && new Date(time.at).getMinutes() === 0;
                return (
                  <button
                    key={timeKey(time)}
                    type="button"
                    data-slot="calendar-chip"
                    data-entry={time.entryId}
                    data-at={time.at}
                    data-past={past || undefined}
                    data-paused={paused || undefined}
                    data-repeating={time.repeating || undefined}
                    title={`${clock} ${time.title}`}
                    onClick={(event) => onOpen(time, event.currentTarget)}
                    className={cn(
                      "flex w-full min-w-0 items-center gap-1 rounded-[4px] px-1 text-left text-2xs leading-normal transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                      paused
                        ? "bg-[repeating-linear-gradient(135deg,var(--sel)_0_6px,transparent_6px_12px)] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]"
                        : repeating
                          ? "bg-phase-verifying/15 text-foreground hover:bg-phase-verifying/25"
                          : "bg-status-review/15 text-foreground hover:bg-status-review/25",
                      past && "opacity-55"
                    )}
                  >
                    {hideExactHour ? null : <span className="shrink-0 tabular-nums opacity-75">{clock}</span>}
                    <span className="min-w-0 flex-1 truncate">{time.title}</span>
                    {repeating ? <Repeat2 aria-hidden className="size-2.5 shrink-0 text-phase-verifying" /> : null}
                  </button>
                );
              })}
              {crowded ? (
                <button
                  type="button"
                  data-slot="calendar-more"
                  onClick={(event) => { event.stopPropagation(); onOpenMore(day, mine, event.currentTarget); }}
                  className="pl-1 text-left text-2xs font-medium text-faint hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  +{mine.length - shown.length} more
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {phone ? (
        <section data-slot="calendar-picked-day" className="mt-3 px-1">
          <h3 className={cn("m-0 mb-1 text-xs font-semibold", sameDay(picked, now) ? "text-status-review" : "text-muted-foreground")}>{dayName(picked, now)}</h3>
          {pickedTimes.length === 0 ? <p className="text-[13px] text-muted-foreground">Nothing scheduled for this day.</p> : null}
          {pickedTimes.map((time) => <CalendarRow key={timeKey(time)} time={time} entry={entries.get(time.entryId)} phone now={now} onOpen={onOpen} />)}
        </section>
      ) : null}
    </div>
  );
}
