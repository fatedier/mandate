import type { MouseEvent, ReactNode } from "react";
import { Archive, CalendarClock } from "lucide-react";
import { useInRouterContext, useLocation } from "react-router";
import type { ManagerThreadDto } from "@shared/api/agents";
import { NavButton } from "@/components/NavButton";
import { useIsMobile } from "@/hooks/useIsMobile";
import { dutyFailing, dutyMark, scheduleFailing } from "@/lib/duty";
import { cn } from "@/lib/utils";
import { threadHref } from "@/lib/worker-href";
import { openThreadBeside } from "@/routes/thread-tabs/open-thread-beside";
import { ChipMenu } from "@/routes/window/chat/composer-mention";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useThreadStatusStore } from "@/store/thread-status";

const CHIP = "inline-flex min-w-0 max-w-full overflow-hidden items-center gap-1 rounded-md border border-transparent bg-chip-bg px-1.5 align-middle text-xs leading-5 font-medium text-foreground no-underline transition-colors hover:bg-chip-hover dark:border-border-soft dark:font-normal dark:hover:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

/**
 * A manager thread where it is named in an agent's reply: its live state mark
 * and title from the threads store (or an Archived mark when archived). Pressed,
 * it opens beside the personal agent on desktop /agent or navigates to its page
 * elsewhere. A thread the store does not have keeps the words it was named by.
 */
export function ThreadChip({ id, fallback, title: tooltip = "Open the thread", className, inert = false }: {
  id: string;
  fallback?: ReactNode;
  title?: string;
  className?: string;
  /** Drawn inside something pressable: the chip alone, not a link. */
  inert?: boolean;
}) {
  const inRouter = useInRouterContext();
  const thread = useManagerThreadsStore((s) => s.threads.get(id) ?? s.archived.find((t) => t.id === id) ?? null);
  const archived = Boolean(thread && "archivedAt" in thread && thread.archivedAt);
  const duty = thread && !archived && "duty" in thread ? thread.duty : null;
  const rawDot = useThreadStatusStore((s) => (thread && !archived ? (s.states.get(id) ?? "idle") : "idle"));
  const dot = thread && !archived && duty ? dutyMark(thread as ManagerThreadDto, rawDot) : rawDot;
  const dutyFailed = Boolean(duty && dutyFailing(duty));
  const dutyPaused = Boolean(duty && !dutyFailed && duty.schedules.length > 0 && duty.schedules.every((s) => s.status === "paused"));
  const body = (
    <>
      {thread && !archived && (duty ? (dot !== "idle" && <ThreadStateMark dot={dot} />) : <ThreadStateMark dot={dot} idleRing />)}
      {duty && <CalendarClock aria-hidden data-slot="thread-chip-duty-icon" className="size-3 shrink-0 text-chrome" />}
      {archived && <Archive aria-hidden data-slot="thread-chip-archived-icon" className="size-3 shrink-0 text-faint" />}
      <span data-slot="thread-chip-title" className="min-w-0 truncate">{thread?.title.trim() ? thread.title : (fallback ?? id)}</span>
      {dutyFailed && <span data-slot="thread-chip-mark" className="shrink-0 text-2xs font-medium text-destructive">Failing</span>}
      {dutyPaused && <span data-slot="thread-chip-mark" className="shrink-0 text-2xs font-medium text-muted-foreground">Paused</span>}
      {archived && <span data-slot="thread-chip-mark" className="shrink-0 text-2xs font-medium text-muted-foreground">Archived</span>}
    </>
  );
  if (inert) return <span data-slot="thread-chip" data-thread-id={id} className={cn(CHIP, "pointer-events-none", className)}>{body}</span>;
  if (!inRouter) return <a href={threadHref(id)} data-slot="thread-chip" data-thread-id={id} title={tooltip} className={cn(CHIP, className)}>{body}</a>;
  return <RoutedChip id={id} known={thread !== null} tooltip={tooltip} className={className}>{body}</RoutedChip>;
}

/** Finds the active duty thread that owns `scheduleId`, returning a stable
 *  store entry reference (or null) for Zustand selectors. */
function findScheduleThread(threads: ReadonlyMap<string, ManagerThreadDto>, scheduleId: string): ManagerThreadDto | null {
  for (const thread of threads.values()) {
    if (thread.duty?.schedules.some((s) => s.id === scheduleId)) return thread;
  }
  return null;
}

/**
 * A duty schedule (`sch_…`) named in an agent's reply: its duty icon, schedule
 * name, and live state from the owning duty thread. Pressed, it opens that
 * duty thread (beside the personal agent on desktop /agent, or its page
 * elsewhere). Returns `fallback` (or null) when no active duty owns the id.
 */
export function ScheduleRefChip({ id, fallback = null, className, inert = false }: {
  id: string;
  fallback?: ReactNode;
  className?: string;
  inert?: boolean;
}) {
  const inRouter = useInRouterContext();
  const thread = useManagerThreadsStore((s) => findScheduleThread(s.threads, id));
  const rawDot = useThreadStatusStore((s) => (thread ? (s.states.get(thread.id) ?? "idle") : "idle"));
  const schedule = thread?.duty?.schedules.find((s) => s.id === id) ?? null;
  if (!thread || !schedule) return <>{fallback}</>;

  const failing = scheduleFailing(schedule);
  const paused = !failing && schedule.status === "paused";
  const singleScheduleThread: ManagerThreadDto = {
    ...thread,
    duty: thread.duty ? { ...thread.duty, schedules: [schedule] } : null
  };
  const dot = schedule.running
    ? "working"
    : failing
      ? "failed"
      : paused
        ? "idle"
        : dutyMark(singleScheduleThread, rawDot);
  const label = schedule.name.trim() || thread.title.trim() || id;
  const tooltip = thread.title.trim() && thread.title.trim() !== label
    ? `${thread.title} — Open duty thread`
    : "Open duty thread";
  const body = (
    <>
      {dot !== "idle" && <ThreadStateMark dot={dot} />}
      <CalendarClock aria-hidden data-slot="schedule-ref-chip-icon" className="size-3 shrink-0 text-chrome" />
      <span data-slot="schedule-ref-chip-title" className="min-w-0 truncate">{label}</span>
      {failing && <span data-slot="schedule-ref-chip-mark" className="shrink-0 text-2xs font-medium text-destructive">Failing</span>}
      {paused && <span data-slot="schedule-ref-chip-mark" className="shrink-0 text-2xs font-medium text-muted-foreground">Paused</span>}
    </>
  );
  if (inert) {
    return (
      <span data-slot="schedule-ref-chip" data-schedule-id={id} data-thread-id={thread.id} className={cn(CHIP, "pointer-events-none", className)}>
        {body}
      </span>
    );
  }
  if (!inRouter) {
    return (
      <a href={threadHref(thread.id)} data-slot="schedule-ref-chip" data-schedule-id={id} data-thread-id={thread.id} title={tooltip} className={cn(CHIP, className)}>
        {body}
      </a>
    );
  }
  return (
    <RoutedChip id={thread.id} known tooltip={tooltip} slot="schedule-ref-chip" scheduleId={id} className={className}>
      {body}
    </RoutedChip>
  );
}

function RoutedChip({ id, known, tooltip, slot = "thread-chip", scheduleId, className, children }: {
  id: string;
  known: boolean;
  tooltip: string;
  slot?: "thread-chip" | "schedule-ref-chip";
  scheduleId?: string;
  className?: string;
  children: ReactNode;
}) {
  const { pathname } = useLocation();
  const phone = useIsMobile();
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    // A plain click on desktop /agent opens beside the personal agent;
    // modified clicks and other routes fall through to NavButton.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!phone && pathname === "/agent" && known) {
      event.preventDefault();
      void openThreadBeside(id);
    }
  };
  return (
    <ChipMenu kind="thread" id={id}>
      <NavButton
        to={threadHref(id)}
        data-slot={slot}
        data-thread-id={id}
        data-schedule-id={scheduleId}
        title={tooltip}
        onClick={onClick}
        className={cn(CHIP, className)}
      >
        {children}
      </NavButton>
    </ChipMenu>
  );
}
