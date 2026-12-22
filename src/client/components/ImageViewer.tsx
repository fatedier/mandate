import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";

const SWIPE_LOCK_PX = 10;
const SWIPE_STEP_PX = 48;
const SWIPE_FLICK_PX = 24;
const SWIPE_FLICK_VELOCITY = 0.35; // px/ms
const EDGE_DAMPING = 0.28;
const SLIDE_GAP_PX = 24;
const SLIDE_DURATION_MS = 300;
const SNAP_DURATION_MS = 240;
const SLIDE_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const BACKDROP_CLICK_SUPPRESS_MS = 320;
const STAGE_PADDING = "px-6 pt-[calc(env(safe-area-inset-top,0px)+3.5rem)] pb-[calc(env(safe-area-inset-bottom,0px)+3.5rem)] sm:px-14 max-sm:px-0";

interface SlideTransition {
  id: number;
  expectedIndex: number;
  leavingSrc: string;
  leavingFromX: number;
  leavingToX: number;
  enteringFromX: number;
  settled: boolean;
}

interface PeekSlide {
  src: string;
  dir: 1 | -1;
}

interface TouchDragState {
  startX: number;
  startY: number;
  startTime: number;
  axis: "x" | null;
  dx: number;
  visualDx: number;
}

function isViewportZoomed(): boolean {
  return typeof window !== "undefined" && (window.visualViewport?.scale ?? 1) > 1.01;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * A thumbnail that opens its image in place, over the page, as large as the
 * window allows (never larger than it is). Not a new tab: Chrome refuses to
 * load a `data:` URL a page opens there, and the tab stays blank until
 * reloaded. The shared dialog closes it on Esc and on the phone's Back; ×
 * and a click beside the picture close it too. On a phone it is the screen's
 * width on black, and the page's own pinch zooms it; × and the picture
 * keep clear of its safe areas (the app runs under the status bar).
 */
export function ImageViewer({ src, alt, label, className, children }: {
  src: string;
  alt: string;
  /** The thumbnail button's name, where its content holds more than the
   *  picture (a control inside it would be read into it). */
  label?: string;
  /** The thumbnail button's. */
  className?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <ImageLightbox
      open={open}
      onOpenChange={setOpen}
      src={src}
      alt={alt}
      trigger={(
        <button type="button" data-slot="image-open" title={alt} aria-label={label} className={className}>
          {children}
        </button>
      )}
    />
  );
}

/** Where a picture is among others shown with it (a report's), and the way
 *  to step to the previous or next picture; paging stops at the ends. */
export interface LightboxPaging {
  index: number;
  count: number;
  caption: string;
  /** Adjacent picture URLs, when available, so a touch swipe previews the
   *  incoming picture sliding in beside the current one. */
  prevSrc?: string;
  nextSrc?: string;
  onStep: (delta: 1 | -1) => void;
}

/**
 * The picture over the page: the whole window, the picture fitted, × / Esc /
 * a press beside it close it, the phone's Back too. With paging (more than
 * one picture), ‹ and › at its sides, ← →, and single-finger horizontal touch
 * swipes step between pictures (stopping at the first and last with damped
 * rubber-band resistance on swipe), and the bottom says where it is
 * ("3 / 7 · caption").
 */
export function ImageLightbox({ open, onOpenChange, src, alt, paging, trigger, returnFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  src: string;
  alt: string;
  paging?: LightboxPaging;
  /** What opens it, when it is a button on the page (a thumbnail): focus
   *  goes back to it when the picture closes. */
  trigger?: ReactNode;
  /** Opened from something with no trigger (a report's frame): where focus
   *  goes back when the picture closes, so its keys work again. */
  returnFocus?: () => HTMLElement | null;
}) {
  const paged = paging && paging.count > 1 ? paging : null;
  const isPaged = paged !== null;
  const canPrev = isPaged && paged.index > 0;
  const canNext = isPaged && paged.index < paged.count - 1;

  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);
  const [dragOffset, setDragOffset] = useState(0);
  const [snapping, setSnapping] = useState(false);
  const [peek, setPeek] = useState<PeekSlide | null>(null);
  const [transition, setTransition] = useState<SlideTransition | null>(null);

  const dragRef = useRef<TouchDragState | null>(null);
  const suppressBackdropClickUntilRef = useRef(0);
  const transitionIdRef = useRef(0);
  const transitionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);
  const rafNestedRef = useRef<number | null>(null);

  const latestRef = useRef({ paged, canPrev, canNext, src });
  useEffect(() => {
    latestRef.current = { paged, canPrev, canNext, src };
  }, [paged, canPrev, canNext, src]);

  const clearTimers = useCallback(() => {
    if (transitionTimerRef.current !== null) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }
    if (snapTimerRef.current !== null) {
      clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (rafNestedRef.current !== null) {
      cancelAnimationFrame(rafNestedRef.current);
      rafNestedRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) {
      dragRef.current = null;
    }
    return clearTimers;
  }, [open, clearTimers]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      clearTimers();
      dragRef.current = null;
      setDragOffset(0);
      setSnapping(false);
      setPeek(null);
      setTransition(null);
    }
    onOpenChange(nextOpen);
  }, [clearTimers, onOpenChange]);

  const getStride = useCallback(() => {
    const width = contentEl?.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0) || 360;
    return width + SLIDE_GAP_PX;
  }, [contentEl]);

  const snapBack = useCallback(() => {
    if (snapTimerRef.current !== null) clearTimeout(snapTimerRef.current);
    setSnapping(true);
    setDragOffset(0);
    snapTimerRef.current = setTimeout(() => {
      snapTimerRef.current = null;
      setSnapping(false);
      setPeek(null);
    }, SNAP_DURATION_MS + 20);
  }, []);

  const triggerStep = useCallback((delta: 1 | -1, startDragOffset = 0) => {
    const { paged: curPaged, canPrev: curCanPrev, canNext: curCanNext, src: curSrc } = latestRef.current;
    if (!curPaged) return;
    if (delta === -1 && !curCanPrev) return;
    if (delta === 1 && !curCanNext) return;

    clearTimers();
    setSnapping(false);
    setDragOffset(0);
    setPeek(null);

    if (prefersReducedMotion()) {
      setTransition(null);
      curPaged.onStep(delta);
      return;
    }

    const stride = getStride();
    const id = ++transitionIdRef.current;
    setTransition({
      id,
      expectedIndex: curPaged.index + delta,
      leavingSrc: curSrc,
      leavingFromX: startDragOffset,
      leavingToX: -delta * stride,
      enteringFromX: delta * stride + startDragOffset,
      settled: false
    });
    curPaged.onStep(delta);

    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      rafNestedRef.current = requestAnimationFrame(() => {
        rafNestedRef.current = null;
        setTransition((cur) => (cur && cur.id === id ? { ...cur, settled: true } : cur));
      });
    });
    transitionTimerRef.current = setTimeout(() => {
      transitionTimerRef.current = null;
      setTransition((cur) => (cur && cur.id === id ? null : cur));
    }, SLIDE_DURATION_MS + 60);
  }, [clearTimers, getStride]);

  // Native touch listeners on the dialog surface so horizontal swipes can call
  // preventDefault() without blocking native pinch-zoom or vertical scrolling.
  useEffect(() => {
    if (!open || !contentEl || !isPaged) return;

    const finishDrag = (canceled: boolean) => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      if (drag.axis !== "x") return;

      suppressBackdropClickUntilRef.current = Date.now() + BACKDROP_CLICK_SUPPRESS_MS;
      if (canceled) {
        snapBack();
        return;
      }

      const elapsed = Math.max(1, performance.now() - drag.startTime);
      const velocity = Math.abs(drag.dx) / elapsed;
      const shouldStep = Math.abs(drag.dx) >= SWIPE_STEP_PX
        || (Math.abs(drag.dx) >= SWIPE_FLICK_PX && velocity >= SWIPE_FLICK_VELOCITY);
      if (!shouldStep) {
        snapBack();
        return;
      }

      const delta: 1 | -1 = drag.dx < 0 ? 1 : -1;
      const { canPrev: curCanPrev, canNext: curCanNext } = latestRef.current;
      const allowed = delta === 1 ? curCanNext : curCanPrev;
      if (!allowed) {
        snapBack();
        return;
      }
      triggerStep(delta, drag.visualDx);
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        if (dragRef.current) finishDrag(true);
        return;
      }
      if (isViewportZoomed()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("button")) return;
      const touch = event.touches[0];
      if (!touch) return;
      clearTimers();
      setSnapping(false);
      setPeek(null);
      setTransition(null);
      dragRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        startTime: performance.now(),
        axis: null,
        dx: 0,
        visualDx: 0
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      if (event.touches.length !== 1 || isViewportZoomed()) {
        finishDrag(true);
        return;
      }
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - drag.startX;
      const dy = touch.clientY - drag.startY;
      if (drag.axis === null) {
        const adx = Math.abs(dx);
        const ady = Math.abs(dy);
        if (adx < SWIPE_LOCK_PX && ady < SWIPE_LOCK_PX) return;
        if (adx > ady * 1.2) {
          drag.axis = "x";
        } else {
          dragRef.current = null;
          return;
        }
      }
      event.preventDefault();
      drag.dx = dx;
      const { paged: curPaged, canPrev: curCanPrev, canNext: curCanNext } = latestRef.current;
      const atBoundary = (dx > 0 && !curCanPrev) || (dx < 0 && !curCanNext);
      drag.visualDx = atBoundary ? Math.round(dx * EDGE_DAMPING) : dx;
      setDragOffset(drag.visualDx);
      if (dx < 0 && curCanNext && curPaged?.nextSrc) {
        const nextSrc = curPaged.nextSrc;
        setPeek((prev) => (prev && prev.src === nextSrc && prev.dir === 1 ? prev : { src: nextSrc, dir: 1 }));
      } else if (dx > 0 && curCanPrev && curPaged?.prevSrc) {
        const prevSrc = curPaged.prevSrc;
        setPeek((prev) => (prev && prev.src === prevSrc && prev.dir === -1 ? prev : { src: prevSrc, dir: -1 }));
      } else {
        setPeek(null);
      }
    };

    const onTouchEnd = () => finishDrag(false);
    const onTouchCancel = () => finishDrag(true);

    contentEl.addEventListener("touchstart", onTouchStart, { passive: true });
    contentEl.addEventListener("touchmove", onTouchMove, { passive: false });
    contentEl.addEventListener("touchend", onTouchEnd, { passive: true });
    contentEl.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      contentEl.removeEventListener("touchstart", onTouchStart);
      contentEl.removeEventListener("touchmove", onTouchMove);
      contentEl.removeEventListener("touchend", onTouchEnd);
      contentEl.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [open, contentEl, isPaged, clearTimers, snapBack, triggerStep]);

  const stride = getStride();
  const activeTransition = open && transition && paged && transition.expectedIndex === paged.index ? transition : null;
  const activeDragOffset = open ? dragOffset : 0;
  const activeSnapping = open && snapping;
  const activeStyle: CSSProperties | undefined = activeTransition
    ? {
        transform: `translate3d(${activeTransition.settled ? 0 : activeTransition.enteringFromX}px, 0, 0)`,
        transition: activeTransition.settled ? `transform ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}` : "none",
        willChange: "transform"
      }
    : (activeDragOffset !== 0 || activeSnapping)
      ? {
          transform: `translate3d(${activeDragOffset}px, 0, 0)`,
          transition: activeSnapping ? `transform ${SNAP_DURATION_MS}ms ${SLIDE_EASING}` : "none",
          willChange: "transform"
        }
      : undefined;

  const activePeek = open && !activeTransition ? peek : null;
  const peekX = activePeek ? activePeek.dir * stride + activeDragOffset : 0;

  // On a phone the picture fills the width and the arrows sit on it: a dark
  // ground keeps them seen over a light screenshot.
  const side = "hit absolute top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:outline-none disabled:cursor-default disabled:opacity-30 disabled:hover:bg-white/10 max-sm:bg-black/55 max-sm:hover:bg-black/70 max-sm:disabled:hover:bg-black/55";
  const imgClass = "min-h-0 min-w-0 max-h-full max-w-full select-none rounded-md object-contain max-sm:rounded-none";

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        ref={setContentEl}
        showCloseButton={false}
        aria-describedby={undefined}
        // The dialog fills the window; the picture sits in its middle. A
        // click that lands on the dialog itself landed beside the picture.
        onClick={(event) => {
          if (Date.now() < suppressBackdropClickUntilRef.current) return;
          if (event.target === event.currentTarget) handleOpenChange(false);
        }}
        onCloseAutoFocus={(event) => {
          const back = returnFocus?.();
          if (!back) return;
          event.preventDefault();
          back.focus();
        }}
        onKeyDown={(event) => {
          if (!paged || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
          event.preventDefault();
          triggerStep(event.key === "ArrowRight" ? 1 : -1);
        }}
        className={`inset-0 flex max-h-none max-w-none translate-x-0 translate-y-0 items-center justify-center overflow-hidden rounded-none border-0 bg-black/40 ${STAGE_PADDING} shadow-none sm:max-w-none max-sm:bg-black/85${paged ? " [touch-action:pan-y_pinch-zoom]" : ""}`}
      >
        <DialogTitle className="sr-only">{alt}</DialogTitle>
        {/* Keyed: another picture is a new element, so the last one never
            shows under the new position while it loads. */}
        <img
          key={paged ? `${paged.index}:${src}` : src}
          data-slot="lightbox-image"
          src={src}
          alt={alt}
          draggable={false}
          style={activeStyle}
          className={imgClass}
        />
        {activeTransition && (
          <div aria-hidden="true" data-slot="lightbox-leaving" className={`pointer-events-none absolute inset-0 flex items-center justify-center ${STAGE_PADDING}`}>
            <img
              src={activeTransition.leavingSrc}
              alt=""
              draggable={false}
              style={{
                transform: `translate3d(${activeTransition.settled ? activeTransition.leavingToX : activeTransition.leavingFromX}px, 0, 0)`,
                transition: activeTransition.settled ? `transform ${SLIDE_DURATION_MS}ms ${SLIDE_EASING}` : "none",
                willChange: "transform"
              }}
              className={imgClass}
            />
          </div>
        )}
        {activePeek && (
          <div aria-hidden="true" data-slot="lightbox-peek" className={`pointer-events-none absolute inset-0 flex items-center justify-center ${STAGE_PADDING}`}>
            <img
              src={activePeek.src}
              alt=""
              draggable={false}
              style={{
                transform: `translate3d(${peekX}px, 0, 0)`,
                transition: activeSnapping ? `transform ${SNAP_DURATION_MS}ms ${SLIDE_EASING}` : "none",
                willChange: "transform"
              }}
              className={imgClass}
            />
          </div>
        )}
        {paged && (
          <>
            <button
              type="button"
              aria-label="Previous picture"
              title="Previous picture"
              disabled={!canPrev}
              onClick={() => triggerStep(-1)}
              className={`${side} left-[calc(env(safe-area-inset-left,0px)+0.75rem)]`}
            >
              <ChevronLeft className="size-5" aria-hidden />
            </button>
            <button
              type="button"
              aria-label="Next picture"
              title="Next picture"
              disabled={!canNext}
              onClick={() => triggerStep(1)}
              className={`${side} right-[calc(env(safe-area-inset-right,0px)+0.75rem)]`}
            >
              <ChevronRight className="size-5" aria-hidden />
            </button>
            <span
              data-slot="lightbox-count"
              className="num absolute bottom-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] left-1/2 max-w-[calc(100%-2rem)] -translate-x-1/2 truncate rounded-full bg-black/40 px-3 py-1 text-xs text-white"
            >
              {`${paged.index + 1} / ${paged.count}${paged.caption ? ` · ${paged.caption}` : ""}`}
            </span>
          </>
        )}
        <DialogPrimitive.Close
          aria-label="Close"
          className="hit absolute top-[calc(env(safe-area-inset-top,0px)+0.75rem)] right-[calc(env(safe-area-inset-right,0px)+0.75rem)] flex size-9 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:outline-none"
        >
          <XIcon className="size-4" aria-hidden />
        </DialogPrimitive.Close>
      </DialogContent>
    </Dialog>
  );
}
