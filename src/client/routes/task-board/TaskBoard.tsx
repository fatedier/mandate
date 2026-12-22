import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { toast } from "sonner";
import { ArrowLeft, Check, MoreHorizontal, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { PillTabs } from "@/components/PillTabs";
import { LoadingLine, StateMessage } from "@/components/ViewState";
import { confirmAction } from "@/components/confirm-action";
import { useElementWidth } from "@/hooks/useElementWidth";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useNow } from "@/hooks/useNow";
import { FILTER_CLEAR } from "@/lib/filter-parts";
import { formatRelativeTime } from "@/lib/format";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { cn } from "@/lib/utils";
import { PaneHeaderTabs } from "@/shell/PaneHeaderTabs";
import { useHasPaneHeaderActionsSlot, useHasPaneHeaderTitleSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useTaskBoardStore, type TaskBoardView } from "@/store/task-board";
import { errorText } from "@shared/error-text";
import type { TaskDto, TaskStatus } from "@shared/api/task-board";
import { boardOffered } from "./board-layout";
import { BoardView } from "./BoardView";
import { DueView } from "./DueView";
import { ListView } from "./ListView";
import { NewTaskDialog } from "./NewTaskDialog";
import { TaskDetail } from "./TaskDetail";
import { TaskStatusIcon } from "./TaskStatusIcon";
import { isOpen, localDay, matchesFilters, matchesSearch } from "./task-format";
import { ClearFilters, TaskFilterBar, TaskFilterPhone } from "./TaskFilters";

const VIEWS: ReadonlyArray<{ id: TaskBoardView; label: string }> = [
  { id: "board", label: "Board" },
  { id: "list", label: "List" },
  { id: "due", label: "Due" }
];
/** The views of a page with no room for a board. */
const WITHOUT_BOARD = VIEWS.filter((v) => v.id !== "board");

const EMPTY: readonly TaskDto[] = [];

/** What a click in the view is for, when it lands on one: a card or a row
 *  opens its task, a control does its own thing. */
const CLICKABLE = 'a, button, input, textarea, select, label, [role="button"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"]';

/**
 * The owner's tasks, in either of their homes (the Tasks page, a tab in the
 * personal agent's panel): Board, List or Due, a search, New task; Cancelled
 * and Recently deleted behind the footer. On the Tasks page the task opened
 * shows beside the view (on a phone, in its place); the panel opens a task
 * in a tab of its own and names none here.
 */
export function TaskBoard({ selected, onSelect, held, inPageHeader = false }: {
  /** The task open here, from the home's address; null where the home opens
   *  tasks elsewhere. */
  selected: string | null;
  /** A task chosen (a card, a row, one just made), or null to close the one open. */
  onSelect: (id: string | null) => void;
  /** The search and Show cancelled, held by a home whose board comes and
   *  goes while they should stay (the panel's tab); absent, the board's own. */
  held?: { query: string; showCancelled: boolean; set: (change: { query?: string; showCancelled?: boolean }) => void };
  /** True on the standalone /tasks page so desktop views and controls lift
   *  into the single-band PaneHeader instead of stacking a second toolbar. */
  inPageHeader?: boolean;
}) {
  const board = useTaskBoardStore((s) => s.tasks);
  const deleted = useTaskBoardStore((s) => s.deleted);
  const phone = useIsMobile();
  const hasTitleSlot = useHasPaneHeaderTitleSlot();
  const hasActionsSlot = useHasPaneHeaderActionsSlot();
  const inHeader = inPageHeader && !phone && hasTitleSlot && hasActionsSlot;
  const [rowRef, rowWidth] = useElementWidth<HTMLDivElement>();
  // When the standalone desktop pane has room, filters and search sit right
  // inside the 52px PaneHeader (single band); narrower desktop panes drop them
  // onto a slim strip below so nothing overflows horizontally.
  const inlineControlsInHeader = inHeader && (rowWidth === 0 || rowWidth >= 860);
  // The board chosen stays chosen; a page with no room for it shows List.
  const withBoard = boardOffered(phone, rowWidth);
  const kept = useTaskBoardStore((s) => s.view);
  const view = kept === "board" && !withBoard ? "list" : kept;
  const setView = useTaskBoardStore((s) => s.setView);
  const fetchDeleted = useTaskBoardStore((s) => s.fetchDeleted);
  const patch = useTaskBoardStore((s) => s.patch);
  const removeAllDone = useTaskBoardStore((s) => s.removeAllDone);
  const filters = useTaskBoardStore((s) => s.filters);
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const now = useNow();
  const [ownQuery, setOwnQuery] = useState("");
  const [ownShowCancelled, setOwnShowCancelled] = useState(false);
  const query = held ? held.query : ownQuery;
  const setQuery = (next: string) => (held ? held.set({ query: next }) : setOwnQuery(next));
  const showCancelled = held ? held.showCancelled : ownShowCancelled;
  const setShowCancelled = (next: boolean) => (held ? held.set({ showCancelled: next }) : setOwnShowCancelled(next));
  const [showDeleted, setShowDeleted] = useState(false);
  const [creating, setCreating] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const onSelectRef = useRef(onSelect);
  useLayoutEffect(() => { onSelectRef.current = onSelect; });
  const handleOpenTask = useCallback((id: string) => onSelectRef.current(id), []);

  // What was deleted is not on the board the stream sends: read here, and
  // again whenever the stream comes back (deletes and purges it missed).
  useEffect(() => {
    const read = () => { void fetchDeleted().catch(() => {}); };
    read();
    window.addEventListener("mandate:sse-open", read);
    return () => window.removeEventListener("mandate:sse-open", read);
  }, [fetchDeleted]);

  const all = useMemo(() => (board ? [...board.values()] : EMPTY), [board]);
  const today = localDay(now);
  const filtering = filters.labels.length > 0 || filters.due.length > 0;
  const trimmedQuery = query.trim();
  const searching = trimmedQuery.length > 0;
  const tasks = useMemo(() => all.filter((t) => matchesSearch(t, query) && matchesFilters(t, filters, today)), [all, query, filters, today]);
  const open = all.filter(isOpen).length;
  const cancelled = tasks.filter((t) => t.status === "cancelled").length;
  const selectedTask = selected && board?.has(selected) ? selected : null;
  const fail = (err: unknown) => { toast.error(errorText(err)); };
  // A click on the view's empty space closes the open task. Not one that
  // ends a text selection, nor one in something drawn outside the view (a
  // menu's or a dialog's layer reaches here through React only).
  const closeOnEmptySpace = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (!event.currentTarget.contains(target) || target.closest(CLICKABLE)) return;
    if (window.getSelection()?.isCollapsed === false) return;
    onSelect(null);
  };
  const move = (id: string, status: TaskStatus) => { void patch(id, { status }).catch(fail); };
  const deleteAllDone = async () => {
    const done = all.filter((t) => t.status === "done").length;
    if (!(await confirmAction({
      title: `Delete ${done} done tasks?`,
      description: "They move to Recently deleted. Their threads stay as they are.",
      confirmLabel: "Delete"
    }))) return;
    await removeAllDone().catch(fail);
  };

  if (phone && selectedTask) {
    return (
      <div data-slot="task-board-home" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <TaskDetail key={selectedTask} taskId={selectedTask} agentName={agentName} now={now} onClose={() => onSelect(null)} drill />
      </div>
    );
  }
  const rows = { selected: selectedTask, agentName, now, onOpen: handleOpenTask };
  let body;
  if (showDeleted) {
    body = <DeletedList tasks={[...deleted.values()]} query={query} now={now} onBack={() => setShowDeleted(false)} />;
  } else if (board === null) {
    body = <LoadingLine className="px-4 py-6 md:px-6" />;
  } else if (all.length === 0) {
    body = (
      <div data-slot="tasks-empty" className="flex flex-1 items-center justify-center px-6 py-12">
        <StateMessage title="No tasks yet" className="items-center text-center">
          Create one with New task, or ask {agentName} to note one down.
        </StateMessage>
      </div>
    );
  } else if ((filtering || searching) && tasks.filter((t) => (view === "due" ? isOpen(t) : t.status !== "cancelled" || showCancelled)).length === 0) {
    body = (
      <div data-slot="tasks-filtered-empty" className="flex flex-1 items-center justify-center px-6 py-12">
        <StateMessage
          title={filtering ? "No tasks match these filters." : `No tasks match “${trimmedQuery}”.`}
          className="items-center text-center"
          action={(
            <div className="flex items-center justify-center gap-3 pointer-coarse:gap-6">
              {filtering && <ClearFilters className="hit relative" />}
              {searching && (
                <button
                  type="button"
                  className={cn(FILTER_CLEAR, "hit relative")}
                  onClick={() => setQuery("")}
                >
                  Clear search
                </button>
              )}
            </div>
          )}
        />
      </div>
    );
  } else if (view === "board") {
    body = <BoardView tasks={tasks} showCancelled={showCancelled} {...rows} onMove={move} onDeleteAllDone={() => { void deleteAllDone(); }} />;
  } else if (view === "list") {
    body = <ListView tasks={tasks} showCancelled={showCancelled} bounded={!selectedTask} {...rows} />;
  } else {
    body = <DueView tasks={tasks} bounded={!selectedTask} {...rows} />;
  }

  const searchBox = (
    <label
      className={cn(
        "flex items-center gap-1.5 rounded-md border border-field-border bg-field px-2.5 text-xs focus-within:border-ring pointer-coarse:h-9",
        phone ? "h-9 min-w-0 flex-1" : "h-7 w-44 px-2 xl:w-48"
      )}
    >
      <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
      <input
        ref={searchInputRef}
        type="search"
        aria-label="Search tasks"
        placeholder="Search tasks"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-faint [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            setQuery("");
            searchInputRef.current?.focus();
          }}
          className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-faint hover:bg-sel hover:text-foreground"
        >
          <X aria-hidden className="size-3.5" />
        </button>
      )}
    </label>
  );

  const hasBoardOptions = cancelled > 0 || deleted.size > 0 || showCancelled;
  const boardOptionsMenu = hasBoardOptions ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={phone ? "icon-sm" : "icon-xs"}
          data-slot="tasks-more"
          aria-label="Board options"
          title="Board options"
          className="shrink-0 text-chrome hover:text-foreground"
        >
          <MoreHorizontal aria-hidden className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-slot="tasks-more-menu">
        {(cancelled > 0 || showCancelled) && (
          <DropdownMenuItem onSelect={() => { setShowDeleted(false); setShowCancelled(!showCancelled); }}>
            <TaskStatusIcon status="cancelled" />
            <span>{showCancelled ? "Hide cancelled" : "Show cancelled"}</span>
            {showCancelled && <Check aria-hidden className="size-3.5 text-foreground" />}
            <span className="ml-auto pl-3 text-2xs tabular-nums text-faint">{cancelled}</span>
          </DropdownMenuItem>
        )}
        {deleted.size > 0 && (
          <DropdownMenuItem onSelect={() => setShowDeleted(true)}>
            <Trash2 aria-hidden />
            <span>Recently deleted</span>
            <span className="ml-auto pl-3 text-2xs tabular-nums text-faint">{deleted.size}</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;

  const newTaskButton = (
    <Button
      type="button"
      variant="outline"
      size={phone ? "sm" : "xs"}
      className="shrink-0 gap-1"
      onClick={() => setCreating(true)}
    >
      <Plus aria-hidden className="size-3.5" />New task
    </Button>
  );

  const selectView = (next: TaskBoardView) => {
    setShowDeleted(false);
    setView(next);
  };

  return (
    <div data-slot="task-board-home" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {inHeader ? (
        <>
          <PaneHeaderTitle>
            <div className="flex min-w-0 items-center gap-2.5">
              <PaneHeaderTabs
                title="Tasks"
                role="nav"
                aria-label="Tasks view"
                items={withBoard ? VIEWS : WITHOUT_BOARD}
                value={showDeleted ? ("" as TaskBoardView) : view}
                onChange={selectView}
              />
              {board !== null && (
                <span className="hidden shrink-0 text-xs tabular-nums text-faint @min-[42rem]:inline">
                  · {open} open
                </span>
              )}
            </div>
          </PaneHeaderTitle>
          <PaneHeaderActions>
            <div className="flex items-center gap-2">
              {inlineControlsInHeader && <TaskFilterBar tasks={all} />}
              {inlineControlsInHeader && searchBox}
              {newTaskButton}
              {boardOptionsMenu}
            </div>
          </PaneHeaderActions>
          {!inlineControlsInHeader && (
            <div data-slot="tasks-toolbar" className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-border-soft px-4 py-1.5 md:px-6">
              <TaskFilterBar tasks={all} />
              <span className="flex-1" />
              {searchBox}
            </div>
          )}
        </>
      ) : phone ? (
        <div data-slot="tasks-toolbar" className="flex shrink-0 flex-col gap-2 border-b border-border-soft px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <PillTabs role="nav" aria-label="Tasks view" items={withBoard ? VIEWS : WITHOUT_BOARD} value={view} onChange={selectView} />
            {board !== null && <span className="shrink-0 text-xs tabular-nums text-faint">{open} open</span>}
            <span className="flex-1" />
            {newTaskButton}
            {boardOptionsMenu}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            {searchBox}
            <TaskFilterPhone tasks={all} />
          </div>
        </div>
      ) : (
        <div data-slot="tasks-toolbar" className="flex min-h-[49px] shrink-0 flex-wrap items-center gap-x-2.5 gap-y-2 border-b border-border-soft px-4 py-2.5 md:px-6">
          <PillTabs role="nav" aria-label="Tasks view" items={withBoard ? VIEWS : WITHOUT_BOARD} value={view} onChange={selectView} />
          {board !== null && <span className="text-xs tabular-nums text-faint">{open} open</span>}
          <span className="flex-1" />
          <TaskFilterBar tasks={all} />
          {searchBox}
          {newTaskButton}
          {boardOptionsMenu}
        </div>
      )}
      <div ref={rowRef} className="relative flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col" onClick={selectedTask ? closeOnEmptySpace : undefined}>
          {body}
        </div>
        {selectedTask && (
          <TaskDetail
            key={selectedTask}
            taskId={selectedTask}
            agentName={agentName}
            now={now}
            onClose={() => onSelect(null)}
            overlay={view === "board" && !showDeleted}
            rowWidth={rowWidth}
          />
        )}
      </div>
      {creating && <NewTaskDialog agentName={agentName} onDone={(id) => { setCreating(false); if (id) onSelect(id); }} />}
    </div>
  );
}

/** Deleted tasks, newest first, as the board's search narrows them: each
 *  restorable, or deleted forever. Kept until then. */
function DeletedList({ tasks, query, now, onBack }: { tasks: readonly TaskDto[]; query: string; now: number; onBack: () => void }) {
  const restore = useTaskBoardStore((s) => s.restore);
  const deleteForever = useTaskBoardStore((s) => s.deleteForever);
  const sorted = tasks.filter((task) => matchesSearch(task, query)).sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? ""));
  const fail = (err: unknown) => { toast.error(errorText(err)); };
  const askForever = async (task: TaskDto) => {
    if (!(await confirmAction({ title: `Delete “${task.title}” forever?`, description: "This can't be undone.", confirmLabel: "Delete forever" }))) return;
    await deleteForever(task.id).catch(fail);
  };
  return (
    <div data-slot="tasks-deleted" className="flex min-h-0 flex-1 flex-col overflow-auto px-4 pt-3 pb-6 md:px-6">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-3">
      <div className="flex items-center gap-2">
        <Button type="button" variant="ghost" size="sm" className="-ml-2 gap-1 px-2 text-muted-foreground" onClick={onBack}>
          <ArrowLeft aria-hidden className="size-4" />Tasks
        </Button>
      </div>
      <section className="flex flex-col gap-1.5">
        <h2 className="flex items-center gap-2 px-0.5 text-[13px] font-semibold text-foreground">
          Recently deleted <span className="font-normal tabular-nums text-faint">{sorted.length}</span>
        </h2>
        {/* A search that finds none leaves the list out, as the board's
            columns stand empty: "Nothing deleted." is for an empty bin. */}
        {(sorted.length > 0 || !query.trim()) && (
          <div className="overflow-hidden rounded-lg border border-border-soft bg-panel">
            {sorted.length === 0 && <p className="px-3.5 py-2.5 text-xs text-faint">Nothing deleted.</p>}
            {sorted.map((task) => (
              // One line where there is room; on a phone the buttons go
              // under the title, so it keeps the width to be read.
              <div key={task.id} data-slot="task-deleted-row" className="group/row flex items-center justify-between gap-2.5 border-t border-border-soft px-3.5 py-2.5 transition-colors first:border-t-0 hover:bg-nav-hover">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <TaskStatusIcon status={task.status} />
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{task.title}</span>
                  {task.deletedAt && <span className="shrink-0 text-xs tabular-nums text-faint">{formatRelativeTime(task.deletedAt, now)}</span>}
                </div>
                <div className="flex shrink-0 items-center gap-0.5 pointer-coarse:gap-4">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Restore"
                    title="Restore"
                    onClick={() => { void restore(task.id).catch(fail); }}
                    className="text-faint group-hover/row:text-muted-foreground hover:text-foreground"
                  >
                    <RotateCcw aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Delete forever"
                    title="Delete forever"
                    onClick={() => { void askForever(task); }}
                    className="text-faint group-hover/row:text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      </div>
    </div>
  );
}
