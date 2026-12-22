import { createElement, useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type HTMLAttributes, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref, type WheelEvent as ReactWheelEvent } from "react";
import { ArrowRightToLine, ChevronDown, CopyX, ListX, Undo2, X } from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import type { CreateBookmarkBody } from "@shared/api/bookmarks";
import { BookmarkContextMenuItem } from "@/routes/bookmarks/BookmarkControls";
import { cn } from "@/lib/utils";
import { formatRelativeTime } from "@/lib/format";
import { useNow } from "@/hooks/useNow";
import { TabMark } from "@/components/TabMark";
import { useTabFade } from "@/hooks/useTabFade";
import { useScrollEdges } from "@/hooks/useScrollEdges";
import { usePaneHeaderHosted } from "@/shell/pane-header-context";
import { isTauriRuntime } from "@/lib/runtime";
import type { TabDragProps } from "./TabDrag";

type TabDragComponent = ComponentType<{
  tabs: PanelTabItem[];
  onReorder: (id: string, overId: string) => void;
  children: (tab: PanelTabItem, drag: TabDragProps) => ReactNode;
}>;

let loadedTabDrag: TabDragComponent | null = null;
let tabDragLoadPromise: Promise<TabDragComponent | null> | null = null;

function loadTabDrag(): Promise<TabDragComponent | null> {
  if (loadedTabDrag) return Promise.resolve(loadedTabDrag);
  if (!tabDragLoadPromise) {
    tabDragLoadPromise = import("./TabDrag")
      .then((m) => {
        loadedTabDrag = m.TabDrag as TabDragComponent;
        return loadedTabDrag;
      })
      .catch(() => null);
  }
  return tabDragLoadPromise;
}

function LoadedTabDrag({
  tabs,
  onReorder,
  children
}: {
  tabs: PanelTabItem[];
  onReorder: (id: string, overId: string) => void;
  children: (tab: PanelTabItem, drag: TabDragProps) => ReactNode;
}) {
  return loadedTabDrag
    ? createElement(loadedTabDrag, { tabs, onReorder, children })
    : <>{tabs.map((tab) => children(tab, tab.order !== undefined ? { order: tab.order } : {}))}</>;
}
import { MentionMenuItem } from "@/routes/window/chat/composer-mention";

/** Fires once on mount so a tab or its Close button keeps keyboard focus when
 *  Suspense swaps the static fallback for LazyTabDrag (or when the row grows
 *  from 1 tab to 2 and first mounts TabDrag). */
function DragReadyRestore({ onMount }: { onMount: () => void }) {
  const onMountRef = useRef(onMount);
  useLayoutEffect(() => {
    onMountRef.current = onMount;
  });
  useLayoutEffect(() => {
    onMountRef.current();
  }, []);
  return null;
}

/** A closable tab after the first: a worker, a canvas, a reply, a thread. */
export interface PanelTabItem {
  id: string;
  label: string;
  /** On hover, when more than the label: a terminal's place. */
  tooltip?: string;
  /** Its kind: a worker's state dot, a canvas's kind icon. */
  icon: ReactNode;
  /** Its kind's name, its heading in the list of all tabs (Threads,
   *  Canvases, Replies, Workers). */
  group?: string;
  /** Without one the tab has no Close: a Terminals page pin, which Unpin ends. */
  onClose?: () => void;
  /** The pane id of a terminal tab. */
  dataTerminalTab?: string;
  /** Read by tests and e2e: the worker's id, the canvas's id. */
  dataWorkerTab?: string;
  dataCanvasTab?: string;
  /** The file's path. */
  dataFileTab?: string;
  /** The reply tab's id. */
  dataReplyTab?: string;
  /** The thread's id (a thread open beside the personal agent). */
  dataThreadTab?: string;
  /** A Tasks tab: the personal agent's, a thread's. */
  dataTasksTab?: boolean;
  /** The personal agent's Notes tab. */
  dataNotesTab?: boolean;
  /** The personal agent's Calendar tab. */
  dataCalendarTab?: boolean;
  /** The task's id (a task in a tab of its own). */
  dataTaskTab?: string;
  /** Drawn after its name (the Tasks tab's count of tasks that need you). */
  after?: ReactNode;
  /** Its group, in a row that can be reordered: dragged among its group's
   *  tabs only (the Terminals page's pins, its open tabs). None, it stays. */
  order?: string;
  /** Optional bookmark payload for tabs whose bookmark target differs from the
   *  tab id (e.g. reply tabs bookmarking the underlying message). */
  bookmark?: CreateBookmarkBody;
}

/** A tab closed in the panel, as its Reopen lists it. */
export interface ReopenItem {
  id: string;
  label: string;
  icon: ReactNode;
  closedAt: number;
}

/** A fixed tab, before the closable ones. */
export interface PanelFixedTab {
  label: string;
  icon?: ReactNode;
  count?: number;
  /** Read by tests and e2e: a Tasks tab. */
  dataTasksTab?: boolean;
}

/**
 * A right panel's row of tabs (a thread's, the personal agent's): a fixed first tab
 * (and a thread's Tasks after it, while it has tasks), then one closable tab
 * per worker or canvas opened, then the panel's tools.
 * A tab is as wide as its name while the row has room; when it has not, the
 * closable tabs share it equally from a floor that leaves the name 102px, and
 * under that the row scrolls with no bar, fades on the side that has more and
 * keeps the open tab clear of the fade. Names matter as much as the tab:
 * after a reload they arrive after the tabs and widen the row under the open
 * one. Only as far as needed, so a tab already in sight moves nothing.
 * A row with more than fits ends in "N ⌄", every tab by its whole name, and
 * what comes after the tabs (the personal agent's "+") moves out of the scrolled
 * tabs beside it, so neither goes out of sight. While something closed can
 * come back, Reopen sits before the tools.
 */
export function PanelTabRow({ first, second, tabs, active, onSelect, tools, after, reopen, sticky = false, fill = false, pinFirst = true, ariaLabel, onReorder, contextMenu = false, onCloseMany }: {
  first: PanelFixedTab;
  /** A second fixed tab, after the first. */
  second?: PanelFixedTab;
  tabs: PanelTabItem[];
  /** "first", "second", or one of `tabs`' ids. */
  active: string;
  onSelect: (id: string) => void;
  tools: ReactNode;
  /** After the last tab (the personal agent's "+"); at the row's end once the tabs
   *  scroll. */
  after?: ReactNode;
  /** The panel's recently closed tabs, newest first, and how one opens again. */
  reopen?: { entries: ReopenItem[]; onReopen: (id: string) => void };
  /** The phone's sheet: the row stays pinned while the sheet's body scrolls. */
  sticky?: boolean;
  /** In a header's title (the Terminals page's): the row takes the room it
   *  is given, its tools at the end. */
  fill?: boolean;
  /** Keep the first tab sticky on the left while other tabs scroll (default true
   *  when `second` is absent). Set false to let it scroll with the strip. */
  pinFirst?: boolean;
  ariaLabel: string;
  /** Given, the tabs with an `order` can be dragged; one dropped on another
   *  of its group takes that one's place. */
  onReorder?: (id: string, overId: string) => void;
  /** When true, a mouse's right-click on a tab opens its context menu
   *  (Mention, Bookmark, Close actions). Never a finger's: its hold starts a drag. */
  contextMenu?: boolean;
  /** Bulk close callback for "Close other tabs", "Close tabs to the right",
   *  and "Close all tabs". Falls back to calling each tab's `onClose`. */
  onCloseMany?: (ids: string[]) => void;
}) {
  // The shown tab is kept in view, and the row's edges measured again, when
  // what decides the tabs' places changes: which tabs there are and which
  // come before the shown one, by id, name, Close, and fixed counts.
  const named = (list: PanelTabItem[]) => list.map((t) => `${t.id}\t${t.label}\t${t.onClose ? "×" : ""}`).sort().join("\n");
  const shownAt = tabs.findIndex((t) => t.id === active);
  const fixedSig = `${first.label}:${first.count ?? ""}|${second ? `${second.label}:${second.count ?? ""}` : ""}|${pinFirst ? "1" : "0"}`;
  const { ref: tabsRef, more, onFocus: revealTab } = useScrollEdges<HTMLDivElement>(`${fixedSig}\n${active}\n${named(tabs.slice(0, Math.max(0, shownAt)))}\n\n${named(tabs)}`);
  // Taking `after` out of the scrolled tabs leaves them less room, so a row
  // that scrolled goes on scrolling: no back and forth. The list, opened,
  // stays until it is closed, though the tabs closed from it leave a row
  // that fits.
  const [listOpen, setListOpen] = useState(false);
  // Defer @dnd-kit until the row actually has 2+ reorderable tabs. Wait until
  // any open tab ContextMenu closes before swapping in TabDrag so an active
  // menu is never unmounted mid-interaction, and keep TabDrag mounted across
  // shrink (e.g. "Close other tabs") so surviving tab nodes keep their identity.
  const [dragChunkReady, setDragChunkReady] = useState(() => loadedTabDrag !== null);
  const openMenuSeqRef = useRef(0);
  const [openMenu, setOpenMenu] = useState<{ id: string; seq: number } | null>(null);
  const hasOpenContextMenu = openMenu !== null && tabs.some((t) => t.id === openMenu.id);
  const [dragActive, setDragActive] = useState(() => Boolean(onReorder && tabs.length > 1 && loadedTabDrag !== null));
  if (onReorder && tabs.length > 1 && dragChunkReady && !hasOpenContextMenu && !dragActive) {
    setDragActive(true);
  }
  const wantsDrag = Boolean(onReorder && tabs.length > 1);
  useEffect(() => {
    if (!wantsDrag || dragChunkReady) return;
    let live = true;
    void loadTabDrag().then((mod) => {
      if (live && mod) setDragChunkReady(true);
    });
    return () => { live = false; };
  }, [wantsDrag, dragChunkReady]);
  const focusedTabRef = useRef<{ node: HTMLElement; id: string; close: boolean } | null>(null);
  const restoreFocusedTab = useCallback(() => {
    const prev = focusedTabRef.current;
    if (!prev || prev.node.isConnected) return;
    focusedTabRef.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const replacement = [...(tabsRef.current?.querySelectorAll<HTMLElement>("[data-panel-tab-id]") ?? [])]
      .find((el) => el.dataset.panelTabId === prev.id);
    if (!replacement) return;
    const target = prev.close
      ? (replacement.querySelector<HTMLElement>('[role="button"]') ?? replacement)
      : replacement;
    target.focus({ preventScroll: true });
  }, [tabsRef]);
  const listed = more !== "none" || listOpen;
  const focusShownTab = () => tabsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  // Map vertical mouse wheel to horizontal scroll when the tab strip overflows.
  const onTabsWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const el = tabsRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      el.scrollLeft += event.deltaY;
    }
  };
  const closeTabs = (targets: PanelTabItem[]) => {
    const closable = targets.filter((t) => Boolean(t.onClose));
    if (closable.length === 0) return;
    if (onCloseMany) {
      onCloseMany(closable.map((t) => t.id));
      return;
    }
    for (const t of closable) t.onClose?.();
  };
  // What the tab chosen next shows, under the row, fades in.
  const headerRef = useRef<HTMLDivElement>(null);
  useTabFade(headerRef, active);
  // Beside a chat pane's own header the row is the band over the panel: its
  // height, and it drags the window as the rest of the band does.
  const banded = usePaneHeaderHosted() && !sticky;
  // Only a mouse opens a tab's menu, whatever the screen: a finger's hold is
  // a drag here, so neither Radix's own long press nor the context menu some
  // phones send for one may open it. Whether the press was a finger's is told
  // by the press itself (a laptop's touch screen reports a fine pointer).
  const touchedAt = useRef(0);
  const onTriggerPointerDown = (event: ReactPointerEvent) => {
    if (event.pointerType === "mouse") {
      touchedAt.current = 0;
      return;
    }
    touchedAt.current = Date.now();
    event.preventDefault();
  };
  const onTriggerContextMenu = (event: ReactMouseEvent) => {
    if (Date.now() - touchedAt.current < 1500) event.preventDefault();
  };
  // One tab as drawn; in a row that can be reordered TabDrag draws it, and
  // a copy of it carried in the page's top layer. The copy has no menu.
  const drawTab = (tab: PanelTabItem, drag?: TabDragProps) => {
    const drawn = drawnTab(tab, drag);
    if (!contextMenu || drag?.lifted) return drawn;
    const mention = tabMention(tab);
    const bookmark = tabBookmark(tab);
    const tabIdx = tabs.findIndex((t) => t.id === tab.id);
    const otherClosable = tabs.filter((t) => t.id !== tab.id && Boolean(t.onClose));
    const rightClosable = tabIdx >= 0 ? tabs.slice(tabIdx + 1).filter((t) => Boolean(t.onClose)) : [];
    const allClosable = tabs.filter((t) => Boolean(t.onClose));
    const hasTopActions = Boolean(bookmark || mention);
    const hasCloseActions = Boolean(tab.onClose) || allClosable.length > 0;
    if (!hasTopActions && !hasCloseActions) return drawn;
    return (
      <ContextMenu
        key={tab.id}
        modal={false}
        onOpenChange={(next) => {
          if (next) {
            openMenuSeqRef.current += 1;
            setOpenMenu({ id: tab.id, seq: openMenuSeqRef.current });
          }
        }}
      >
        <ContextMenuTrigger asChild onPointerDown={onTriggerPointerDown} onContextMenu={onTriggerContextMenu}>{drawn}</ContextMenuTrigger>
        <ContextMenuContent
          className="min-w-[180px]"
          onCloseAutoFocus={() => {
            // Release after Radix FocusScope finishes restoring focus to the
            // trigger synchronously following this event, so upgrading to
            // TabDrag preserves the restored focus via DragReadyRestore.
            const closingSeq = openMenuSeqRef.current;
            queueMicrotask(() => {
              setOpenMenu((current) =>
                current && current.id === tab.id && current.seq === closingSeq ? null : current
              );
            });
          }}
        >
          {mention && <MentionMenuItem menu="context" kind={mention.kind} id={mention.id} />}
          {bookmark && <BookmarkContextMenuItem body={bookmark} />}
          {hasCloseActions && (
            <>
              {hasTopActions && <ContextMenuSeparator />}
              {tab.onClose && (
                <ContextMenuItem onSelect={() => tab.onClose?.()}>
                  <X aria-hidden />
                  Close tab
                </ContextMenuItem>
              )}
              <ContextMenuItem disabled={otherClosable.length === 0} onSelect={() => closeTabs(otherClosable)}>
                <CopyX aria-hidden />
                Close other tabs
              </ContextMenuItem>
              <ContextMenuItem disabled={rightClosable.length === 0} onSelect={() => closeTabs(rightClosable)}>
                <ArrowRightToLine aria-hidden />
                Close tabs to the right
              </ContextMenuItem>
              <ContextMenuItem
                disabled={allClosable.length === 0}
                className="text-destructive focus:text-destructive"
                onSelect={() => closeTabs(allClosable)}
              >
                <ListX aria-hidden className="text-destructive" />
                Close all tabs
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>
    );
  };
  const drawnTab = (tab: PanelTabItem, drag?: TabDragProps) => (
    <PanelTab
      key={tab.id}
      drag={drag}
      active={active === tab.id}
      onClick={() => onSelect(tab.id)}
      onMiddleClose={tab.onClose}
      closable
      dataPanelTabId={tab.id}
      dataWorkerTab={tab.dataWorkerTab}
      dataCanvasTab={tab.dataCanvasTab}
      dataFileTab={tab.dataFileTab}
      dataReplyTab={tab.dataReplyTab}
      dataThreadTab={tab.dataThreadTab}
      dataTasksTab={tab.dataTasksTab}
      dataNotesTab={tab.dataNotesTab}
      dataCalendarTab={tab.dataCalendarTab}
      dataTaskTab={tab.dataTaskTab}
      dataTerminalTab={tab.dataTerminalTab}
    >
      {tab.icon}
      {/* On a touch screen Close is the tab's last 44px and the name
          keeps 44px of its own (a worker can be named "x"). Cut short
          when the tabs share the row: the whole of it on hover. */}
      <span title={tab.tooltip ?? tab.label} className="max-w-56 truncate pointer-coarse:min-w-7">{tab.label}</span>
      {tab.after}
      {tab.onClose && <span
        role="button"
        tabIndex={0}
        aria-label={`Close ${tab.label}`}
        onMouseDown={(e) => { if (drag?.order === undefined) e.stopPropagation(); }}
        onTouchStart={(e) => { if (drag?.order === undefined) e.stopPropagation(); }}
        onClick={(e) => { e.stopPropagation(); tab.onClose?.(); }}
        onKeyDown={(e) => {
          if ((e.key !== "Enter" && e.key !== " ") || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
          e.preventDefault();
          e.stopPropagation();
          tab.onClose?.();
        }}
        className="hit relative -mr-1 shrink-0 rounded-xs p-0.5 text-faint hover:bg-background/60 hover:text-foreground pointer-coarse:-mr-2 pointer-coarse:flex pointer-coarse:w-9 pointer-coarse:self-stretch pointer-coarse:items-center pointer-coarse:justify-center"
      >
        <X className="h-3 w-3" />
      </span>}
    </PanelTab>
  );
  const allClosableTabs = tabs.filter((t) => Boolean(t.onClose));
  return (
    // 8px apart on a touch screen: a tab's Close reaches 8px past the tab,
    // and the tools 8px past their boxes. The tabs scroll on their own, so
    // the tools stay in sight however many are open.
    <div
      ref={headerRef}
      data-tauri-drag-region={banded || undefined}
      className={cn("flex items-center gap-0.5 pr-2 pointer-coarse:gap-2", fill ? "min-w-0 flex-1" : "shrink-0", banded ? "h-13" : "h-11", sticky && "sticky top-0 z-20 bg-background")}
    >
      {/* The padding inside the scroller: a tab's touch area reaches past
          it. `relative`: the row is its tabs' offsetParent, which the
          scroll that keeps the open one in view measures against. */}
      <div
        ref={tabsRef}
        data-more={more === "none" ? undefined : more}
        onFocus={revealTab}
        onFocusCapture={(event) => {
          const target = event.target instanceof HTMLElement ? event.target : null;
          const tabEl = target?.closest<HTMLElement>("[data-panel-tab-id]") ?? null;
          if (target && tabEl?.dataset.panelTabId) {
            focusedTabRef.current = {
              node: target,
              id: tabEl.dataset.panelTabId,
              close: target !== tabEl && target.getAttribute("role") === "button"
            };
          } else {
            focusedTabRef.current = null;
          }
        }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget as Node | null;
          if (next && event.currentTarget.contains(next)) return;
          if (event.target instanceof HTMLElement && event.target.isConnected) {
            focusedTabRef.current = null;
          }
        }}
        onWheel={onTabsWheel}
        className="scroll-x-edges relative flex h-full min-w-0 flex-1 items-center gap-0.5 px-2 pointer-coarse:gap-2 has-[[data-dragging]]:[&>[data-slot=tab-mark]]:invisible"
        role="tablist"
        aria-label={ariaLabel}
      >
        <TabMark selected={active} />
        <FixedTab tab={first} active={active === "first"} onClick={() => onSelect("first")} pinned={pinFirst && tabs.length > 0 && !second} />
        {second && <FixedTab tab={second} active={active === "second"} onClick={() => onSelect("second")} />}
        {tabs.length > 0 && <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border-soft" />}
        {onReorder && dragActive ? (
          <>
            <LoadedTabDrag tabs={tabs} onReorder={onReorder}>{drawTab}</LoadedTabDrag>
            <DragReadyRestore onMount={restoreFocusedTab} />
          </>
        ) : (
          tabs.map((tab) => drawTab(tab, onReorder && tab.order !== undefined ? { order: tab.order } : undefined))
        )}
        {!listed && after}
      </div>
      {listed && (
        <AllTabsMenu
          first={first}
          second={second}
          tabs={tabs}
          active={active}
          onSelect={onSelect}
          onCloseAll={allClosableTabs.length > 0 ? () => closeTabs(allClosableTabs) : undefined}
          open={listOpen}
          onOpenChange={setListOpen}
          onButtonGone={focusShownTab}
        />
      )}
      {listed && after}
      {reopen && reopen.entries.length > 0 && <ReopenMenu entries={reopen.entries} onReopen={reopen.onReopen} onButtonGone={focusShownTab} />}
      {tools && <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border-soft" />}
      {tools}
    </div>
  );
}

function FixedTab({ tab, active, onClick, pinned = false }: { tab: PanelFixedTab; active: boolean; onClick: () => void; pinned?: boolean }) {
  return (
    <PanelTab
      active={active}
      onClick={onClick}
      dataTasksTab={tab.dataTasksTab}
      data-pinned-tab={pinned ? "" : undefined}
      className={pinned ? cn("sticky left-0 z-10", active ? "bg-background before:pointer-events-none before:absolute before:inset-0 before:-z-10 before:rounded-sm before:bg-sel" : "bg-background") : undefined}
    >
      {tab.icon}
      {tab.label}
      {tab.count !== undefined && <span className="num text-2xs text-faint">{tab.count}</span>}
    </PanelTab>
  );
}

function PanelTab({ drag, active, onClick, onMiddleClose, children, closable = false, dataPanelTabId, dataWorkerTab, dataCanvasTab, dataFileTab, dataReplyTab, dataThreadTab, dataTasksTab, dataNotesTab, dataCalendarTab, dataTaskTab, dataTerminalTab, ref, style, className, onMouseDown, onAuxClick, ...trigger }: {
  /** In a row that can be reordered (TabDrag). */
  drag?: TabDragProps;
  /** A context menu's trigger, passed through to the tab. */
  ref?: Ref<HTMLDivElement>;
  active: boolean;
  onClick: () => void;
  onMiddleClose?: () => void;
  children: ReactNode;
  closable?: boolean;
  dataPanelTabId?: string;
  dataWorkerTab?: string;
  dataCanvasTab?: string;
  dataFileTab?: string;
  dataReplyTab?: string;
  dataThreadTab?: string;
  dataTasksTab?: boolean;
  dataNotesTab?: boolean;
  dataCalendarTab?: boolean;
  dataTaskTab?: string;
  dataTerminalTab?: string;
} & Omit<HTMLAttributes<HTMLDivElement>, "onClick" | "children">) {
  const setNode = drag?.setNodeRef;
  const setRef = useCallback((node: HTMLDivElement | null) => {
    setNode?.(node);
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [setNode, ref]);
  // The copy carried under the pointer is a picture of the tab: no tab to
  // reach, name or find by its ids.
  const copy = drag?.lifted === true;
  const ids = copy ? {} : {
    "data-panel-tab-id": dataPanelTabId,
    "data-worker-tab": dataWorkerTab,
    "data-canvas-tab": dataCanvasTab,
    "data-file-tab": dataFileTab,
    "data-reply-tab": dataReplyTab,
    "data-thread-tab": dataThreadTab,
    "data-tasks-tab": dataTasksTab ? "" : undefined,
    "data-notes-tab": dataNotesTab ? "" : undefined,
    "data-calendar-tab": dataCalendarTab ? "" : undefined,
    "data-task-tab": dataTaskTab,
    "data-terminal-tab": dataTerminalTab
  };
  return (
    <div
      {...trigger}
      ref={setRef}
      style={style || drag?.style ? { ...style, ...drag?.style } : undefined}
      {...drag?.listeners}
      data-sort-order={drag?.order}
      // A drag along the row, not the bottom sheet's (vaul) up and down.
      data-vaul-no-drag={drag?.order !== undefined && !copy ? "" : undefined}
      data-dragging={drag?.dragging || undefined}
      data-carried={copy || undefined}
      aria-hidden={copy || undefined}
      role="tab"
      tabIndex={copy ? -1 : 0}
      aria-selected={active}
      {...ids}
      onClick={onClick}
      onMouseDown={(e) => {
        if (e.button === 1 && onMiddleClose) e.preventDefault();
        (drag?.listeners?.onMouseDown as ((event: ReactMouseEvent<HTMLDivElement>) => void) | undefined)?.(e);
        onMouseDown?.(e);
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && onMiddleClose) {
          e.preventDefault();
          onMiddleClose();
        }
        onAuxClick?.(e);
      }}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
          e.preventDefault();
          onClick();
        }
      }}
      className={cn(
        "hit relative flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-sm px-2.5 text-xs font-medium transition-colors",
        // A closable tab is as wide as its name while the row has room; when
        // tight, tabs share the row from a compact floor before scrolling so
        // 3-4 tabs stay visible in a typical side pane.
        closable && "min-w-0 max-w-max grow basis-[7.5rem] pointer-coarse:basis-[9.5rem]",
        // Held to be dragged: no text selection or callout on a long press,
        // and a swipe scrolls the row until the hold has made it a drag.
        drag?.order !== undefined && "select-none [-webkit-touch-callout:none] touch-manipulation",
        // Carried, its place stays empty, where it will land; the copy is a
        // solid surface, as a menu's, over its neighbours, with no hover fill
        // (the pointer is on it the whole way; a see-through fill looked
        // muddled over the tabs under it).
        drag?.dragging && "invisible",
        copy
          ? "cursor-grabbing bg-popover text-foreground shadow-md ring-1 ring-border"
          // The active tab's fill is the row's sliding TabMark.
          : active ? "text-foreground" : "text-chrome hover:bg-sel hover:text-foreground",
        className
      )}
    >
      {children}
    </div>
  );
}

/** "N ⌄" at the end of a row with more than fits: every tab by its whole
 *  name, the fixed ones, then each kind under its name in the row's order, the
 *  shown one marked, a long name wrapped. Choosing one shows it; its × (or
 *  Delete, from the keyboard) closes it as the tab's own would, and the list
 *  stays open for the next. */
function AllTabsMenu({ first, second, tabs, active, onSelect, onCloseAll, open, onOpenChange, onButtonGone }: {
  first: PanelFixedTab;
  second?: PanelFixedTab;
  tabs: PanelTabItem[];
  active: string;
  onSelect: (id: string) => void;
  onCloseAll?: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Closed on a row that fits now, the list took its button with it: where
   *  the focus it would have given back goes instead. */
  onButtonGone: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const groups: Array<{ name: string | undefined; tabs: PanelTabItem[] }> = [];
  for (const tab of tabs) {
    const group = groups.find((g) => g.name === tab.group);
    if (group) group.tabs.push(tab);
    else groups.push({ name: tab.group, tabs: [tab] });
  }
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        {/* 44px wide on a touch screen: its touch area stays clear of the
            tabs and of what follows. */}
        <button
          ref={buttonRef}
          type="button"
          aria-label="All tabs"
          title="All tabs"
          className="hit relative flex h-7 shrink-0 items-center justify-center gap-0.5 rounded-sm px-1.5 text-xs text-chrome hover:bg-sel hover:text-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground pointer-coarse:min-w-9"
        >
          <span className="num">{tabs.length + (second ? 2 : 1)}</span>
          <ChevronDown aria-hidden className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-slot="all-tabs-menu"
        align="end"
        className="w-80 max-w-[calc(100vw-2rem)]"
        // The menu's own last step on closing, after it is gone. Last used
        // from the keyboard (the default not prevented) the focus goes back
        // to its button, or, the button gone too, to the shown tab, unless
        // something else has it; after a pointer it stays where it is.
        onCloseAutoFocus={(event) => {
          if (event.defaultPrevented || buttonRef.current?.isConnected) return;
          const holder = document.activeElement;
          if (holder && holder !== document.body) return;
          event.preventDefault();
          onButtonGone();
        }}
      >
        <AllTabsItem label={first.label} icon={first.icon} badge={first.count !== undefined ? <span className="num shrink-0 text-2xs text-faint">{first.count}</span> : undefined} current={active === "first"} onSelect={() => onSelect("first")} />
        {second && <AllTabsItem label={second.label} icon={second.icon} badge={second.count !== undefined ? <span className="num shrink-0 text-2xs text-faint">{second.count}</span> : undefined} current={active === "second"} onSelect={() => onSelect("second")} />}
        {groups.map((group) => (
          <div key={group.name ?? ""} role="group" aria-label={group.name}>
            <DropdownMenuSeparator />
            {group.name && <DropdownMenuLabel data-slot="all-tabs-group" className="text-2xs font-medium text-faint">{group.name}</DropdownMenuLabel>}
            {group.tabs.map((tab) => (
              <AllTabsItem key={tab.id} label={tab.label} icon={tab.icon} badge={tab.after} current={active === tab.id} onSelect={() => onSelect(tab.id)} onClose={tab.onClose} />
            ))}
          </div>
        ))}
        {onCloseAll && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={onCloseAll}>
              <ListX aria-hidden />
              Close all tabs
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Reopen: the panel's recently closed tabs, newest first, each by its icon,
 *  name and age; choosing one opens it again. The last one reopened takes
 *  the button with it: the focus it would have given back goes to the shown
 *  tab, the one just opened. */
function ReopenMenu({ entries, onReopen, onButtonGone }: {
  entries: ReopenItem[];
  onReopen: (id: string) => void;
  onButtonGone: () => void;
}) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const shortcut = isTauriRuntime()
    ? (/Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘⇧T" : "Ctrl+Shift+T")
    : null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          ref={buttonRef}
          type="button"
          aria-label="Reopen a closed tab"
          title={shortcut ? `Reopen a closed tab · ${shortcut}` : "Reopen a closed tab"}
          className="hit relative flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-chrome hover:bg-sel hover:text-foreground data-[state=open]:bg-sel data-[state=open]:text-foreground pointer-coarse:min-w-9"
        >
          <Undo2 aria-hidden className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        data-slot="recently-closed-menu"
        align="end"
        className="w-72 max-w-[calc(100vw-2rem)]"
        onCloseAutoFocus={(event) => {
          if (event.defaultPrevented || buttonRef.current?.isConnected) return;
          const holder = document.activeElement;
          if (holder && holder !== document.body) return;
          event.preventDefault();
          onButtonGone();
        }}
      >
        <DropdownMenuLabel data-slot="recently-closed-label" className="text-2xs font-medium text-faint">Recently closed</DropdownMenuLabel>
        {entries.map((entry) => (
          <DropdownMenuItem key={entry.id} onSelect={() => onReopen(entry.id)} className="gap-2">
            {entry.icon}
            <span data-slot="recently-closed-name" title={entry.label} className="min-w-0 flex-1 truncate">{entry.label}</span>
            <ClosedAge at={entry.closedAt} />
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** How long ago a tab closed, read when the menu opens and kept current. */
function ClosedAge({ at }: { at: number }) {
  const now = useNow();
  return <span data-slot="recently-closed-age" className="num shrink-0 text-2xs text-faint">{formatRelativeTime(at, now)}</span>;
}

function AllTabsItem({ label, icon, badge, current, onSelect, onClose }: {
  label: string;
  icon?: ReactNode;
  badge?: ReactNode;
  current: boolean;
  onSelect: () => void;
  onClose?: () => void;
}) {
  return (
    <DropdownMenuItem
      onSelect={onSelect}
      onKeyDown={onClose ? (e) => {
        if (e.key !== "Delete" && e.key !== "Backspace") return;
        e.preventDefault();
        onClose();
      } : undefined}
      aria-keyshortcuts={onClose ? "Delete" : undefined}
      data-current={current || undefined}
      aria-current={current || undefined}
      className={cn("gap-2 pointer-coarse:min-h-11", current && "bg-sel text-foreground")}
    >
      {icon}
      {/* The whole name: the list is where a name cut short in the row is read. */}
      <span data-slot="all-tabs-name" title={label} className="line-clamp-3 min-w-0 flex-1 [overflow-wrap:anywhere]">{label}</span>
      {badge}
      {onClose && (
        // Pressed, it closes the tab, not the list, and chooses nothing: an
        // item pressed is chosen at the pointer's release too.
        <span
          role="button"
          aria-label={`Close ${label}`}
          onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onPointerUp={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); onClose(); }}
          className="hit relative -mr-1 shrink-0 rounded-xs p-0.5 text-faint hover:bg-background/60 hover:text-foreground pointer-coarse:-mr-1.5 pointer-coarse:flex pointer-coarse:size-9 pointer-coarse:items-center pointer-coarse:justify-center"
        >
          <X className="h-3 w-3" />
        </span>
      )}
    </DropdownMenuItem>
  );
}

/** The resource a panel tab names, when that kind can be @-mentioned. */
function tabMention(tab: PanelTabItem): { kind: string; id: string } | null {
  if (tab.dataThreadTab) return { kind: "thread", id: tab.dataThreadTab };
  if (tab.dataCanvasTab) return { kind: "canvas", id: tab.dataCanvasTab };
  if (tab.dataTaskTab) return { kind: "task", id: tab.dataTaskTab };
  return null;
}

/** The bookmark payload for a panel tab, when the tab represents a bookmarkable resource. */
function tabBookmark(tab: PanelTabItem): CreateBookmarkBody | null {
  if (tab.bookmark) return tab.bookmark;
  if (tab.dataThreadTab) return { kind: "thread", targetId: tab.dataThreadTab };
  if (tab.dataCanvasTab) return { kind: "canvas", targetId: tab.dataCanvasTab };
  if (tab.dataTaskTab) return { kind: "task", targetId: tab.dataTaskTab };
  return null;
}
