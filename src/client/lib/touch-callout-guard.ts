import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";

/**
 * Helpers that stop mobile browsers (iOS Safari / Android Chrome) from popping
 * their native text-selection / copy callout at the same time as a custom
 * long-press menu. Scoped strictly to interactive menu triggers so normal chat
 * prose remains freely selectable.
 */

/** Suppresses iOS touch callouts without altering text selection (safe for
 *  inline prose chips that must stay copyable when selecting surrounding text). */
export const NO_TOUCH_CALLOUT_ONLY_CLASS =
  "[-webkit-touch-callout:none] [&_*]:[-webkit-touch-callout:none]";

/** Suppresses text selection and iOS touch callouts on the trigger and its
 *  inline children so long-pressing a chip, sidebar row, or task card never
 *  starts a word selection behind a custom menu. */
export const NO_NATIVE_CALLOUT_CLASS =
  "select-none [-webkit-touch-callout:none] [&_*]:select-none [&_*]:[-webkit-touch-callout:none]";

/** Clears any accidental browser selection range (such as one started just
 *  before a long-press timer or contextmenu handler fired). */
export function clearDocumentSelection(): void {
  if (typeof window === "undefined") return;
  try {
    const selection = window.getSelection();
    if (selection && selection.rangeCount > 0) {
      selection.removeAllRanges();
    }
  } catch {
    // Ignore environments without a live Selection implementation.
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    Boolean(target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'))
  );
}

/** Prevents native `selectstart` during an active touch hold (on `document` in
 *  capture phase so mobile hit-slop cannot latch onto a neighbor or background
 *  transcript behind a non-modal drawer) and automatically cleans up on window
 *  pointerup/pointercancel/touchend/touchcancel or when the returned cleanup
 *  function is invoked. */
export function attachSelectStartGuard(
  target: EventTarget,
  onRelease?: (reason: "pointerup" | "pointercancel" | "manual") => void
): () => void {
  let active = true;
  const selectHost: EventTarget = typeof document !== "undefined" ? document : target;
  const onSelectStart = (event: Event) => {
    if (isEditableTarget(event.target)) return;
    event.preventDefault();
  };
  const detach = (reason: "pointerup" | "pointercancel" | "manual") => {
    if (!active) return;
    active = false;
    selectHost.removeEventListener("selectstart", onSelectStart, true);
    if (typeof window !== "undefined") {
      window.removeEventListener("pointerup", onWindowPointerUp, true);
      window.removeEventListener("pointercancel", onWindowPointerCancel, true);
      window.removeEventListener("touchend", onWindowTouchEnd, true);
      window.removeEventListener("touchcancel", onWindowTouchCancel, true);
    }
    onRelease?.(reason);
  };
  const onWindowPointerUp = () => detach("pointerup");
  const onWindowPointerCancel = () => detach("pointercancel");
  const onWindowTouchEnd = () => detach("pointerup");
  const onWindowTouchCancel = () => detach("pointercancel");
  selectHost.addEventListener("selectstart", onSelectStart, true);
  if (typeof window !== "undefined") {
    window.addEventListener("pointerup", onWindowPointerUp, true);
    window.addEventListener("pointercancel", onWindowPointerCancel, true);
    window.addEventListener("touchend", onWindowTouchEnd, true);
    window.addEventListener("touchcancel", onWindowTouchCancel, true);
  }
  return () => detach("manual");
}

const TRAILING_CALLOUT_TAIL_MS = 350;
const TRAILING_CALLOUT_MAX_MS = 1500;

/**
 * Suppresses trailing native browser `contextmenu` and `selectstart` events
 * after a custom touch long-press opens a portaled menu (which can intercept
 * hit-testing or set `body { pointer-events: none }` before the browser's
 * ~500ms native long-press fires). Stays active while the finger remains down
 * plus a brief post-release tail, and auto-detaches on mouse/keyboard activity
 * or a safety timeout.
 */
export function suppressTrailingTouchCallout(activePointerId?: number): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }
  let active = true;
  let released = false;
  let canceled = false;
  let tailTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;

  const detach = () => {
    if (!active) return;
    active = false;
    if (tailTimer !== null) {
      clearTimeout(tailTimer);
      tailTimer = null;
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    window.removeEventListener("contextmenu", onContextMenu, true);
    document.removeEventListener("selectstart", onSelectStart, true);
    window.removeEventListener("pointerup", onPointerUp, true);
    window.removeEventListener("pointercancel", onPointerCancel, true);
    window.removeEventListener("touchend", onRelease, true);
    window.removeEventListener("touchcancel", onRelease, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyDown, true);
  };

  const onContextMenu = (event: Event) => {
    if (isEditableTarget(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    clearDocumentSelection();
  };

  const onSelectStart = (event: Event) => {
    if (isEditableTarget(event.target)) return;
    event.preventDefault();
    clearDocumentSelection();
  };

  const onRelease = () => {
    if (released) return;
    released = true;
    clearDocumentSelection();
    tailTimer = setTimeout(detach, TRAILING_CALLOUT_TAIL_MS);
  };

  const onPointerUp = (event: PointerEvent) => {
    if (activePointerId !== undefined && event.pointerId !== activePointerId) return;
    onRelease();
  };

  const onPointerCancel = (event: PointerEvent) => {
    if (activePointerId !== undefined && event.pointerId !== activePointerId) return;
    // Keep suppressing while the OS fires its post-pointercancel native callout,
    // but allow the next fresh touch interaction to detach immediately.
    canceled = true;
    clearDocumentSelection();
  };

  const onPointerDown = (event: PointerEvent) => {
    if (released || canceled || event.pointerType !== "touch") {
      detach();
    }
  };

  const onKeyDown = () => {
    detach();
  };

  window.addEventListener("contextmenu", onContextMenu, true);
  document.addEventListener("selectstart", onSelectStart, true);
  window.addEventListener("pointerup", onPointerUp, true);
  window.addEventListener("pointercancel", onPointerCancel, true);
  window.addEventListener("touchend", onRelease, true);
  window.addEventListener("touchcancel", onRelease, true);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  maxTimer = setTimeout(detach, TRAILING_CALLOUT_MAX_MS);

  return detach;
}

const POST_CANCEL_TOUCH_WINDOW_MS = 80;

/**
 * Guards task cards and rows against mobile long-press native selection and
 * accidental context-menu popups, while preserving desktop mouse right-click
 * and keyboard context menus (Shift+F10 / ContextMenu key) even after touch
 * scrolling or taps.
 */
export function useTouchContextMenuGuard() {
  const touchActiveRef = useRef(false);
  const cancelTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detachSelectGuardRef = useRef<(() => void) | null>(null);

  const clearCancelTimer = useCallback(() => {
    if (cancelTimerRef.current !== null) {
      clearTimeout(cancelTimerRef.current);
      cancelTimerRef.current = null;
    }
  }, []);

  const clearSelectGuard = useCallback(() => {
    detachSelectGuardRef.current?.();
    detachSelectGuardRef.current = null;
  }, []);

  const clearTouchState = useCallback(() => {
    clearCancelTimer();
    touchActiveRef.current = false;
  }, [clearCancelTimer]);

  const schedulePostCancelClear = useCallback(() => {
    clearCancelTimer();
    cancelTimerRef.current = setTimeout(() => {
      cancelTimerRef.current = null;
      touchActiveRef.current = false;
    }, POST_CANCEL_TOUCH_WINDOW_MS);
  }, [clearCancelTimer]);

  useEffect(() => () => {
    clearSelectGuard();
    clearTouchState();
  }, [clearSelectGuard, clearTouchState]);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    clearSelectGuard();
    clearCancelTimer();
    if (event.pointerType === "mouse") {
      touchActiveRef.current = false;
      return;
    }
    touchActiveRef.current = true;
    detachSelectGuardRef.current = attachSelectStartGuard(event.currentTarget, (reason) => {
      detachSelectGuardRef.current = null;
      if (reason === "pointerup") {
        clearTouchState();
      } else if (reason === "pointercancel") {
        // Mobile browsers may emit contextmenu right after pointercancel during
        // a long-press; keep touchActive true only for that brief handoff.
        schedulePostCancelClear();
      }
    });
  }, [clearCancelTimer, clearSelectGuard, clearTouchState, schedulePostCancelClear]);

  const onPointerUp = useCallback(() => {
    clearSelectGuard();
    clearTouchState();
  }, [clearSelectGuard, clearTouchState]);

  const onPointerCancel = useCallback(() => {
    clearSelectGuard();
    if (touchActiveRef.current) {
      schedulePostCancelClear();
    }
  }, [clearSelectGuard, schedulePostCancelClear]);

  const onKeyDown = useCallback(() => {
    clearTouchState();
  }, [clearTouchState]);

  const isTouchContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>): boolean => {
    const nativePointerType = (event.nativeEvent as { pointerType?: string }).pointerType;
    if (nativePointerType === "touch" || nativePointerType === "pen") return true;
    if (nativePointerType === "mouse" || nativePointerType === "") return false;
    if (event.button === 2) return false;
    return touchActiveRef.current;
  }, []);

  return {
    onPointerDown,
    onPointerUp,
    onPointerCancel,
    onKeyDown,
    isTouchContextMenu
  };
}
