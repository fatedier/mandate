import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Repeat2 } from "lucide-react";
import type { CalendarEntryDto, CalendarTimeDto } from "@shared/api/calendar";
import { cn } from "@/lib/utils";
import { clockOf, sameDay, weekdayOf } from "./calendar-dates";
import { entryTone, isPast, repeatText, timeKey, type CalendarTone } from "./calendar-times";

const HOUR_PX = 56;
const PHONE_HOUR_PX = 48;
const AXIS_PX = 48;
const PHONE_AXIS_PX = 44;
const STACK_GAP_PX = 2;
const MORE_PILL_PX = 20;
const NARROW_COLUMN_PX = 110;

interface PlacedBlock {
  time: CalendarTimeDto;
  top: number;
  height: number;
  multi: boolean;
}

interface OverflowPill {
  key: string;
  top: number;
  height: number;
  hidden: number;
  times: CalendarTimeDto[];
}

/** Minutes into its day, in the viewer's zone. */
function minuteOf(ms: number): number {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
}

/** Reminders are point-in-time moments, not multi-hour meetings. Stack
 *  overlapping times vertically inside the column at full width so titles stay
 *  legible even when several reminders share an hour, and fold excess items
 *  into an inline "+N more" pill. */
function layoutDayTimes(
  times: readonly CalendarTimeDto[],
  hour: number,
  single: boolean,
  phoneWeek: boolean
): { blocks: PlacedBlock[]; mores: OverflowPill[] } {
  const sorted = [...times].sort((a, b) => a.at - b.at || a.entryId.localeCompare(b.entryId));
  const compactH = Math.max(22, Math.round(hour * 0.41));
  // Sized for 12px (text-2xs) clock + 2-line title on desktop without clipping.
  const roomyH = phoneWeek ? Math.max(36, Math.round(hour * 0.75)) : Math.max(52, Math.round(hour * 0.93));
  const daySingleH = Math.max(compactH, 30);
  const maxStack = single ? 5 : 3;
  const gridHeight = hour * 24;
  const maxClusterHeight = (maxStack - 1) * (compactH + STACK_GAP_PX) + MORE_PILL_PX;
  const neededHeight = (count: number) => {
    if (count <= 1) return compactH;
    if (count > maxStack) return maxClusterHeight;
    return count * compactH + (count - 1) * STACK_GAP_PX;
  };

  const clusters: Array<{ top: number; bottom: number; items: CalendarTimeDto[] }> = [];
  for (const time of sorted) {
    const naturalTop = Math.round((minuteOf(time.at) / 60) * hour) + 1;
    const last = clusters[clusters.length - 1];
    if (last && naturalTop < last.bottom + STACK_GAP_PX) {
      last.items.push(time);
      last.bottom = last.top + neededHeight(last.items.length);
    } else {
      clusters.push({ top: naturalTop, bottom: naturalTop + compactH, items: [time] });
    }
  }

  // Keep late-night clusters inside the 24h grid without overlapping earlier
  // clusters: clamp from the bottom up and merge whenever clamping collides.
  for (let i = clusters.length - 1; i >= 0; i--) {
    const cluster = clusters[i]!;
    const needed = neededHeight(cluster.items.length);
    cluster.top = Math.min(cluster.top, Math.max(1, gridHeight - needed - 1));
    cluster.bottom = cluster.top + needed;
    if (i > 0) {
      const prev = clusters[i - 1]!;
      const prevNeeded = neededHeight(prev.items.length);
      const prevTop = Math.min(prev.top, Math.max(1, gridHeight - prevNeeded - 1));
      if (cluster.top < prevTop + prevNeeded + STACK_GAP_PX) {
        prev.items.push(...cluster.items);
        const mergedNeeded = neededHeight(prev.items.length);
        prev.top = Math.min(prev.top, Math.max(1, gridHeight - mergedNeeded - 1));
        prev.bottom = prev.top + mergedNeeded;
        clusters.splice(i, 1);
      }
    }
  }

  const blocks: PlacedBlock[] = [];
  const mores: OverflowPill[] = [];
  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[i]!;
    const next = clusters[i + 1];
    const avail = next ? next.top - cluster.top - STACK_GAP_PX : gridHeight - cluster.top - 1;
    if (cluster.items.length === 1) {
      const time = cluster.items[0]!;
      const multi = !single && avail >= roomyH;
      const height = single
        ? Math.min(daySingleH, Math.max(compactH, avail))
        : multi ? roomyH : compactH;
      blocks.push({ time, top: cluster.top, height, multi });
      continue;
    }
    const overflow = cluster.items.length > maxStack;
    const shown = overflow ? cluster.items.slice(0, maxStack - 1) : cluster.items;
    let y = cluster.top;
    for (const time of shown) {
      blocks.push({ time, top: y, height: compactH, multi: false });
      y += compactH + STACK_GAP_PX;
    }
    if (overflow) {
      mores.push({
        key: `${timeKey(cluster.items[0]!)}+${cluster.items.length}`,
        top: y,
        height: MORE_PILL_PX,
        hidden: cluster.items.length - shown.length,
        times: cluster.items
      });
    }
  }
  return { blocks, mores };
}

function blockSurfaceClass(tone: CalendarTone, past: boolean): string {
  if (tone === "paused") {
    return "border-l-faint bg-[repeating-linear-gradient(135deg,var(--sel)_0_6px,var(--background)_6px_12px)] text-muted-foreground shadow-[inset_0_0_0_1px_var(--border)]";
  }
  if (tone === "repeat") {
    return past
      ? "border-l-[color-mix(in_srgb,var(--phase-verifying)_45%,var(--background))] bg-[color-mix(in_srgb,var(--phase-verifying)_6%,var(--background))] hover:bg-[color-mix(in_srgb,var(--phase-verifying)_13%,var(--background))] text-muted-foreground"
      : "border-l-phase-verifying bg-[color-mix(in_srgb,var(--phase-verifying)_12%,var(--background))] hover:bg-[color-mix(in_srgb,var(--phase-verifying)_20%,var(--background))] text-foreground";
  }
  return past
    ? "border-l-[color-mix(in_srgb,var(--status-review)_45%,var(--background))] bg-[color-mix(in_srgb,var(--status-review)_7%,var(--background))] hover:bg-[color-mix(in_srgb,var(--status-review)_14%,var(--background))] text-muted-foreground"
    : "border-l-status-review bg-[color-mix(in_srgb,var(--status-review)_14%,var(--background))] hover:bg-[color-mix(in_srgb,var(--status-review)_22%,var(--background))] text-foreground";
}

/** Day and Week: a 24-hour grid, a column a day, each entry's time stacked at its hour. */
export function TimeGrid({ days, times, entries, now, where, onOpen, onOpenMore }: {
  days: readonly Date[];
  times: readonly CalendarTimeDto[];
  entries: ReadonlyMap<string, CalendarEntryDto>;
  now: number;
  where: "page" | "panel" | "phone";
  onOpen: (time: CalendarTimeDto, el: HTMLElement) => void;
  onOpenMore: (day: Date, slotTimes: readonly CalendarTimeDto[], el: HTMLElement) => void;
}) {
  const phone = where === "phone";
  const hour = phone ? PHONE_HOUR_PX : HOUR_PX;
  const axis = phone ? PHONE_AXIS_PX : AXIS_PX;
  const scroller = useRef<HTMLDivElement>(null);
  const single = days.length === 1;
  const [gridWidth, setGridWidth] = useState<number>(0);

  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setGridWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Opened at the working morning, as the common calendars open; then where
  // the user scrolled it, week after week and from Week to Day.
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current || !scroller.current) return;
    opened.current = true;
    scroller.current.scrollTop = hour * 7.5;
  }, [hour]);

  const narrow = gridWidth > 0 ? !phone && !single && (gridWidth - axis) / days.length < NARROW_COLUMN_PX : where === "panel";
  const phoneWeek = phone && !single;
  const columns = `${axis}px repeat(${days.length}, minmax(0, 1fr))`;

  return (
    <div data-slot="calendar-grid" className="flex min-h-0 flex-1 flex-col">
      <div className="grid shrink-0 border-b border-border-soft" style={{ gridTemplateColumns: columns }}>
        <div />
        {days.map((day) => {
          const today = sameDay(day, now);
          return (
            <div
              key={day.getTime()}
              data-slot="calendar-day-head"
              data-today={today || undefined}
              className={cn(
                "min-w-0 pb-1.5 pt-1 text-2xs",
                single ? "flex items-center gap-2 pl-3 text-left" : "px-0.5 text-center",
                today ? "text-status-review" : "text-muted-foreground"
              )}
            >
              <span>{weekdayOf(day)}</span>
              <span className={cn("inline-flex size-7 items-center justify-center rounded-full text-[15px] font-medium leading-7", !single && "mx-auto flex", today ? "bg-status-review text-background" : "text-foreground")}>{day.getDate()}</span>
            </div>
          );
        })}
      </div>
      <div ref={scroller} data-slot="calendar-grid-scroll" className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="relative grid" style={{ gridTemplateColumns: columns, height: hour * 24 }}>
          <div className="relative" aria-hidden>
            {Array.from({ length: 23 }, (_, i) => (
              <span key={i} className="absolute right-1.5 -translate-y-1/2 whitespace-nowrap text-2xs tabular-nums text-faint" style={{ top: (i + 1) * hour }}>{`${String(i + 1).padStart(2, "0")}:00`}</span>
            ))}
          </div>
          {days.map((day) => {
            const mine = times.filter((t) => sameDay(t.at, day));
            const weekend = day.getDay() === 0 || day.getDay() === 6;
            const { blocks, mores } = layoutDayTimes(mine, hour, single, phoneWeek);
            return (
              <div key={day.getTime()} data-slot="calendar-day-column" className={cn("relative min-w-0 border-l border-border-soft", weekend && "bg-sidebar/60")}>
                {Array.from({ length: 23 }, (_, i) => <div key={i} aria-hidden className="absolute inset-x-0 border-t border-border-soft" style={{ top: (i + 1) * hour }} />)}
                {sameDay(day, now) ? (
                  <div
                    data-slot="calendar-now"
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 z-[1] border-t-2 border-destructive before:absolute before:-left-1 before:-top-[5px] before:z-[3] before:size-2 before:rounded-full before:bg-destructive"
                    style={{ top: (minuteOf(now) / 60) * hour }}
                  />
                ) : null}
                {blocks.map(({ time, top, height, multi }) => {
                  const past = isPast(time, now);
                  const tone = entryTone(time);
                  const paused = tone === "paused";
                  const repeating = tone === "repeat";
                  const entry = entries.get(time.entryId);
                  const words = entry ? repeatText(entry) : null;
                  const clock = clockOf(time.at);
                  const mins = new Date(time.at).getMinutes();
                  const showClock = single || (!phoneWeek && (!narrow || mins !== 0));
                  const showRepeatIcon = time.repeating && !phoneWeek;
                  const tooltip = `${clock} ${time.title}${words ? ` · ${words}` : ""}`;
                  return (
                    <button
                      key={timeKey(time)}
                      type="button"
                      data-slot="calendar-block"
                      data-entry={time.entryId}
                      data-at={time.at}
                      data-past={past || undefined}
                      data-paused={paused || undefined}
                      data-repeating={time.repeating || undefined}
                      title={tooltip}
                      onClick={(event) => onOpen(time, event.currentTarget)}
                      className={cn(
                        "absolute z-[2] flex min-w-0 overflow-hidden rounded-[4px] border-l-[3px] px-1.5 text-left text-2xs leading-tight transition-colors focus-visible:outline-2 focus-visible:outline-ring",
                        multi ? "flex-col justify-start gap-px py-0.5" : "items-center gap-1 whitespace-nowrap",
                        blockSurfaceClass(tone, past),
                        phoneWeek && "border-l-2 px-[3px] text-[11px]"
                      )}
                      style={{ top, height, left: "2px", width: "calc(100% - 5px)" }}
                    >
                      {multi ? (
                        <>
                          {showClock || showRepeatIcon ? (
                            <span className="flex w-full min-w-0 items-center gap-1">
                              {showClock ? <span className={cn("shrink-0 leading-none tabular-nums opacity-80", phoneWeek ? "text-[10.5px]" : "text-2xs")}>{clock}</span> : null}
                              {showRepeatIcon ? <Repeat2 aria-hidden className={cn("size-2.5 shrink-0", repeating ? "text-phase-verifying" : "opacity-70")} /> : null}
                            </span>
                          ) : null}
                          <span className="line-clamp-2 w-full min-w-0 whitespace-normal break-words font-semibold leading-[1.22]">{time.title}</span>
                        </>
                      ) : (
                        <>
                          {showClock ? <span className="shrink-0 tabular-nums opacity-80">{clock}</span> : null}
                          <span className="min-w-0 truncate font-semibold">{time.title}</span>
                          {single && words ? <span className="min-w-0 truncate opacity-80">· {words}</span> : null}
                          {showRepeatIcon && !single ? <Repeat2 aria-hidden className={cn("ml-auto size-2.5 shrink-0", repeating ? "text-phase-verifying" : "opacity-70")} /> : null}
                        </>
                      )}
                    </button>
                  );
                })}
                {mores.map((more) => (
                  <button
                    key={more.key}
                    type="button"
                    data-slot="calendar-slot-more"
                    onClick={(event) => onOpenMore(day, more.times, event.currentTarget)}
                    className="absolute z-[3] flex items-center truncate rounded-[4px] border border-border-soft bg-panel px-1.5 text-left text-2xs font-semibold text-muted-foreground hover:bg-sel hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                    style={{ top: more.top, height: more.height, left: "2px", width: "calc(100% - 5px)" }}
                  >
                    +{more.hidden} more
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
