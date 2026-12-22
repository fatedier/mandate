import { memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  AlarmClock,
  Bell,
  Bookmark,
  BookOpen,
  Brain,
  CalendarClock,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  CircleDot,
  CircleQuestionMark,
  ExternalLink,
  FilePlus,
  FileText,
  FolderKanban,
  KeyRound,
  ListChecks,
  Loader2,
  MessageSquareText,
  Pencil,
  Plug,
  Presentation,
  Radar,
  Search,
  Settings,
  SquareTerminal,
  StickyNote,
  Terminal,
  Wrench,
  X,
  type LucideIcon
} from "lucide-react";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Fold } from "@/components/Fold";
import { LazyBoundary } from "@/components/LazyBoundary";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSecondClock } from "@/hooks/useSecondClock";
import { formatDateTimeTitle, formatDurationAttribute, formatElapsedClock } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ToolCallDetailsRendererContext } from "./tool-call-details-context";

/** Fires when a lazy subtree inside <Suspense> finishes resolving and commits,
 *  and again on unmount so callers can distinguish a synchronous cached mount
 *  from a delayed chunk arrival. */
function LazyRevealTrigger({ onMount, onUnmount }: { onMount: () => void; onUnmount?: () => void }) {
  const onMountRef = useRef(onMount);
  const onUnmountRef = useRef(onUnmount);
  useLayoutEffect(() => {
    onMountRef.current = onMount;
    onUnmountRef.current = onUnmount;
  });
  useLayoutEffect(() => {
    onMountRef.current();
    return () => { onUnmountRef.current?.(); };
  }, []);
  return null;
}

/** Watches for user scroll/pointer/keyboard navigation while a lazy detail
 *  chunk is loading so delayed content never yanks the reader back after they
 *  moved away. */
function watchForUserScrollCancel(
  targets: readonly (EventTarget | null | undefined)[],
  onCancel: () => void
): () => void {
  let active = true;
  const cancel = () => {
    if (!active) return;
    active = false;
    cleanup();
    onCancel();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === "PageUp" ||
      event.key === "PageDown" ||
      event.key === "Home" ||
      event.key === "End" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown" ||
      event.key === " "
    ) {
      cancel();
    }
  };
  const unique = Array.from(new Set(targets.filter((target): target is EventTarget => Boolean(target))));
  for (const target of unique) {
    target.addEventListener("wheel", cancel, { passive: true });
    target.addEventListener("pointerdown", cancel, { passive: true });
    target.addEventListener("touchstart", cancel, { passive: true });
  }
  window.addEventListener("keydown", onKeyDown, { passive: true });
  const cleanup = () => {
    active = false;
    for (const target of unique) {
      target.removeEventListener("wheel", cancel);
      target.removeEventListener("pointerdown", cancel);
      target.removeEventListener("touchstart", cancel);
    }
    window.removeEventListener("keydown", onKeyDown);
  };
  return cleanup;
}

function findTranscriptScroller(el: HTMLElement | null): HTMLElement | null {
  return el?.closest<HTMLElement>('[data-slot="transcript-column"]')?.parentElement ?? null;
}
import { imageSources, toolImageOf } from "./attachments";
import { ImageTiles } from "./ImageTiles";
import { LineCounts } from "./tool-details/blocks";
import { useNameLookup } from "./tool-details/names-context";
import { toolKind, type ToolKind } from "./tool-kind";
import { TaskChip } from "@/routes/task-board/TaskChip";
import { RevealExpandedContext } from "./useTranscriptViewport";
import {
  createToolRunScrollCache,
  ToolRunScrollCacheContext,
  type SavedRunScroll,
  type ToolRunScrollCache
} from "./tool-run-scroll-context";
import {
  bashExitNote,
  callNote,
  describeCall,
  lineChanges,
  describeRun,
  rowElapsedMs,
  rowStatus,
  runFailedKey,
  runOpenKey,
  slowDuration,
  type CallPhrase,
  type RunSummary,
  type RunTally,
  type ToolRunRow
} from "./tool-run-summary";

/** The calls an agent made between two things it said, as one line of
 *  furniture: "Edited 2 files, ran 3 commands ›". The calls are the record,
 *  not the conversation, so they stay a tap away — inline on a desktop, where
 *  the chat is a pane beside the work, and in a sheet on a phone, where
 *  expanding in place would push the conversation off a small screen.
 *
 *  Failures stay on the line in red: a call that failed is the one thing in
 *  the run a reader may need to act on. */

const KIND_ICON: Record<ToolKind, LucideIcon> = {
  terminal: Terminal,
  file: FileText,
  edit: Pencil,
  write: FilePlus,
  pane: SquareTerminal,
  memory: Brain,
  skill: BookOpen,
  plan: ListChecks,
  canvas: Presentation,
  worker: FolderKanban,
  alarm: AlarmClock,
  monitor: Radar,
  search: Search,
  history: MessageSquareText,
  link: ExternalLink,
  question: CircleQuestionMark,
  // As the On duty page, the notice cards and a subagent's line draw them.
  schedule: CalendarClock,
  notify: Bell,
  task: CircleDot,
  note: StickyNote,
  bookmark: Bookmark,
  // As the sidebar's Calendar row draws it.
  calendar: CalendarDays,
  secret: KeyRound,
  settings: Settings,
  mcp: Plug,
  tool: Wrench
};

/** A call's mark in a list of calls: the kind of
 *  work, faint, when it succeeded (the usual case, so it carries no colour);
 *  red when it failed; a spinner while it runs. With `node`, framed in a
 *  subtle 20px timeline badge. */
function CallMark({ row, className, node = false }: { row: ToolRunRow; className?: string; node?: boolean }) {
  const status = rowStatus(row);
  const kind = toolKind(row.call.toolName, row.call.args);
  const size = cn(node ? "size-3 shrink-0" : "size-3.5 shrink-0", className);
  const Kind = KIND_ICON[kind];
  const glyph =
    status === "running" ? (
      <Loader2 aria-label="Running" className={cn(size, "animate-spin text-live")} />
    ) : status === "error" ? (
      <CircleAlert aria-label="Failed" className={cn(size, "text-destructive")} />
    ) : status === "confirm" ? (
      <CircleQuestionMark aria-label="Confirmation required" className={cn(size, "text-muted-foreground")} />
    ) : status === "ok" ? (
      <Kind aria-label="Completed" className={cn(size, "text-faint")} />
    ) : (
      <CircleDashed aria-label="No result" className={cn(size, "text-faint")} />
    );
  return (
    <span
      data-slot="call-status"
      data-status={status}
      data-kind={kind}
      className={cn(
        "flex shrink-0 items-center justify-center",
        node && "size-5 rounded-md border transition-colors",
        node && (
          status === "error"
            ? "border-destructive/30 bg-destructive/10"
            : status === "running"
              ? "border-live/35 bg-live/10"
              : "border-border-soft bg-muted/35 group-hover/call:border-border"
        )
      )}
    >
      {glyph}
    </span>
  );
}

/** The thin line from a call's mark down to the next call's. It is drawn
 *  against the row's wrapper, not the button, so it runs on past the call's
 *  details when they are open. */
function CallConnector({ className }: { className: string }) {
  return <span data-slot="call-connector" aria-hidden className={cn("pointer-events-none absolute w-px bg-border-soft", className)} />;
}

/** The verb and what it acted on, a word-space apart whatever gap the row
 *  puts between its own parts. In a list of calls the verb leads in the
 *  foreground and the target falls back. */
function Phrase({ phrase, failed = false, inList = false }: { phrase: CallPhrase; failed?: boolean; inList?: boolean }) {
  return (
    <span data-slot="tool-phrase" className="flex min-w-0 items-baseline gap-1">
      {phrase.lead && (
        <span
          data-slot="tool-lead"
          className={cn(
            "whitespace-nowrap",
            // Beside a task chip, the verb stays shrinkable as a last resort
            // (behind the chip and detail) so failure/duration metadata never
            // overflows a narrow row; beside any other detail, it keeps its width.
            phrase.detail && !phrase.taskId ? "shrink-0" : "min-w-0 truncate",
            phrase.leadIsToolName && "font-mono text-2xs",
            // A failed call's verb turns red too, so it is found in a list by
            // more than the size of its icon.
            failed ? "font-medium text-destructive" : inList && "font-medium text-foreground"
          )}
        >
          {phrase.lead}
        </span>
      )}
      {phrase.detail && (
        <span
          data-slot="tool-detail"
          className={cn(
            "min-w-0 truncate",
            // Beside a task chip, cap the short status or label and shrink it
            // after the chip but ahead of the verb when metadata fills a narrow row.
            phrase.taskId && "max-w-20 shrink-[10] sm:max-w-28",
            phrase.detailIsCode && "font-mono text-2xs",
            inList ? "text-muted-foreground" : phrase.detailIsCode && "text-foreground"
          )}
        >
          {phrase.detail}
        </span>
      )}
      {/* In a listed call's button the chip is drawn only; the run's own line
          has a live one beside its button. */}
      {inList && phrase.taskId && <TaskChip id={phrase.taskId} inert className="shrink-[9999] self-center" />}
    </span>
  );
}

/** How many clauses of a tally a narrow pane (a phone, a pane under 34rem)
 *  has room for. Past them, the line counts the run's calls instead. */
const NARROW_CLAUSES = 2;

/** A finished run's clauses. The tally is the whole phrase, so it is what
 *  gives way: in a narrow pane by dropping whole clauses from the end, and
 *  then, if the first two still do not fit, by being cut. */
function TallyClauses({ tally }: { tally: RunTally }) {
  return (
    <span data-slot="tool-run-tally" className="min-w-0 truncate whitespace-nowrap">
      {tally.clauses.map((clause, index) => (
        <span key={index} data-slot="tool-run-clause" className={cn(index >= NARROW_CLAUSES && "@max-[34rem]:hidden")}>
          {index === 0 ? clause : `, ${clause}`}
        </span>
      ))}
    </span>
  );
}

/** Whether the line counts a run's calls: under way or live, how many it has
 *  made so far; finished, when its tally leaves calls out, at every width, or
 *  when a narrow pane leaves clauses out, there only. */
function runCount(summary: RunSummary, single: boolean, live: boolean): "always" | "narrow" | null {
  if (summary.running || live) return single ? null : "always";
  if (!summary.tally) return null;
  if (summary.tally.unnamed > 0) return "always";
  return summary.tally.clauses.length > NARROW_CLAUSES ? "narrow" : null;
}

/** How long a call under way has been running, counting up; nothing when its
 *  start is unknown (a result before it never came back). */
function RunningFor({ since, slot, className }: { since: string; slot: string; className: string }) {
  const now = useSecondClock();
  const start = Date.parse(since);
  if (!Number.isFinite(start)) return null;
  return (
    <span data-slot={slot} className={className}>
      {formatElapsedClock(now - start)}
    </span>
  );
}

/** What a call came back with, or its protected tail note ("· 2 results",
 *  "· ops"), kept from clipping under a long title while capped so a long
 *  label cannot starve the title either. */
function CallNote({ row, note: phraseNote }: { row: ToolRunRow; note?: string }) {
  const note = phraseNote ?? callNote(row);
  if (!note) return null;
  return <span data-slot="tool-call-note" className="max-w-24 shrink-0 truncate whitespace-nowrap tabular-nums text-faint sm:max-w-32">· {note}</span>;
}

/** How long one call took, only when that is both known and worth the width. */
function CallDuration({ row }: { row: ToolRunRow }) {
  if (row.isRunning) {
    return row.startedAt
      ? <RunningFor since={row.startedAt} slot="tool-duration" className="shrink-0 text-2xs tabular-nums text-faint" />
      : null;
  }
  const elapsed = slowDuration(rowElapsedMs(row));
  if (!elapsed) return null;
  const completedAt = row.result?.createdAt ? formatDateTimeTitle(row.result.createdAt) : "";
  return (
    <time
      data-slot="tool-duration"
      className="shrink-0 text-2xs tabular-nums text-faint"
      dateTime={formatDurationAttribute(elapsed.ms)}
      title={completedAt ? `Completed ${completedAt}` : undefined}
    >
      {elapsed.label}
    </time>
  );
}

/** A finished run's line says no time: its calls' time added up read as the
 *  turn's, which the Worked-for footer says. Each call keeps its own — on its
 *  row, and for a run of one call on the line, which is that call's row. */
function runMeta(summary: RunSummary): { failed: string } {
  return { failed: summary.failed > 0 ? `${summary.failed} failed` : "" };
}

/** The call to hold a run's open mark on: the first call with its answer so
 *  in-flight calls that later turn into background tasks and leave the run do
 *  not close the run under the reader. */
function markableCall(rows: readonly ToolRunRow[]): ToolRunRow {
  return rows.find((row) => row.result) ?? rows[0]!;
}

const MAX_SAVED_RUN_SCROLLS = 64;

function rememberRunScroll(cache: ToolRunScrollCache, key: string, value: SavedRunScroll): void {
  if (!cache.has(key) && cache.size >= MAX_SAVED_RUN_SCROLLS) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function captureVisibleCallAnchor(scroller: HTMLElement): { anchorCallId: string | null; anchorOffset: number } {
  const scrollerRect = scroller.getBoundingClientRect();
  if (scrollerRect.height <= 0) return { anchorCallId: null, anchorOffset: 0 };
  const items = scroller.querySelectorAll<HTMLElement>("[data-call-id]");
  for (const item of items) {
    const r = item.getBoundingClientRect();
    if (r.height > 0 && r.bottom > scrollerRect.top + 1) {
      return { anchorCallId: item.dataset.callId ?? null, anchorOffset: r.top - scrollerRect.top };
    }
  }
  return { anchorCallId: null, anchorOffset: 0 };
}

function findCallItemById(scroller: HTMLElement, callId: string): HTMLElement | null {
  for (const item of scroller.querySelectorAll<HTMLElement>("[data-call-id]")) {
    if (item.dataset.callId === callId) return item;
  }
  return null;
}

/** Bounded internal scroll container for an expanded multi-call run on desktop:
 *  shows every call with smooth top/bottom scroll-fade edges, lands at the
 *  bottom (latest calls) when opened or switched to all calls, follows newly
 *  arriving live calls while pinned near the bottom (including after returning
 *  from a hidden pane), restores call-relative reading position across
 *  history-pagination remounts, and keeps its max height fixed so toggling
 *  individual call details never jumps the outer transcript. */
function ToolRunScrollList({
  rows,
  anchorKey,
  modeKey,
  scrollCache,
  live,
  open,
  onToggle
}: {
  rows: readonly ToolRunRow[];
  anchorKey: string;
  modeKey: string;
  scrollCache: ToolRunScrollCache;
  live: boolean;
  open: ReadonlySet<string>;
  onToggle: (toolCallId: string, open: boolean) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const pendingScrollToBottomRef = useRef(false);
  const pendingRestoreRef = useRef<SavedRunScroll | null>(null);
  const initialScrollRafRef = useRef(0);
  const prevRowCountRef = useRef(rows.length);
  const [fadeTop, setFadeTop] = useState(false);
  const [fadeBottom, setFadeBottom] = useState(false);
  const stateKey = `${anchorKey}:${modeKey}`;

  const syncFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const top = el.scrollTop > 4;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 4;
    setFadeTop((prev) => (prev === top ? prev : top));
    setFadeBottom((prev) => (prev === bottom ? prev : bottom));
  }, []);

  const restoreSavedPosition = useCallback((saved: SavedRunScroll) => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.clientHeight === 0) {
      // Hidden (e.g. side pane maximized with display:none): defer until
      // ResizeObserver sees a measurable box; still write scrollTop for
      // non-layout test environments.
      pendingRestoreRef.current = saved;
      el.scrollTop = saved.scrollTop;
      pinnedToBottomRef.current = false;
      pendingScrollToBottomRef.current = false;
      return;
    }
    pendingRestoreRef.current = null;
    const scrollerRect = el.getBoundingClientRect();
    const anchorEl = saved.anchorCallId && scrollerRect.height > 0
      ? findCallItemById(el, saved.anchorCallId)
      : null;
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      if (r.height > 0) {
        el.scrollTop = Math.max(0, el.scrollTop + (r.top - scrollerRect.top) - saved.anchorOffset);
      } else {
        el.scrollTop = saved.scrollTop;
      }
    } else {
      el.scrollTop = saved.scrollTop;
    }
    pinnedToBottomRef.current = false;
    pendingScrollToBottomRef.current = false;
    syncFades();
  }, [syncFades]);

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    pendingRestoreRef.current = null;
    if (el.clientHeight === 0 && el.scrollHeight > 0) {
      // Element is hidden (e.g. side pane maximized with display:none): defer
      // bottom-follow until ResizeObserver sees a non-zero layout box again.
      pendingScrollToBottomRef.current = true;
      pinnedToBottomRef.current = true;
      return;
    }
    if (el.clientHeight === 0) {
      pendingScrollToBottomRef.current = true;
    } else {
      pendingScrollToBottomRef.current = false;
    }
    el.scrollTop = el.scrollHeight;
    pinnedToBottomRef.current = true;
    rememberRunScroll(scrollCache, stateKey, { scrollTop: el.scrollTop, pinnedToBottom: true, anchorCallId: null, anchorOffset: 0 });
    syncFades();
  }, [scrollCache, stateKey, syncFades]);

  // On explicit open or mode switch (all <-> failed), land at the bottom so
  // the latest tool calls are immediately visible. If the run was merely
  // remounted while already open (e.g. older history prepended to its front),
  // restore the reader's call-relative scroll position instead of jumping.
  useLayoutEffect(() => {
    const saved = scrollCache.get(stateKey);
    if (saved && !saved.pinnedToBottom) {
      restoreSavedPosition(saved);
      initialScrollRafRef.current = requestAnimationFrame(() => {
        initialScrollRafRef.current = 0;
        if (!pinnedToBottomRef.current) restoreSavedPosition(saved);
      });
      return () => {
        cancelAnimationFrame(initialScrollRafRef.current);
        initialScrollRafRef.current = 0;
      };
    }
    scrollToBottom();
    initialScrollRafRef.current = requestAnimationFrame(() => {
      initialScrollRafRef.current = 0;
      if (pinnedToBottomRef.current) scrollToBottom();
    });
    return () => {
      cancelAnimationFrame(initialScrollRafRef.current);
      initialScrollRafRef.current = 0;
    };
  }, [scrollCache, stateKey, restoreSavedPosition, scrollToBottom]);

  // Keep live runs pinned to the bottom as new calls stream in, unless the
  // reader scrolled up to inspect earlier calls.
  useLayoutEffect(() => {
    const grew = rows.length > prevRowCountRef.current;
    prevRowCountRef.current = rows.length;
    if (grew && live && pinnedToBottomRef.current) {
      scrollToBottom();
    } else {
      syncFades();
    }
  }, [rows.length, live, scrollToBottom, syncFades]);

  // Keep fade gradients accurate when inner call details expand or collapse,
  // and flush any deferred scroll restoration or bottom-follow once a hidden
  // pane becomes visible again.
  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (scroller.clientHeight > 0 && pendingRestoreRef.current) {
        restoreSavedPosition(pendingRestoreRef.current);
      } else if (scroller.clientHeight > 0 && pendingScrollToBottomRef.current && pinnedToBottomRef.current) {
        scrollToBottom();
      } else {
        syncFades();
      }
    });
    observer.observe(content);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [restoreSavedPosition, scrollToBottom, syncFades]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0) return;
    pendingRestoreRef.current = null;
    const pinned = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
    pinnedToBottomRef.current = pinned;
    if (!pinned) pendingScrollToBottomRef.current = false;
    const anchor = pinned ? { anchorCallId: null, anchorOffset: 0 } : captureVisibleCallAnchor(el);
    rememberRunScroll(scrollCache, stateKey, { scrollTop: el.scrollTop, pinnedToBottom: pinned, ...anchor });
    if (!pinned && initialScrollRafRef.current) {
      cancelAnimationFrame(initialScrollRafRef.current);
      initialScrollRafRef.current = 0;
    }
    syncFades();
  };

  return (
    <div
      data-slot="tool-run-scroll-wrap"
      data-fade-top={fadeTop || undefined}
      data-fade-bottom={fadeBottom || undefined}
      className="relative"
    >
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 z-10 h-6 bg-gradient-to-b from-panel via-panel/80 to-transparent transition-opacity duration-150",
          fadeTop ? "opacity-100" : "opacity-0"
        )}
      />
      <div
        ref={scrollRef}
        data-slot="tool-run-scroll"
        onScroll={handleScroll}
        className="max-h-[clamp(120px,calc(100dvh-260px),340px)] overflow-y-auto px-1.5 py-1.5"
      >
        <div ref={contentRef}>
          <ToolCallRows
            rows={rows}
            open={open}
            onToggle={onToggle}
            className="ml-0"
            containedScroll
            scrollContainerRef={scrollRef}
          />
        </div>
      </div>
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-x-0 bottom-0 z-10 h-6 bg-gradient-to-t from-panel via-panel/80 to-transparent transition-opacity duration-150",
          fadeBottom ? "opacity-100" : "opacity-0"
        )}
      />
    </div>
  );
}

interface ToolRunProps {
  rows: ToolRunRow[];
  /** The running turn is on this run (liveRunRow). Its line names the call
   *  under way, else the latest one, with that call's mark, until the turn
   *  writes or ends; then the tally. A quick call ran for a frame, so a line
   *  naming only a running call said nothing of what the turn did. */
  live?: boolean;
  /** Which runs and calls are open, when the list keeps that (it pauses
   *  follow-the-bottom while anything is open). Local otherwise. */
  expandedIds?: Set<string>;
  onExpandedChange?: (id: string, expanded: boolean) => void;
}

function ToolRunImpl({ rows, live = false, expandedIds, onExpandedChange }: ToolRunProps) {
  const isMobile = useIsMobile();
  const names = useNameLookup();
  const renderToolCallDetails = useContext(ToolCallDetailsRendererContext);
  const revealExpanded = useContext(RevealExpandedContext);
  const contextScrollCache = useContext(ToolRunScrollCacheContext);
  const [localScrollCache] = useState(createToolRunScrollCache);
  const scrollCache = contextScrollCache ?? localScrollCache;
  const runRef = useRef<HTMLDivElement>(null);
  const [localExpanded, setLocalExpanded] = useState<Set<string>>(() => new Set());
  const [sheetOpen, setSheetOpen] = useState(false);
  // The phone's sheet, opened by the red count: only the failed calls. (In
  // place, the marks say it: runFailedKey.)
  const [sheetFailedOnly, setSheetFailedOnly] = useState(false);
  const open = expandedIds ?? localExpanded;
  const openAnchorRow = rows.find((row) => open.has(runOpenKey(row.call.toolCallId)));
  const expanded = !isMobile && Boolean(openAnchorRow);
  const openAnchorKey = openAnchorRow ? runOpenKey(openAnchorRow.call.toolCallId) : "";
  const single = rows.length === 1;
  const listingFailed = !single && rows.some((row) => open.has(runFailedKey(row.call.toolCallId)));
  // Reveal only on an explicit user open or mode switch (e.g. failed-only to
  // all calls), never when a viewport resize crosses back above the mobile
  // breakpoint with retained expansion marks.
  const pendingRevealRef = useRef(false);
  const detailsCommittedRef = useRef(false);
  const awaitingLazyDetailsRef = useRef<(() => void) | null>(null);
  const clearAwaitingLazyDetails = useCallback(() => {
    awaitingLazyDetailsRef.current?.();
    awaitingLazyDetailsRef.current = null;
  }, []);
  useEffect(() => clearAwaitingLazyDetails, [clearAwaitingLazyDetails]);
  const handleSingleDetailsMount = useCallback(() => {
    detailsCommittedRef.current = true;
    if (awaitingLazyDetailsRef.current) {
      clearAwaitingLazyDetails();
      if (runRef.current) revealExpanded?.(runRef.current);
    }
  }, [clearAwaitingLazyDetails, revealExpanded]);
  const handleSingleDetailsUnmount = useCallback(() => {
    detailsCommittedRef.current = false;
  }, []);
  useLayoutEffect(() => {
    if (expanded && pendingRevealRef.current && runRef.current) {
      pendingRevealRef.current = false;
      clearAwaitingLazyDetails();
      revealExpanded?.(runRef.current);
      if (single && !detailsCommittedRef.current && revealExpanded) {
        const outerScroller = findTranscriptScroller(runRef.current);
        awaitingLazyDetailsRef.current = watchForUserScrollCancel([outerScroller ?? window], () => {
          awaitingLazyDetailsRef.current = null;
        });
      }
    } else if (!expanded) {
      pendingRevealRef.current = false;
      clearAwaitingLazyDetails();
    } else if (!single) {
      clearAwaitingLazyDetails();
    }
  }, [expanded, listingFailed, revealExpanded, single, clearAwaitingLazyDetails]);
  const setOpen = (id: string, next: boolean) => {
    if (!expandedIds) {
      setLocalExpanded((current) => {
        const copy = new Set(current);
        if (next) copy.add(id);
        else copy.delete(id);
        return copy;
      });
    }
    onExpandedChange?.(id, next);
  };
  if (rows.length === 0) return null;
  const summary = describeRun(rows, names);
  const meta = runMeta(summary);
  // The call a live line names: the one under way, else the latest.
  const current = rows.find((row) => row.isRunning) ?? rows[rows.length - 1]!;
  // The task the line's call acted on (a live line's current call, or a lone
  // call): a chip beside the line, a link of its own.
  const lineTask = live ? describeCall(current, names).taskId : single ? describeCall(rows[0]!, names).taskId : undefined;
  // Its red count is a control of its own when there is a list to pick from.
  const failedControl = !single && summary.failed > 0;
  const failedRows = rows.filter((row) => rowStatus(row) === "error");
  const showingFailedOnly = failedControl && listingFailed;
  const ownTime = single && !summary.running ? slowDuration(rowElapsedMs(rows[0]!)) : null;
  const count = runCount(summary, single, live);
  // The images its reads returned stay in sight, folded or not: a strip of
  // thumbnails, each opening its original.
  const viewed = rows.flatMap((row) => {
    const image = row.result && !row.result.isError ? toolImageOf(row.result.result)?.image : null;
    return image ? [{ id: image.id, alt: image.displayPath || image.name || "Viewed image", ...imageSources(image) }] : [];
  });
  const clearSavedScrolls = () => {
    for (const row of rows) {
      const k = runOpenKey(row.call.toolCallId);
      scrollCache.delete(`${k}:all`);
      scrollCache.delete(`${k}:failed`);
    }
  };
  // Closing takes every mark the run holds, its calls' included, so
  // reopening it starts cleanly at the latest calls again.
  const closeRun = () => {
    clearSavedScrolls();
    for (const row of rows) {
      const id = row.call.toolCallId;
      for (const key of [runOpenKey(id), runFailedKey(id), id]) if (open.has(key)) setOpen(key, false);
    }
  };
  // Held open on an answered call (or the first failed call when filtering
  // failures) so in-flight calls that leave for background tasks do not close
  // the run. Any older marks elsewhere in the run are cleared.
  const markOpen = (failed: boolean) => {
    clearSavedScrolls();
    const held = (failed ? failedRows[0]! : markableCall(rows)).call.toolCallId;
    const wanted = new Set([runOpenKey(held), ...(failed ? [runFailedKey(held)] : [])]);
    for (const key of wanted) setOpen(key, true);
    for (const row of rows) {
      const id = row.call.toolCallId;
      for (const key of [runOpenKey(id), runFailedKey(id)]) if (!wanted.has(key) && open.has(key)) setOpen(key, false);
    }
  };
  // Opened on all calls (scrolled to the latest at bottom), or by its red
  // count on failed calls only; each control closes what it opened and
  // switches what the other opened.
  const openAs = (failed: boolean) => {
    if (isMobile) {
      setSheetFailedOnly(failed);
      setSheetOpen(true);
      return;
    }
    if (expanded && showingFailedOnly === failed) {
      pendingRevealRef.current = false;
      clearAwaitingLazyDetails();
      closeRun();
      return;
    }
    pendingRevealRef.current = true;
    clearAwaitingLazyDetails();
    markOpen(failed);
  };
  const toggleRun = () => openAs(false);

  const failedText = meta.failed && `· ${meta.failed}`;
  const chevron = <ChevronRight className={cn("size-3 shrink-0 text-faint transition-transform", expanded && "rotate-90")} />;
  const currentPhrase = live ? describeCall(current, names) : null;
  const lineBody = (
    <>
      {live && currentPhrase ? (
        <>
          <CallMark row={current} />
          <Phrase phrase={currentPhrase} failed={rowStatus(current) === "error"} />
          <CallNote row={current} note={currentPhrase.note} />
        </>
      ) : (
        <>
          {summary.running && <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin" />}
          {summary.tally ? <TallyClauses tally={summary.tally} /> : summary.phrase && <Phrase phrase={summary.phrase} />}
          {single && <CallNote row={rows[0]!} note={summary.phrase?.note} />}
        </>
      )}
      {/* What the run changed, once it has: a count that grows under the
          reader while calls land would read as the step's own. Beside a
          failure a narrow pane has no room for it: the second clause was
          cut mid-word ("ran 2 comm…"), so the counts wait on the calls. */}
      {!summary.running && !live && <LineCounts changes={summary.lines} className={cn(meta.failed && "@max-[34rem]:hidden")} />}
      {!single && (expanded || count) && (
        <span
          data-slot="tool-run-count"
          className={cn(
            "shrink-0 whitespace-nowrap tabular-nums text-faint",
            expanded
              ? "ml-auto rounded-full border border-border-soft bg-background/60 px-2 py-0.5 text-[11px] font-normal leading-tight"
              : count === "narrow" && "hidden @max-[34rem]:inline"
          )}
        >
          {expanded ? `${summary.count} calls` : `· ${summary.count} calls`}
        </span>
      )}
    </>
  );

  const statusDot = expanded && !live && !summary.running && (
    <span
      aria-hidden
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        summary.failed > 0 ? "bg-destructive" : "bg-live/75"
      )}
    />
  );

  return (
    <div ref={runRef} data-slot="tool-run" data-expanded={expanded || undefined} className="flex min-w-0 flex-col gap-0.5">
      {/* Collapsed: one lightweight minimal text line. Expanded on desktop: a
          refined trace card with a subtle tinted header, bounded internal
          scroller (defaulting to the latest calls at bottom), and chevron
          aligned vertically with the child call rows. */}
      <div
        data-slot="tool-run-box"
        className={cn(
          "flex min-w-0 flex-col transition-[background-color,border-color,box-shadow]",
          expanded && "overflow-hidden rounded-lg border border-border-soft bg-panel shadow-xs"
        )}
      >
        <div
          data-slot="tool-run-head"
          className={cn(
            "flex min-w-0 items-center text-xs transition-colors has-[>[data-slot=tool-run-line]:focus-visible]:ring-2 has-[>[data-slot=tool-run-line]:focus-visible]:ring-ring/60",
            expanded
              ? "min-h-9 w-full rounded-t-lg border-b border-border-soft bg-muted/35 text-foreground hover:bg-muted/50 has-[>[data-slot=tool-run-line]:focus-visible]:ring-inset"
              : cn("-ml-1.5 min-h-7 max-w-full self-start rounded-md text-muted-foreground hover:bg-sel hover:text-foreground", isMobile && "pointer-coarse:min-h-11")
          )}
        >
          <button
            type="button"
            data-slot="tool-run-line"
            aria-expanded={isMobile ? undefined : expanded && !showingFailedOnly}
            aria-haspopup={isMobile ? "dialog" : undefined}
            onClick={toggleRun}
            className={cn(
              "flex min-w-0 items-center gap-1.5 text-left transition-colors focus:outline-none",
              expanded
                ? "min-h-9 flex-1 rounded-tl-lg py-1.5 pl-3 font-medium"
                : cn("min-h-7 rounded-md py-0.5 pl-1.5", isMobile && "pointer-coarse:min-h-11")
            )}
          >
            {statusDot}
            {lineBody}
            {meta.failed && !failedControl && (
              <span data-slot="tool-run-failed" className={cn("shrink-0 whitespace-nowrap text-destructive", expanded && single && "ml-auto pl-2")}>{failedText}</span>
            )}
            {ownTime && (
              <time
                data-slot="tool-run-duration"
                dateTime={formatDurationAttribute(ownTime.ms)}
                className={cn("shrink-0 whitespace-nowrap tabular-nums text-faint", expanded && !(meta.failed && !failedControl) && "ml-auto pl-2")}
              >
                {expanded ? ownTime.label : `· ${ownTime.label}`}
              </time>
            )}
          </button>
          {lineTask && <TaskChip id={lineTask} className={cn("shrink-[9999] self-center", expanded ? "ml-1.5" : "ml-1")} />}
          {failedControl && (
            <button
              type="button"
              data-slot="tool-run-failed"
              aria-expanded={isMobile ? undefined : expanded && showingFailedOnly}
              aria-haspopup={isMobile ? "dialog" : undefined}
              onClick={() => openAs(true)}
              className={cn(
                "flex shrink-0 items-center whitespace-nowrap text-destructive transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                expanded
                  ? cn(
                      "ml-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-tight",
                      showingFailedOnly
                        ? "bg-destructive/15 ring-1 ring-destructive/30"
                        : "bg-destructive/10 hover:bg-destructive/15"
                    )
                  : cn("min-h-7 rounded-sm py-0.5 pl-1.5 hover:underline", isMobile && "pointer-coarse:ml-1 pointer-coarse:min-h-11 pointer-coarse:px-2")
              )}
            >
              {expanded ? meta.failed : failedText}
            </button>
          )}
          <span
            aria-hidden
            onClick={toggleRun}
            className={cn(
              "flex shrink-0 cursor-pointer items-center",
              expanded ? "min-h-9 py-1.5 pl-2 pr-3" : cn("min-h-7 py-0.5 pl-1.5 pr-1.5", isMobile && "pointer-coarse:min-h-11")
            )}
          >
            {chevron}
          </span>
        </div>
        <Fold open={expanded}>
          {single ? (
            <LazyBoundary resetKey={rows[0]!.call.toolCallId}>
              {renderToolCallDetails({ row: rows[0]!, className: "px-3 py-2.5" })}
              <LazyRevealTrigger onMount={handleSingleDetailsMount} onUnmount={handleSingleDetailsUnmount} />
            </LazyBoundary>
          ) : (
            <ToolRunScrollList
              rows={showingFailedOnly ? failedRows : rows}
              anchorKey={openAnchorKey}
              modeKey={showingFailedOnly ? "failed" : "all"}
              scrollCache={scrollCache}
              live={live}
              open={open}
              onToggle={setOpen}
            />
          )}
        </Fold>
      </div>
      {viewed.length > 0 && <ImageTiles images={viewed} limit={4} className="mb-1 mt-0.5" />}
      {isMobile && (
        <ToolRunSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          rows={rows}
          summary={summary}
          failedOnly={failedControl && sheetFailedOnly}
          onFailedOnlyChange={setSheetFailedOnly}
        />
      )}
    </div>
  );
}

/** Gently scrolls an inner scroller just enough to reveal a newly opened call's
 *  detail panel without shifting the outer chat transcript or pushing the
 *  call's header row above the inner scroller's top edge. Follows the fold
 *  animation briefly and stops immediately on user scroll or pointer input. */
function revealInsideContainer(scroller: HTMLElement, item: HTMLElement): () => void {
  const step = () => {
    const scrollerRect = scroller.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (scrollerRect.height <= 0) return;
    const overflowBottom = itemRect.bottom - (scrollerRect.bottom - 6);
    if (overflowBottom <= 0) return;
    const maxBump = Math.max(0, itemRect.top - (scrollerRect.top + 6));
    const delta = Math.min(overflowBottom, maxBump);
    if (delta > 0) {
      scroller.scrollTop += delta;
    }
  };
  let raf = 0;
  let stopped = false;
  const startedAt = performance.now();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(raf);
    scroller.removeEventListener("wheel", stop);
    scroller.removeEventListener("pointerdown", stop);
    scroller.removeEventListener("touchstart", stop);
  };
  scroller.addEventListener("wheel", stop, { passive: true, once: true });
  scroller.addEventListener("pointerdown", stop, { passive: true, once: true });
  scroller.addEventListener("touchstart", stop, { passive: true, once: true });
  const loop = () => {
    if (stopped) return;
    step();
    if (performance.now() - startedAt >= 260) {
      stop();
      return;
    }
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  return stop;
}

/** Calls one under another, each opening its details in place: a run's body
 *  on a desktop, and a subagent's steps (TaskSteps). */
export function ToolCallRows({
  rows,
  open,
  onToggle,
  className = "ml-2.5",
  containedScroll = false,
  scrollContainerRef
}: {
  rows: readonly ToolRunRow[];
  /** The calls whose details are open, by call id. */
  open: ReadonlySet<string>;
  onToggle: (toolCallId: string, open: boolean) => void;
  className?: string;
  /** True when rendered inside ToolRun's bounded internal scroller so opening
   *  a single call's details never jumps the outer chat page. */
  containedScroll?: boolean;
  scrollContainerRef?: RefObject<HTMLDivElement | null>;
}) {
  const names = useNameLookup();
  const renderToolCallDetails = useContext(ToolCallDetailsRendererContext);
  const revealExpanded = useContext(RevealExpandedContext);
  const stopInnerRevealRef = useRef<(() => void) | null>(null);
  const outerRevealRafRef = useRef(0);
  const pendingLazyRevealRef = useRef<{
    id: string;
    item: HTMLElement;
    scroller: HTMLElement | null;
    cardAlreadyOverflowing: boolean;
    stopWatch: () => void;
  } | null>(null);
  const clearPendingLazyReveal = useCallback(() => {
    pendingLazyRevealRef.current?.stopWatch();
    pendingLazyRevealRef.current = null;
  }, []);
  const runReveal = useCallback((item: HTMLElement, scroller: HTMLElement | null, cardAlreadyOverflowing: boolean) => {
    stopInnerRevealRef.current?.();
    stopInnerRevealRef.current = null;
    cancelAnimationFrame(outerRevealRafRef.current);
    outerRevealRafRef.current = 0;
    if (containedScroll && scroller) {
      stopInnerRevealRef.current = revealInsideContainer(scroller, item);
      if (!cardAlreadyOverflowing && revealExpanded) {
        const cardBox = scroller.closest<HTMLElement>('[data-slot="tool-run"]') ?? item;
        outerRevealRafRef.current = requestAnimationFrame(() => {
          outerRevealRafRef.current = 0;
          revealExpanded(cardBox);
        });
      }
    } else if (revealExpanded) {
      outerRevealRafRef.current = requestAnimationFrame(() => {
        outerRevealRafRef.current = 0;
        revealExpanded(item);
      });
    }
  }, [containedScroll, revealExpanded]);
  useEffect(() => {
    const pending = pendingLazyRevealRef.current;
    if (pending && !open.has(pending.id)) clearPendingLazyReveal();
  }, [open, clearPendingLazyReveal]);
  useEffect(() => () => {
    stopInnerRevealRef.current?.();
    cancelAnimationFrame(outerRevealRafRef.current);
    clearPendingLazyReveal();
  }, [clearPendingLazyReveal]);
  return (
    <div data-slot="tool-run-calls" className={cn("flex flex-col gap-0.5", className)}>
      {rows.map((row, index) => {
        const id = row.call.toolCallId;
        const callOpen = open.has(id);
        const phrase = describeCall(row, names);
        return (
          <div key={id} data-call-id={id} className="relative flex flex-col">
            <button
              type="button"
              data-slot="tool-call"
              aria-expanded={callOpen}
              onClick={(event) => {
                const next = !callOpen;
                const scroller = containedScroll ? (scrollContainerRef?.current ?? null) : null;
                // A long card is already at its capped scroll height, so toggling
                // details never grows its outer box; a short card's outer box may
                // grow toward the viewport bottom and still needs outer reveal.
                const cardAlreadyOverflowing = Boolean(
                  scroller && scroller.scrollHeight > scroller.clientHeight + 1
                );
                onToggle(id, next);
                clearPendingLazyReveal();
                stopInnerRevealRef.current?.();
                stopInnerRevealRef.current = null;
                cancelAnimationFrame(outerRevealRafRef.current);
                outerRevealRafRef.current = 0;
                if (!next) return;
                const item = event.currentTarget.parentElement;
                if (!item) return;
                const outerScroller = findTranscriptScroller(item);
                const stopWatch = watchForUserScrollCancel([scroller, outerScroller ?? window], () => {
                  pendingLazyRevealRef.current = null;
                });
                pendingLazyRevealRef.current = { id, item, scroller, cardAlreadyOverflowing, stopWatch };
                runReveal(item, scroller, cardAlreadyOverflowing);
              }}
              className={cn(
                "group/call flex min-h-[32px] w-full items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-nav-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
                callOpen && "bg-sel hover:bg-sel"
              )}
            >
              <CallMark row={row} node />
              {/* Vertical trace rail centered through each 20px node badge (6px left pad + 10px center),
                  positioned against the outer relative row wrapper so it runs past open details
                  with symmetric 2px gaps above and below each badge. */}
              {index < rows.length - 1 && <CallConnector className="-bottom-[6px] left-[15.5px] top-[28px]" />}
              <Phrase phrase={phrase} failed={rowStatus(row) === "error"} inList />
              <CallNote row={row} note={phrase.note} />
              <span className="ml-auto flex shrink-0 items-center gap-2">
                <LineCounts changes={lineChanges(row)} variant="pill" />
                <CallDuration row={row} />
                <ChevronRight className={cn("size-3 shrink-0 text-faint transition-transform", callOpen && "rotate-90")} />
              </span>
            </button>
            <Fold open={callOpen}>
              <LazyBoundary resetKey={id}>
                {renderToolCallDetails({ row, className: "pb-2 pl-8 pr-2 pt-1.5" })}
                <LazyRevealTrigger
                  onMount={() => {
                    const pending = pendingLazyRevealRef.current;
                    if (!pending || pending.id !== id) return;
                    clearPendingLazyReveal();
                    runReveal(pending.item, pending.scroller, pending.cardAlreadyOverflowing);
                  }}
                />
              </LazyBoundary>
            </Fold>
          </div>
        );
      })}
    </div>
  );
}

/** Calls as a phone lists them, each opening its details: a run's sheet, and
 *  a subagent's steps in theirs. */
export function ToolCallSheetRows({ rows, onSelect }: {
  rows: readonly ToolRunRow[];
  onSelect: (toolCallId: string) => void;
}) {
  const names = useNameLookup();
  return (
    <>
      {rows.map((row, index) => {
        const phrase = describeCall(row, names);
        return (
          <div key={row.call.toolCallId} className="relative">
            <button
              type="button"
              data-slot="tool-call"
              onClick={() => onSelect(row.call.toolCallId)}
              className="group/call flex min-h-[52px] w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-muted-foreground transition-colors hover:bg-sel"
            >
              <CallMark row={row} node className="size-3.5" />
              {/* Centered through the 20px node badge (10px left pad + 10px center = 20px)
                  with symmetric 2px gaps above and below each badge. */}
              {index < rows.length - 1 && <CallConnector className="-bottom-[14px] left-[19.5px] top-[38px]" />}
              <Phrase phrase={phrase} failed={rowStatus(row) === "error"} inList />
              <CallNote row={row} note={phrase.note} />
              <span className="ml-auto flex shrink-0 items-center gap-2.5">
                <LineCounts changes={lineChanges(row)} variant="pill" />
                <CallDuration row={row} />
                <ChevronRight className="size-3.5 shrink-0 text-faint" />
              </span>
            </button>
          </div>
        );
      })}
    </>
  );
}

/** A run's calls in its phone sheet: every call (or only the failed ones).
 *  Long runs open expanded to full height so the body is scrollable and lands
 *  at the latest calls on screen; returning from a call's details restores the
 *  saved list scroll position, and incoming calls never override upward scroll. */
function SheetList({ rows, failedOnly, full, restoreScrollTopRef, onSelect }: {
  rows: ToolRunRow[];
  failedOnly: boolean;
  full: boolean;
  restoreScrollTopRef: RefObject<number | null>;
  onSelect: (toolCallId: string) => void;
}) {
  const endRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const prevRowCountRef = useRef(rows.length);

  const findScroller = useCallback(() => {
    const end = endRef.current;
    if (!end) return null;
    return end.closest<HTMLElement>('[data-slot="bottom-sheet-body"]') ?? end.parentElement;
  }, []);

  // Track whether the reader stays near the bottom of the sheet body so
  // incoming calls never yank an upward-scrolled reader back down.
  useEffect(() => {
    const scroller = findScroller();
    if (!scroller) return;
    const onScroll = () => {
      pinnedToBottomRef.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24;
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [failedOnly, full, findScroller]);

  // Restore saved list position when returning from call details; otherwise on
  // initial open or mode switch to all calls in a long run, land at the bottom
  // once the sheet is at full height (scrollable and fully on screen).
  useLayoutEffect(() => {
    const saved = restoreScrollTopRef.current;
    if (saved !== null) {
      restoreScrollTopRef.current = null;
      const restore = () => {
        const scroller = findScroller();
        if (!scroller) return;
        scroller.scrollTop = saved;
        pinnedToBottomRef.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24;
      };
      restore();
      const raf = requestAnimationFrame(restore);
      return () => cancelAnimationFrame(raf);
    }
    if (failedOnly || !full || rows.length <= 8) return;
    const scrollToEnd = () => {
      const scroller = findScroller();
      if (!scroller) return;
      if (scroller.scrollHeight > scroller.clientHeight) {
        scroller.scrollTop = scroller.scrollHeight;
      }
      pinnedToBottomRef.current = true;
    };
    scrollToEnd();
    const raf = requestAnimationFrame(() => {
      if (pinnedToBottomRef.current) scrollToEnd();
    });
    return () => cancelAnimationFrame(raf);
    // Intentionally excludes `rows.length`: appended calls are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [failedOnly, full, findScroller, restoreScrollTopRef]);

  // Follow newly arriving calls only when the reader is still pinned at bottom.
  useLayoutEffect(() => {
    const grew = rows.length > prevRowCountRef.current;
    prevRowCountRef.current = rows.length;
    if (!grew || failedOnly || !full || !pinnedToBottomRef.current) return;
    const scroller = findScroller();
    if (scroller && scroller.scrollHeight > scroller.clientHeight) {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }, [rows.length, failedOnly, full, findScroller]);

  const listRows = failedOnly ? rows.filter((row) => rowStatus(row) === "error") : rows;
  return (
    <>
      <ToolCallSheetRows rows={listRows} onSelect={onSelect} />
      <div ref={endRef} aria-hidden className="h-px shrink-0" />
    </>
  );
}

const STATUS_WORD = {
  running: "Running",
  error: "Failed",
  ok: "Completed",
  pending: "No result",
  confirm: "Needs confirmation"
} as const;

function ToolRunSheet({ open, onOpenChange, rows, summary, failedOnly, onFailedOnlyChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: ToolRunRow[];
  summary: RunSummary;
  /** Opened by the run's red count: its failed calls only. */
  failedOnly: boolean;
  onFailedOnlyChange: (failedOnly: boolean) => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const renderToolCallDetails = useContext(ToolCallDetailsRendererContext);
  const savedListScrollTopRef = useRef<number | null>(null);
  const detailsWrapRef = useRef<HTMLDivElement>(null);
  const single = rows.length === 1;
  const selected = single ? rows[0]! : (rows.find((row) => row.call.toolCallId === selectedId) ?? null);
  const status = selected ? rowStatus(selected) : null;
  const meta = runMeta(summary);
  const failedCount = summary.failed;
  const canFilterFailed = !selected && failedCount > 0 && failedCount < summary.count;
  const filteringFailed = canFilterFailed && failedOnly;
  const wantsFullOnOpen = !single && !filteringFailed && rows.length > 8;
  const [sheetFull, setSheetFull] = useState(wantsFullOnOpen);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSheetFull(wantsFullOnOpen);
  }
  useEffect(() => {
    if (!open) savedListScrollTopRef.current = null;
  }, [open]);

  // Entering a call's details starts at the top of the shared sheet body so
  // the command and description are never hidden below an inherited list scroll.
  // Keyed on the selected call's id (not the row object) so incoming updates
  // never reset scrollTop while the reader is scrolling through details.
  const selectedCallId = selected?.call.toolCallId ?? null;
  useLayoutEffect(() => {
    if (!selectedCallId) return;
    const body = detailsWrapRef.current?.closest<HTMLElement>('[data-slot="bottom-sheet-body"]');
    if (body) body.scrollTop = 0;
  }, [selectedCallId]);

  const selectCallFromList = (toolCallId: string) => {
    const body = document.querySelector<HTMLElement>('[data-slot="tool-sheet"] [data-slot="bottom-sheet-body"]');
    if (body) savedListScrollTopRef.current = body.scrollTop;
    setSelectedId(toolCallId);
  };
  const sub = selected
    ? [STATUS_WORD[status!], bashExitNote(selected), callNote(selected), slowDuration(rowElapsedMs(selected))?.label].filter(Boolean).join(" · ")
    // The count is the title's; running and failures are what is left to say.
    : [summary.running ? "Running" : "", !filteringFailed ? meta.failed : ""].filter(Boolean).join(" · ");
  const iconButton = "flex size-11 shrink-0 items-center justify-center rounded-md text-foreground transition-colors hover:bg-sel";

  return (
    <BottomSheet
      open={open}
      onOpenChange={(next) => {
        if (!next) setSelectedId(null);
        onOpenChange(next);
      }}
      full={sheetFull}
      onFullChange={setSheetFull}
      slot="tool-sheet"
      bodyClassName="px-2 pb-4"
      // Esc and the phone's Back step back as ‹ does: from a call's details
      // to the list, and only then out of the sheet.
      onEscapeKeyDown={(event) => {
        if (!selected || single) return;
        event.preventDefault();
        setSelectedId(null);
      }}
      header={
        <div className="flex shrink-0 items-center gap-1 px-2 pb-2.5">
          {/* Close keeps the right end at every level, as every sheet's and
              dialog's; the left is ‹ back to the list, in a call's details. */}
          {selected && !single ? (
            <button type="button" aria-label="All calls in this run" onClick={() => setSelectedId(null)} className={iconButton}>
              <ChevronLeft className="size-5" />
            </button>
          ) : (
            <span aria-hidden className="size-11 shrink-0" />
          )}
          <div className="flex min-w-0 flex-1 flex-col items-center">
            <BottomSheetTitle className="flex max-w-full items-baseline gap-1.5 text-sm">
              {/* A count, not the run's sentence: "Read 1 file, ran 2
                  commands, edited…" was cut on a phone, and the list under
                  it says what each call did. */}
              {selected
                ? <span className="font-mono">{selected.call.toolName}</span>
                : filteringFailed
                  ? <span>{failedCount} failed {failedCount === 1 ? "call" : "calls"}</span>
                  : <span>{summary.count} tool {summary.count === 1 ? "call" : "calls"}</span>}
              {selected ? <LineCounts changes={lineChanges(selected)} /> : !summary.running && !filteringFailed && <LineCounts changes={summary.lines} />}
            </BottomSheetTitle>
            <span data-slot="tool-sheet-status" className={cn("text-2xs", status === "error" ? "text-destructive" : "text-faint")}>
              {sub}
            </span>
            {canFilterFailed ? (
              <button
                type="button"
                data-slot="tool-sheet-filter-toggle"
                onClick={() => {
                  savedListScrollTopRef.current = null;
                  const nextFailedOnly = !filteringFailed;
                  onFailedOnlyChange(nextFailedOnly);
                  if (!nextFailedOnly && rows.length > 8) setSheetFull(true);
                }}
                className="hit relative mt-0.5 inline-flex items-center rounded-xs px-1.5 text-2xs font-medium text-foreground underline decoration-border underline-offset-[3px] transition-colors hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:min-h-7"
              >
                {filteringFailed ? `Show all ${summary.count}` : "Show failed only"}
              </button>
            ) : null}
          </div>
          <BottomSheetClose aria-label="Close" className={iconButton}>
            <X className="size-5" />
          </BottomSheetClose>
        </div>
      }
    >
      {selected ? (
        <div ref={detailsWrapRef}>
          <LazyBoundary resetKey={selected.call.toolCallId}>
            {renderToolCallDetails({ row: selected, className: "px-2 pb-2", layout: "sheet" })}
          </LazyBoundary>
        </div>
      ) : (
        <SheetList
          rows={rows}
          failedOnly={filteringFailed}
          full={sheetFull}
          restoreScrollTopRef={savedListScrollTopRef}
          onSelect={selectCallFromList}
        />
      )}
    </BottomSheet>
  );
}

// Memoised: the transcript re-renders on every streaming delta.
export const ToolRun = memo(ToolRunImpl);
