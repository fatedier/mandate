import { CALENDAR_LIMITS, type CalendarEntryDto, type CalendarTimeDto } from "@shared/api/calendar";
import { clockOf, untilLabel, viewerZone } from "./calendar-dates";

/** A time as the page keys it: the entry and when. */
export const timeKey = (time: Pick<CalendarTimeDto, "entryId" | "at">): string => `${time.entryId}@${time.at}`;

/** The repeat in words, in its own zone (named when it is not the viewer's), with its end. */
export function repeatText(entry: CalendarEntryDto, zone: string = viewerZone()): string | null {
  if (!entry.repeat) return null;
  const tz = entry.repeat.timezone === zone ? "" : ` (${entry.repeat.timezone})`;
  const until = entry.repeat.until ? ` · until ${untilLabel(entry.repeat.until)}` : "";
  return `${entry.repeat.words}${tz}${until}`;
}

/** Past: its time has come, or it was delivered or missed already. */
export const isPast = (time: CalendarTimeDto, now: number): boolean => time.at <= now || time.outcome === "delivered" || time.outcome === "missed";

/** Visual family across all calendar views: paused is striped grey, repeating is teal, one-off is indigo. */
export type CalendarTone = "paused" | "repeat" | "once";

export function entryTone(time: Pick<CalendarTimeDto, "outcome" | "repeating">): CalendarTone {
  if (time.outcome === "paused") return "paused";
  return time.repeating ? "repeat" : "once";
}

/** Delivery badge for past occurrences in EntryDetails. */
export function statusBadgeText(time: Pick<CalendarTimeDto, "at" | "outcome" | "deliveredAt">): { label: string; kind: "delivered" | "missed" } | null {
  if (time.outcome === "delivered") {
    const late = time.deliveredAt !== null && time.deliveredAt - time.at > CALENDAR_LIMITS.lateMs;
    return { label: late && time.deliveredAt !== null ? `Delivered · ${clockOf(time.deliveredAt)}` : "Delivered", kind: "delivered" };
  }
  if (time.outcome === "missed") return { label: "Missed", kind: "missed" };
  return null;
}
