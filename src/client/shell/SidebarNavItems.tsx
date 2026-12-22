import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { ChevronRight, MoreHorizontal, Pin, PinOff, SlidersHorizontal } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Fold } from "@/components/Fold";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AttentionBadge } from "@/shell/AttentionBadge";
import { DeskNavRow } from "@/shell/DeskNavRow";
import { NavItemRow, collapsedLinkClass, expandedLinkClass } from "@/shell/NavItemRow";
import { OnDutyNavRow } from "@/shell/OnDutyNavRow";
import { TasksNavRow } from "@/shell/TasksNavRow";
import { isDeskPath, SIDEBAR_NAV_META, type SidebarNavId } from "@/shell/sidebar-nav-config";
import { getSectionUrl, isInSection } from "@/lib/section-memory";
import { dutyFailing } from "@/lib/duty";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useTaskBoardStore } from "@/store/task-board";
import { useUIStore } from "@/store/ui";
import { useUnseenNotes } from "@/routes/sticky-notes/unseen-notes";
import { isOpen } from "@/routes/task-board/task-format";
import { attachSelectStartGuard, clearDocumentSelection, NO_NATIVE_CALLOUT_CLASS, suppressTrailingTouchCallout } from "@/lib/touch-callout-guard";
import { cn } from "@/lib/utils";

const NAV_ROW_LONG_PRESS_MS = 400;
const NAV_ROW_LONG_PRESS_MOVE_PX = 10;

function isNavIdActive(id: SidebarNavId, pathname: string): boolean {
  if (id === "tasks") return pathname === "/tasks" || pathname.startsWith("/tasks/");
  if (id === "desk") return isDeskPath(pathname);
  if (id === "duty") return pathname === "/duty";
  // Exact match on /threads so individual open threads highlight their own row
  // in ThreadsNavSection rather than also marking More/Threads active.
  if (id === "threads") return pathname === "/threads";
  return isInSection(pathname, SIDEBAR_NAV_META[id].to);
}

function resolveNavTarget(id: SidebarNavId, pathname: string, lastDeskTab: string): string {
  if (id === "desk") return isDeskPath(pathname) && pathname !== "/desk" ? pathname : `/${lastDeskTab}`;
  if (id === "tasks") return "/tasks";
  if (id === "duty") return "/duty";
  if (id === "threads") return "/threads";
  const base = SIDEBAR_NAV_META[id].to;
  return isInSection(pathname, base) ? base : getSectionUrl(base);
}

/** Attention counts for the three destinations that surface badges, used both
 *  inside More rows and for the collapsed/closed More summary badge. */
function useNavAttentionCounts() {
  const tasks = useTaskBoardStore((s) => s.tasks);
  const threads = useManagerThreadsStore((s) => s.threads);
  const deskUnseen = useUnseenNotes();

  const tasksNeedYou = useMemo(
    () => (tasks ? [...tasks.values()].filter((t) => isOpen(t) && t.marks.needsYou).length : 0),
    [tasks]
  );
  const dutyFailingCount = useMemo(
    () => [...threads.values()].filter((t) => t.duty != null && dutyFailing(t.duty)).length,
    [threads]
  );

  return { tasksNeedYou, deskUnseen, dutyFailingCount };
}

function ItemBadge({ id, counts }: {
  id: SidebarNavId;
  counts: ReturnType<typeof useNavAttentionCounts>;
}) {
  if (id === "tasks" && counts.tasksNeedYou > 0) {
    return <AttentionBadge count={counts.tasksNeedYou} urgent />;
  }
  if (id === "desk" && counts.deskUnseen > 0) {
    return <AttentionBadge count={counts.deskUnseen} urgent={false} />;
  }
  if (id === "duty" && counts.dutyFailingCount > 0) {
    return <AttentionBadge count={counts.dutyFailingCount} urgent failed />;
  }
  return null;
}

/** Wraps a pinned sidebar destination row so desktop right-click and mobile
 *  touch long-press open a compact context menu (Move to More / Customize). */
function CustomizableRowShell({
  id,
  onOpenCustomize,
  children
}: {
  id: SidebarNavId;
  onOpenCustomize: () => void;
  children: ReactNode;
}) {
  const meta = SIDEBAR_NAV_META[id];
  const unpin = useUIStore((s) => s.unpinSidebarNavItem);
  const containerRef = useRef<HTMLDivElement>(null);
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number } | null>(null);
  const longPressRef = useRef<{
    timer: ReturnType<typeof setTimeout>;
    pointerId: number;
    startX: number;
    startY: number;
    detachScroll: () => void;
  } | null>(null);
  const longPressFiredPointerIdRef = useRef<number | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextContextMenuRef = useRef(false);
  const suppressContextResetRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trailingCalloutRef = useRef<(() => void) | null>(null);

  const clearTrailingCallout = useCallback(() => {
    trailingCalloutRef.current?.();
    trailingCalloutRef.current = null;
  }, []);

  const clearSuppressTimers = useCallback(() => {
    if (suppressClickResetRef.current) {
      clearTimeout(suppressClickResetRef.current);
      suppressClickResetRef.current = null;
    }
    if (suppressContextResetRef.current) {
      clearTimeout(suppressContextResetRef.current);
      suppressContextResetRef.current = null;
    }
  }, []);

  const clearLongPress = useCallback(() => {
    const active = longPressRef.current;
    if (!active) return;
    clearTimeout(active.timer);
    active.detachScroll();
    longPressRef.current = null;
  }, []);

  useEffect(() => () => {
    clearLongPress();
    clearSuppressTimers();
    clearTrailingCallout();
  }, [clearLongPress, clearSuppressTimers, clearTrailingCallout]);

  const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    // Ignore React synthetic events bubbled from portaled menus.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    clearDocumentSelection();
    if (longPressRef.current) {
      const activePointerId = longPressRef.current.pointerId;
      longPressFiredPointerIdRef.current = activePointerId;
      suppressNextClickRef.current = true;
      clearLongPress();
      clearTrailingCallout();
      trailingCalloutRef.current = suppressTrailingTouchCallout(activePointerId);
    }
    if (suppressNextContextMenuRef.current) {
      suppressNextContextMenuRef.current = false;
      if (suppressContextResetRef.current) {
        clearTimeout(suppressContextResetRef.current);
        suppressContextResetRef.current = null;
      }
      return;
    }
    setMenuPoint({ x: event.clientX, y: event.clientY });
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    suppressNextClickRef.current = false;
    suppressNextContextMenuRef.current = false;
    longPressFiredPointerIdRef.current = null;
    clearSuppressTimers();
    clearTrailingCallout();
    if (event.pointerType !== "touch") return;
    clearDocumentSelection();
    if (longPressRef.current) {
      clearLongPress();
      return;
    }
    const { pointerId, clientX: startX, clientY: startY } = event;
    const rowTarget = event.currentTarget;
    const onScroll = (scrollEvent: Event) => {
      const scroller = scrollEvent.target;
      if (scroller === window || scroller === document || (scroller instanceof Node && scroller.contains(rowTarget))) {
        clearLongPress();
      }
    };
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    const detachSelectGuard = attachSelectStartGuard(rowTarget);
    const detachScroll = () => {
      window.removeEventListener("scroll", onScroll, { capture: true });
      detachSelectGuard();
    };
    const timer = setTimeout(() => {
      clearTrailingCallout();
      trailingCalloutRef.current = suppressTrailingTouchCallout(pointerId);
      detachScroll();
      longPressRef.current = null;
      longPressFiredPointerIdRef.current = pointerId;
      suppressNextClickRef.current = true;
      suppressNextContextMenuRef.current = true;
      clearDocumentSelection();
      setMenuPoint({ x: startX, y: startY });
    }, NAV_ROW_LONG_PRESS_MS);
    longPressRef.current = { timer, pointerId, startX, startY, detachScroll };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = longPressRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.startX;
    const dy = event.clientY - active.startY;
    if (dx * dx + dy * dy > NAV_ROW_LONG_PRESS_MOVE_PX * NAV_ROW_LONG_PRESS_MOVE_PX) {
      clearLongPress();
    }
  };

  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    if (longPressRef.current?.pointerId === event.pointerId) {
      clearLongPress();
    }
    if (longPressFiredPointerIdRef.current === event.pointerId) {
      longPressFiredPointerIdRef.current = null;
      clearSuppressTimers();
      suppressClickResetRef.current = setTimeout(() => {
        suppressNextClickRef.current = false;
        suppressClickResetRef.current = null;
      }, 400);
      suppressContextResetRef.current = setTimeout(() => {
        suppressNextContextMenuRef.current = false;
        suppressContextResetRef.current = null;
      }, 400);
    }
  };

  const onClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    // Ignore clicks coming from the portaled context menu itself.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    if (!suppressNextClickRef.current) return;
    suppressNextClickRef.current = false;
    if (suppressClickResetRef.current) {
      clearTimeout(suppressClickResetRef.current);
      suppressClickResetRef.current = null;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const open = menuPoint !== null;

  return (
    <div
      ref={containerRef}
      className={NO_NATIVE_CALLOUT_CLASS}
      onContextMenu={onContextMenu}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onClickCapture={onClickCapture}
    >
      {children}
      {open && (
        <DropdownMenu open onOpenChange={(next) => { if (!next) setMenuPoint(null); }}>
          {typeof document !== "undefined" && createPortal(
            <DropdownMenuTrigger asChild>
              <span
                aria-hidden
                className="pointer-events-none fixed size-0"
                style={{ left: menuPoint.x, top: menuPoint.y }}
              />
            </DropdownMenuTrigger>,
            document.body
          )}
          <DropdownMenuContent
            align="start"
            side="right"
            sideOffset={4}
            aria-label={`${meta.label} sidebar actions`}
            className="w-44"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              containerRef.current?.querySelector<HTMLElement>("button[data-nav-to]")?.focus();
            }}
          >
            <DropdownMenuItem
              onSelect={() => {
                setMenuPoint(null);
                unpin(id);
              }}
            >
              <PinOff className="size-3.5" />
              Move to More
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onSelect={() => {
                setMenuPoint(null);
                onOpenCustomize();
              }}
            >
              <SlidersHorizontal className="size-3.5" />
              Customize sidebar…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}

/** Shared customizable navigation list for both the desktop sidebar (expanded
 *  or collapsed) and the mobile drawer (inline-expanding More section). */
export function SidebarNavItems({
  collapsed = false,
  inlineMore = false,
  onNavigate,
  onOpenCustomize
}: {
  collapsed?: boolean;
  /** Expand More inline inside the list (mobile drawer) instead of a popover (desktop). */
  inlineMore?: boolean;
  onNavigate?: () => void;
  onOpenCustomize: () => void;
}) {
  const { pathname } = useLocation();
  const order = useUIStore((s) => s.sidebarNavOrder);
  const pinned = useUIStore((s) => s.sidebarNavPinned);
  const lastDeskTab = useUIStore((s) => s.lastDeskTab);
  const pinItem = useUIStore((s) => s.pinSidebarNavItem);
  const counts = useNavAttentionCounts();
  const [moreOpen, setMoreOpen] = useState(false);

  const pinnedSet = useMemo(() => new Set<SidebarNavId>(pinned), [pinned]);
  const pinnedIds = useMemo(() => order.filter((id) => pinnedSet.has(id)), [order, pinnedSet]);
  const hiddenIds = useMemo(() => order.filter((id) => !pinnedSet.has(id)), [order, pinnedSet]);

  const activeHidden = hiddenIds.find((id) => isNavIdActive(id, pathname)) ?? null;

  // Highest-priority attention count among hidden items so moving Tasks, Desk,
  // or On duty into More never silently hides pending notifications.
  const hiddenBadge = useMemo(() => {
    if (hiddenIds.includes("duty") && counts.dutyFailingCount > 0) {
      return { count: counts.dutyFailingCount, urgent: true, failed: true };
    }
    if (hiddenIds.includes("tasks") && counts.tasksNeedYou > 0) {
      return { count: counts.tasksNeedYou, urgent: true, failed: false };
    }
    if (hiddenIds.includes("desk") && counts.deskUnseen > 0) {
      return { count: counts.deskUnseen, urgent: false, failed: false };
    }
    return null;
  }, [hiddenIds, counts]);

  const renderStandardItem = (id: SidebarNavId) => {
    const meta = SIDEBAR_NAV_META[id];
    const active = isNavIdActive(id, pathname);
    const target = resolveNavTarget(id, pathname, lastDeskTab);
    const row = (
      <NavItemRow
        item={{ to: meta.to, label: meta.label, icon: meta.icon }}
        data-slot={meta.slot}
        active={active}
        target={target}
        collapsed={collapsed}
        onNavigate={onNavigate}
      />
    );
    if (collapsed) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>{row}</TooltipTrigger>
          <TooltipContent side="right">{meta.label}</TooltipContent>
        </Tooltip>
      );
    }
    return row;
  };

  const renderPinnedRow = (id: SidebarNavId) => {
    let row: ReactNode;
    if (id === "tasks") {
      row = <TasksNavRow collapsed={collapsed} current={isNavIdActive("tasks", pathname)} onNavigate={onNavigate} />;
    } else if (id === "desk") {
      row = <DeskNavRow collapsed={collapsed} current={isDeskPath(pathname)} onNavigate={onNavigate} />;
    } else if (id === "duty") {
      row = <OnDutyNavRow collapsed={collapsed} current={pathname === "/duty"} onNavigate={onNavigate} />;
    } else {
      row = renderStandardItem(id);
    }
    return (
      <CustomizableRowShell key={id} id={id} onOpenCustomize={onOpenCustomize}>
        {row}
      </CustomizableRowShell>
    );
  };

  const renderMoreSection = () => {
    if (hiddenIds.length === 0) return null;

    if (inlineMore) {
      return (
        <div className="flex flex-col">
          <button
            type="button"
            data-slot="nav-more-toggle"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen((open) => !open)}
            className={cn(expandedLinkClass, activeHidden && !moreOpen && "active")}
          >
            <MoreHorizontal className="size-4 shrink-0" />
            <span className="truncate">More</span>
            {!moreOpen && hiddenBadge ? (
              <span className="ml-auto">
                <AttentionBadge count={hiddenBadge.count} urgent={hiddenBadge.urgent} failed={hiddenBadge.failed} />
              </span>
            ) : !moreOpen && activeHidden ? (
              <span className="ml-auto max-w-[92px] truncate text-2xs font-normal text-faint">
                {SIDEBAR_NAV_META[activeHidden].label}
              </span>
            ) : null}
            <span
              aria-hidden
              className={cn(
                "inline-flex size-[18px] shrink-0 items-center justify-center text-faint",
                !(!moreOpen && (hiddenBadge || activeHidden)) && "ml-auto"
              )}
            >
              <ChevronRight className={cn("size-3.5 transition-transform", moreOpen && "rotate-90")} />
            </span>
          </button>
          <Fold open={moreOpen}>
            <div data-slot="nav-more-list" className="mt-0.5 ml-4 flex flex-col gap-0.5 border-l border-border-soft pl-2">
              {hiddenIds.map((id) => {
                const meta = SIDEBAR_NAV_META[id];
                const Icon = meta.icon;
                const active = isNavIdActive(id, pathname);
                const target = resolveNavTarget(id, pathname, lastDeskTab);
                return (
                  <div key={id} className="flex min-w-0 items-center gap-0.5">
                    <NavButton
                      to={target}
                      data-slot={meta.slot}
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        setMoreOpen(false);
                        onNavigate?.();
                      }}
                      className={cn(expandedLinkClass, "min-w-0 flex-1", active && "active")}
                    >
                      <Icon className="size-4 shrink-0" />
                      <span className="min-w-0 flex-1 truncate">{meta.label}</span>
                      <ItemBadge id={id} counts={counts} />
                    </NavButton>
                    <button
                      type="button"
                      data-slot="nav-more-pin"
                      aria-label={`Pin ${meta.label} to sidebar`}
                      title={`Pin ${meta.label} to sidebar`}
                      onClick={() => pinItem(id)}
                      className="flex size-7 shrink-0 items-center justify-center rounded-sm text-faint transition-colors hover:bg-nav-hover hover:text-foreground pointer-coarse:size-9"
                    >
                      <Pin className="size-3.5" />
                    </button>
                  </div>
                );
              })}
              <button
                type="button"
                data-slot="nav-customize-trigger"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenCustomize();
                }}
                className={cn(expandedLinkClass, "text-faint")}
              >
                <SlidersHorizontal className="size-3.5 shrink-0" />
                <span>Customize sidebar…</span>
              </button>
            </div>
          </Fold>
        </div>
      );
    }

    const triggerButton = collapsed ? (
      <button
        type="button"
        data-slot="nav-more-toggle"
        aria-label="More destinations"
        aria-expanded={moreOpen}
        className={cn(collapsedLinkClass, activeHidden && "active")}
      >
        <MoreHorizontal className="size-4" />
        {hiddenBadge && (
          <AttentionBadge count={hiddenBadge.count} urgent={hiddenBadge.urgent} failed={hiddenBadge.failed} floating />
        )}
      </button>
    ) : (
      <button
        type="button"
        data-slot="nav-more-toggle"
        aria-expanded={moreOpen}
        className={cn(expandedLinkClass, activeHidden && "active")}
      >
        <MoreHorizontal className="size-4 shrink-0" />
        <span className="truncate">More</span>
        {hiddenBadge ? (
          <span className="ml-auto">
            <AttentionBadge count={hiddenBadge.count} urgent={hiddenBadge.urgent} failed={hiddenBadge.failed} />
          </span>
        ) : activeHidden ? (
          <span className="ml-auto max-w-[84px] truncate text-2xs font-normal text-faint">
            {SIDEBAR_NAV_META[activeHidden].label}
          </span>
        ) : null}
        <span
          aria-hidden
          className={cn(
            "inline-flex size-[18px] shrink-0 items-center justify-center text-faint",
            !(hiddenBadge || activeHidden) && "ml-auto"
          )}
        >
          <ChevronRight className="size-3.5" />
        </span>
      </button>
    );

    return (
      <Popover open={moreOpen} onOpenChange={setMoreOpen}>
        {collapsed ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="right">More</TooltipContent>
          </Tooltip>
        ) : (
          <PopoverTrigger asChild>{triggerButton}</PopoverTrigger>
        )}
        <PopoverContent
          side="right"
          align="start"
          sideOffset={8}
          data-slot="nav-more-popover"
          className="max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-16px))] w-56 overflow-y-auto p-1"
        >
          <div className="flex flex-col gap-0.5 pointer-coarse:gap-1">
            {hiddenIds.map((id) => {
              const meta = SIDEBAR_NAV_META[id];
              const Icon = meta.icon;
              const active = isNavIdActive(id, pathname);
              const target = resolveNavTarget(id, pathname, lastDeskTab);
              return (
                <div key={id} className="group/more-row flex min-w-0 items-center gap-0.5 pointer-coarse:gap-1">
                  <NavButton
                    to={target}
                    data-slot={meta.slot}
                    aria-current={active ? "page" : undefined}
                    onClick={() => {
                      setMoreOpen(false);
                      onNavigate?.();
                    }}
                    className={cn(
                      "flex h-8 min-w-0 flex-1 items-center gap-2 rounded-sm px-2 text-xs font-[450] text-muted-foreground transition-colors hover:bg-nav-hover hover:text-foreground pointer-coarse:h-11 [&.active]:bg-sel [&.active]:font-medium [&.active]:text-foreground",
                      active && "active"
                    )}
                  >
                    <Icon className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{meta.label}</span>
                    <ItemBadge id={id} counts={counts} />
                  </NavButton>
                  <button
                    type="button"
                    data-slot="nav-more-pin"
                    aria-label={`Pin ${meta.label} to sidebar`}
                    title={`Pin ${meta.label} to sidebar`}
                    onClick={() => pinItem(id)}
                    className="hit relative flex size-7 shrink-0 items-center justify-center rounded-sm text-faint opacity-70 transition-opacity hover:bg-sel hover:text-foreground group-hover/more-row:opacity-100 focus-visible:opacity-100 pointer-coarse:size-8"
                  >
                    <Pin className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
          <div className="my-1 h-px bg-border-soft" />
          <button
            type="button"
            data-slot="nav-customize-trigger"
            onClick={() => {
              setMoreOpen(false);
              onOpenCustomize();
            }}
            className="flex h-8 w-full items-center gap-2 rounded-sm px-2 text-xs text-muted-foreground transition-colors hover:bg-nav-hover hover:text-foreground pointer-coarse:h-11"
          >
            <SlidersHorizontal className="size-3.5 shrink-0" />
            <span>Customize sidebar…</span>
          </button>
        </PopoverContent>
      </Popover>
    );
  };

  return (
    <>
      {pinnedIds.map(renderPinnedRow)}
      {renderMoreSection()}
    </>
  );
}
