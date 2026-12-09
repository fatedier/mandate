import { memo, useContext, useLayoutEffect, useRef, useState } from "react";
import {
  AlarmClock,
  Bell,
  BookOpen,
  Brain,
  CalendarClock,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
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
  Presentation,
  Radar,
  Search,
  SquareTerminal,
  StickyNote,
  Terminal,
  Wrench,
  X,
  type LucideIcon
} from "lucide-react";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { Fold } from "@/components/Fold";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useSecondClock } from "@/hooks/useSecondClock";
import { formatDateTimeTitle, formatDurationAttribute, formatElapsedClock } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ToolCallDetails } from "./ToolCallDetails";
import { imageSources, toolImageOf } from "./attachments";
import { ImageTiles } from "./ImageTiles";
import { LineCounts } from "./tool-details/blocks";
import { useNameLookup } from "./tool-details/names-context";
import { toolKind, type ToolKind } from "./tool-kind";
import { TaskChip } from "@/routes/task-board/TaskChip";
import { RevealExpandedContext } from "./useTranscriptViewport";
import {
  bashExitNote,
  callNote,
  describeCall,
  lineChanges,
  describeRun,
  rowElapsedMs,
  rowStatus,
  runFailedKey,
  runFromKey,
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
  // As the sidebar's Calendar row draws it.
  calendar: CalendarDays,
  secret: KeyRound,
  tool: Wrench
};

/** A call's mark in a list of calls: the kind of
 *  work, faint, when it succeeded (the usual case, so it carries no colour);
 *  red when it failed; a spinner while it runs. */
function CallMark({ row, className }: { row: ToolRunRow; className?: string }) {
  const status = rowStatus(row);
  const kind = toolKind(row.call.toolName, row.call.args);
  const size = cn("size-3.5 shrink-0", className);
  const Kind = KIND_ICON[kind];
  return (
    <span data-slot="call-status" data-status={status} data-kind={kind} className="flex shrink-0">
      {status === "running" ? (
        <Loader2 aria-label="Running" className={cn(size, "animate-spin text-muted-foreground")} />
      ) : status === "error" ? (
        <CircleAlert aria-label="Failed" className={cn(size, "text-destructive")} />
      ) : status === "ok" ? (
        <Kind aria-label="Completed" className={cn(size, "text-faint")} />
      ) : (
        <CircleDashed aria-label="No result" className={cn(size, "text-faint")} />
      )}
    </span>
  );
}

/** The thin line from a call's mark down to the next call's. It is drawn
 *  against the row's wrapper, not the button, so it runs on past the call's
 *  details when they are open. */
function CallConnector({ className }: { className: string }) {
  return <span data-slot="call-connector" aria-hidden className={cn("pointer-events-none absolute w-px bg-faint/40", className)} />;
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
            failed ? "text-destructive" : inList && "text-foreground"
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
            inList ? "text-faint" : phrase.detailIsCode && "text-foreground"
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

/** A long run opens on its latest calls, in the order they ran, so what the
 *  agent did last sits next to what came after it; the earlier ones are a
 *  press away, this many more at a time. */
const LATEST_SHOWN = 8;
const EARLIER_STEP = 50;

/** The call to mark a run open at, from `index` on: one with its answer, so
 *  it stays in the run (a call still on its way can turn out to have started
 *  a background task and leave the run for a line of its own, which would
 *  close the run under the reader); else the latest answered before it. */
function markableFrom(rows: readonly ToolRunRow[], index: number): ToolRunRow {
  const answered = rows.slice(index).find((row) => row.result) ?? rows.slice(0, index).findLast((row) => row.result);
  return answered ?? rows[index]!;
}

/** Where an open run's list starts, from the call it was opened at (which
 *  stays where it is as calls come in, so what was shown stays shown): never
 *  later than its latest calls. Null when no call is the anchor. */
function shownFrom(rows: readonly ToolRunRow[], isAnchor: (row: ToolRunRow) => boolean): number | null {
  const anchored = rows.findIndex(isAnchor);
  return anchored === -1 ? null : Math.min(anchored, Math.max(0, rows.length - LATEST_SHOWN));
}

/** The row over a long run's list: how many calls came before the ones
 *  shown, and how many of those failed; pressed, 50 more. */
function EarlierCalls({ rows, onPress, className }: { rows: readonly ToolRunRow[]; onPress: () => void; className?: string }) {
  const failed = rows.filter((row) => rowStatus(row) === "error").length;
  return (
    <button
      type="button"
      data-slot="tool-run-earlier"
      onClick={onPress}
      className={cn("flex w-fit max-w-full items-center gap-2 self-start rounded-sm bg-sel px-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/60", className)}
    >
      <ChevronUp aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        <span className="text-foreground">{rows.length} earlier {rows.length === 1 ? "call" : "calls"}</span>
        {failed > 0 && <span className="text-destructive">{` · ${failed} failed`}</span>}
      </span>
    </button>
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
  const revealExpanded = useContext(RevealExpandedContext);
  const runRef = useRef<HTMLDivElement>(null);
  const [localExpanded, setLocalExpanded] = useState<Set<string>>(() => new Set());
  const [sheetOpen, setSheetOpen] = useState(false);
  // The phone's sheet, opened by the red count: only the failed calls. (In
  // place, the marks say it: runFailedKey.)
  const [sheetFailedOnly, setSheetFailedOnly] = useState(false);
  // Where the phone's sheet lists from, by position: a call still on its way
  // there can leave the run (a background task), and the list keeps its
  // place, as new calls come in under it.
  const [sheetFrom, setSheetFrom] = useState(0);
  const open = expandedIds ?? localExpanded;
  const expanded = !isMobile && rows.length > 0 && rows.some((row) => open.has(runOpenKey(row.call.toolCallId)));
  const single = rows.length === 1;
  const listingFailed = !single && rows.some((row) => open.has(runFailedKey(row.call.toolCallId)));
  // Reveal only on an explicit user open or mode switch (e.g. failed-only to
  // all calls), never when a viewport resize crosses back above the mobile
  // breakpoint with retained expansion marks.
  const pendingRevealRef = useRef(false);
  useLayoutEffect(() => {
    if (expanded && pendingRevealRef.current && runRef.current) {
      pendingRevealRef.current = false;
      revealExpanded?.(runRef.current);
    } else if (!expanded) {
      pendingRevealRef.current = false;
    }
  }, [expanded, listingFailed, revealExpanded]);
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
  // Where the list starts: its own mark, else the call it is held open at;
  // and never past a call whose details are open (a run that lost calls on
  // the way, background tasks, then grew would move its start past it).
  const marked = shownFrom(rows, (row) => open.has(runFromKey(row.call.toolCallId)))
    ?? shownFrom(rows, (row) => open.has(runOpenKey(row.call.toolCallId)))
    ?? Math.max(0, rows.length - LATEST_SHOWN);
  const firstOpenCall = rows.findIndex((row) => open.has(row.call.toolCallId));
  const from = firstOpenCall === -1 ? marked : Math.min(marked, firstOpenCall);
  const latestId = rows[Math.max(0, rows.length - LATEST_SHOWN)]!.call.toolCallId;
  const ownTime = single && !summary.running ? slowDuration(rowElapsedMs(rows[0]!)) : null;
  const count = runCount(summary, single, live);
  // The images its reads returned stay in sight, folded or not: a strip of
  // thumbnails, each opening its original.
  const viewed = rows.flatMap((row) => {
    const image = row.result && !row.result.isError ? toolImageOf(row.result.result)?.image : null;
    return image ? [{ id: image.id, alt: image.displayPath || image.name || "Viewed image", ...imageSources(image) }] : [];
  });
  // Closing takes every mark the run holds, its calls' included, so
  // reopening it starts from the list of calls again.
  const closeRun = () => {
    for (const row of rows) {
      const id = row.call.toolCallId;
      for (const key of [runOpenKey(id), runFailedKey(id), runFromKey(id), id]) if (open.has(key)) setOpen(key, false);
    }
  };
  // Opened with its list starting at `firstId`: held open at that call when
  // it has its answer, else at the nearest one that has (markableFrom), with
  // where the list starts marked apart; listing the failures, the mode goes
  // with the open mark. The marks elsewhere in the run let go.
  const markAt = (firstId: string, failed: boolean) => {
    const first = rows.findIndex((row) => row.call.toolCallId === firstId);
    const held = markableFrom(rows, Math.max(0, first)).call.toolCallId;
    const wanted = new Set([runOpenKey(held), ...(failed ? [runFailedKey(held)] : []), ...(held !== firstId ? [runFromKey(firstId)] : [])]);
    for (const key of wanted) setOpen(key, true);
    for (const row of rows) {
      const id = row.call.toolCallId;
      for (const key of [runOpenKey(id), runFailedKey(id), runFromKey(id)]) if (!wanted.has(key) && open.has(key)) setOpen(key, false);
    }
  };
  // Opened at its latest calls (the mark of the first one shown), or by its
  // red count at its failed ones; each control closes what it opened and
  // switches what the other opened.
  const openAs = (failed: boolean) => {
    if (isMobile) {
      setSheetFailedOnly(failed);
      setSheetFrom(Math.max(0, rows.length - LATEST_SHOWN));
      setSheetOpen(true);
      return;
    }
    if (expanded && showingFailedOnly === failed) {
      pendingRevealRef.current = false;
      closeRun();
      return;
    }
    // Listing the failures, marked on the first one (it stays in the run).
    pendingRevealRef.current = true;
    markAt(failed ? failedRows[0]!.call.toolCallId : latestId, failed);
  };
  const toggleRun = () => openAs(false);
  // 50 more: the run is marked open at the first one shown now.
  const showEarlier = () => markAt(rows[Math.max(0, from - EARLIER_STEP)]!.call.toolCallId, false);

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
            expanded ? "ml-auto pl-2" : count === "narrow" && "hidden @max-[34rem]:inline"
          )}
        >
          {expanded ? `${summary.count} calls` : `· ${summary.count} calls`}
        </span>
      )}
    </>
  );

  return (
    <div ref={runRef} data-slot="tool-run" data-expanded={expanded || undefined} className="flex min-w-0 flex-col gap-0.5">
      {/* Collapsed: one lightweight self-start line. Expanded on desktop: a
          restrained rounded container whose header spans the full width so the
          count and chevron line up vertically with the child call rows. Focus
          ring wraps the whole header on keyboard focus, never on mouse click. */}
      <div
        data-slot="tool-run-box"
        className={cn(
          "flex min-w-0 flex-col transition-[background-color,border-color]",
          expanded && "rounded-lg border border-border-soft bg-panel/60"
        )}
      >
        <div
          data-slot="tool-run-head"
          className={cn(
            "flex min-w-0 items-center text-xs transition-colors has-[>[data-slot=tool-run-line]:focus-visible]:ring-2 has-[>[data-slot=tool-run-line]:focus-visible]:ring-ring/60",
            expanded
              ? "min-h-8 w-full rounded-t-lg border-b border-border-soft text-foreground hover:bg-sel/70 has-[>[data-slot=tool-run-line]:focus-visible]:ring-inset"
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
                ? "min-h-8 flex-1 rounded-tl-lg py-1 pl-2.5"
                : cn("min-h-7 rounded-md py-0.5 pl-1.5", isMobile && "pointer-coarse:min-h-11")
            )}
          >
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
                "flex shrink-0 items-center whitespace-nowrap rounded-sm text-destructive transition-colors hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                expanded ? "min-h-8 px-1.5 py-1" : cn("min-h-7 py-0.5 pl-1.5", isMobile && "pointer-coarse:ml-1 pointer-coarse:min-h-11 pointer-coarse:px-2")
              )}
            >
              {failedText}
            </button>
          )}
          <span
            aria-hidden
            onClick={toggleRun}
            className={cn(
              "flex shrink-0 cursor-pointer items-center",
              expanded ? "min-h-8 py-1 pl-1.5 pr-3" : cn("min-h-7 py-0.5 pl-1.5 pr-1.5", isMobile && "pointer-coarse:min-h-11")
            )}
          >
            {chevron}
          </span>
        </div>
        <Fold open={expanded}>
          {single ? (
            <ToolCallDetails row={rows[0]!} className="px-3 py-2.5" />
          ) : showingFailedOnly ? (
            <div className="p-1">
              <ToolCallRows rows={failedRows} open={open} onToggle={setOpen} className="ml-0" />
            </div>
          ) : (
            <div className="flex flex-col gap-0.5 p-1">
              {from > 0 && <EarlierCalls rows={rows.slice(0, from)} onPress={showEarlier} className="min-h-[30px]" />}
              <ToolCallRows rows={from > 0 ? rows.slice(from) : rows} open={open} onToggle={setOpen} className="ml-0" />
            </div>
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
          from={sheetFrom}
          onFrom={setSheetFrom}
        />
      )}
    </div>
  );
}

/** Calls one under another, each opening its details in place: a run's body
 *  on a desktop, and a subagent's steps (TaskSteps). */
export function ToolCallRows({ rows, open, onToggle, className = "ml-2.5" }: {
  rows: readonly ToolRunRow[];
  /** The calls whose details are open, by call id. */
  open: ReadonlySet<string>;
  onToggle: (toolCallId: string, open: boolean) => void;
  className?: string;
}) {
  const names = useNameLookup();
  const revealExpanded = useContext(RevealExpandedContext);
  return (
    <div data-slot="tool-run-calls" className={cn("flex flex-col", className)}>
      {rows.map((row, index) => {
        const id = row.call.toolCallId;
        const callOpen = open.has(id);
        const phrase = describeCall(row, names);
        return (
          <div key={id} className="relative flex flex-col">
            <button
              type="button"
              data-slot="tool-call"
              aria-expanded={callOpen}
              onClick={(event) => {
                const next = !callOpen;
                onToggle(id, next);
                if (next && revealExpanded) {
                  const item = event.currentTarget.parentElement;
                  if (item) requestAnimationFrame(() => revealExpanded(item));
                }
              }}
              className={cn(
                "flex min-h-[30px] w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sel focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset",
                callOpen && "bg-sel"
              )}
            >
              <CallMark row={row} />
              {/* From 3px under this mark (centred 15px down a 30px row) to
                  3px above the next one's. */}
              {index < rows.length - 1 && <CallConnector className="-bottom-[5px] left-[15px] top-[25px]" />}
              <Phrase phrase={phrase} failed={rowStatus(row) === "error"} inList />
              <CallNote row={row} note={phrase.note} />
              <span className="ml-auto flex shrink-0 items-center gap-2">
                <LineCounts changes={lineChanges(row)} variant="pill" />
                <CallDuration row={row} />
                <ChevronRight className={cn("size-3 shrink-0 text-faint transition-transform", callOpen && "rotate-90")} />
              </span>
            </button>
            <Fold open={callOpen}><ToolCallDetails row={row} className="pb-2 pl-7 pr-2 pt-1.5" /></Fold>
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
              className="flex min-h-[52px] w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-muted-foreground transition-colors hover:bg-sel"
            >
              <CallMark row={row} className="size-4" />
              {/* From 3px under this mark (centred 26px down a 52px row) to
                  3px above the next one's. */}
              {index < rows.length - 1 && <CallConnector className="-bottom-[15px] left-[18px] top-[37px]" />}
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

/** A run's calls in its sheet, as its list in place: the latest ones under
 *  the row of earlier ones, or only the failed ones. */
function SheetList({ rows, failedOnly, from: asked, onFrom, onSelect }: {
  rows: ToolRunRow[];
  failedOnly: boolean;
  from: number;
  onFrom: (index: number) => void;
  onSelect: (toolCallId: string) => void;
}) {
  if (failedOnly) return <ToolCallSheetRows rows={rows.filter((row) => rowStatus(row) === "error")} onSelect={onSelect} />;
  const from = Math.min(asked, Math.max(0, rows.length - LATEST_SHOWN));
  return (
    <>
      {from > 0 && (
        <EarlierCalls
          rows={rows.slice(0, from)}
          onPress={() => onFrom(Math.max(0, from - EARLIER_STEP))}
          className="mx-1 mb-1 min-h-11 px-2.5 text-sm"
        />
      )}
      <ToolCallSheetRows rows={rows.slice(from)} onSelect={onSelect} />
    </>
  );
}

const STATUS_WORD = { running: "Running", error: "Failed", ok: "Completed", pending: "No result" } as const;

function ToolRunSheet({ open, onOpenChange, rows, summary, failedOnly, onFailedOnlyChange, from, onFrom }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: ToolRunRow[];
  summary: RunSummary;
  /** Opened by the run's red count: its failed calls only. */
  failedOnly: boolean;
  onFailedOnlyChange: (failedOnly: boolean) => void;
  /** Where its list starts, by position, never later than its latest 8;
   *  50 more moves it. */
  from: number;
  onFrom: (index: number) => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const single = rows.length === 1;
  const selected = single ? rows[0]! : (rows.find((row) => row.call.toolCallId === selectedId) ?? null);
  const status = selected ? rowStatus(selected) : null;
  const meta = runMeta(summary);
  const failedCount = summary.failed;
  const canFilterFailed = !selected && failedCount > 0 && failedCount < summary.count;
  const filteringFailed = canFilterFailed && failedOnly;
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
                onClick={() => onFailedOnlyChange(!filteringFailed)}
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
        <ToolCallDetails row={selected} className="px-2 pb-2" layout="sheet" />
      ) : (
        <SheetList rows={rows} failedOnly={filteringFailed} from={from} onFrom={onFrom} onSelect={setSelectedId} />
      )}
    </BottomSheet>
  );
}

// Memoised: the transcript re-renders on every streaming delta.
export const ToolRun = memo(ToolRunImpl);
