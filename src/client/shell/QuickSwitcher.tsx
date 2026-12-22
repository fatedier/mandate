import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Command } from "cmdk";
import {
  Activity,
  Bookmark,
  Brain,
  CalendarClock,
  CalendarDays,
  FolderKanban,
  MessagesSquare,
  Moon,
  PanelLeft,
  Plus,
  Presentation,
  Search,
  Settings,
  SlidersHorizontal,
  Sparkles,
  SquareCheckBig,
  SquareTerminal,
  StickyNote,
  Sun,
  X
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { BottomSheet, BottomSheetClose, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import { CANVAS_MENTIONS_MAX, type CanvasMentionDto, type CanvasMentionsResponse } from "@shared/api-contracts";
import type { StickyNotesDto } from "@shared/api/sticky-notes";
import { api } from "@/lib/api-paths";
import { useIsMobile } from "@/hooks/useIsMobile";
import { usePinyinMatch } from "@/lib/pinyin";
import { useResolvedTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useBookmarksStore } from "@/store/bookmarks";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useQuickSwitcherStore } from "@/store/quick-switcher";
import { useStickyNotesStore } from "@/store/sticky-notes";
import { useTaskBoardStore } from "@/store/task-board";
import { useThreadStatusStore } from "@/store/thread-status";
import { useUIStore } from "@/store/ui";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import { TaskStatusIcon } from "@/routes/task-board/TaskStatusIcon";

import { CustomizeSidebarHost } from "@/shell/CustomizeSidebarHost";
import {
  buildQuickSwitcherGroups,
  SEARCH_BOOKMARKS_CAP,
  SEARCH_CANVASES_CAP,
  type QuickSwitcherEntry,
  type QuickSwitcherIconKey
} from "@/shell/quick-switcher-items";

const EMPTY_TASKS: readonly [] = [];
const EMPTY_NOTES: readonly [] = [];
const EMPTY_BOOKMARKS: readonly [] = [];
const EMPTY_CANVASES: readonly [] = [];
const CANVAS_SEARCH_DEBOUNCE_MS = 120;
const CANVAS_FETCH_LIMIT = Math.min(CANVAS_MENTIONS_MAX, SEARCH_CANVASES_CAP + SEARCH_BOOKMARKS_CAP);

function EntryIcon({ entry, resolvedTheme }: { entry: QuickSwitcherEntry; resolvedTheme: "dark" | "light" }) {
  if (entry.threadDot) {
    return (
      <span className="flex size-4 shrink-0 items-center justify-center">
        <ThreadStateMark dot={entry.threadDot} idleRing />
      </span>
    );
  }
  if (entry.taskStatus) {
    return <TaskStatusIcon status={entry.taskStatus} className="size-3.5 shrink-0" />;
  }
  const cls = "size-3.5 shrink-0 text-chrome group-data-[selected=true]/cmdk-item:text-foreground";
  const iconMap: Record<QuickSwitcherIconKey, React.ReactNode> = {
    personal: <Sparkles className="size-3.5 shrink-0 text-status-review" />,
    tasks: <SquareCheckBig className={cls} />,
    notes: <StickyNote className={cls} />,
    bookmarks: <Bookmark className={cls} />,
    canvas: <Presentation className={cls} />,
    calendar: <CalendarDays className={cls} />,
    duty: <CalendarClock className={cls} />,
    threads: <MessagesSquare className={cls} />,
    terminals: <SquareTerminal className={cls} />,
    projects: <FolderKanban className={cls} />,
    activity: <Activity className={cls} />,
    memory: <Brain className={cls} />,
    settings: <Settings className={cls} />,
    "new-thread": <Plus className={cls} />,
    theme: resolvedTheme === "dark" ? <Sun className={cls} /> : <Moon className={cls} />,
    customize: <SlidersHorizontal className={cls} />,
    sidebar: <PanelLeft className={cls} />
  };
  return entry.icon ? iconMap[entry.icon] : null;
}

/** Global ⌘K / Ctrl+K quick switcher for threads, pages, Desk tabs, tasks, and
 *  common workspace actions. Mounted once in AppShell so it works from every
 *  route and never unmounts when closing the mobile drawer. */
export function QuickSwitcher({ registerShortcut = true }: { registerShortcut?: boolean } = {}) {
  const open = useQuickSwitcherStore((s) => s.open);
  const openSeq = useQuickSwitcherStore((s) => s.openSeq);
  const setOpen = useQuickSwitcherStore((s) => s.setOpen);
  const closeDialog = useQuickSwitcherStore((s) => s.closeDialog);
  const isMobile = useIsMobile();
  const navigate = useNavigate();

  const [draft, setDraft] = useState<{ seq: number; value: string }>({ seq: 0, value: "" });
  const query = draft.seq === openSeq ? draft.value : "";
  const setQuery = useCallback((value: string) => setDraft({ seq: openSeq, value }), [openSeq]);
  const [canvasResult, setCanvasResult] = useState<{ seq: number; query: string; canvases: CanvasMentionDto[] } | null>(null);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const composingRef = useRef(false);
  // Suppress return-focus when closing because the user picked a route or
  // launched a secondary dialog (New thread / Customize sidebar).
  const handedOffFocusRef = useRef(false);
  const customizeReturnFocusRef = useRef<HTMLElement | null>(null);

  // Register global ⌘K / Ctrl+K shortcut in capture phase so focused terminals
  // (xterm) cannot swallow or forward Ctrl+K before the switcher intercepts it.
  useEffect(() => {
    if (!registerShortcut) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      event.stopPropagation();
      useQuickSwitcherStore.getState().toggleDialog();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [registerShortcut]);

  // Focus the search input each time the switcher opens, and hydrate bookmarks
  // and open sticky notes lazily if SSE has not pushed them yet.
  useEffect(() => {
    if (!open) {
      composingRef.current = false;
      return;
    }
    handedOffFocusRef.current = false;
    const abort = new AbortController();
    if (useBookmarksStore.getState().items === null) {
      void useBookmarksStore.getState().load().catch(() => {});
    }
    if (useStickyNotesStore.getState().open === null) {
      void fetch(api.stickyNotes, { signal: abort.signal })
        .then((res) => (res.ok ? res.json() as Promise<StickyNotesDto> : null))
        .then((notes) => {
          // Discard fallback hydration if live SSE already populated the store while GET was in flight.
          if (notes && !abort.signal.aborted && useStickyNotesStore.getState().open === null) {
            useStickyNotesStore.getState().replaceAll(notes);
          }
        })
        .catch(() => {});
    }
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => {
      abort.abort();
      cancelAnimationFrame(frame);
    };
  }, [open, openSeq]);

  // Title-only server lookup for canvases while searching; aborts stale flights.
  const trimmedQuery = query.trim();
  useEffect(() => {
    if (!open || !trimmedQuery) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      void fetch(api.canvasMentions(trimmedQuery, CANVAS_FETCH_LIMIT), { signal: abort.signal })
        .then((res) => (res.ok ? res.json() as Promise<CanvasMentionsResponse> : null))
        .then((body) => {
          if (!abort.signal.aborted && body) {
            setCanvasResult({ seq: openSeq, query: trimmedQuery, canvases: body.canvases ?? [] });
          }
        })
        .catch(() => {});
    }, CANVAS_SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [open, openSeq, trimmedQuery]);

  const pinyin = usePinyinMatch(open);
  const resolvedTheme = useResolvedTheme();
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useUIStore((s) => s.setSidebarCollapsed);
  const setTheme = useUIStore((s) => s.setTheme);
  const setLastDeskTab = useUIStore((s) => s.setLastDeskTab);
  const sidebarNavPinned = useUIStore((s) => s.sidebarNavPinned);
  const personalAgentName = usePersonalAgentStore((s) => s.agent?.name ?? "");

  // Subscribe to live stores only while open so background updates never
  // re-render a closed switcher.
  const threadsMap = useManagerThreadsStore((s) => (open ? s.threads : null));
  const archivedThreads = useManagerThreadsStore((s) => (open ? s.archived : null));
  const threadDots = useThreadStatusStore((s) => (open ? s.states : null));
  const tasksMap = useTaskBoardStore((s) => (open ? s.tasks : null));
  const openNotesMap = useStickyNotesStore((s) => (open ? s.open : null));
  const bookmarksItems = useBookmarksStore((s) => (open ? s.items : null));
  const matchedCanvases =
    open && trimmedQuery && canvasResult?.seq === openSeq && canvasResult.query === trimmedQuery
      ? canvasResult.canvases
      : EMPTY_CANVASES;

  const groups = useMemo(() => {
    if (!open) return [];
    const pinnedNavIds = new Set(sidebarNavPinned);
    return buildQuickSwitcherGroups({
      query,
      pinyin,
      personalAgentName,
      threads: threadsMap ? [...threadsMap.values()] : [],
      archivedThreads: archivedThreads ?? [],
      threadDots: threadDots ?? new Map(),
      tasks: tasksMap ? [...tasksMap.values()] : EMPTY_TASKS,
      notes: openNotesMap ? [...openNotesMap.values()] : EMPTY_NOTES,
      bookmarks: bookmarksItems ?? EMPTY_BOOKMARKS,
      canvases: matchedCanvases,
      pinnedNavIds,
      resolvedTheme,
      sidebarCollapsed,
      isMobile
    });
  }, [
    open,
    query,
    pinyin,
    personalAgentName,
    threadsMap,
    archivedThreads,
    threadDots,
    tasksMap,
    openNotesMap,
    bookmarksItems,
    matchedCanvases,
    sidebarNavPinned,
    resolvedTheme,
    sidebarCollapsed,
    isMobile
  ]);

  const totalCount = useMemo(
    () => groups.reduce((sum, group) => sum + group.entries.length, 0),
    [groups]
  );

  const runEntry = useCallback((entry: QuickSwitcherEntry) => {
    const returnTarget = useQuickSwitcherStore.getState().returnFocusTo;
    const action = entry.action;
    if (action.kind === "navigate") {
      handedOffFocusRef.current = true;
      if (action.deskTab) setLastDeskTab(action.deskTab);
      closeDialog();
      navigate(action.to);
      return;
    }
    if (action.kind === "new-thread") {
      handedOffFocusRef.current = true;
      closeDialog();
      useNewThreadDialogStore.getState().openDialog(returnTarget);
      return;
    }
    if (action.kind === "customize-sidebar") {
      handedOffFocusRef.current = true;
      customizeReturnFocusRef.current = returnTarget;
      closeDialog();
      setCustomizeOpen(true);
      return;
    }
    if (action.kind === "toggle-theme") {
      setTheme(resolvedTheme === "dark" ? "light" : "dark");
      closeDialog();
      return;
    }
    if (action.kind === "toggle-sidebar") {
      setSidebarCollapsed(!sidebarCollapsed);
      closeDialog();
    }
  }, [closeDialog, navigate, resolvedTheme, setLastDeskTab, setSidebarCollapsed, setTheme, sidebarCollapsed]);

  const handleEscapeKeyDown = (event: KeyboardEvent) => {
    if (composingRef.current || event.isComposing || event.keyCode === 229) {
      event.preventDefault();
    }
  };

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const commandBody = (
    <Command
      label="Quick switcher"
      shouldFilter={false}
      loop
      className="flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-transparent text-foreground"
    >
      <div className={cn("flex min-w-0 shrink-0 items-center gap-2.5 border-b border-border-soft", isMobile ? "h-11 px-3.5" : "h-12 px-4")}>
        <Search className="size-4 shrink-0 text-faint" aria-hidden />
        <Command.Input
          ref={inputRef}
          value={query}
          onValueChange={setQuery}
          onKeyDown={handleInputKeyDown}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { window.setTimeout(() => { composingRef.current = false; }, 0); }}
          placeholder="Jump to threads, pages, tasks, bookmarks, or actions…"
          data-slot="quick-switcher-input"
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-faint"
        />
        {query ? (
          <button
            type="button"
            aria-label="Clear search"
            onKeyDown={(event) => {
              // Keep Enter / Space on this button from bubbling into cmdk's
              // root handler, which would select the active result instead.
              if (event.key === "Enter" || event.key === " ") {
                event.stopPropagation();
              }
            }}
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            className="hit relative flex size-6 shrink-0 items-center justify-center rounded-xs text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        ) : !isMobile ? (
          <kbd className="inline-flex h-[18px] shrink-0 items-center justify-center rounded-[5px] border border-border-soft bg-nav-hover px-1.5 font-sans text-[11px] leading-none text-muted-foreground">
            Esc
          </kbd>
        ) : null}
      </div>

      <Command.List
        data-slot="quick-switcher-list"
        className={cn(
          "min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto",
          isMobile ? "p-1.5" : "max-h-[min(580px,64dvh)] p-2"
        )}
      >
        {totalCount === 0 ? (
          <Command.Empty className="py-10 text-center text-xs text-faint">
            No matching threads, pages, tasks, bookmarks, or actions.
          </Command.Empty>
        ) : (
          groups.map((group) => (
            <Command.Group
              key={group.id}
              heading={group.heading}
              className="mb-1 min-w-0 overflow-hidden last:mb-0 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-1.5 [&_[cmdk-group-heading]]:text-2xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-faint"
            >
              {group.entries.map((entry) => (
                <Command.Item
                  key={entry.id}
                  value={entry.id}
                  onSelect={() => runEntry(entry)}
                  data-slot="quick-switcher-item"
                  className={cn(
                    "group/cmdk-item flex w-full min-w-0 cursor-pointer select-none items-center gap-2.5 overflow-hidden rounded-sm px-2.5 text-left text-xs text-foreground outline-none transition-colors data-[selected=true]:bg-sel",
                    isMobile ? "min-h-11 py-2 text-sm" : "min-h-9 py-1.5 text-[13px] pointer-coarse:min-h-11"
                  )}
                >
                  <EntryIcon entry={entry} resolvedTheme={resolvedTheme} />
                  <span className="flex min-w-0 flex-1 items-baseline gap-2 overflow-hidden">
                    <span className="truncate font-medium text-foreground">{entry.title}</span>
                    {entry.subtitle ? (
                      <span className="min-w-0 truncate text-2xs text-faint">{entry.subtitle}</span>
                    ) : null}
                  </span>
                  {entry.badge ? (
                    <span className="shrink-0 rounded-xs border border-border-soft bg-nav-hover px-1.5 py-0.5 text-2xs text-muted-foreground">
                      {entry.badge}
                    </span>
                  ) : null}
                </Command.Item>
              ))}
            </Command.Group>
          ))
        )}
      </Command.List>

      {!isMobile ? (
        <div className="flex h-9 min-w-0 shrink-0 items-center justify-between border-t border-border-soft px-4 text-2xs text-faint">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] border border-border-soft bg-nav-hover px-1 font-sans text-[11px] leading-none text-muted-foreground">↑</kbd>
              <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] border border-border-soft bg-nav-hover px-1 font-sans text-[11px] leading-none text-muted-foreground">↓</kbd>
              <span>Navigate</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] border border-border-soft bg-nav-hover px-1 font-sans text-[11px] leading-none text-muted-foreground">↵</kbd>
              <span>Open</span>
            </span>
          </div>
          <span className="tabular-nums">{totalCount} {totalCount === 1 ? "result" : "results"}</span>
        </div>
      ) : null}
    </Command>
  );

  return (
    <>
      {isMobile ? (
        <BottomSheet
          open={open}
          onOpenChange={setOpen}
          fullOnly
          slot="quick-switcher"
          onEscapeKeyDown={handleEscapeKeyDown}
          initialFocus={() => inputRef.current}
          returnFocus={() => (handedOffFocusRef.current ? null : useQuickSwitcherStore.getState().returnFocusTo)}
          header={
            <div className="flex shrink-0 items-center justify-between px-4 pb-2">
              <BottomSheetTitle className="text-sm">Quick switcher</BottomSheetTitle>
              <BottomSheetClose
                aria-label="Close"
                className="flex size-11 shrink-0 items-center justify-center rounded-md text-chrome transition-colors hover:bg-sel hover:text-foreground"
              >
                <X className="size-5" />
              </BottomSheetClose>
            </div>
          }
          bodyClassName="flex min-h-0 flex-1 flex-col p-0"
        >
          <div data-vaul-no-drag className="flex min-h-0 min-w-0 flex-1 flex-col">
            {commandBody}
          </div>
        </BottomSheet>
      ) : (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent
            data-slot="quick-switcher"
            aria-describedby={undefined}
            showCloseButton={false}
            className="top-[12%] flex max-h-[calc(88dvh-1rem)] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl lg:max-w-3xl"
            onEscapeKeyDown={handleEscapeKeyDown}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              inputRef.current?.focus();
            }}
            onCloseAutoFocus={(event) => {
              if (handedOffFocusRef.current) return;
              const target = useQuickSwitcherStore.getState().returnFocusTo;
              if (target?.isConnected) {
                event.preventDefault();
                target.focus();
              }
            }}
          >
            <DialogTitle className="sr-only">Quick switcher</DialogTitle>
            {commandBody}
          </DialogContent>
        </Dialog>
      )}
      <CustomizeSidebarHost
        open={customizeOpen}
        onOpenChange={setCustomizeOpen}
        returnFocusTo={() => customizeReturnFocusRef.current}
      />
    </>
  );
}
