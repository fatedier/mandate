import { memo, useCallback, useEffect, useMemo, useRef, useState, useLayoutEffect, type KeyboardEvent, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { NavButton } from "@/components/NavButton";
import { Infinity as InfinityIcon, MoreHorizontal, Plus, Search, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { LabelField } from "@/components/LabelField";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useKnownLabels } from "@/lib/known-labels";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PillTabs } from "@/components/PillTabs";
import { InlineError } from "@/components/ViewState";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import { useThreadDots } from "@/hooks/useThreadDots";
import { dutyMark } from "@/lib/duty";
import { formatCalendarDate, formatRelativeTime } from "@/lib/format";
import { threadHref } from "@/lib/worker-href";
import { cn } from "@/lib/utils";
import { useHasPaneHeaderTitleSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { PaneHeaderTabs } from "@/shell/PaneHeaderTabs";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { useThreadsListStore } from "@/store/threads-list";
import type { ArchivedThreadDto, ThreadLabelDto } from "@shared/api/agents";
import type { ThreadDot } from "@shared/thread-dot";
import { ArchiveThreadDialog } from "./ArchiveThreadDialog";
import { DeleteArchivedThreadsDialog, DeleteThreadDialog } from "./DeleteThreadDialogs";
import { ClearThreadFilters, ThreadFilterBar, ThreadFilterPhone } from "./ThreadFilters";
import { ThreadLabelChips } from "./ThreadLabels";
import { ThreadPreviewPane } from "./ThreadPreviewPane";
import { useProjectFilterFromAddress } from "./thread-filter-address";
import { fitCount, listedThreads, matchesFilters, matchesQuery, type ListedThread, type ThreadsTab } from "./thread-list";

/** Container width at which Threads switches from a single-column table to a
 *  master-detail workbench (left compact thread list + right live preview),
 *  matching BookmarksPage and CanvasesPage. */
const SPLIT_MIN_WIDTH = 896;
/** Container width at which desktop Threads lifts its filters and search into
 *  the single-band PaneHeader instead of rendering a separate filter strip. */
const INLINE_HEADER_MIN_WIDTH = 1040;
/** Estimated sidebar width used only before ResizeObserver reports a live box
 *  width (SSR / jsdom). */
const FALLBACK_SIDEBAR_WIDTH = 240;

function useContainerWidth(ref: React.RefObject<HTMLDivElement | null>): number {
  const [width, setWidth] = useState(() => (typeof window !== "undefined" ? Math.max(0, window.innerWidth - FALLBACK_SIDEBAR_WIDTH) : 1200));
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const next = Math.round(el.getBoundingClientRect().width);
      if (next > 0) setWidth((prev) => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

type BatchedMeasureRead = () => (() => void) | null;

/** Single shared ResizeObserver across all thread rows that batches every
 *  geometry read before running any React state commits, eliminating per-row
 *  observer allocations and read/write layout thrashing during resizes. */
const sharedRowObserver = (() => {
  const handlers = new Map<Element, BatchedMeasureRead>();
  let observer: ResizeObserver | null = null;
  const ensure = (): ResizeObserver | null => {
    if (observer) return observer;
    if (typeof ResizeObserver === "undefined") return null;
    observer = new ResizeObserver((entries) => {
      const commits: Array<() => void> = [];
      for (const entry of entries) {
        const commit = handlers.get(entry.target)?.();
        if (commit) commits.push(commit);
      }
      for (const commit of commits) commit();
    });
    return observer;
  };
  return {
    observe(el: Element, read: BatchedMeasureRead): () => void {
      const ro = ensure();
      if (!ro) return () => {};
      handlers.set(el, read);
      ro.observe(el);
      return () => {
        handlers.delete(el);
        ro.unobserve(el);
        if (handlers.size === 0 && observer) {
          observer.disconnect();
          observer = null;
        }
      };
    }
  };
})();

/** How many of a thread's projects a desktop row names at most, before it counts the rest. */
const PROJECTS_SHOWN = 2;
/** The room a row keeps for "+N" after what it names. */
const MORE_WIDTH = 24;
/** The columns of a desktop row: checkbox, thread (with inline labels),
 *  project, and last activity / archived time. Below 45rem (e.g. a 600px split
 *  pane), Project and Time tighten so the title and inline labels keep room. */
const COLUMNS = "grid grid-cols-[0.875rem_minmax(0,1fr)_minmax(0,7rem)_4.25rem] @min-[45rem]:grid-cols-[0.875rem_minmax(0,1fr)_minmax(0,12.5rem)_5rem] items-center gap-3";
const CHECKBOX = "relative z-10 size-3.5 shrink-0 cursor-pointer accent-primary";
const PROJECT_PILL = "rounded-sm bg-sel/70 px-1.5 py-px text-2xs text-muted-foreground";
const BULK_BUTTON_TOUCH = "pointer-coarse:h-8 pointer-coarse:px-2.5";

/**
 * Every manager thread: the open ones on Active, by last activity, and the
 * archived ones on Archived, by when they were archived. The search reads
 * titles, the Label and Project filters narrow the tab shown; a row opens
 * its thread. Rows can be selected, to label several threads or delete
 * several archived ones together. The sidebar lists only the open ones and
 * leads here.
 */
export function ThreadsListPage() {
  useProjectFilterFromAddress();
  const navigate = useNavigate();
  const containerRef = useRef<HTMLDivElement>(null);
  const phone = useIsMobile();
  const containerWidth = useContainerWidth(containerRef);
  const split = !phone && containerWidth >= SPLIT_MIN_WIDTH;
  const hasTitleSlot = useHasPaneHeaderTitleSlot();
  const tabsInHeader = !phone && hasTitleSlot;
  const inlineHeaderControls = tabsInHeader && containerWidth >= INLINE_HEADER_MIN_WIDTH;
  const [previewState, setPreviewState] = useState<{
    id: string | null;
    tab: ThreadsTab;
    ids: readonly string[];
  }>({ id: null, tab: useThreadsListStore.getState().tab, ids: [] });
  const threads = useManagerThreadsStore((s) => s.threads);
  const archived = useManagerThreadsStore((s) => s.archived);
  // Whether each list has arrived: the open threads come with the stream,
  // the archived ones are read. Until then nothing is said to be empty.
  const openRead = useManagerThreadsStore((s) => s.loaded);
  const archivedRead = useManagerThreadsStore((s) => s.archivedLoaded);
  const archivedUnread = useManagerThreadsStore((s) => s.archivedReadFailed);
  const tab = useThreadsListStore((s) => s.tab);
  const filters = useThreadsListStore((s) => s.filters);
  const [query, setQuery] = useState("");
  const [deletingAll, setDeletingAll] = useState(false);
  // The rows ticked, and on a phone whether there is anything to tick: its
  // checkboxes show only after Select.
  const [selected, setSelected] = useState<ReadonlySet<string>>(NONE);
  const [selecting, setSelecting] = useState(false);
  // A dialog of the selection's gives focus back to the bar's button, which
  // has gone with the rows it acted on: focus then goes to the search, not
  // to the page. Not on a touch screen, where a focused field brings up the
  // keyboard for nothing.
  const searchRef = useRef<HTMLInputElement>(null);
  const keepFocus = () => requestAnimationFrame(() => {
    if (window.matchMedia?.("(pointer: coarse)").matches) return;
    const active = document.activeElement;
    if (!active || active === document.body || !active.isConnected) searchRef.current?.focus();
  });
  // The threads a dialog was opened for, as they were when it was asked: as
  // they go, their rows leave the list and the selection with them, and the
  // dialog stays the one it was until it is done.
  const [deleting, setDeleting] = useState<ArchivedThreadDto[] | null>(null);
  const [archiving, setArchiving] = useState<readonly string[] | null>(null);
  const dots = useThreadDots();
  const now = useNow();
  const effectiveFilters = useMemo(
    () => (tab === "active" ? filters : { ...filters, longLived: false }),
    [tab, filters]
  );
  const all = useMemo(() => listedThreads(threads.values(), archived, tab), [threads, archived, tab]);
  const shown = useMemo(() => all.filter((thread) => matchesQuery(thread, query) && matchesFilters(thread, effectiveFilters)), [all, query, effectiveFilters]);
  const tabs = [
    { id: "active" as const, label: "Active", ...(openRead ? { count: threads.size } : {}) },
    { id: "archived" as const, label: "Archived", ...(archivedRead ? { count: archived.length } : {}) }
  ];
  const read = tab === "active" ? openRead : archivedRead;
  const when = (thread: ListedThread) => (thread.archived ? formatCalendarDate(thread.at, now) : formatRelativeTime(thread.at, now));
  // The selection is of rows shown: one narrowed away, archived or deleted
  // elsewhere, or left behind by a change of tab is dropped, for good.
  const chosen = shown.filter((thread) => selected.has(thread.id));
  if (chosen.length !== selected.size) setSelected(new Set(chosen.map((thread) => thread.id)));
  const selectable = !phone || selecting;
  const toggle = useCallback((id: string) => setSelected((held) => {
    const next = new Set(held);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const openThread = useCallback((id: string) => {
    void navigate(threadHref(id));
  }, [navigate]);
  // The head's box: every row shown, or none once any is ticked.
  const toggleAll = () => setSelected(chosen.length > 0 ? NONE : new Set(shown.map((thread) => thread.id)));
  const dotFor = (thread: ListedThread): ThreadDot => {
    if (thread.archived) return "idle";
    const raw = dots.get(thread.id) ?? "idle";
    const full = threads.get(thread.id);
    return full ? dutyMark(full, raw) : raw;
  };
  const hasActiveFilter = query.trim() !== "" || effectiveFilters.labels.length > 0 || effectiveFilters.projects.length > 0 || Boolean(effectiveFilters.longLived);
  const longLivedSelected = tab === "active" ? chosen.filter((thread) => thread.longLived).length : 0;
  const anySelected = chosen.length > 0;
  const shownIds = useMemo(() => shown.map((thread) => thread.id), [shown]);

  // Pin the initial automatic selection and preserve cursor position when the
  // previewed thread disappears (archived, deleted, or narrowed away on the
  // same tab) so background live updates to other threads never yank the
  // reader's active preview away.
  let resolvedPreviewId: string | null = previewState.id;
  if (split && read) {
    if (shown.length === 0) {
      resolvedPreviewId = null;
    } else if (previewState.tab === tab && previewState.id !== null && shown.some((thread) => thread.id === previewState.id)) {
      resolvedPreviewId = previewState.id;
    } else {
      let nextId: string = shown[0]!.id;
      if (previewState.tab === tab && previewState.id !== null) {
        const oldIdx = previewState.ids.indexOf(previewState.id);
        if (oldIdx !== -1) {
          const surviving = new Set(shownIds);
          const neighbor = previewState.ids.slice(oldIdx + 1).find((id) => surviving.has(id))
            ?? [...previewState.ids.slice(0, oldIdx)].reverse().find((id) => surviving.has(id));
          if (neighbor) nextId = neighbor;
        }
      }
      resolvedPreviewId = nextId;
    }
    const idsChanged = previewState.ids.length !== shownIds.length
      || previewState.ids.some((id, index) => id !== shownIds[index]);
    if (previewState.id !== resolvedPreviewId || previewState.tab !== tab || idsChanged) {
      setPreviewState({ id: resolvedPreviewId, tab, ids: shownIds });
    }
  }

  const setPreviewId = useCallback((id: string | null) => {
    setPreviewState({ id, tab, ids: shownIds });
  }, [tab, shownIds]);

  const activeWideThread = split && resolvedPreviewId !== null
    ? (shown.find((thread) => thread.id === resolvedPreviewId) ?? shown[0] ?? null)
    : null;
  const activeWideIndex = activeWideThread ? shown.findIndex((thread) => thread.id === activeWideThread.id) : -1;

  const selectByIndex = useCallback((nextIndex: number, listRoot?: HTMLElement | null) => {
    const target = shown[nextIndex];
    if (!target) return;
    setPreviewId(target.id);
    if (!listRoot) return;
    const button = [...listRoot.querySelectorAll<HTMLElement>("[data-select-thread]")]
      .find((el) => el.dataset.selectThread === target.id);
    button?.focus();
    button?.scrollIntoView?.({ block: "nearest" });
  }, [shown, setPreviewId]);

  const handleSplitListKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (!split || shown.length === 0) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT")) return;
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const nextIndex = activeWideIndex === -1
      ? 0
      : Math.max(0, Math.min(shown.length - 1, activeWideIndex + delta));
    selectByIndex(nextIndex, event.currentTarget);
  }, [activeWideIndex, selectByIndex, shown.length, split]);
  const rowProps = (thread: ListedThread) => ({
    thread, dot: dotFor(thread), when: when(thread), anySelected,
    ...(selectable ? { selected: selected.has(thread.id), onToggle: toggle } : {})
  });
  const allBox = (
    <input
      type="checkbox"
      data-slot="threads-select-all"
      aria-label="Select all"
      className={CHECKBOX}
      checked={chosen.length > 0 && chosen.length === shown.length}
      ref={(box) => { if (box) box.indeterminate = chosen.length > 0 && chosen.length < shown.length; }}
      onChange={toggleAll}
    />
  );
  const renderSelectionBar = (fullWidthSplit = false) => (
    <div
      data-slot="threads-selection-bar"
      className={cn(
        "flex min-h-10 shrink-0 flex-wrap items-center gap-2 border-b border-border-soft bg-[color-mix(in_oklab,var(--status-review)_8%,var(--panel))] py-1.5 text-xs pointer-coarse:h-auto",
        fullWidthSplit ? "px-4 md:px-6" : "sticky top-0 z-20 px-3.5",
        phone && "mb-2 rounded-lg border"
      )}
    >
      {!phone && allBox}
      <span data-slot="threads-selected-count" className="mr-1 font-medium tabular-nums text-foreground">
        {chosen.length} selected
        {longLivedSelected > 0 && (
          <span data-slot="threads-selected-long-lived" className="ml-1.5 font-normal text-muted-foreground">· {longLivedSelected} long-lived</span>
        )}
      </span>
      <BulkLabel disabled={chosen.length === 0} threadIds={chosen.map((thread) => thread.id)} />
      {tab === "active" && <BulkLongLived disabled={chosen.length === 0} chosen={chosen} />}
      {tab === "active"
        ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className={BULK_BUTTON_TOUCH}
            disabled={chosen.length === 0}
            onClick={() => setArchiving(chosen.map((thread) => thread.id))}
          >
            Archive…
          </Button>
        )
        : (
          <Button
            type="button"
            variant="soft-destructive"
            size="xs"
            className={BULK_BUTTON_TOUCH}
            disabled={chosen.length === 0}
            onClick={() => setDeleting(archived.filter((thread) => selected.has(thread.id)))}
          >
            Delete…
          </Button>
        )}
      {!phone && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => setSelected(NONE)}
          className="ml-auto text-muted-foreground hover:text-foreground"
        >
          Clear
        </Button>
      )}
      {phone && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          className={cn("ml-auto", BULK_BUTTON_TOUCH)}
          onClick={() => { setSelecting(false); setSelected(NONE); }}
        >
          Done
        </Button>
      )}
    </div>
  );

  let body;
  if (!read) {
    // Not known yet: no row, and no sentence that there are none.
    body = null;
  } else if (all.length === 0) {
    body = <p data-slot="threads-empty" className="rounded-lg border border-border-soft bg-panel px-6 py-16 text-center text-sm text-muted-foreground">{tab === "active" ? "No active threads." : "No archived threads."}</p>;
  } else if (shown.length === 0) {
    body = (
      <div data-slot="threads-empty" className="flex flex-col items-center gap-2 rounded-lg border border-border-soft bg-panel px-6 py-16 text-center text-sm text-muted-foreground">
        <p>No threads match.</p>
        {(effectiveFilters.labels.length > 0 || effectiveFilters.projects.length > 0 || Boolean(effectiveFilters.longLived)) && <ClearThreadFilters />}
      </div>
    );
  } else if (phone) {
    body = (
      <div data-slot="threads-list" className="flex flex-col overflow-clip rounded-lg border border-border-soft bg-panel">
        {shown.map((thread) => <PhoneRow key={thread.id} {...rowProps(thread)} />)}
      </div>
    );
  } else {
    body = (
      <div data-slot="threads-list" className="@container flex flex-col overflow-clip rounded-lg border border-border-soft bg-panel">
        {/* With rows selected, what can be done with them stands where the
            column heads were. */}
        {chosen.length > 0 ? renderSelectionBar(false) : (
          <div
            data-slot="threads-head"
            className={cn(
              COLUMNS,
              "sticky top-0 z-20 h-8 shrink-0 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-3.5 text-2xs font-medium text-faint"
            )}
          >
            {allBox}
            {["Thread", "Project", tab === "active" ? "Last activity" : "Archived"].map((head, index) => (
              <span
                key={head}
                data-slot="threads-head-cell"
                className={cn("truncate", index === 0 && tab === "active" && "pl-[18px]", index === 2 && "text-right")}
              >
                {head}
              </span>
            ))}
          </div>
        )}
        {shown.map((thread) => <DesktopRow key={thread.id} {...rowProps(thread)} />)}
      </div>
    );
  }

  const archivedPreviewTarget = activeWideThread?.archived
    ? archived.find((item) => item.id === activeWideThread.id) ?? null
    : null;
  const showSplitWorkbench = split && read && shown.length > 0 && activeWideThread !== null;

  const searchBox = (
    <label
      className={cn(
        "flex items-center gap-1.5 rounded-md border border-field-border bg-field px-2 text-xs transition-colors focus-within:border-ring pointer-coarse:h-9",
        inlineHeaderControls ? "h-7 w-44 xl:w-48" : "h-7 w-52 max-md:order-last max-md:h-9 max-md:w-full max-md:basis-full"
      )}
    >
      <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
      <input
        type="search"
        ref={searchRef}
        aria-label="Search threads"
        placeholder="Search threads"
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
      {query && (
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
      )}
    </label>
  );

  return (
    <div ref={containerRef} data-slot="threads-page" className="flex min-h-0 w-full flex-1 flex-col">
      <PaneHeaderTitle>
        {tabsInHeader ? (
          <PaneHeaderTabs
            title="Threads"
            items={tabs}
            value={tab}
            onChange={(next: ThreadsTab) => useThreadsListStore.getState().setTab(next)}
            aria-label="Threads"
          />
        ) : (
          <div className="flex min-w-0 items-baseline gap-2">
            <h1 className="truncate text-sm font-semibold text-foreground">Threads</h1>
          </div>
        )}
      </PaneHeaderTitle>
      <PaneHeaderActions>
        <div className="flex items-center gap-1.5">
          {inlineHeaderControls && (
            <>
              <ThreadFilterBar threads={all} tab={tab} />
              {searchBox}
              <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border-soft" />
            </>
          )}
          <Button
            variant="outline"
            size="xs"
            data-slot="new-thread-trigger"
            onClick={(e) => useNewThreadDialogStore.getState().openDialog(e.currentTarget)}
          >
            <Plus className="h-3.5 w-3.5" aria-hidden />
            New thread
          </Button>
          {tab === "archived" && archived.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-xs" aria-label="Archived thread actions" className="text-chrome">
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem variant="destructive" onSelect={() => setDeletingAll(true)}>
                  <Trash2 className="h-4 w-4" />
                  Delete all archived threads…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </PaneHeaderActions>
      {!inlineHeaderControls && (
        <div
          data-slot="threads-toolbar"
          className={cn(
            "shrink-0 px-4",
            showSplitWorkbench ? "border-b border-border-soft py-1.5 md:px-6" : "pb-2.5 md:px-8",
            tabsInHeader ? "pt-1.5" : "pt-1"
          )}
        >
          <div className={cn("mx-auto flex w-full flex-wrap items-center gap-x-2.5 gap-y-2", !showSplitWorkbench && "max-w-[1040px]")}>
            {!tabsInHeader && (
              <>
                <PillTabs aria-label="Threads" items={tabs} value={tab} onChange={(next: ThreadsTab) => useThreadsListStore.getState().setTab(next)} />
                <span className="flex-1" />
              </>
            )}
            {phone ? <ThreadFilterPhone threads={all} tab={tab} /> : <ThreadFilterBar threads={all} tab={tab} />}
            {tabsInHeader && <span className="flex-1" />}
            {phone && !selecting && all.length > 0 && (
              <Button type="button" variant="outline" size="xs" className={BULK_BUTTON_TOUCH} onClick={() => setSelecting(true)}>
                Select
              </Button>
            )}
            {searchBox}
          </div>
        </div>
      )}
      {showSplitWorkbench && chosen.length > 0 && renderSelectionBar(true)}
      {showSplitWorkbench ? (
        <div data-slot="threads-split" className="flex min-h-0 flex-1 overflow-hidden">
          <div
            data-slot="threads-list"
            onKeyDown={handleSplitListKeyDown}
            className="flex min-h-0 w-[22.5rem] xl:w-[24rem] shrink-0 flex-col overflow-hidden border-r border-border-soft bg-panel/40"
          >
            {tab === "archived" && archivedUnread && (
              <div className="border-b border-border-soft px-3.5 py-2">
                <InlineError onRetry={() => { void useManagerThreadsStore.getState().loadArchived(); }}>
                  Couldn't load the archived threads.
                </InlineError>
              </div>
            )}
            <div
              data-slot="threads-split-head"
              className="flex h-8 shrink-0 items-center gap-2.5 border-b border-border-soft bg-[color-mix(in_oklab,var(--background)_45%,var(--panel))] px-3.5 text-2xs text-faint"
            >
              {chosen.length === 0 && allBox}
              <span data-slot={hasActiveFilter ? "threads-filter-summary" : undefined} className="truncate tabular-nums">
                {hasActiveFilter
                  ? `Showing ${shown.length} of ${all.length} ${all.length === 1 ? "thread" : "threads"}`
                  : `${shown.length} ${shown.length === 1 ? "thread" : "threads"}`}
                {chosen.length > 0 ? ` · ${chosen.length} selected` : ""}
              </span>
            </div>
            <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
              {shown.map((thread) => (
                <SplitRowCard
                  key={thread.id}
                  {...rowProps(thread)}
                  active={thread.id === activeWideThread.id}
                  onSelect={setPreviewId}
                  onOpen={openThread}
                />
              ))}
            </div>
          </div>
          <ThreadPreviewPane
            thread={activeWideThread}
            dot={dotFor(activeWideThread)}
            when={when(activeWideThread)}
            canPrev={activeWideIndex > 0}
            canNext={activeWideIndex >= 0 && activeWideIndex < shown.length - 1}
            onPrev={() => selectByIndex(Math.max(0, activeWideIndex - 1))}
            onNext={() => selectByIndex(Math.min(shown.length - 1, activeWideIndex + 1))}
            onArchive={!activeWideThread.archived ? () => setArchiving([activeWideThread.id]) : undefined}
            onDelete={archivedPreviewTarget ? () => setDeleting([archivedPreviewTarget]) : undefined}
          />
        </div>
      ) : (
        <div className={cn("min-h-0 flex-1 overflow-y-auto px-4 pb-6 md:px-8", inlineHeaderControls && "pt-4")}>
          <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-2">
            {/* A phone's bar stands over whatever the list shows, an empty one
                too: Done is the way out of selecting. */}
            {phone && selecting && renderSelectionBar(false)}
            {/* The latest read of the archived threads failed: what is listed
                may be missing some, or nothing was read at all. */}
            {tab === "archived" && archivedUnread && (
              <InlineError className="pb-1" onRetry={() => { void useManagerThreadsStore.getState().loadArchived(); }}>Couldn't load the archived threads.</InlineError>
            )}
            {read && hasActiveFilter && shown.length > 0 && (
              <div data-slot="threads-filter-summary" className="flex items-center justify-between px-0.5 text-xs tabular-nums text-faint">
                <span>Showing {shown.length} of {all.length} {all.length === 1 ? "thread" : "threads"}</span>
              </div>
            )}
            {body}
          </div>
        </div>
      )}
      {archiving && <ArchiveThreadDialog threadIds={archiving} onDone={() => { setArchiving(null); keepFocus(); }} />}
      {deletingAll && <DeleteArchivedThreadsDialog threads={archived} all onDone={() => { setDeletingAll(false); keepFocus(); }} />}
      {/* One thread selected is deleted as from its own page, the page staying. */}
      {deleting?.length === 1 && <DeleteThreadDialog thread={deleting[0]!} stay onDone={() => { setDeleting(null); keepFocus(); }} />}
      {deleting && deleting.length > 1 && <DeleteArchivedThreadsDialog threads={deleting} all={false} onDone={() => { setDeleting(null); keepFocus(); }} />}
    </div>
  );
}

const NONE: ReadonlySet<string> = new Set();
const NO_LABELS: readonly ThreadLabelDto[] = [];

/** Add label, for the selected threads: the label field with nothing on it
 *  yet. What is chosen goes on each thread, one request after another; the
 *  first refusal is said, once. */
function BulkLabel({ threadIds, disabled }: { threadIds: readonly string[]; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const known = useKnownLabels();
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const add = async (name: string) => {
    setOpen(false);
    let refusal: string | null = null;
    for (const threadId of threadIds) {
      const result = await useManagerThreadsStore.getState().addLabel(threadId, name);
      if ("error" in result) refusal ??= result.error;
    }
    if (refusal !== null) toast.error(refusal);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="xs" className={BULK_BUTTON_TOUCH} disabled={disabled}>
          Add label
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 px-2 py-1">
        <LabelField slot="bulk" labels={NO_LABELS} known={known} agentName={agentName} autoFocus onAdd={(name) => { void add(name); }} onRemove={() => {}} />
      </PopoverContent>
    </Popover>
  );
}

/** Bulk toggle for Long-lived on the Active tab: marks unmarked threads, or
 *  unmarks all when every selected thread is already long-lived. */
function BulkLongLived({ chosen, disabled }: { chosen: readonly ListedThread[]; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const allLongLived = chosen.length > 0 && chosen.every((thread) => thread.longLived);
  const nextValue = !allLongLived;
  const apply = async () => {
    if (busy || disabled) return;
    setBusy(true);
    let refusal: string | null = null;
    for (const thread of chosen) {
      if (thread.longLived === nextValue) continue;
      const result = await useManagerThreadsStore.getState().setLongLived(thread.id, nextValue);
      if ("error" in result) refusal ??= result.error;
    }
    setBusy(false);
    if (refusal !== null) toast.error(refusal);
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="xs"
      data-slot="threads-bulk-long-lived"
      className={BULK_BUTTON_TOUCH}
      disabled={disabled || busy}
      onClick={() => { void apply(); }}
    >
      {allLongLived ? "Remove long-lived" : "Mark long-lived"}
    </Button>
  );
}

/** What a row has when it can be selected: on a desktop always, on a phone
 *  after Select. */
interface RowProps {
  thread: ListedThread;
  dot: ThreadDot;
  when: string;
  anySelected?: boolean;
  selected?: boolean;
  onToggle?: (id: string) => void;
}

/** A row's checkbox, named for its thread. */
function RowBox({ thread, selected, onToggle, className }: { thread: ListedThread; selected: boolean; onToggle: (id: string) => void; className?: string }) {
  return <input type="checkbox" data-slot="thread-row-select" aria-label={`Select ${thread.title}`} className={cn(CHECKBOX, className)} checked={selected} onChange={() => onToggle(thread.id)} />;
}

const TITLE_GAP = 8;
const LABEL_GAP = 4;

/** The thread's state (dropped on Archived), its title as the link the whole
 *  row answers to, an On duty pill when scheduled, and (on desktop) any labels
 *  inline right beside them. Measuring against the grid-fixed cell width avoids
 *  ResizeObserver feedback loops while protecting at least 60% of the cell for
 *  a long title. */
function TitleCell({ thread, dot, plain = false, inlineLabels = false }: {
  thread: ListedThread; dot: ThreadDot; plain?: boolean; inlineLabels?: boolean;
}) {
  const cellRef = useRef<HTMLSpanElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const dutyRef = useRef<HTMLSpanElement>(null);
  const longLivedRef = useRef<HTMLSpanElement>(null);
  const rulerRef = useRef<HTMLSpanElement>(null);
  const hasLabels = inlineLabels && thread.labels.length > 0;
  const [measured, setMeasured] = useState<{ count: number; maxW: number } | null>(null);

  useLayoutEffect(() => {
    if (!hasLabels) return;
    const cell = cellRef.current;
    const titleEl = titleRef.current;
    const ruler = rulerRef.current;
    if (!cell || !titleEl || !ruler) return;
    return sharedRowObserver.observe(cell, () => {
      const cellW = cell.clientWidth;
      if (cellW <= 0) {
        return () => setMeasured((prev) => (prev === null ? prev : null));
      }
      const markW = thread.archived ? 0 : 10 + TITLE_GAP;
      const dutyW = dutyRef.current ? dutyRef.current.offsetWidth + TITLE_GAP : 0;
      const longLivedW = longLivedRef.current ? longLivedRef.current.offsetWidth + TITLE_GAP : 0;
      const contentW = Math.max(0, cellW - markW - dutyW - longLivedW);
      const titleReserved = Math.min(titleEl.scrollWidth, Math.floor(contentW * 0.6));
      const labelRoom = Math.max(0, contentW - titleReserved - TITLE_GAP);
      const widths = [...ruler.children].map((item) => (item as HTMLElement).offsetWidth);
      const count = fitCount(widths, labelRoom, { gap: LABEL_GAP, more: MORE_WIDTH, counted: false });
      return () => setMeasured((prev) => (prev && prev.count === count && prev.maxW === labelRoom ? prev : { count, maxW: labelRoom }));
    });
  }, [hasLabels, thread.archived, thread.title, thread.duty, thread.longLived, thread.labels]);

  const shownLabels = hasLabels ? thread.labels.slice(0, measured ? measured.count : thread.labels.length) : NO_LABELS;
  const moreLabels = hasLabels ? thread.labels.length - shownLabels.length : 0;

  const titleTone = thread.archived ? "text-[13px] font-normal text-muted-foreground" : "text-[13px] font-medium text-foreground";
  const title: ReactNode = <span ref={titleRef} className="min-w-0 truncate">{thread.title}</span>;
  return (
    <span ref={cellRef} className="flex min-w-0 items-center gap-2">
      {/* Active rows reserve a compact 10px slot matching the header indent
          (10px + 8px gap = 18px) and leave idle rows clean; archived rows drop
          the state slot so titles align flush. */}
      {!thread.archived && <ThreadStateMark dot={dot} compact />}
      {/* The title is cut in a box of its own: the link's must not clip,
          or it would clip the area it stretches over the row. */}
      {plain ? <span data-slot="thread-row-title" className={cn("flex min-w-0", titleTone)}>{title}</span> : (
        <NavButton
          to={threadHref(thread.id)}
          data-slot="thread-row-title"
          // Over the row from where its checkbox ends: the two never share a
          // spot. Above the row's other cells (they are positioned, to be
          // measured), so a click on a label or a project opens the thread too.
          className={cn(
            "flex min-w-0 after:absolute after:inset-y-0 after:right-0 after:left-[var(--row-link-from,0px)] after:z-10 focus-visible:outline-none focus-visible:after:rounded-sm focus-visible:after:ring-1 focus-visible:after:ring-ring",
            titleTone
          )}
        >
          {title}
        </NavButton>
      )}
      {thread.duty && (
        <span ref={dutyRef} data-slot="thread-row-duty" className="shrink-0 rounded-full bg-sel px-[7px] text-[10.5px] leading-[17px] text-muted-foreground">
          On duty
        </span>
      )}
      {thread.longLived && (
        <span
          ref={longLivedRef}
          data-slot="thread-row-long-lived"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--status-review)_var(--pill-mix),transparent)] px-[7px] text-[10.5px] leading-[17px] font-medium text-primary-soft shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--status-review)_var(--pill-border-mix),transparent)]"
        >
          <InfinityIcon aria-hidden className="size-3 shrink-0" />
          Long-lived
        </span>
      )}
      {hasLabels && (
        <span
          data-slot="thread-row-labels"
          style={measured ? { maxWidth: measured.maxW } : undefined}
          className="relative flex min-w-0 shrink-0 items-center gap-1 overflow-hidden"
        >
          <span ref={rulerRef} aria-hidden className="pointer-events-none invisible absolute top-0 left-0 flex gap-1">
            <ThreadLabelChips labels={thread.labels} chipSlot="thread-label-ruler" />
          </span>
          <ThreadLabelChips labels={shownLabels} chipSlot="thread-label" chipClassName="min-w-0 shrink" />
          {moreLabels > 0 && <span data-slot="thread-label-more" className="shrink-0 text-2xs text-faint">+{moreLabels}</span>}
        </span>
      )}
    </span>
  );
}

function renderProjectPills(projects: readonly string[], ruler: boolean): ReactNode {
  return projects.map((project) => (
    <span key={project} data-slot={ruler ? undefined : "thread-row-project"} className={cn(PROJECT_PILL, ruler ? "shrink-0 whitespace-nowrap" : "min-w-0 truncate")}>
      {project}
    </span>
  ));
}

const DesktopRow = memo(function DesktopRow({ thread, dot, when, anySelected = false, selected = false, onToggle }: RowProps) {
  return (
    <div
      data-slot="thread-row"
      data-thread-id={thread.id}
      // The link's area starts past the checkbox's column (padding 0.875rem + box 0.875rem + gap 0.75rem = 2.5rem).
      // `isolate`: the link's area is stacked above the cells of this row only.
      className={cn(COLUMNS, "group/row relative isolate min-h-[44px] shrink-0 border-b border-border-soft px-3.5 py-1.5 transition-colors last:border-b-0 [--row-link-from:2.5rem] hover:bg-sel/60", selected && "bg-sel")}
    >
      <span aria-hidden />
      {/* The box takes every point left of the title's area, the row's full
          height: on a touch screen a 14px box is no target. On fine pointers,
          boxes stay quiet until hovered, focused, or any row is selected. */}
      {onToggle && (
        <label data-slot="thread-row-select-area" className="absolute inset-y-0 left-0 z-10 flex w-(--row-link-from) cursor-pointer items-center pl-3.5">
          <RowBox
            thread={thread}
            selected={selected}
            onToggle={onToggle}
            className={cn(
              "transition-opacity duration-100",
              anySelected || selected
                ? "opacity-100"
                : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100"
            )}
          />
        </label>
      )}
      <TitleCell thread={thread} dot={dot} inlineLabels />
      <FitLine
        slot="thread-row-projects"
        moreSlot="thread-row-project-more"
        items={thread.projects}
        limit={PROJECTS_SHOWN}
        gap={6}
        className="gap-1.5 text-2xs text-faint"
        render={renderProjectPills}
      />
      <span data-slot="thread-row-time" className="truncate text-right text-2xs tabular-nums text-faint">{when}</span>
    </div>
  );
});

/**
 * One line of a row's cell: as many of its items as fit, then how many
 * more, right after them. The items are drawn a second time, unseen, at
 * their own widths; those widths and the cell's say how many to show
 * (fitCount), again whenever the cell's width moves. `limit` names at most
 * that many however much room there is.
 */
function FitLine<T>({ items, limit, gap, slot, moreSlot, className, render }: {
  items: readonly T[];
  limit?: number;
  /** The space between two items, in px: the cell's own gap. */
  gap: number;
  slot: string;
  moreSlot: string;
  className?: string;
  /** Draws these items: `ruler` for the unseen copy that is measured. */
  render(items: readonly T[], ruler: boolean): ReactNode;
}) {
  const cell = useRef<HTMLSpanElement>(null);
  const ruler = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState<number | null>(null);
  const named = limit === undefined ? items.length : Math.min(items.length, limit);
  const counted = items.length > named;
  // fitCount always keeps at least 1 item when non-empty; 0 or 1 item never
  // overflows into "+N", so skip ruler DOM and ResizeObserver registration.
  const needsMeasure = named > 1;
  useLayoutEffect(() => {
    if (!needsMeasure) return;
    const box = cell.current;
    const rule = ruler.current;
    if (!box || !rule) return;
    return sharedRowObserver.observe(box, () => {
      const widths = [...rule.children].map((item) => (item as HTMLElement).offsetWidth);
      const next = fitCount(widths, box.clientWidth, { gap, more: MORE_WIDTH, counted });
      return () => setFit((prev) => (prev === next ? prev : next));
    });
  }, [needsMeasure, items, gap, counted]);
  const shown = Math.min(named, needsMeasure ? (fit ?? named) : named);
  const more = items.length - shown;
  return (
    <span ref={cell} data-slot={slot} className={cn("relative flex min-w-0 items-center overflow-hidden", className)}>
      {needsMeasure && (
        <span ref={ruler} aria-hidden className={cn("pointer-events-none invisible absolute top-0 left-0 flex", className)}>{render(items.slice(0, named), true)}</span>
      )}
      {shown > 0 && render(items.slice(0, shown), false)}
      {more > 0 && <span data-slot={moreSlot} className="shrink-0 text-2xs text-faint">+{more}</span>}
    </span>
  );
}

/** Compact two-line thread card in the left column of Threads' wide
 *  master-detail layout: single click previews in the right pane, double click
 *  or Enter opens the full thread page. */
const SplitRowCard = memo(function SplitRowCard({
  thread,
  dot,
  when,
  active,
  anySelected = false,
  selected = false,
  onToggle,
  onSelect,
  onOpen
}: RowProps & { active: boolean; onSelect: (id: string) => void; onOpen: (id: string) => void }) {
  const titleTone = thread.archived ? "text-[13px] font-normal text-muted-foreground" : "text-[13px] font-medium text-foreground";
  const hasMeta = thread.duty || thread.longLived || thread.projects.length > 0 || thread.labels.length > 0;
  return (
    <div
      data-slot="thread-row"
      data-thread-id={thread.id}
      data-active={active ? "true" : undefined}
      className={cn(
        "group/row relative isolate flex items-start gap-2 border-b border-border-soft px-3.5 py-2.5 transition-colors hover:bg-sel/60",
        active && "bg-sel shadow-[inset_2px_0_0_var(--foreground)]",
        selected && !active && "bg-sel/70"
      )}
    >
      <span aria-hidden className="w-3.5 shrink-0" />
      {onToggle && (
        <label
          data-slot="thread-row-select-area"
          className="absolute inset-y-0 left-0 z-10 flex w-9 cursor-pointer items-start pt-3 pl-3.5"
        >
          <RowBox
            thread={thread}
            selected={selected}
            onToggle={onToggle}
            className={cn(
              "transition-opacity duration-100",
              anySelected || selected
                ? "opacity-100"
                : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100"
            )}
          />
        </label>
      )}
      <NavButton
        to={threadHref(thread.id)}
        data-select-thread={thread.id}
        aria-pressed={active}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
          event.preventDefault();
          onSelect(thread.id);
        }}
        onDoubleClick={() => onOpen(thread.id)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && active) {
            event.preventDefault();
            onOpen(thread.id);
          }
        }}
        className="flex min-w-0 flex-1 flex-col gap-1.5 after:absolute after:inset-y-0 after:right-0 after:left-9 after:z-0 focus-visible:outline-none focus-visible:after:ring-1 focus-visible:after:ring-inset focus-visible:after:ring-ring"
      >
        <span className="flex w-full min-w-0 items-center gap-2">
          {!thread.archived && <ThreadStateMark dot={dot} compact />}
          <span data-slot="thread-row-title" title={thread.title} className={cn("min-w-0 flex-1 truncate", titleTone)}>
            {thread.title}
          </span>
          <span data-slot="thread-row-time" className="shrink-0 text-2xs tabular-nums text-faint">
            {when}
          </span>
        </span>
        {hasMeta && (
          <span
            data-slot="thread-row-meta"
            className={cn("flex w-full max-w-full min-w-0 flex-wrap items-center gap-1 overflow-hidden", !thread.archived && "pl-[18px]")}
          >
            {thread.duty && (
              <span data-slot="thread-row-duty" className="shrink-0 rounded-full bg-sel px-[7px] text-[10.5px] leading-[17px] text-muted-foreground">
                On duty
              </span>
            )}
            {thread.longLived && (
              <span
                data-slot="thread-row-long-lived"
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_oklab,var(--status-review)_var(--pill-mix),transparent)] px-[7px] text-[10.5px] leading-[17px] font-medium text-primary-soft shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--status-review)_var(--pill-border-mix),transparent)]"
              >
                <InfinityIcon aria-hidden className="size-3 shrink-0" />
                Long-lived
              </span>
            )}
            {thread.projects.map((project) => (
              <span
                key={project}
                data-slot="thread-row-project"
                title={project}
                className={cn(PROJECT_PILL, "max-w-full min-w-0 truncate")}
              >
                {project}
              </span>
            ))}
            {thread.labels.length > 0 && (
              <span data-slot="thread-row-labels" className="contents">
                <ThreadLabelChips labels={thread.labels} chipSlot="thread-label" chipClassName="max-w-full min-w-0" />
              </span>
            )}
          </span>
        )}
      </NavButton>
    </div>
  );
});

/** A phone's row: the title and the time, then every label and project,
 *  wrapping. */
const PhoneRow = memo(function PhoneRow({ thread, dot, when, selected = false, onToggle }: RowProps) {
  // While selecting, the whole row is its checkbox's: touching it ticks, it
  // does not open the thread.
  const Row = onToggle ? "label" : "div";
  const metaIndent = onToggle
    ? (thread.archived ? "pl-[22px]" : "pl-[40px]")
    : (!thread.archived && "pl-[18px]");
  return (
    // 44px to touch inside its bottom line: the link's area stops at the border.
    <Row data-slot="thread-row" data-thread-id={thread.id} className={cn("relative flex min-h-[calc(2.75rem+1px)] shrink-0 flex-col justify-center gap-1.5 border-b border-border-soft px-3.5 py-2.5 last:border-b-0", onToggle && "cursor-pointer", selected && "bg-sel")}>
      <div className="flex min-w-0 items-center gap-2">
        {onToggle && <RowBox thread={thread} selected={selected} onToggle={onToggle} />}
        <span className="min-w-0 flex-1"><TitleCell thread={thread} dot={dot} plain={Boolean(onToggle)} /></span>
        <span data-slot="thread-row-time" className="shrink-0 text-2xs tabular-nums text-faint">{when}</span>
      </div>
      {(thread.labels.length > 0 || thread.projects.length > 0) && (
        <div data-slot="thread-row-meta" className={cn("flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1", metaIndent)}>
          <ThreadLabelChips labels={thread.labels} />
          {thread.projects.map((project) => <span key={project} data-slot="thread-row-project" className={PROJECT_PILL}>{project}</span>)}
        </div>
      )}
    </Row>
  );
});
