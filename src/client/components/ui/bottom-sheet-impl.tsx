import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Drawer } from "vaul";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { CloseRequests } from "@/lib/close-requests";
import { cn } from "@/lib/utils";
import { BottomSheetPrimitivesContext, type BottomSheetPrimitives } from "./bottom-sheet-context";
import type { BottomSheetProps } from "./bottom-sheet";

/** Where a phone sheet rests: half the screen when it opens, all of it (bar a
 *  sliver of what is behind) when pulled up by the handle. Dragging down goes
 *  back to half, then closes. */
const BOTTOM_SHEET_SNAP_POINTS: [number, number] = [0.5, 1];

const FULL_ONLY_SNAP_POINTS: [number] = [1];

/** A drag released with less than this share of the screen still showing
 *  closes the sheet. vaul on its own only picks the nearest resting height,
 *  so a slow pull down from half bounced back to half; only a flick closed. */
const BOTTOM_SHEET_CLOSE_BELOW = 0.35;

const PRIMITIVES: BottomSheetPrimitives = {
  Title: Drawer.Title,
  Close: Drawer.Close
};

export function BottomSheetImpl({
  open,
  onOpenChange,
  header,
  children,
  slot,
  bodyClassName,
  full,
  onFullChange,
  fullOnly = false,
  fitContent = false,
  dismissible = true,
  onEscapeKeyDown,
  initialFocus,
  returnFocus
}: BottomSheetProps) {
  const { keyboardOffset, keyboardHeight } = useVisualViewport(open);
  const keyboardOpen = keyboardHeight > 0;
  const vvHeight =
    keyboardOffset > 0 && typeof window !== "undefined" && window.visualViewport
      ? Math.round(window.visualViewport.height)
      : 0;
  // Reposition above the iOS soft keyboard ourselves instead of vaul's built-in
  // `repositionInputs`, whose boolean `keyboardIsOpen` toggle inverts on
  // multi-step keyboard resizes (e.g. IME candidate bars) and drops snap-point
  // sheets back to `bottom: 0` behind the keyboard.
  const keyboardStyle: CSSProperties | undefined = keyboardOffset > 0
    ? {
        bottom: `${keyboardOffset}px`,
        maxHeight: vvHeight > 0
          ? fitContent
            ? `min(70dvh, calc(${vvHeight}px - env(safe-area-inset-top) - 0.5rem))`
            : `calc(${vvHeight}px - env(safe-area-inset-top) - 0.5rem)`
          : fitContent
            ? `min(70dvh, calc(100dvh - ${keyboardOffset}px - env(safe-area-inset-top) - 0.5rem))`
            : `calc(100dvh - ${keyboardOffset}px - env(safe-area-inset-top) - 0.5rem)`
      }
    : undefined;
  const [ownSnap, setOwnSnap] = useState<number | string | null>(BOTTOM_SHEET_SNAP_POINTS[0]);
  const controlled = full !== undefined;
  const snapPoints = fullOnly ? FULL_ONLY_SNAP_POINTS : BOTTOM_SHEET_SNAP_POINTS;
  const snap = fullOnly ? FULL_ONLY_SNAP_POINTS[0] : controlled ? BOTTOM_SHEET_SNAP_POINTS[full ? 1 : 0] : ownSnap;
  // vaul resets the height 500 ms after its own Close and does not cancel
  // that when the sheet goes: a sheet gone says nothing more (the reset of
  // one closed full would drop the next sheet, opened full, to half). Set in
  // a layout effect, ahead of vaul's own effects.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const setSnap = (next: number | string | null) => {
    if (fullOnly || fitContent || !mounted.current) return;
    if (controlled) onFullChange?.(next === BOTTOM_SHEET_SNAP_POINTS[1]);
    else setOwnSnap(next);
  };
  // Every opening starts at half, however it was left: reset when `open` turns
  // true, during render, rather than in an effect that would paint a frame at
  // the old height first.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && !controlled && !fitContent) setOwnSnap(BOTTOM_SHEET_SNAP_POINTS[0]);
  }
  const expanded = fitContent || snap === BOTTOM_SHEET_SNAP_POINTS[1];

  // At half the content cannot scroll, so whatever was scrolled to up at full
  // height would hide its top with no way back but pulling up again.
  const bodyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!expanded && bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [expanded, open]);

  // Closed, focus goes back to what it was opened from at once, not when its
  // slide out ends: by then a tap may have put it somewhere else. Closing
  // can also take the sheet away with what held it (the strip changing its
  // shape as it closes): gone while open, it gives focus back all the same,
  // to what is on the page by then.
  const wasOpenRef = useRef(open);
  const initialFocusRef = useRef(initialFocus);
  const returnFocusRef = useRef(returnFocus);
  useEffect(() => {
    initialFocusRef.current = initialFocus;
  }, [initialFocus]);
  // Run initialFocus whenever the sheet opens — covers both the first lazy
  // mount (after a slow chunk load) and rapid re-opens while vaul still keeps
  // Drawer.Content mounted during its close animation (where onOpenAutoFocus
  // does not fire again).
  useEffect(() => {
    if (!open) return;
    const focusTarget = () => {
      const target = initialFocusRef.current?.();
      if (target?.isConnected) {
        target.focus();
        return true;
      }
      return false;
    };
    if (focusTarget()) return;
    const raf = requestAnimationFrame(() => {
      focusTarget();
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);
  useEffect(() => {
    returnFocusRef.current = returnFocus;
    if (wasOpenRef.current && !open) giveFocusTo(returnFocus);
    wasOpenRef.current = open;
  }, [open, returnFocus]);
  useEffect(() => () => {
    if (wasOpenRef.current) giveFocusTo(returnFocusRef.current);
  }, []);

  // Where the current drag started, to judge how far down it was released.
  const dragStartY = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  const snapProps = fitContent
    ? {}
    : {
        snapPoints,
        activeSnapPoint: snap,
        setActiveSnapPoint: setSnap,
        fadeFromIndex: 0,
        onRelease: (event: React.PointerEvent<HTMLDivElement>) => {
          const start = dragStartY.current;
          dragStartY.current = null;
          if (!dismissible || start === null) return;
          const showing = (expanded ? 1 : BOTTOM_SHEET_SNAP_POINTS[0]) - (event.clientY - start) / window.innerHeight;
          if (showing < BOTTOM_SHEET_CLOSE_BELOW) onOpenChange(false);
        }
      };

  return (
    <BottomSheetPrimitivesContext.Provider value={PRIMITIVES}>
      <Drawer.Root
        open={open}
        onOpenChange={(next) => {
          if (!next && !dismissible) return;
          onOpenChange(next);
        }}
        dismissible={dismissible}
        repositionInputs={false}
        {...snapProps}
      >
        <Drawer.Portal>
          <Drawer.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Drawer.Content
            data-slot={slot}
            data-expanded={expanded ? "true" : "false"}
            data-keyboard-open={keyboardOpen ? "true" : undefined}
            data-vaul-no-drag={dismissible ? undefined : ""}
            ref={contentRef}
            style={keyboardStyle}
            aria-describedby={undefined}
            onPointerDownCapture={fitContent || !dismissible ? undefined : (event) => { dragStartY.current = event.clientY; }}
            onEscapeKeyDown={onEscapeKeyDown}
            // Focus goes to the sheet itself, which names it to a screen reader.
            // Not vaul's default, which leaves it on the trigger the dialog now
            // hides; and not Radix's first focusable either, which in the pane
            // switcher is a row in the body, where focus pulls the sheet up.
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              const target = initialFocusRef.current?.();
              if (target?.isConnected) target.focus();
              else contentRef.current?.focus();
            }}
            // Given back on closing (below); once its slide out ends, focus is
            // not moved again, from wherever it is by then.
            onCloseAutoFocus={(event) => {
              if (returnFocus) event.preventDefault();
            }}
            // Full height, slid down to the resting point: at half, the lower
            // half is below the screen until the sheet is pulled up. In
            // `fitContent` mode, the sheet sizes to its content up to 70dvh so
            // short pickers stay light and long lists scroll with page context
            // still visible above.
            // The bottom safe area pads the sheet, not its body: callers pad the
            // body's bottom, and on one element theirs replaced the inset. While
            // the soft keyboard is open the sheet rests above the keyboard rather
            // than the home indicator, so omitting the inset preserves list height.
            className={cn(
              "fixed inset-x-0 bottom-0 z-50 flex flex-col rounded-t-2xl bg-background outline-none",
              !keyboardOpen && "pb-[env(safe-area-inset-bottom)]",
              fitContent
                ? "h-auto max-h-[min(70dvh,calc(100dvh-env(safe-area-inset-top)-0.5rem))]"
                : "h-full max-h-[calc(100dvh-env(safe-area-inset-top)-0.5rem)]"
            )}
          >
            {/* vaul styles its handle from a stylesheet it injects after ours,
                light grey for a light page; `!` keeps it on the theme's tokens. */}
            <Drawer.Handle className="mt-2 mb-1 h-1! w-9! shrink-0 rounded-full! bg-border! opacity-100!" />
            <CloseRequests />
            {header}
            <div
              ref={bodyRef}
              data-slot="bottom-sheet-body"
              // Without a focusable handle, moving focus into the content is how
              // a keyboard or switch user reaches what is below the fold. Only
              // focus the browser would draw a ring for: a tap focuses too, and
              // tapping a row must not throw the sheet to full height.
              onFocusCapture={(event) => {
                if (!expanded && (event.target as Element).matches?.(":focus-visible")) {
                  setSnap(BOTTOM_SHEET_SNAP_POINTS[1]);
                }
              }}
              className={cn("min-h-0 flex-1", expanded ? "overflow-y-auto" : "overflow-hidden", bodyClassName)}
            >
              {children}
            </div>
          </Drawer.Content>
        </Drawer.Portal>
      </Drawer.Root>
    </BottomSheetPrimitivesContext.Provider>
  );
}

/** Focus to `target` (asked now, if a function), if it is on the page. */
function giveFocusTo(target: BottomSheetProps["returnFocus"]): void {
  const element = typeof target === "function" ? target() : target;
  if (element?.isConnected) element.focus();
}
