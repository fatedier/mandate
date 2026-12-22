import { useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { NavButton } from "@/components/NavButton";
import { PillTabs } from "@/components/PillTabs";
import { ArrowUpRight, CalendarClock, Check, ChevronRight, CirclePlay, History, MoreHorizontal, Pause, Pin, PinOff, Play, Search, X } from "lucide-react";
import { DropdownMenu, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { LoadingLine } from "@/components/ViewState";
import { PaneHeaderTitle } from "@/shell/pane-header-slots";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useThreadDots } from "@/hooks/useThreadDots";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useElementWidth } from "@/hooks/useElementWidth";
import { useNow } from "@/hooks/useNow";
import { useDutyWakes } from "@/hooks/useDutyWakes";
import { useScheduleRuns } from "@/hooks/useScheduleRuns";
import { formatDuration, formatRelativeTime } from "@/lib/format";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { threadHref } from "@/lib/worker-href";
import { flashElement } from "@/lib/motion";
import { cronInZone, DUTY_LEVEL_TEXT, dutyFailing, dutyMark, dutyOrder, formatDue, pausedText, scheduleFailing, scheduleOutcomeText, scheduleRunText, soonestDue } from "@/lib/duty";
import { CauseRunList } from "@/routes/window/chat/CauseDetails";
import { MentionDropdownMenuContent, MentionMenuItem } from "@/routes/window/chat/composer-mention";
import { useStandaloneComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { cn } from "@/lib/utils";
import type { DutySummaryDto, DutyWakeEventDto, ScheduleDto } from "@shared/api/schedules";
import { scheduleAction, setInSidebar, type ScheduleAction } from "./duty-actions";
import {
  buildUpcomingTimeline,
  computeHourlyDensity,
  computeWakeHourlyDensity,
  countdownUrgency,
  dutyMatchesQuery,
  formatCountdown,
  formatTimelineClock,
  groupTimelineByDay,
  groupWakesByDay,
  isFrequentInterval,
  resolveWakeClockNowMs,
  sparklineTones,
  wakeBadge,
  wakeMatchesQuery,
  wakeSummaryLine,
  type DutyThread,
  type HourlyDensityBucket,
  type SparkTone,
  type UpcomingScheduleEvent,
  type WakeBadgeTone,
  type WakeHourlyDensityBucket
} from "./duty-timeline";

type Filter = "all" | "failing" | "paused";
type RailTab = "upcoming" | "wakes";
type StackedTab = "duties" | "upcoming" | "wakes";

/** Below this width the split layout stacks into Duties / Timeline tabs. */
const SPLIT_FROM_PX = 900;
/** Below this width inline hover actions fold into the ⋯ menu. */
const COMPACT_ACTIONS_PX = 680;

const allPaused = (t: DutyThread) => t.duty.schedules.every((s) => s.status === "paused");

/** The schedule a card speaks for: running, then failing, then checked last. */
function rowSchedule(duty: DutySummaryDto): ScheduleDto {
  const by = [...duty.schedules];
  return by.find((s) => s.running)
    ?? by.find(scheduleFailing)
    ?? by.sort((a, b) => (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? ""))[0]!;
}

/** The active schedule firing soonest; null when all paused or schedules off. */
function soonestActiveSchedule(duty: DutySummaryDto): ScheduleDto | null {
  if (duty.schedulesOff) return null;
  let best: ScheduleDto | null = null;
  let bestMs = Infinity;
  for (const s of duty.schedules) {
    if (s.status !== "active" || !s.nextDueAt) continue;
    const ms = Date.parse(s.nextDueAt);
    if (Number.isFinite(ms) && ms < bestMs) {
      bestMs = ms;
      best = s;
    }
  }
  return best;
}

/**
 * Every duty thread in creation order, paired with a sticky upcoming timeline
 * rail (with 24h schedule distribution and an optional Hide <=15m toggle) and
 * live search across titles, briefs, and schedules.
 */
export function DutyPage() {
  const threads = useManagerThreadsStore((s) => s.threads);
  const loaded = useManagerThreadsStore((s) => s.loaded);
  const dots = useThreadDots();
  const agent = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const pageMention = useContext(ComposerMention);
  const standaloneMention = useStandaloneComposerMentionTarget(!pageMention);
  const narrowScreen = useIsMobile();
  const coarse = useMediaQuery("(pointer: coarse)");
  const [pageRef, pageWidth] = useElementWidth<HTMLDivElement>();
  const stacked = narrowScreen || (pageWidth > 0 && pageWidth < SPLIT_FROM_PX);
  const compact = narrowScreen || (pageWidth > 0 && pageWidth < COMPACT_ACTIONS_PX);
  // Touch screens cannot hover: put Checks, Run now and Pause in ⋯ on wide
  // tablets too, not only narrow phone cards.
  const menuActions = compact || coarse;
  const now = useNow();
  const [chosen, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const [hideFrequent, setHideFrequent] = useState(false);
  const [railTab, setRailTab] = useState<RailTab>("upcoming");
  const [failedOnly, setFailedOnly] = useState(false);
  const [wakeHour, setWakeHour] = useState<number | null>(null);
  const [expandedWakeId, setExpandedWakeId] = useState<number | null>(null);
  const [stackedTab, setStackedTab] = useState<StackedTab>("duties");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const searchRef = useRef<HTMLInputElement>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const cancelFlashRef = useRef<(() => void) | null>(null);
  const jumpRafRef = useRef(0);

  useEffect(() => () => {
    cancelFlashRef.current?.();
    cancelAnimationFrame(jumpRafRef.current);
  }, []);

  // Global "/" shortcut focuses search when focus is not inside an editable field.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (!searchRef.current) return;
      event.preventDefault();
      searchRef.current.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const all = useMemo(() => dutyOrder(threads.values()) as DutyThread[], [threads]);
  const failing = useMemo(() => all.filter((t) => dutyFailing(t.duty)), [all]);
  const paused = useMemo(() => all.filter(allPaused), [all]);
  // A filter with none left is not shown: the page goes back to All, and
  // stays there when one comes again.
  const filter: Filter = (chosen === "failing" && failing.length === 0) || (chosen === "paused" && paused.length === 0) ? "all" : chosen;
  if (filter !== chosen) setFilter(filter);
  const showFilters = failing.length > 0 || paused.length > 0;
  const off = all.some((t) => t.duty.schedulesOff);
  const activeHour = off ? null : selectedHour;
  if (activeHour !== selectedHour) setSelectedHour(activeHour);

  // Recompute 24h local density only when duties change or the calendar day rolls over.
  const nowDate = new Date(now);
  const dayStamp = `${nowDate.getFullYear()}-${nowDate.getMonth()}-${nowDate.getDate()}`;
  const density = useMemo(
    () => computeHourlyDensity(all, now),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dayStamp buckets `now` to the local calendar day
    [all, dayStamp]
  );

  // With schedules off nothing is checked: no time is said for the next.
  const next = off ? null : all.map((t) => soonestDue(t.duty)).filter((d): d is string => d !== null).sort()[0] ?? null;

  const byStatus = filter === "failing" ? failing : filter === "paused" ? paused : all;
  const shown = useMemo(() => {
    const hourIds = activeHour !== null ? density[activeHour]?.threadIds ?? null : null;
    return byStatus.filter((t) => dutyMatchesQuery(t, query) && (!hourIds || hourIds.has(t.id)));
  }, [byStatus, query, activeHour, density]);

  const allTimelineEvents = useMemo(() => {
    const events = buildUpcomingTimeline(shown);
    const hourScheduleIds = activeHour !== null ? density[activeHour]?.scheduleIds ?? null : null;
    return hourScheduleIds ? events.filter((ev) => hourScheduleIds.has(ev.schedule.id)) : events;
  }, [shown, activeHour, density]);
  const frequentCount = useMemo(
    () => allTimelineEvents.filter((ev) => isFrequentInterval(ev.intervalMin)).length,
    [allTimelineEvents]
  );
  const shownTimelineEvents = useMemo(
    () => (hideFrequent ? allTimelineEvents.filter((ev) => !isFrequentInterval(ev.intervalMin)) : allTimelineEvents),
    [allTimelineEvents, hideFrequent]
  );

  const { events: rawWakes, complete24h: wakesComplete24h, coveredSince: wakesCoveredSince, loaded: wakesLoaded } = useDutyWakes(all);
  const byStatusMap = useMemo(() => new Map(byStatus.map((t) => [t.id, t])), [byStatus]);
  const wakesByStatusAndQuery = useMemo(() => {
    const trimmed = query.trim();
    const out: DutyWakeEventDto[] = [];
    for (const ev of rawWakes) {
      const thread = byStatusMap.get(ev.threadId);
      if (!thread) continue;
      if (trimmed && !wakeMatchesQuery(ev, trimmed) && !dutyMatchesQuery(thread, trimmed)) continue;
      out.push(ev);
    }
    return out;
  }, [rawWakes, byStatusMap, query]);
  const failedWakeCount = useMemo(
    () => wakesByStatusAndQuery.filter((ev) => ev.outcome === "failed").length,
    [wakesByStatusAndQuery]
  );
  const wakesBeforeHour = useMemo(
    () => (failedOnly ? wakesByStatusAndQuery.filter((ev) => ev.outcome === "failed") : wakesByStatusAndQuery),
    [wakesByStatusAndQuery, failedOnly]
  );
  // Derive the effective wakes clock from unfiltered wakes so toggling Failed or
  // search never rolls the chart clock backward or drops an active hour selection.
  const wakesNow = useMemo(() => resolveWakeClockNowMs(rawWakes, now), [rawWakes, now]);
  const wakeDensity = useMemo(
    () =>
      computeWakeHourlyDensity(wakesBeforeHour, wakesNow, {
        complete24h: wakesComplete24h,
        coveredSince: wakesCoveredSince,
        clockResolved: true
      }),
    [wakesBeforeHour, wakesNow, wakesComplete24h, wakesCoveredSince]
  );
  const selectedWakeBucket = useMemo(
    () => (wakeHour !== null ? (wakeDensity.find((b) => b.startMs === wakeHour) ?? null) : null),
    [wakeDensity, wakeHour]
  );
  const shownWakeEvents = useMemo(() => {
    if (!selectedWakeBucket) return wakesBeforeHour;
    return wakesBeforeHour.filter((ev) => selectedWakeBucket.eventIds.has(ev.id));
  }, [wakesBeforeHour, selectedWakeBucket]);

  const hasNarrowing = query.trim() !== "" || activeHour !== null;

  const toggle = (id: string) => setOpen((prev) => {
    const nextOpen = new Set(prev);
    if (!nextOpen.delete(id)) nextOpen.add(id);
    return nextOpen;
  });

  const registerCard = useCallback((id: string, el: HTMLElement | null) => {
    if (el) cardRefs.current.set(id, el);
    else cardRefs.current.delete(id);
  }, []);

  const jumpToDuty = useCallback((threadId: string) => {
    setSelectedId(threadId);
    setOpen((prev) => (prev.has(threadId) ? prev : new Set(prev).add(threadId)));
    if (stacked) setStackedTab("duties");
    cancelAnimationFrame(jumpRafRef.current);
    jumpRafRef.current = requestAnimationFrame(() => {
      const card = cardRefs.current.get(threadId);
      if (!card) return;
      card.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      cancelFlashRef.current?.();
      cancelFlashRef.current = flashElement(card, "data-duty-flash");
    });
  }, [stacked]);

  const chip = (which: Filter, label: string, n: number, danger = false) => (
    <button
      type="button"
      data-slot="duty-chip"
      aria-pressed={filter === which}
      onClick={() => setFilter(which)}
      className={cn(
        "hit relative inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-xs font-medium transition-colors",
        filter === which ? "bg-sel text-foreground" : "text-chrome hover:bg-sel hover:text-foreground"
      )}
    >
      {danger && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-destructive" />}
      {label} <span className={cn("tabular-nums", danger ? "text-destructive" : filter === which ? "text-muted-foreground" : "text-faint")}>{n}</span>
    </button>
  );

  const cardsColumn = (
    <div data-slot="duty-list" className="flex min-w-0 shrink-0 flex-col gap-2">
      {shown.length === 0 ? (
        <div data-slot="duty-no-match" className="flex flex-col items-center gap-2 rounded-xl border border-border-soft bg-panel px-6 py-14 text-center text-sm text-muted-foreground">
          <p>No duty threads match.</p>
          {hasNarrowing && (
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setQuery("");
                setSelectedHour(null);
              }}
            >
              Clear filters
            </Button>
          )}
        </div>
      ) : (
        shown.map((t) => (
          <DutyCard
            key={t.id}
            thread={t}
            mark={dutyMark(t, dots.get(t.id) ?? "idle")}
            now={now}
            compact={compact}
            menuActions={menuActions}
            open={open.has(t.id)}
            selected={selectedId === t.id}
            onToggle={() => toggle(t.id)}
            onRef={registerCard}
          />
        ))
      )}
    </div>
  );

  const handleToggleWake = useCallback((ev: DutyWakeEventDto) => {
    setExpandedWakeId((cur) => {
      const nextExpanded = cur === ev.id ? null : ev.id;
      if (nextExpanded !== null && !stacked) {
        setSelectedId(ev.threadId);
      }
      return nextExpanded;
    });
  }, [stacked]);

  const activeRailTab: RailTab = stacked ? (stackedTab === "wakes" ? "wakes" : "upcoming") : railTab;

  const timelineRail = (
    <DutyTimelineRail
      activeTab={activeRailTab}
      showTabSwitcher={!stacked}
      onSelectTab={setRailTab}
      off={off}
      now={now}
      density={density}
      selectedHour={activeHour}
      onSelectHour={(hr) => setSelectedHour((cur) => (cur === hr ? null : hr))}
      allEvents={allTimelineEvents}
      shownEvents={shownTimelineEvents}
      frequentCount={frequentCount}
      hideFrequent={hideFrequent}
      onToggleHideFrequent={() => setHideFrequent((v) => !v)}
      selectedId={selectedId}
      onSelectDuty={jumpToDuty}
      wakesLoaded={wakesLoaded}
      wakesNow={wakesNow}
      wakesComplete24h={wakesComplete24h}
      wakesCoveredSince={wakesCoveredSince}
      totalLoadedWakes={rawWakes.length}
      shownWakes={shownWakeEvents}
      failedWakeCount={failedWakeCount}
      failedOnly={failedOnly}
      onToggleFailedOnly={() => setFailedOnly((v) => !v)}
      wakeDensity={wakeDensity}
      selectedWakeHour={wakeHour}
      onSelectWakeHour={(hr) => setWakeHour((cur) => (cur === hr ? null : hr))}
      onClearWakeFilters={() => {
        setWakeHour(null);
        setFailedOnly(false);
      }}
      hasQuery={query.trim() !== ""}
      expandedWakeId={expandedWakeId}
      onToggleWake={handleToggleWake}
    />
  );

  return (
    <ComposerMention.Provider value={pageMention ?? standaloneMention}>
    <div ref={pageRef} data-slot="duty-page" className="mx-auto flex min-h-full w-full max-w-[1120px] shrink-0 flex-col gap-3.5 px-4 pt-2 pb-6 md:px-8">
      <PaneHeaderTitle>
        <h1 className="flex min-w-0 items-baseline gap-2 text-sm">
          <span className="truncate font-semibold text-foreground">On duty</span>
        </h1>
      </PaneHeaderTitle>
      {off && (
        <p className="text-xs text-faint">
          <span data-slot="duty-off">Schedules are off</span>
          {" · "}
          <NavButton to="/settings?tab=general" className="inline text-muted-foreground underline underline-offset-2 hover:text-foreground">
            Settings
          </NavButton>
        </p>
      )}
      {!loaded && all.length === 0 ? (
        <div className="flex flex-1 items-center justify-center py-12">
          <LoadingLine />
        </div>
      ) : all.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-4 py-12">
          <p data-slot="duty-empty" className="text-center text-sm text-muted-foreground">
            No duty threads yet. Ask {agent} to watch something on a schedule.
          </p>
        </div>
      ) : (
        <>
          <div className="flex min-h-8 flex-wrap items-center gap-2">
            {showFilters ? (
              <div className="inline-flex items-center gap-0.5 rounded-lg border border-border-soft bg-panel p-0.5">
                {chip("all", "All", all.length)}
                {failing.length > 0 && chip("failing", "Failing", failing.length, true)}
                {paused.length > 0 && chip("paused", "Paused", paused.length)}
              </div>
            ) : (
              <span data-slot="duty-summary" className="text-xs tabular-nums text-faint">
                {all.length} {all.length === 1 ? "duty" : "duties"}{!off ? " · All healthy" : ""}
              </span>
            )}
            {activeHour !== null && (
              <button
                type="button"
                data-slot="duty-hour-chip"
                onClick={() => setSelectedHour(null)}
                className="hit relative inline-flex h-7 items-center gap-1.5 rounded-md border border-[color-mix(in_oklab,var(--status-review)_28%,transparent)] bg-[color-mix(in_oklab,var(--status-review)_12%,transparent)] px-2 text-xs font-medium tabular-nums text-primary-soft transition-colors hover:bg-[color-mix(in_oklab,var(--status-review)_18%,transparent)] pointer-coarse:h-8"
              >
                <span>{String(activeHour).padStart(2, "0")}:00</span>
                <X aria-hidden className="size-3" />
              </button>
            )}
            {hasNarrowing && shown.length > 0 && (
              <span data-slot="duty-filter-summary" className="text-xs tabular-nums text-faint">
                {shown.length} of {all.length}
              </span>
            )}
            <span className="flex-1" />
            {next && (
              <span data-slot="duty-next" className="hidden text-xs tabular-nums text-faint sm:inline">
                Next check {formatDue(next, now)}
              </span>
            )}
            <label className="flex h-8 w-56 items-center gap-1.5 rounded-lg border border-border-soft bg-panel px-2.5 text-xs transition-colors focus-within:border-ring pointer-coarse:h-9 max-sm:order-last max-sm:h-9 max-sm:w-full max-sm:basis-full">
              <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
              <input
                type="search"
                ref={searchRef}
                data-slot="duty-search"
                aria-label="Search duties"
                placeholder="Search duties…"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query) {
                    event.preventDefault();
                    setQuery("");
                  }
                }}
                className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-faint [&::-webkit-search-cancel-button]:hidden"
              />
              {query ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                  className="hit relative inline-flex size-4 shrink-0 items-center justify-center rounded-xs text-faint transition-colors hover:bg-sel hover:text-foreground"
                >
                  <X aria-hidden className="size-3" />
                </button>
              ) : (
                <kbd aria-hidden className="hidden rounded border border-border-soft bg-background px-1 font-mono text-[10px] text-faint sm:inline">/</kbd>
              )}
            </label>
          </div>

          {stacked ? (
            <>
              <PillTabs
                aria-label="On duty views"
                itemSlot="duty-view-tab"
                value={stackedTab}
                onChange={setStackedTab}
                items={[
                  { id: "duties", label: "Duties", count: shown.length },
                  { id: "upcoming", label: "Upcoming", count: off ? 0 : shownTimelineEvents.length },
                  { id: "wakes", label: "Wakes", count: wakesLoaded ? shownWakeEvents.length : undefined }
                ]}
              />
              {stackedTab === "duties" ? cardsColumn : timelineRail}
            </>
          ) : (
            <div className="grid grid-cols-[minmax(0,1fr)_344px] items-start gap-4">
              {cardsColumn}
              {timelineRail}
            </div>
          )}
        </>
      )}
    </div>
    </ComposerMention.Provider>
  );
}

interface CardProps {
  thread: DutyThread;
  mark: ReturnType<typeof dutyMark>;
  now: number;
  compact: boolean;
  menuActions: boolean;
  open: boolean;
  selected: boolean;
  onToggle: () => void;
  onRef: (id: string, el: HTMLElement | null) => void;
}

const scheduleText = (duty: DutySummaryDto) => (duty.schedules.length === 1 ? cronInZone(duty.schedules[0]!) : `${duty.schedules.length} schedules`);

/** When it checks next; nothing when all paused or schedules are off. */
const nextText = (t: DutyThread, now: number) => {
  if (allPaused(t) || t.duty.schedulesOff) return "";
  const due = soonestDue(t.duty);
  return due ? formatDue(due, now) : "";
};

/** A press on an action is the action's, not the card's. */
const own = (fn: () => void) => (event: MouseEvent) => { event.stopPropagation(); fn(); };

const COUNTDOWN_STYLE = {
  imminent: "rounded-[5px] bg-[color-mix(in_oklab,var(--live)_var(--pill-mix),transparent)] px-1.5 py-0.5 text-live",
  soon: "px-0.5 text-primary-soft",
  later: "px-0.5 text-muted-foreground"
} as const;

const SPARK_BAR_CLASS: Record<SparkTone, string> = {
  live: "h-3.5 bg-live",
  woke: "h-3 bg-status-review/90",
  fail: "h-3 bg-destructive/95",
  quiet: "h-2 bg-faint/35"
};

function RecentSparkline({ schedule }: { schedule: ScheduleDto }) {
  const tones = sparklineTones(schedule);
  if (tones.length === 0) return null;
  return (
    <span
      data-slot="duty-sparkline"
      aria-label={`Recent ${tones.length} ${tones.length === 1 ? "check" : "checks"}`}
      title={`Recent ${tones.length} ${tones.length === 1 ? "check" : "checks"} (indigo = woke, red = failed, faint = quiet)`}
      className="inline-flex shrink-0 items-center gap-[3px]"
    >
      {tones.map((tone, idx) => (
        <span key={idx} data-spark={tone} className={cn("w-[3.5px] rounded-full", SPARK_BAR_CLASS[tone])} />
      ))}
    </span>
  );
}

/**
 * One duty thread card: title (navigates to thread) with right-aligned next
 * countdown and actions, single-line brief, and a calm inline metadata row
 * (outcome, last run, rhythm sparkline, cadence). Pressing the card opens its
 * schedules and recent checks inline.
 */
function DutyCard({ thread, mark, now, compact, menuActions, open, selected, onToggle, onRef }: CardProps) {
  const s = rowSchedule(thread.duty);
  const paused = allPaused(thread);
  const [menuOpen, setMenuOpen] = useState(false);
  const nextAt = nextText(thread, now);
  const soonest = soonestActiveSchedule(thread.duty);
  const nextDueMs = soonest?.nextDueAt ? Date.parse(soonest.nextDueAt) : NaN;
  const hasCountdown = !paused && !thread.duty.schedulesOff && Number.isFinite(nextDueMs);
  const cadence = scheduleText(thread.duty);
  const rawCronTip = thread.duty.schedules.map((sc) => sc.cron).join(", ");
  const outcome = scheduleOutcomeText(s);
  const spark = sparklineTones(s);
  const hasLeftMeta = Boolean(outcome || s.lastRunAt || spark.length > 0);
  const inSidebar = thread.duty.sidebarAddedAt !== null;

  const countdown = hasCountdown ? (
    <span
      data-slot="duty-countdown"
      title={nextAt ? `Next check ${nextAt}` : undefined}
      className={cn(
        "inline-flex shrink-0 items-center font-mono text-[11px] font-medium tabular-nums",
        COUNTDOWN_STYLE[countdownUrgency(nextDueMs, now)]
      )}
    >
      {formatCountdown(nextDueMs, now)}
    </span>
  ) : null;

  const fold = (
    <button
      type="button"
      aria-label="Checks"
      aria-expanded={open}
      title="Checks"
      onClick={own(onToggle)}
      className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:hidden"
    >
      <ChevronRight aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-90")} />
    </button>
  );

  return (
    <article
      ref={(el) => onRef(thread.id, el)}
      data-slot="duty-card"
      data-thread-id={thread.id}
      className={cn(
        "overflow-hidden rounded-xl border bg-panel transition-colors",
        selected ? "border-primary/60 ring-2 ring-primary/15" : open ? "border-border" : "border-border-soft hover:border-border"
      )}
    >
      <div
        data-slot="duty-row"
        data-thread-id={thread.id}
        onClick={onToggle}
        className={cn(
          "group/duty flex cursor-pointer flex-col gap-1.5 px-3.5 py-2.5 transition-colors hover:bg-sel/35",
          (menuOpen || open) && "bg-sel/25"
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex shrink-0"><ThreadStateMark dot={mark} compact /></span>
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <NavButton
              to={threadHref(thread.id)}
              data-slot="duty-title"
              title={thread.title}
              onClick={(event) => event.stopPropagation()}
              className={cn(
                "min-w-0 truncate rounded-xs text-[13.5px] font-medium leading-snug underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                paused ? "text-muted-foreground" : "text-foreground"
              )}
            >
              {thread.title}
            </NavButton>
            {inSidebar && (
              <span title="Pinned in sidebar" className="inline-flex shrink-0 text-faint/75">
                <Pin aria-hidden className="size-3" />
              </span>
            )}
          </div>
          <div className="relative flex shrink-0 items-center justify-end gap-1">
            <RowActions
              thread={thread}
              menuActions={menuActions}
              menuOpen={menuOpen}
              onMenuOpenChange={setMenuOpen}
              checksOpen={open}
              onChecks={onToggle}
              countdown={countdown}
            />
            {!menuActions && fold}
          </div>
        </div>

        {s.briefLine && (
          <p title={s.briefLine} className="ml-5 truncate text-xs leading-relaxed text-muted-foreground">
            {s.briefLine}
          </p>
        )}

        <div
          data-slot="duty-meta"
          className="ml-5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
        >
          {hasLeftMeta && (
            <div data-slot="duty-last" className="inline-flex min-w-0 items-center gap-2">
              <Outcome schedule={s} />
              {s.lastRunAt && <span className="tabular-nums text-faint">{formatDue(s.lastRunAt, now)}</span>}
              <RecentSparkline schedule={s} />
            </div>
          )}
          <span
            data-slot="duty-schedule"
            title={rawCronTip}
            className={cn(
              "min-w-0 truncate text-muted-foreground",
              hasLeftMeta && "before:mr-2 before:text-faint/50 before:content-['·']"
            )}
          >
            {cadence}
          </span>
        </div>
      </div>

      {open && (
        <div className={cn("border-t border-border-soft bg-sel/20 px-3.5 py-2.5", compact ? "px-3" : "pl-9")}>
          <DutyRuns thread={thread} now={now} />
        </div>
      )}
    </article>
  );
}

const WAKE_BADGE_CLASS: Record<WakeBadgeTone, string> = {
  failed: "bg-[color-mix(in_oklab,var(--destructive)_var(--pill-mix),transparent)] text-destructive shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--destructive)_var(--pill-border-mix),transparent)]",
  reported: "bg-[color-mix(in_oklab,var(--live)_var(--pill-mix),transparent)] text-live shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--live)_var(--pill-border-mix),transparent)]",
  woke: "bg-[color-mix(in_oklab,var(--status-review)_var(--pill-mix),transparent)] text-primary-soft shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--status-review)_var(--pill-border-mix),transparent)]",
  no_report: "bg-sel text-muted-foreground",
  noted: "bg-sel text-foreground/80"
};

interface TimelineRailProps {
  activeTab: RailTab;
  showTabSwitcher: boolean;
  onSelectTab: (tab: RailTab) => void;
  off: boolean;
  now: number;
  density: readonly HourlyDensityBucket[];
  selectedHour: number | null;
  onSelectHour: (hour: number) => void;
  allEvents: readonly UpcomingScheduleEvent[];
  shownEvents: readonly UpcomingScheduleEvent[];
  frequentCount: number;
  hideFrequent: boolean;
  onToggleHideFrequent: () => void;
  selectedId: string | null;
  onSelectDuty: (threadId: string) => void;
  wakesLoaded: boolean;
  wakesNow: number;
  wakesComplete24h: boolean;
  wakesCoveredSince: string | null;
  totalLoadedWakes: number;
  shownWakes: readonly DutyWakeEventDto[];
  failedWakeCount: number;
  failedOnly: boolean;
  onToggleFailedOnly: () => void;
  wakeDensity: readonly WakeHourlyDensityBucket[];
  selectedWakeHour: number | null;
  onSelectWakeHour: (hour: number) => void;
  onClearWakeFilters: () => void;
  hasQuery: boolean;
  expandedWakeId: number | null;
  onToggleWake: (event: DutyWakeEventDto) => void;
}

/** Right sticky rail with segmented `Upcoming` / `Wakes` views:
 *  - `Upcoming`: 24h distinct-schedule activity distribution + chronological
 *    next runs with optional `Hide <=15m` toggle.
 *  - `Wakes`: last 24h wake density + newest-first history of woken and failed
 *    checks with report-outcome badges and expandable trigger details. */
function DutyTimelineRail({
  activeTab,
  showTabSwitcher,
  onSelectTab,
  off,
  now,
  density,
  selectedHour,
  onSelectHour,
  allEvents,
  shownEvents,
  frequentCount,
  hideFrequent,
  onToggleHideFrequent,
  selectedId,
  onSelectDuty,
  wakesLoaded,
  wakesNow,
  wakesComplete24h,
  wakesCoveredSince,
  totalLoadedWakes,
  shownWakes,
  failedWakeCount,
  failedOnly,
  onToggleFailedOnly,
  wakeDensity,
  selectedWakeHour,
  onSelectWakeHour,
  onClearWakeFilters,
  hasQuery,
  expandedWakeId,
  onToggleWake
}: TimelineRailProps) {
  const currentHour = new Date(now).getHours();
  const maxBucket = Math.max(1, ...density.map((b) => b.count));
  const maxWakeBucket = Math.max(1, ...wakeDensity.map((b) => b.count));
  const groups = useMemo(() => groupTimelineByDay(shownEvents, now), [shownEvents, now]);
  const wakeGroups = useMemo(() => groupWakesByDay(shownWakes, wakesNow), [shownWakes, wakesNow]);
  const wakeAxisTicks = useMemo(() => {
    const last = Math.max(0, wakeDensity.length - 1);
    return [0, Math.round(last * 0.25), Math.round(last * 0.5), Math.round(last * 0.75)].map((idx) =>
      String(wakeDensity[idx]?.hour ?? 0).padStart(2, "0")
    );
  }, [wakeDensity]);
  const selectedBucket = selectedHour !== null ? density[selectedHour] : null;
  const selectedWakeBucket =
    selectedWakeHour !== null ? (wakeDensity.find((b) => b.startMs === selectedWakeHour) ?? null) : null;
  const coveredSinceMs = wakesCoveredSince ? Date.parse(wakesCoveredSince) : NaN;
  const coveredSinceLabel = Number.isFinite(coveredSinceMs) ? formatTimelineClock(coveredSinceMs) : null;

  return (
    <aside
      data-slot="duty-timeline"
      data-tab={activeTab}
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-border-soft bg-panel",
        showTabSwitcher && "sticky top-2 max-h-[max(280px,calc(100dvh-128px))]"
      )}
    >
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-3.5 py-3">
        <div className="flex items-center justify-between gap-2 pointer-coarse:gap-3">
          {showTabSwitcher ? (
            <div
              role="tablist"
              aria-label="Timeline view"
              className="inline-flex items-center gap-0.5 rounded-lg border border-border-soft bg-panel p-0.5 pointer-coarse:gap-1.5"
            >
              <button
                type="button"
                role="tab"
                data-slot="duty-rail-tab"
                data-tab="upcoming"
                aria-selected={activeTab === "upcoming"}
                onClick={() => onSelectTab("upcoming")}
                className={cn(
                  "hit relative inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors pointer-coarse:h-8 pointer-coarse:px-2.5",
                  activeTab === "upcoming" ? "bg-sel text-foreground" : "text-chrome hover:bg-sel/60 hover:text-foreground"
                )}
              >
                Upcoming
                {!off && <span className="font-mono text-[10.5px] tabular-nums text-faint">{shownEvents.length}</span>}
              </button>
              <button
                type="button"
                role="tab"
                data-slot="duty-rail-tab"
                data-tab="wakes"
                aria-selected={activeTab === "wakes"}
                onClick={() => onSelectTab("wakes")}
                className={cn(
                  "hit relative inline-flex h-6 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium transition-colors pointer-coarse:h-8 pointer-coarse:px-2.5",
                  activeTab === "wakes" ? "bg-sel text-foreground" : "text-chrome hover:bg-sel/60 hover:text-foreground"
                )}
              >
                Wakes
                {wakesLoaded && <span className="font-mono text-[10.5px] tabular-nums text-faint">{shownWakes.length}</span>}
              </button>
            </div>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
              {activeTab === "upcoming"
                ? <CalendarClock aria-hidden className="size-3.5 text-faint" />
                : <History aria-hidden className="size-3.5 text-faint" />}
              {activeTab === "upcoming" ? "Upcoming" : "Wakes"}
            </span>
          )}

          {activeTab === "upcoming" ? (
            !off && frequentCount > 0 ? (
              <button
                type="button"
                data-slot="duty-hide-frequent"
                aria-pressed={hideFrequent}
                onClick={onToggleHideFrequent}
                className={cn(
                  "hit relative inline-flex h-6 shrink-0 items-center rounded-md border px-2 text-[11px] font-medium tabular-nums transition-colors pointer-coarse:h-8 pointer-coarse:px-2.5",
                  hideFrequent
                    ? "border-[color-mix(in_oklab,var(--status-review)_30%,transparent)] bg-[color-mix(in_oklab,var(--status-review)_12%,transparent)] text-primary-soft"
                    : "border-border-soft bg-panel text-chrome hover:border-border hover:text-foreground"
                )}
              >
                {hideFrequent ? `≤15m hidden (${frequentCount})` : `Hide ≤15m (${frequentCount})`}
              </button>
            ) : (
              <span className="font-mono text-[11px] tabular-nums text-faint">
                {off ? "Off" : `${shownEvents.length} scheduled`}
              </span>
            )
          ) : (
            failedWakeCount > 0 || failedOnly ? (
              <button
                type="button"
                data-slot="duty-wakes-failed-only"
                aria-pressed={failedOnly}
                onClick={onToggleFailedOnly}
                className={cn(
                  "hit relative inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-2 text-[11px] font-medium tabular-nums transition-colors pointer-coarse:h-8 pointer-coarse:px-2.5",
                  failedOnly
                    ? "border-[color-mix(in_oklab,var(--destructive)_35%,transparent)] bg-[color-mix(in_oklab,var(--destructive)_12%,transparent)] text-destructive"
                    : "border-border-soft bg-panel text-chrome hover:border-border hover:text-foreground"
                )}
              >
                <span>Failed</span>
                <span className={failedOnly ? "text-destructive" : "text-destructive/90"}>({failedWakeCount})</span>
              </button>
            ) : (
              <span className="font-mono text-[11px] tabular-nums text-faint">
                {wakesLoaded ? `${shownWakes.length} ${shownWakes.length === 1 ? "wake" : "wakes"}` : "Loading…"}
              </span>
            )
          )}
        </div>

        {activeTab === "upcoming" && !off && (
          <div data-slot="duty-density" className="flex flex-col gap-1">
            <div className="flex items-center justify-between text-[10.5px] text-faint">
              <span>24h activity</span>
              <span className="font-mono tabular-nums">
                {selectedBucket
                  ? `${String(selectedBucket.hour).padStart(2, "0")}:00 · ${selectedBucket.count} ${selectedBucket.count === 1 ? "schedule" : "schedules"}`
                  : `Now ${String(currentHour).padStart(2, "0")}:00`}
              </span>
            </div>
            <div className="grid h-7 grid-cols-[repeat(24,minmax(0,1fr))] items-end gap-[2px]">
              {density.map((bucket) => {
                const pct = bucket.count === 0 ? 14 : Math.round(24 + (bucket.count / maxBucket) * 76);
                const hourStr = `${String(bucket.hour).padStart(2, "0")}:00`;
                const tip = bucket.count > 0
                  ? `${hourStr} — ${bucket.count} ${bucket.count === 1 ? "schedule" : "schedules"}\n${bucket.titles.slice(0, 5).join(", ")}${bucket.titles.length > 5 ? "…" : ""}`
                  : `${hourStr} — No checks scheduled`;
                const isSelected = selectedHour === bucket.hour;
                const isNow = bucket.hour === currentHour;
                return (
                  <button
                    key={bucket.hour}
                    type="button"
                    data-slot="duty-density-bar"
                    data-hour={bucket.hour}
                    aria-label={`Hour ${hourStr}, ${bucket.count} ${bucket.count === 1 ? "schedule" : "schedules"}`}
                    aria-pressed={isSelected}
                    title={tip}
                    onClick={() => onSelectHour(bucket.hour)}
                    className="group/bar flex h-full items-end rounded-xs p-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  >
                    <span
                      style={{ height: `${pct}%` }}
                      className={cn(
                        "w-full min-h-[3px] rounded-t-[2px] rounded-b-[1px] transition-opacity",
                        isSelected
                          ? "bg-primary opacity-100 ring-1 ring-primary-soft"
                          : isNow
                            ? "bg-live opacity-100"
                            : bucket.count > 0
                              ? "bg-primary/65 group-hover/bar:bg-primary group-hover/bar:opacity-100"
                              : "bg-border group-hover/bar:bg-primary/50"
                      )}
                    />
                  </button>
                );
              })}
            </div>
            <div data-slot="duty-density-axis" className="flex justify-between font-mono text-[9.5px] tabular-nums text-faint">
              <span>00</span>
              <span>06</span>
              <span>12</span>
              <span>18</span>
              <span>23</span>
            </div>
          </div>
        )}

        {activeTab === "wakes" && (
          <div data-slot="duty-wake-density" data-complete-24h={wakesComplete24h ? "true" : "false"} className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2 text-[10.5px] text-faint">
              <span data-slot="duty-wake-density-title" className="truncate">
                {wakesComplete24h
                  ? "Last 24h wakes"
                  : coveredSinceLabel
                    ? `Latest ${totalLoadedWakes} wakes (since ${coveredSinceLabel})`
                    : `Latest ${totalLoadedWakes} wakes`}
              </span>
              {selectedWakeBucket ? (
                <button
                  type="button"
                  data-slot="duty-wake-hour-clear"
                  onClick={() => onSelectWakeHour(selectedWakeBucket.startMs)}
                  className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-px font-mono tabular-nums text-primary-soft transition-colors hover:bg-sel"
                >
                  <span>
                    {selectedWakeBucket.label} · {selectedWakeBucket.count}{" "}
                    {selectedWakeBucket.count === 1 ? "wake" : "wakes"}
                  </span>
                  <X aria-hidden className="size-3" />
                </button>
              ) : (
                <span data-slot="duty-wake-density-now" className="shrink-0 font-mono tabular-nums">
                  Now {wakeDensity[wakeDensity.length - 1]?.label ?? `${String(currentHour).padStart(2, "0")}:00`}
                </span>
              )}
            </div>
            <div
              className="grid h-7 items-end gap-[2px]"
              style={{ gridTemplateColumns: `repeat(${wakeDensity.length}, minmax(0, 1fr))` }}
            >
              {wakeDensity.map((bucket) => {
                const isUncovered = bucket.coverage === "uncovered";
                const isPartial = bucket.coverage === "partial";
                const pct = bucket.count === 0 ? 14 : Math.round(24 + (bucket.count / maxWakeBucket) * 76);
                const slotLabel = bucket.label;
                const failNote = bucket.failedCount > 0 ? ` (${bucket.failedCount} failed)` : "";
                const partialNote = isPartial ? " (partial — earlier wakes not loaded)" : "";
                const tip = isUncovered
                  ? `${slotLabel} — Outside latest ${totalLoadedWakes} wakes (not loaded)`
                  : bucket.count > 0
                    ? `${slotLabel} — ${bucket.count} ${bucket.count === 1 ? "wake" : "wakes"}${failNote}${partialNote}\n${bucket.titles.slice(0, 5).join(", ")}${bucket.titles.length > 5 ? "…" : ""}`
                    : isPartial && coveredSinceLabel
                      ? `${slotLabel} — No wakes since ${coveredSinceLabel} (earlier not loaded)`
                      : `${slotLabel} — No wakes in last 24h`;
                const isSelected = selectedWakeBucket?.startMs === bucket.startMs;
                const allFailed = bucket.count > 0 && bucket.failedCount === bucket.count;
                const mixedFailed = bucket.failedCount > 0 && bucket.failedCount < bucket.count;
                return (
                  <button
                    key={bucket.startMs}
                    type="button"
                    data-slot="duty-wake-density-bar"
                    data-hour={bucket.hour}
                    data-coverage={bucket.coverage}
                    data-has-failed={bucket.failedCount > 0 ? "true" : undefined}
                    disabled={isUncovered && !isSelected}
                    aria-label={
                      isUncovered
                        ? `Wake hour ${slotLabel}, outside latest ${totalLoadedWakes} wakes`
                        : `Wake hour ${slotLabel}, ${bucket.count} ${bucket.count === 1 ? "wake" : "wakes"}${failNote}${partialNote}`
                    }
                    aria-pressed={isSelected}
                    title={tip}
                    onClick={() => onSelectWakeHour(bucket.startMs)}
                    className={cn(
                      "group/bar flex h-full items-end rounded-xs p-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      isUncovered && !isSelected && "cursor-not-allowed"
                    )}
                  >
                    <span
                      style={{ height: `${pct}%` }}
                      className={cn(
                        "flex w-full min-h-[3px] flex-col justify-start overflow-hidden rounded-t-[2px] rounded-b-[1px] transition-opacity",
                        isUncovered
                          ? "bg-border/45 opacity-40"
                          : allFailed
                            ? isSelected
                              ? "bg-destructive opacity-100 ring-1 ring-destructive"
                              : "bg-destructive/80 group-hover/bar:bg-destructive"
                            : isSelected
                              ? "bg-primary opacity-100 ring-1 ring-primary-soft"
                              : bucket.count > 0
                                ? "bg-primary/65 group-hover/bar:bg-primary group-hover/bar:opacity-100"
                                : "bg-border group-hover/bar:bg-primary/50"
                      )}
                    >
                      {mixedFailed && <span aria-hidden className="h-[3px] w-full shrink-0 bg-destructive" />}
                    </span>
                  </button>
                );
              })}
            </div>
            <div data-slot="duty-wake-density-axis" className="flex justify-between font-mono text-[9.5px] tabular-nums text-faint">
              {wakeAxisTicks.map((tick, i) => (
                <span key={i}>{tick}</span>
              ))}
              <span>Now</span>
            </div>
          </div>
        )}
      </div>

      {activeTab === "upcoming" ? (
        <div
          data-slot="duty-timeline-list"
          className={cn(
            "flex flex-col gap-0.5 px-2.5 py-2",
            showTabSwitcher && "min-h-0 flex-1 overflow-y-auto"
          )}
        >
          {off ? (
            <p className="px-2 py-6 text-center text-xs text-faint">Schedules are off.</p>
          ) : shownEvents.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-faint">
              <p>{hideFrequent && allEvents.length > 0 ? "Only ≤15m schedules match." : "No upcoming checks."}</p>
              {hideFrequent && allEvents.length > 0 && (
                <Button variant="outline" size="xs" onClick={onToggleHideFrequent}>
                  Show ≤15m ({frequentCount})
                </Button>
              )}
            </div>
          ) : (
            groups.map((group) => (
              <section key={group.dayKey} className="flex flex-col">
                <div className="label-micro flex items-center justify-between px-1.5 pt-2 pb-1 text-faint first:pt-0.5">
                  <span>{group.label}</span>
                  <span className="font-mono tabular-nums">{group.items.length}</span>
                </div>
                {group.items.map((ev, idx) => {
                  const urgency = countdownUrgency(ev.dueMs, now);
                  const isImminent = urgency === "imminent";
                  const isLast = idx === group.items.length - 1;
                  const isFailing = scheduleFailing(ev.schedule);
                  const dotColor = ev.schedule.running || isImminent
                    ? "bg-live"
                    : isFailing
                      ? "bg-destructive"
                      : "bg-status-review/80";
                  const subLabel = ev.thread.duty.schedules.length > 1 ? ev.schedule.name : cronInZone(ev.schedule);
                  return (
                    <button
                      key={`${ev.thread.id}:${ev.schedule.id}`}
                      type="button"
                      data-slot="duty-timeline-item"
                      data-thread-id={ev.thread.id}
                      data-schedule-id={ev.schedule.id}
                      onClick={() => onSelectDuty(ev.thread.id)}
                      className={cn(
                        "grid w-full grid-cols-[42px_16px_minmax(0,1fr)] items-start gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                        selectedId === ev.thread.id && "bg-[color-mix(in_oklab,var(--status-review)_10%,transparent)]"
                      )}
                    >
                      <span className={cn("font-mono text-xs font-semibold leading-[18px] tabular-nums", isImminent ? "text-live" : "text-foreground")}>
                        {formatTimelineClock(ev.dueMs)}
                      </span>
                      <span className="relative flex self-stretch justify-center pt-[6px]">
                        <span className={cn("z-10 size-1.5 rounded-full", dotColor)} />
                        {!isLast && <span aria-hidden className="pointer-events-none absolute top-[15px] -bottom-[10px] left-1/2 w-px -translate-x-1/2 bg-border-soft" />}
                      </span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span title={ev.thread.title} className="min-w-0 truncate text-xs font-medium text-foreground">{ev.thread.title}</span>
                        <span className="flex min-w-0 items-center gap-1.5 text-[10.5px] text-faint">
                          <span className="shrink-0 font-mono tabular-nums">{formatCountdown(ev.dueMs, now)}</span>
                          <span aria-hidden>·</span>
                          <span className="min-w-0 truncate">{subLabel}</span>
                        </span>
                      </span>
                    </button>
                  );
                })}
              </section>
            ))
          )}
        </div>
      ) : (
        <div
          data-slot="duty-timeline-list"
          className={cn(
            "flex flex-col gap-0.5 px-2.5 py-2",
            showTabSwitcher && "min-h-0 flex-1 overflow-y-auto"
          )}
        >
          {!wakesLoaded && shownWakes.length === 0 ? (
            <p className="px-2 py-6 text-center text-xs text-faint">Loading wake history…</p>
          ) : shownWakes.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-2 py-6 text-center text-xs text-faint">
              <p>
                {selectedWakeBucket !== null
                  ? "No wakes in this hour."
                  : failedOnly
                    ? "No failed checks match."
                    : hasQuery
                      ? "No matching wakes."
                      : "No woken or failed checks yet."}
              </p>
              {(selectedWakeBucket !== null || failedOnly) && (
                <Button variant="outline" size="xs" onClick={onClearWakeFilters}>
                  Clear wake filters
                </Button>
              )}
            </div>
          ) : (
            wakeGroups.map((group) => (
              <section key={group.dayKey} className="flex flex-col">
                <div className="label-micro flex items-center justify-between px-1.5 pt-2 pb-1 text-faint first:pt-0.5">
                  <span>{group.label}</span>
                  <span className="font-mono tabular-nums">{group.items.length}</span>
                </div>
                {group.items.map((ev, idx) => {
                  const isLast = idx === group.items.length - 1;
                  const isFailed = ev.outcome === "failed";
                  const isManual = ev.outcome === "manual_woke";
                  const isExpanded = expandedWakeId === ev.id;
                  const badge = wakeBadge(ev);
                  const summary = wakeSummaryLine(ev.line);
                  const evMs = Date.parse(ev.startedAt);
                  return (
                    <div key={ev.id} data-slot="duty-wake-row" data-wake-id={ev.id} data-thread-id={ev.threadId} className="flex flex-col">
                      <button
                        type="button"
                        data-slot="duty-wake-item"
                        data-wake-id={ev.id}
                        data-thread-id={ev.threadId}
                        aria-expanded={isExpanded}
                        onClick={() => onToggleWake(ev)}
                        className={cn(
                          "grid w-full grid-cols-[42px_16px_minmax(0,1fr)] items-start gap-2 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                          (isExpanded || selectedId === ev.threadId) && "bg-[color-mix(in_oklab,var(--status-review)_10%,transparent)]"
                        )}
                      >
                        <span className={cn("font-mono text-xs font-semibold leading-[18px] tabular-nums", isFailed ? "text-destructive" : "text-foreground")}>
                          {formatTimelineClock(evMs)}
                        </span>
                        <span className="relative flex self-stretch justify-center pt-[6px]">
                          <span className={cn("z-10 size-1.5 rounded-full", isFailed ? "bg-destructive" : "bg-status-review/90")} />
                          {!isLast && !isExpanded && <span aria-hidden className="pointer-events-none absolute top-[15px] -bottom-[10px] left-1/2 w-px -translate-x-1/2 bg-border-soft" />}
                        </span>
                        <span className="flex min-w-0 flex-col gap-0.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span title={ev.threadTitle} className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">{ev.threadTitle}</span>
                            <span
                              data-slot="duty-wake-badge"
                              data-tone={badge.tone}
                              className={cn(
                                "inline-flex shrink-0 items-center rounded-[4px] px-1.5 py-px text-[10px] font-medium leading-[15px] whitespace-nowrap",
                                WAKE_BADGE_CLASS[badge.tone]
                              )}
                            >
                              {badge.label}
                            </span>
                          </span>
                          <span className="flex min-w-0 items-center gap-1 text-[10.5px] text-faint">
                            {isManual && <span className="shrink-0 font-medium text-muted-foreground">Manual ·</span>}
                            <span className="min-w-0 truncate">{summary || ev.scheduleName}</span>
                          </span>
                        </span>
                      </button>

                      {isExpanded && (
                        <div
                          data-slot="duty-wake-detail"
                          className="mt-0.5 mb-1.5 ml-[58px] flex flex-col gap-2 rounded-lg border border-border-soft bg-[color-mix(in_oklab,var(--background)_55%,var(--panel))] px-2.5 py-2 text-[11px]"
                        >
                          {ev.line.trim() ? (
                            <pre className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-foreground/90">
                              {ev.line.trim()}
                            </pre>
                          ) : (
                            <p className="text-[11px] text-faint">No trigger output recorded.</p>
                          )}
                          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft pt-1.5 text-[10.5px] text-faint">
                            <span className="min-w-0 truncate tabular-nums">
                              {ev.scheduleName}
                              {" · "}
                              {formatDuration(ev.durationMs)}
                              {" · "}
                              {formatRelativeTime(ev.startedAt, now)}
                              {isManual ? " · Manual" : ""}
                              {ev.missed > 0 ? ` · +${ev.missed} missed` : ""}
                            </span>
                            <NavButton
                              to={threadHref(ev.threadId)}
                              data-slot="duty-wake-open-thread"
                              onClick={(event) => event.stopPropagation()}
                              className="inline-flex shrink-0 items-center gap-0.5 font-medium text-primary-soft underline-offset-2 hover:underline"
                            >
                              Open thread
                              <ArrowUpRight aria-hidden className="size-3" />
                            </NavButton>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </section>
            ))
          )}
        </div>
      )}
    </aside>
  );
}

type OutcomeTone = "live" | "failed" | "woke" | "paused" | "quiet";

function outcomeTone(schedule: ScheduleDto): OutcomeTone {
  if (schedule.running) return "live";
  if (schedule.status === "paused") return "paused";
  if (scheduleFailing(schedule)) return "failed";
  if (schedule.lastOutcome === "woke" || schedule.lastOutcome === "manual_woke") return "woke";
  return "quiet";
}

const OUTCOME_TONE_CLASS: Record<OutcomeTone, string> = {
  failed: "inline-flex items-center rounded-[5px] bg-[color-mix(in_oklab,var(--destructive)_var(--pill-mix),transparent)] px-1.5 py-px text-2xs font-medium leading-[17px] whitespace-nowrap text-destructive shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--destructive)_var(--pill-border-mix),transparent)]",
  live: "whitespace-nowrap font-medium text-live",
  woke: "whitespace-nowrap font-medium text-primary-soft",
  paused: "whitespace-nowrap text-muted-foreground",
  quiet: "whitespace-nowrap text-faint"
};

/** The last check's outcome: red semantic pill for failures; calm colored or
 *  faint inline text for running, woke, paused, and quiet states. */
function Outcome({ schedule }: { schedule: ScheduleDto }) {
  const text = scheduleOutcomeText(schedule);
  if (!text) return null;
  const tone = outcomeTone(schedule);
  return (
    <span
      data-slot="duty-outcome"
      data-tone={tone}
      className={OUTCOME_TONE_CLASS[tone]}
    >
      {text}
    </span>
  );
}

/** Run now, Pause or Resume for one schedule, in its open card. */
function ScheduleButtons({ schedule, off }: { schedule: ScheduleDto; off: boolean }) {
  const act = (action: ScheduleAction) => own(() => { void scheduleAction(action, schedule.id); });
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        aria-label="Run now"
        title="Run now"
        disabled={off || schedule.status !== "active" || schedule.running}
        onClick={act("run")}
        className="text-faint group-hover/schedule:text-muted-foreground hover:text-foreground"
      >
        <Play aria-hidden="true" />
      </Button>
      {schedule.status === "paused" ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Resume"
          title="Resume"
          disabled={off}
          onClick={act("resume")}
          className="text-faint group-hover/schedule:text-muted-foreground hover:text-foreground"
        >
          <CirclePlay aria-hidden="true" />
        </Button>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Pause"
          title="Pause"
          disabled={off}
          onClick={act("pause")}
          className="text-faint group-hover/schedule:text-muted-foreground hover:text-foreground"
        >
          <Pause aria-hidden="true" />
        </Button>
      )}
    </>
  );
}

/** A card's icon button: its name said on hover and to a screen reader. */
function IconAction({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={own(onClick)}
      className="inline-flex size-[26px] shrink-0 items-center justify-center rounded-md text-chrome transition-colors hover:bg-sel hover:text-foreground disabled:pointer-events-none disabled:opacity-35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      {children}
    </button>
  );
}

/** Compact permanent ⋯ on every card; on fine-pointer desktop, single-schedule
 *  cards reveal inline Run now / Pause actions beside ⋯ on hover or keyboard
 *  focus. On phones, narrow panes, and wide touch screens, Checks, Run now and
 *  Pause live inside ⋯. */
function RowActions({ thread, menuActions, menuOpen, onMenuOpenChange, checksOpen, onChecks, countdown }: {
  thread: DutyThread; menuActions: boolean; menuOpen: boolean; onMenuOpenChange: (open: boolean) => void; checksOpen: boolean; onChecks: () => void; countdown?: ReactNode;
}) {
  const one = thread.duty.schedules.length === 1 ? thread.duty.schedules[0]! : null;
  const off = thread.duty.schedulesOff;
  const inSidebar = thread.duty.sidebarAddedAt !== null;
  const navigate = useNavigate();
  const run = (action: ScheduleAction) => { if (one) void scheduleAction(action, one.id); };
  const canRun = one !== null && !off && one.status === "active" && !one.running;
  return (
    <>
      {!menuActions && one && (
        <span
          data-slot="duty-quick-actions"
          onClick={(event) => event.stopPropagation()}
          className="pointer-events-none mr-0.5 inline-flex items-center gap-0.5 opacity-0 transition-opacity group-hover/duty:pointer-events-auto group-hover/duty:opacity-100 group-focus-within/duty:pointer-events-auto group-focus-within/duty:opacity-100 pointer-coarse:hidden"
        >
          <IconAction label="Run now" disabled={!canRun} onClick={() => run("run")}><Play aria-hidden className="size-3.5" /></IconAction>
          {one.status === "paused"
            ? <IconAction label="Resume" disabled={off} onClick={() => run("resume")}><CirclePlay aria-hidden className="size-3.5" /></IconAction>
            : <IconAction label="Pause" disabled={off} onClick={() => run("pause")}><Pause aria-hidden className="size-3.5" /></IconAction>}
        </span>
      )}
      {countdown}
      <DropdownMenu open={menuOpen} onOpenChange={onMenuOpenChange}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="More actions"
            title="More actions"
            onClick={(event) => event.stopPropagation()}
            className="hit relative inline-flex size-[26px] shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:size-8"
          >
            <MoreHorizontal aria-hidden className="size-4" />
          </button>
        </DropdownMenuTrigger>
        <MentionDropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
          {/* With no ▸ here, its checks open from the menu, the keyboard's way too. */}
          {menuActions && (
            <DropdownMenuItem data-slot="duty-checks-item" data-open={checksOpen} onSelect={onChecks}>
              <History aria-hidden />
              <span>Checks</span>
              {checksOpen && <Check aria-hidden className="ml-auto size-3.5" />}
            </DropdownMenuItem>
          )}
          {menuActions && one && (
            <>
              <DropdownMenuItem disabled={!canRun} onSelect={() => run("run")}>
                <Play aria-hidden />
                Run now
              </DropdownMenuItem>
              {one.status === "paused"
                ? (
                    <DropdownMenuItem disabled={off} onSelect={() => run("resume")}>
                      <Play aria-hidden />
                      Resume
                    </DropdownMenuItem>
                  )
                : (
                    <DropdownMenuItem disabled={off} onSelect={() => run("pause")}>
                      <Pause aria-hidden />
                      Pause
                    </DropdownMenuItem>
                  )}
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem onSelect={() => { void setInSidebar(thread.id, !inSidebar); }}>
            {inSidebar ? <PinOff aria-hidden /> : <Pin aria-hidden />}
            {inSidebar ? "Remove from sidebar" : "Show in sidebar"}
          </DropdownMenuItem>
          <MentionMenuItem kind="thread" id={thread.id} />
          <DropdownMenuItem onSelect={() => navigate(threadHref(thread.id))}>
            <ArrowUpRight aria-hidden />
            Open
          </DropdownMenuItem>
        </MentionDropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** Each schedule of the thread, flat inline without nested boxes, with
 *  per-schedule buttons when it has several, and its last checks. */
function DutyRuns({ thread, now }: { thread: DutyThread; now: number }) {
  const runs = useScheduleRuns(thread.duty.schedules);
  const several = thread.duty.schedules.length > 1;
  return (
    <div data-slot="duty-runs" className="flex flex-col gap-2.5" onClick={(event) => event.stopPropagation()}>
      {several && (
        <p className="text-2xs text-faint">{DUTY_LEVEL_TEXT[thread.duty.level]}</p>
      )}
      {thread.duty.schedules.map((schedule, idx) => {
        const rows = (runs.get(schedule.id) ?? []).map((run) => ({ at: formatDue(run.startedAt, now), ...scheduleRunText(run) }));
        const readable = cronInZone(schedule);
        const showRawCron = schedule.cron && schedule.cronText !== `cron ${schedule.cron}`;
        return (
          <section
            key={schedule.id}
            className={cn(
              "group/schedule flex flex-col gap-1.5",
              idx > 0 && "border-t border-border-soft pt-2.5"
            )}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              <span className="font-medium text-foreground">{schedule.name}</span>
              <span className="text-muted-foreground">{readable}</span>
              {showRawCron && (
                <code className="rounded bg-sel px-1.5 py-px font-mono text-[10.5px] text-faint">{schedule.cron}</code>
              )}
              {several && <Outcome schedule={schedule} />}
              {several ? (
                <span className="ml-auto flex items-center gap-0.5 pointer-coarse:gap-4">
                  <ScheduleButtons schedule={schedule} off={thread.duty.schedulesOff} />
                </span>
              ) : (
                <span className="ml-auto text-2xs text-faint">{DUTY_LEVEL_TEXT[thread.duty.level]}</span>
              )}
            </div>
            {schedule.status === "paused" && schedule.pausedReason && <p className="text-xs text-muted-foreground">{pausedText(schedule.pausedReason)}</p>}
            {rows.length > 0 && <CauseRunList label="Checks" rows={rows} earlier={0} />}
          </section>
        );
      })}
    </div>
  );
}
