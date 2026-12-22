import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { Infinity as InfinityIcon, Plus } from "lucide-react";
import { useSlideOnReorder } from "@/hooks/useSlideOnReorder";
import { NavButton } from "@/components/NavButton";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import type { ManagerThreadDto } from "@shared/api/agents";
import type { ThreadDot } from "@shared/thread-dot";
import { useThreadDots } from "@/hooks/useThreadDots";
import { isThreadNew, sortThreadsForSidebar } from "@/lib/thread-dot";
import { ThreadStateMark } from "./ThreadStateMark";
import { threadHref } from "@/lib/worker-href";
import { ThreadMenu, type RowMenuOpenRequest } from "@/routes/threads/ThreadMenu";
import { attachSelectStartGuard, clearDocumentSelection, NO_NATIVE_CALLOUT_CLASS, suppressTrailingTouchCallout } from "@/lib/touch-callout-guard";
import { cn } from "@/lib/utils";


export function ThreadsNavSection({ onNavigate, returnFocusTo, animateReorder = true }: {
  onNavigate?: () => void;
  /** Persistent fallback focus target when this section unmounts on click (the mobile drawer). */
  returnFocusTo?: RefObject<HTMLElement | null>;
  /** Slide rows when their order changes; off in the mobile drawer so mount does not force layout. */
  animateReorder?: boolean;
}) {
  const threads = useManagerThreadsStore((s) => s.threads);
  const dots = useThreadDots();
  // Duty threads are not listed here: the On duty page lists them, and those
  // the owner put in the sidebar have their own group above (OnDutyNavSection).
  const sorted = useMemo(
    () => sortThreadsForSidebar([...threads.values()].filter((t) => !t.duty), (id) => dots.get(id) ?? "idle"),
    [threads, dots]
  );
  // A thread that changes its place slides there; asked for less motion, it
  // moves at once.
  const slides = useRef<HTMLDivElement>(null);
  useSlideOnReorder(slides, animateReorder);
  const openNewThread = (event: MouseEvent<HTMLButtonElement>) => {
    const trigger = returnFocusTo?.current ?? event.currentTarget;
    onNavigate?.();
    useNewThreadDialogStore.getState().openDialog(trigger);
  };
  return (
    <div className="flex flex-col">
      <div className="mt-3.5 mb-1 flex h-6 shrink-0 items-center justify-between px-2 select-none pointer-coarse:mt-2 pointer-coarse:mb-0.5 pointer-coarse:h-9">
        <span aria-hidden className="label-group">Threads</span>
        <button
          type="button"
          data-slot="new-thread-trigger"
          aria-label="New thread"
          title="New thread"
          onClick={openNewThread}
          className="-mr-[3px] flex size-6 shrink-0 items-center justify-center rounded-sm text-faint transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:-mr-2 pointer-coarse:size-9"
        >
          {/* On coarse pointers the 36px touch box stays flush with the scroller edge (center at right-18px),
              while shifting the glyph +1px keeps it aligned with the right-17px icon/badge axis above. */}
          <Plus aria-hidden className="size-3.5 pointer-coarse:translate-x-[1px]" />
        </button>
      </div>
      {sorted.length > 0 && <div ref={slides} role="group" aria-label="Threads" className="relative flex flex-col gap-0.5">
        {sorted.map((t) => <ThreadNavRow key={t.id} thread={t} dot={dots.get(t.id) ?? "idle"} onNavigate={onNavigate} />)}
      </div>}
    </div>
  );
}

/** Hold duration for mobile touch long-press on a sidebar thread row.
 *  Short enough to fire ahead of mobile browsers' ~450-500ms native selection/callout. */
export const THREAD_ROW_LONG_PRESS_MS = 400;
/** Finger movement tolerance (px) before cancelling a touch long-press. */
const THREAD_ROW_LONG_PRESS_MOVE_PX = 10;

/** An open thread's row: its link, and its ⋯ menu on fine-pointer devices.
 *  With a mouse the menu shows over the link's end on hover or focus and also
 *  opens on right-click; on touch screens ⋯ is hidden so titles keep full
 *  width and long-pressing the row opens the same menu at the touch point.
 *  `end` is what the row says at its end (a duty thread's next check). */
export function ThreadNavRow({ thread: t, dot, end, onNavigate }: {
  thread: ManagerThreadDto;
  dot: ThreadDot;
  end?: ReactNode;
  onNavigate?: () => void;
}) {
  const unread = isThreadNew(t);
  const [menuRequest, setMenuRequest] = useState<RowMenuOpenRequest | null>(null);
  const requestSeq = useRef(0);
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

  const openMenuAt = useCallback((x: number, y: number) => {
    requestSeq.current += 1;
    setMenuRequest({ id: requestSeq.current, point: { x, y } });
  }, []);

  useEffect(() => {
    return () => {
      clearLongPress();
      clearSuppressTimers();
      clearTrailingCallout();
    };
  }, [clearLongPress, clearSuppressTimers, clearTrailingCallout]);

  const onRowContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    // Ignore React synthetic events bubbled from portaled menus or dialogs
    // (such as right-clicking inside the Rename dialog's text input).
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    clearDocumentSelection();
    if (longPressRef.current) {
      // Some touch browsers fire contextmenu slightly earlier than our timer;
      // cancel the pending timer, guard trailing native callouts, and still
      // suppress the trailing finger-up click.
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
    openMenuAt(event.clientX, event.clientY);
  };

  const onLinkPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    // A fresh press starts clean so a previously suppressed touch release
    // that produced no synthetic click never eats the next tap.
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
      // Ignore scrolling in unrelated containers (such as a streaming chat
      // transcript auto-scrolling behind the mobile drawer).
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
      // Hand off seamlessly from the pre-fire selectstart guard to the
      // document/window trailing callout guard BEFORE opening the modal menu
      // so a browser's ~500ms native long-press cannot leak onto the portal or
      // background page while the finger is still down.
      clearTrailingCallout();
      trailingCalloutRef.current = suppressTrailingTouchCallout(pointerId);
      detachScroll();
      longPressRef.current = null;
      longPressFiredPointerIdRef.current = pointerId;
      suppressNextClickRef.current = true;
      suppressNextContextMenuRef.current = true;
      clearDocumentSelection();
      openMenuAt(startX, startY);
    }, THREAD_ROW_LONG_PRESS_MS);
    longPressRef.current = { timer, pointerId, startX, startY, detachScroll };
  };

  const onLinkPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const active = longPressRef.current;
    if (!active || event.pointerId !== active.pointerId) return;
    if (Math.hypot(event.clientX - active.startX, event.clientY - active.startY) > THREAD_ROW_LONG_PRESS_MOVE_PX) {
      clearLongPress();
    }
  };

  const onLinkPointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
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
      }, 250);
    }
  };

  const onLinkClickCapture = (event: MouseEvent<HTMLButtonElement>) => {
    if (!suppressNextClickRef.current) return;
    suppressNextClickRef.current = false;
    if (suppressClickResetRef.current) {
      clearTimeout(suppressClickResetRef.current);
      suppressClickResetRef.current = null;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      data-slide-key={t.id}
      onContextMenu={onRowContextMenu}
      className={cn("group/row relative flex min-w-0 shrink-0 items-center", NO_NATIVE_CALLOUT_CLASS)}
    >
      <NavButton
        to={threadHref(t.id)}
        matchRoute
        data-thread-title={t.title}
        data-unread={unread || undefined}
        onClick={() => onNavigate?.()}
        onClickCapture={onLinkClickCapture}
        onPointerDown={onLinkPointerDown}
        onPointerMove={onLinkPointerMove}
        onPointerUp={onLinkPointerEnd}
        onPointerCancel={onLinkPointerEnd}
        className={cn(
          "flex h-[30px] pointer-coarse:h-9 min-w-0 flex-1 items-center gap-2.5 rounded-sm px-2 text-xs text-muted-foreground transition-colors group-hover/row:bg-sel group-hover/row:text-foreground [&.active]:bg-sel [&.active]:text-foreground",
          NO_NATIVE_CALLOUT_CLASS,
          "pointer-fine:group-hover/row:pr-7 pointer-fine:group-focus-within/row:pr-7 pointer-fine:group-has-[[data-state=open]]/row:pr-7"
        )}
      >
        <ThreadStateMark dot={dot} />
        {/* Unread is the bright, bold title: a word beside it took the
            title's room and said it again. A screen reader still hears it. */}
        <span className={cn("min-w-0 truncate", unread && "font-semibold text-foreground")}>{t.title}</span>
        {unread && <span className="sr-only">New</span>}
        {t.longLived && (
          <span
            data-slot="thread-long-lived"
            title="Long-lived"
            aria-label="Long-lived"
            className={cn("flex shrink-0 items-center text-faint", !end && "ml-auto")}
          >
            <InfinityIcon aria-hidden className="size-3.5" />
          </span>
        )}
        {end}
      </NavButton>
      <ThreadMenu threadId={t.id} row={{ title: t.title }} onLeave={onNavigate} openRequest={menuRequest} />
    </div>
  );
}
