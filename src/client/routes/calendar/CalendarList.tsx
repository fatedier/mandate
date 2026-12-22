import { Repeat2 } from "lucide-react";
import type { CalendarEntryDto, CalendarTimeDto } from "@shared/api/calendar";
import { StateMessage } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { clockOf, dayName, sameDay } from "./calendar-dates";
import { entryTone, isPast, repeatText, timeKey } from "./calendar-times";

/** One time as a row of a list: its time, title and, wide, its repeat. A
 *  phone's Month lists a day's times whatever became of them: a past one is
 *  dimmed and a paused one greyed, as in the grid (List shows neither). */
export function CalendarRow({ time, entry, phone, now, onOpen }: {
  time: CalendarTimeDto;
  entry: CalendarEntryDto | undefined;
  phone: boolean;
  now: number;
  onOpen: (time: CalendarTimeDto, el: HTMLElement) => void;
}) {
  const words = entry ? repeatText(entry) : null;
  const past = isPast(time, now);
  const tone = entryTone(time);
  const paused = tone === "paused";
  const repeating = tone === "repeat";
  return (
    <button
      type="button"
      data-slot="calendar-list-row"
      data-entry={time.entryId}
      data-at={time.at}
      data-past={past || undefined}
      data-paused={paused || undefined}
      data-repeating={time.repeating || undefined}
      onClick={(event) => onOpen(time, event.currentTarget)}
      className={cn(
        "hit relative -mx-1.5 flex w-[calc(100%+0.75rem)] min-w-0 gap-2.5 rounded-md px-1.5 py-1 text-left hover:bg-sel focus-visible:outline-2 focus-visible:outline-ring",
        phone ? "items-start py-1.5 pointer-coarse:min-h-11" : "items-baseline pointer-coarse:min-h-11 pointer-coarse:items-center",
        paused && "text-muted-foreground",
        past && "opacity-55"
      )}
    >
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full",
          phone ? "mt-[5px]" : "-translate-y-px",
          paused ? "bg-faint" : repeating ? "bg-phase-verifying" : "bg-status-review"
        )}
      />
      <span className="w-10 shrink-0 text-[12.5px] tabular-nums text-muted-foreground">{clockOf(time.at)}</span>
      <span
        data-slot="calendar-row-title"
        className={cn("min-w-0 flex-1", phone ? "line-clamp-2 whitespace-normal break-words leading-snug" : "truncate")}
      >
        {time.title}
      </span>
      {words ? (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 text-2xs",
            phone && "mt-0.5",
            repeating ? "text-phase-verifying" : "text-muted-foreground"
          )}
          title={words}
        >
          <Repeat2 aria-hidden className="size-3" />
          {phone ? null : <span>{words}</span>}
        </span>
      ) : null}
    </button>
  );
}

/** List: each day with what it will deliver, in time order; past and paused times left out. */
export function CalendarList({ days, times, entries, now, phone, onOpen }: {
  days: readonly Date[];
  times: readonly CalendarTimeDto[];
  entries: ReadonlyMap<string, CalendarEntryDto>;
  now: number;
  phone: boolean;
  onOpen: (time: CalendarTimeDto, el: HTMLElement) => void;
}) {
  const ahead = times.filter((t) => t.outcome === "due" && t.at > now);
  const filled = days.map((day) => ({ day, times: ahead.filter((t) => sameDay(t.at, day)) })).filter((d) => d.times.length > 0);
  return (
    <div data-slot="calendar-list" className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain px-4 py-3 pb-6">
      {filled.length === 0 ? (
        <div className="mx-auto my-auto w-full max-w-[32rem] py-8">
          <StateMessage title="Nothing in these days.">
            No upcoming entries are scheduled in this range.
          </StateMessage>
        </div>
      ) : (
        <div className={cn(!phone && "max-w-[760px]")}>
          {filled.map(({ day, times: dayTimes }, index) => (
            <section key={day.getTime()} data-slot="calendar-list-day" className={cn("grid gap-2 py-2 max-md:grid-cols-1 md:grid-cols-[92px_1fr]", index > 0 && "border-t border-border-soft")}>
              <h3 className={cn("m-0 pt-1 text-xs font-semibold", sameDay(day, now) ? "text-status-review" : "text-muted-foreground")}>{dayName(day, now)}</h3>
              <div className="min-w-0">
                {dayTimes.map((time) => <CalendarRow key={timeKey(time)} time={time} entry={entries.get(time.entryId)} phone={phone} now={now} onOpen={onOpen} />)}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
