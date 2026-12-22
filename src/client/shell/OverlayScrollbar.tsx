import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

const TRACK_WIDTH_PX = 10;
const TRACK_INSET_PX = 4;
const MIN_THUMB_PX = 28;
const EDGE_HOVER_PX = 14;
const SCROLL_HIDE_DELAY_MS = 750;
const HOVER_HIDE_DELAY_MS = 350;
const USER_INPUT_WINDOW_MS = 450;

const NAV_SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="option"]';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function queryOpenModals(): HTMLElement[] {
  const list = document.querySelectorAll<HTMLElement>('[aria-modal="true"], [role="alertdialog"]');
  return list.length === 0 ? [] : Array.from(list);
}

function isBlockedByModal(node: HTMLElement, modals?: readonly HTMLElement[]): boolean {
  if (node.closest('[aria-hidden="true"], [inert]')) return true;
  const openModals = modals ?? queryOpenModals();
  if (openModals.length === 0) return false;
  for (const modal of openModals) {
    if (modal.contains(node)) return false;
  }
  return true;
}

function isOverlayVerticalScroller(node: HTMLElement, modals?: readonly HTMLElement[]): boolean {
  if (node === document.body || node === document.documentElement) return false;
  // Cheap geometric check first so non-scrolling ancestors skip closest(), modal queries, and getComputedStyle().
  if (node.clientHeight <= 0 || node.scrollHeight <= node.clientHeight + 1) return false;
  if (node.classList.contains("scrollbar-drag") || node.classList.contains("scrollbar-drag-desktop")) return false;
  const overflowY = getComputedStyle(node).overflowY;
  if (overflowY !== "auto" && overflowY !== "scroll") return false;
  if (node.closest('[data-scrollbar="none"], [data-slot="overlay-scrollbar"], .xterm')) return false;
  if (isBlockedByModal(node, modals)) return false;
  return true;
}

function canScrollInDirection(el: HTMLElement, deltaY: number): boolean {
  if (deltaY < 0) return el.scrollTop > 0;
  if (deltaY > 0) return el.scrollTop + el.clientHeight < el.scrollHeight - 1;
  return false;
}

function canScrollHorizontally(el: HTMLElement, deltaX: number): boolean {
  if (deltaX < 0) return el.scrollLeft > 0;
  if (deltaX > 0) return el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
  return false;
}

/** Collect vertical overlay scrollers reachable by a wheel gesture, following
 *  native scroll chaining when an inner scroller is already at its boundary. */
function findWheelScrollerChain(target: EventTarget | null, deltaY: number): HTMLElement[] {
  let current: HTMLElement | null = target instanceof HTMLElement
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
  const chain: HTMLElement[] = [];
  let modals: HTMLElement[] | undefined;
  while (current !== null) {
    if (current === document.body || current === document.documentElement) break;
    if (current.getAttribute("data-scrollbar") === "none" || current.classList.contains("xterm")) break;
    if (current.clientHeight > 0 && current.scrollHeight > current.clientHeight + 1) {
      const style = getComputedStyle(current);
      if (style.overflowY === "auto" || style.overflowY === "scroll") {
        modals ??= queryOpenModals();
        if (isOverlayVerticalScroller(current, modals)) chain.push(current);
        const blocksChaining = style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none";
        if (canScrollInDirection(current, deltaY) || blocksChaining) break;
      }
    }
    current = current.parentElement;
  }
  return chain;
}

function findVerticalScroller(target: EventTarget | null, modals?: readonly HTMLElement[]): HTMLElement | null {
  let current: HTMLElement | null = target instanceof HTMLElement
    ? target
    : target instanceof Node
      ? target.parentElement
      : null;
  while (current !== null) {
    if (isOverlayVerticalScroller(current, modals)) return current;
    current = current.parentElement;
  }
  return null;
}

function computeVisibleBounds(
  el: HTMLElement,
  modals?: readonly HTMLElement[]
): { top: number; bottom: number; right: number } | null {
  if (!el.isConnected || el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 1 || isBlockedByModal(el, modals)) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  let top = Math.max(0, rect.top);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  let visibleLeft = 0;
  let visibleRight = window.innerWidth;

  let parent = el.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = getComputedStyle(parent);
    const clipY = style.overflowY === "hidden" || style.overflowY === "clip" || style.overflowY === "auto" || style.overflowY === "scroll";
    const clipX = style.overflowX === "hidden" || style.overflowX === "clip" || style.overflowX === "auto" || style.overflowX === "scroll";
    if (clipY || clipX) {
      const pr = parent.getBoundingClientRect();
      if (clipY) {
        top = Math.max(top, pr.top);
        bottom = Math.min(bottom, pr.bottom);
      }
      if (clipX) {
        visibleLeft = Math.max(visibleLeft, pr.left);
        visibleRight = Math.min(visibleRight, pr.right);
      }
    }
    parent = parent.parentElement;
  }

  // Hide the thumb if the scroller's right edge itself is clipped out of view.
  if (rect.right > visibleRight + 1 || rect.right < visibleLeft + TRACK_WIDTH_PX) return null;
  if (bottom - top < MIN_THUMB_PX + TRACK_INSET_PX * 2) return null;
  return { top, bottom, right: rect.right };
}

/** Find the scroller that should receive vertical wheel input starting from `start`,
 *  chaining up to ancestor vertical scrollers when an inner scroller is at its boundary. */
function findReceivingVerticalScroller(start: HTMLElement, deltaY: number): HTMLElement | null {
  let current: HTMLElement | null = start;
  while (current !== null) {
    if (current === document.body || current === document.documentElement) break;
    if (current.getAttribute("data-scrollbar") === "none" || current.classList.contains("xterm")) break;
    const style = getComputedStyle(current);
    const isScroller = (style.overflowY === "auto" || style.overflowY === "scroll")
      && current.clientHeight > 0
      && current.scrollHeight > current.clientHeight + 1;
    if (isScroller) {
      if (canScrollInDirection(current, deltaY)) return current;
      if (style.overscrollBehaviorY === "contain" || style.overscrollBehaviorY === "none") return null;
    }
    current = current.parentElement;
  }
  return null;
}

/** Find the scroller that should receive horizontal wheel input starting from `start`,
 *  chaining up to ancestor horizontal scrollers (e.g. a Kanban board wrapping a column). */
function findReceivingHorizontalScroller(start: HTMLElement, deltaX: number): HTMLElement | null {
  let current: HTMLElement | null = start;
  while (current !== null) {
    if (current === document.body || current === document.documentElement) break;
    if (current.getAttribute("data-scrollbar") === "none" || current.classList.contains("xterm")) break;
    const style = getComputedStyle(current);
    const isScroller = (style.overflowX === "auto" || style.overflowX === "scroll")
      && current.clientWidth > 0
      && current.scrollWidth > current.clientWidth + 1;
    if (isScroller) {
      if (canScrollHorizontally(current, deltaX)) return current;
      if (style.overscrollBehaviorX === "contain" || style.overscrollBehaviorX === "none") return null;
    }
    current = current.parentElement;
  }
  return null;
}

/**
 * Global zero-layout vertical overlay scrollbar for desktop pointers.
 *
 * Native vertical scrollbars are hidden in `globals.css` so macOS never flashes
 * overlay bars on mount, route changes, or programmatic `scrollTop` updates
 * (chat auto-follow, calendar initial scroll, sidebar open). This overlay fades
 * in only on active user scrolling or hovering a scroller's right edge, using
 * the app's unified `--scrollbar-thumb*` tokens, and stays out of the way of
 * `[data-scrollbar="none"]` rails (such as the sidebar) and `.scrollbar-drag`
 * horizontal drag regions.
 */
export function OverlayScrollbar() {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (window.matchMedia?.("(pointer: coarse)").matches) return;

    let activeEl: HTMLElement | null = null;
    let visible = false;
    let dragging = false;
    let hoveringThumb = false;
    let hoveringEdge = false;
    let hideTimer: ReturnType<typeof setTimeout> | null = null;
    let observer: ResizeObserver | null = null;
    let modalObserver: MutationObserver | null = null;

    let lastWheelAt = -Infinity;
    let lastWheelChain: HTMLElement[] = [];
    let lastKeyAt = -Infinity;
    let lastKeyEl: HTMLElement | null = null;
    let forwardingWheel = false;

    let dragStartY = 0;
    let dragStartScrollTop = 0;
    let dragMaxScroll = 0;
    let dragMaxTravel = 1;
    let currentTrackHeight = 0;
    let currentThumbHeight = MIN_THUMB_PX;

    // Short-lived hover geometry cache so continuous pointermove over the same
    // target avoids repeated DOM walks, getComputedStyle, and getBoundingClientRect.
    const HOVER_CACHE_TTL_MS = 200;
    let cachedHoverTarget: EventTarget | null = null;
    let cachedHoverScroller: HTMLElement | null = null;
    let cachedHoverInteractive = false;
    let cachedHoverBounds: { top: number; bottom: number; right: number } | null = null;
    let cachedHoverAt = -Infinity;

    const clearHoverCache = () => {
      cachedHoverTarget = null;
      cachedHoverScroller = null;
      cachedHoverInteractive = false;
      cachedHoverBounds = null;
      cachedHoverAt = -Infinity;
    };

    const clearHideTimer = () => {
      if (hideTimer !== null) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
    };

    const detachObserver = () => {
      observer?.disconnect();
      observer = null;
      modalObserver?.disconnect();
      modalObserver = null;
    };

    const hide = () => {
      clearHideTimer();
      detachObserver();
      clearHoverCache();
      visible = false;
      dragging = false;
      hoveringEdge = false;
      activeEl = null;
      const thumb = thumbRef.current;
      if (thumb) {
        thumb.dataset.visible = "false";
        thumb.dataset.dragging = "false";
      }
    };

    const syncGeometry = (
      el: HTMLElement,
      precomputedBounds?: { top: number; bottom: number; right: number } | null
    ): boolean => {
      const track = trackRef.current;
      const thumb = thumbRef.current;
      if (!track || !thumb) return false;
      const bounds = precomputedBounds !== undefined ? precomputedBounds : computeVisibleBounds(el);
      if (!bounds) return false;

      const trackTop = bounds.top + TRACK_INSET_PX;
      const trackHeight = bounds.bottom - bounds.top - TRACK_INSET_PX * 2;
      const maxScroll = el.scrollHeight - el.clientHeight;
      if (trackHeight < MIN_THUMB_PX || maxScroll <= 0) return false;

      const thumbHeight = Math.max(
        MIN_THUMB_PX,
        Math.min(trackHeight, Math.round((el.clientHeight / el.scrollHeight) * trackHeight))
      );
      const progress = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
      const thumbTop = Math.round(progress * (trackHeight - thumbHeight));

      currentTrackHeight = trackHeight;
      currentThumbHeight = thumbHeight;

      track.style.top = `${Math.round(trackTop)}px`;
      track.style.left = `${Math.round(bounds.right - TRACK_WIDTH_PX)}px`;
      track.style.height = `${Math.round(trackHeight)}px`;

      thumb.style.top = `${thumbTop}px`;
      thumb.style.height = `${thumbHeight}px`;
      return true;
    };

    const scheduleHide = (delayMs: number) => {
      clearHideTimer();
      hideTimer = setTimeout(() => {
        hideTimer = null;
        if (!dragging && !hoveringThumb && !hoveringEdge) hide();
      }, delayMs);
    };

    const observeActive = (el: HTMLElement) => {
      detachObserver();
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          if (!activeEl || !visible) return;
          if (!syncGeometry(activeEl)) hide();
        });
        observer.observe(el);
      }
      if (typeof MutationObserver !== "undefined") {
        modalObserver = new MutationObserver(() => {
          if (activeEl && isBlockedByModal(activeEl)) hide();
        });
        modalObserver.observe(document.body, { childList: true, attributes: true, attributeFilter: ["data-scroll-locked", "aria-hidden", "inert"] });
        let rootChild: HTMLElement | null = el;
        while (rootChild && rootChild.parentElement !== document.body) {
          rootChild = rootChild.parentElement;
        }
        if (rootChild) {
          modalObserver.observe(rootChild, { attributes: true, attributeFilter: ["aria-hidden", "inert"] });
        }
      }
    };

    const reveal = (
      el: HTMLElement,
      reason: "scroll" | "hover",
      precomputedBounds?: { top: number; bottom: number; right: number } | null
    ) => {
      if (!syncGeometry(el, precomputedBounds)) {
        if (activeEl === el) hide();
        return;
      }
      const changed = activeEl !== el;
      activeEl = el;
      if (changed) observeActive(el);
      visible = true;
      const thumb = thumbRef.current;
      if (thumb) thumb.dataset.visible = "true";
      if (reason === "hover" || hoveringThumb || hoveringEdge) {
        clearHideTimer();
      } else {
        scheduleHide(SCROLL_HIDE_DELAY_MS);
      }
    };

    const onWheel = (event: WheelEvent) => {
      if (forwardingWheel || event.deltaY === 0 || event.ctrlKey || event.metaKey) return;
      const chain = findWheelScrollerChain(event.target, event.deltaY);
      if (chain.length === 0) return;
      lastWheelAt = performance.now();
      lastWheelChain = chain;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (!NAV_SCROLL_KEYS.has(event.key) || isEditableTarget(event.target)) return;
      lastKeyAt = performance.now();
      lastKeyEl = findVerticalScroller(event.target);
    };

    const onScroll = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      // Scroll can shift child scroller rects (e.g. horizontal board scroll).
      if (cachedHoverTarget !== null) clearHoverCache();
      // Keep an active child thumb aligned (or hidden if clipped out) when an ancestor scrolls
      // sideways or vertically — e.g. a Kanban board scrolling horizontally under an open column thumb.
      if (visible && activeEl && target !== activeEl && target.contains(activeEl)) {
        if (!syncGeometry(activeEl)) hide();
      }
      if (dragging && target === activeEl) {
        if (!isOverlayVerticalScroller(target)) {
          hide();
          return;
        }
        syncGeometry(target);
        return;
      }
      const now = performance.now();
      const continuing = visible && target === activeEl;
      const fromWheel = now - lastWheelAt <= USER_INPUT_WINDOW_MS && lastWheelChain.includes(target);
      const fromKey = now - lastKeyAt <= USER_INPUT_WINDOW_MS && (lastKeyEl === null || lastKeyEl === target);
      // Fast exit for programmatic scrolls (e.g. chat streaming auto-pin) when
      // the scrollbar is idle: zero DOM / style reads.
      if (!continuing && !fromWheel && !fromKey) return;
      if (!isOverlayVerticalScroller(target)) {
        if (target === activeEl) hide();
        return;
      }
      reveal(target, "scroll");
    };

    const leaveEdgeHover = () => {
      if (!hoveringEdge) return;
      hoveringEdge = false;
      if (visible && !dragging && !hoveringThumb) {
        scheduleHide(HOVER_HIDE_DELAY_MS);
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (dragging || event.pointerType === "touch") return;
      if (hoveringThumb) {
        clearHideTimer();
        return;
      }
      const now = performance.now();
      let scroller: HTMLElement | null;
      let bounds: { top: number; bottom: number; right: number } | null;
      if (
        event.target === cachedHoverTarget
        && now - cachedHoverAt < HOVER_CACHE_TTL_MS
        && (cachedHoverScroller === null || cachedHoverScroller.isConnected)
      ) {
        if (cachedHoverInteractive) {
          leaveEdgeHover();
          return;
        }
        scroller = cachedHoverScroller;
        bounds = cachedHoverBounds;
      } else {
        const modals = queryOpenModals();
        scroller = findVerticalScroller(event.target, modals);
        const interactive = event.target instanceof Element ? event.target.closest(INTERACTIVE_SELECTOR) : null;
        // Skip buttons/links near the edge, but allow edge-hover when the scroller itself is an overflowing textarea.
        const blockedInteractive = Boolean(interactive && interactive !== scroller);
        bounds = !blockedInteractive && scroller ? computeVisibleBounds(scroller, modals) : null;
        cachedHoverTarget = event.target;
        cachedHoverScroller = scroller;
        cachedHoverInteractive = blockedInteractive;
        cachedHoverBounds = bounds;
        cachedHoverAt = now;
        if (blockedInteractive) {
          leaveEdgeHover();
          return;
        }
      }
      if (
        scroller
        && bounds
        && event.clientX >= bounds.right - EDGE_HOVER_PX
        && event.clientX <= bounds.right
        && event.clientY >= bounds.top
        && event.clientY <= bounds.bottom
      ) {
        hoveringEdge = true;
        reveal(scroller, "hover", bounds);
        return;
      }
      leaveEdgeHover();
    };

    const onThumbPointerEnter = () => {
      hoveringThumb = true;
      hoveringEdge = false;
      clearHideTimer();
    };

    const onThumbPointerLeave = () => {
      hoveringThumb = false;
      if (visible && !dragging && !hoveringEdge) {
        scheduleHide(HOVER_HIDE_DELAY_MS);
      }
    };

    const onThumbWheel = (event: WheelEvent) => {
      if (!activeEl || !visible || isBlockedByModal(activeEl)) return;
      if (event.ctrlKey || event.metaKey) return;
      if (event.deltaY === 0 && event.deltaX === 0) return;
      event.preventDefault();
      if (event.deltaY !== 0) {
        const receiver = findReceivingVerticalScroller(activeEl, event.deltaY);
        if (receiver) {
          // Notify the owning scroller's wheel listener (e.g. transcript auto-follow detach)
          // before mutating scrollTop so upward gestures behave identically to wheeling the pane.
          forwardingWheel = true;
          try {
            receiver.dispatchEvent(new window.WheelEvent("wheel", {
              deltaX: event.deltaX,
              deltaY: event.deltaY,
              deltaMode: event.deltaMode,
              bubbles: true,
              cancelable: true
            }));
          } finally {
            forwardingWheel = false;
          }
          const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? receiver.clientHeight : 1;
          receiver.scrollTop += event.deltaY * unit;
          lastWheelAt = performance.now();
          lastWheelChain = [receiver];
          if (isOverlayVerticalScroller(receiver)) reveal(receiver, "scroll");
        }
      }
      if (event.deltaX !== 0) {
        const hReceiver = findReceivingHorizontalScroller(activeEl, event.deltaX);
        if (hReceiver) {
          const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? hReceiver.clientWidth : 1;
          hReceiver.scrollLeft += event.deltaX * unit;
          if (hReceiver !== activeEl && activeEl && !syncGeometry(activeEl)) hide();
        }
      }
    };

    const onThumbPointerDown = (event: PointerEvent) => {
      if (event.button !== 0 || !activeEl || !visible) return;
      event.preventDefault();
      event.stopPropagation();
      const thumb = thumbRef.current;
      if (!thumb) return;
      if (!syncGeometry(activeEl)) {
        hide();
        return;
      }
      dragging = true;
      clearHideTimer();
      thumb.dataset.dragging = "true";
      thumb.setPointerCapture?.(event.pointerId);
      dragStartY = event.clientY;
      dragStartScrollTop = activeEl.scrollTop;
      dragMaxScroll = Math.max(0, activeEl.scrollHeight - activeEl.clientHeight);
      dragMaxTravel = Math.max(1, currentTrackHeight - currentThumbHeight);
    };

    const onThumbPointerMove = (event: PointerEvent) => {
      if (!dragging || !activeEl) return;
      const dy = event.clientY - dragStartY;
      activeEl.scrollTop = dragStartScrollTop + (dy / dragMaxTravel) * dragMaxScroll;
      syncGeometry(activeEl);
    };

    const finishDrag = (event: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      const thumb = thumbRef.current;
      if (thumb) {
        thumb.dataset.dragging = "false";
        if (thumb.hasPointerCapture?.(event.pointerId)) {
          thumb.releasePointerCapture(event.pointerId);
        }
      }
      if (!hoveringThumb && !hoveringEdge) scheduleHide(SCROLL_HIDE_DELAY_MS);
    };

    const onWindowReset = () => {
      if (!dragging) hide();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") hide();
    };

    const onFocusIn = () => {
      clearHoverCache();
      if (activeEl && isBlockedByModal(activeEl)) hide();
    };

    const thumb = thumbRef.current;
    document.addEventListener("wheel", onWheel, { capture: true, passive: true });
    document.addEventListener("keydown", onKeyDown, { capture: true, passive: true });
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    document.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("focusin", onFocusIn, { capture: true, passive: true });
    window.addEventListener("resize", onWindowReset, { passive: true });
    window.addEventListener("blur", onWindowReset);
    document.addEventListener("visibilitychange", onVisibilityChange);

    thumb?.addEventListener("pointerenter", onThumbPointerEnter);
    thumb?.addEventListener("pointerleave", onThumbPointerLeave);
    thumb?.addEventListener("wheel", onThumbWheel, { passive: false });
    thumb?.addEventListener("pointerdown", onThumbPointerDown);
    thumb?.addEventListener("pointermove", onThumbPointerMove);
    thumb?.addEventListener("pointerup", finishDrag);
    thumb?.addEventListener("pointercancel", finishDrag);
    thumb?.addEventListener("lostpointercapture", finishDrag);

    return () => {
      clearHideTimer();
      detachObserver();
      document.removeEventListener("wheel", onWheel, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("focusin", onFocusIn, true);
      window.removeEventListener("resize", onWindowReset);
      window.removeEventListener("blur", onWindowReset);
      document.removeEventListener("visibilitychange", onVisibilityChange);

      thumb?.removeEventListener("pointerenter", onThumbPointerEnter);
      thumb?.removeEventListener("pointerleave", onThumbPointerLeave);
      thumb?.removeEventListener("wheel", onThumbWheel);
      thumb?.removeEventListener("pointerdown", onThumbPointerDown);
      thumb?.removeEventListener("pointermove", onThumbPointerMove);
      thumb?.removeEventListener("pointerup", finishDrag);
      thumb?.removeEventListener("pointercancel", finishDrag);
      thumb?.removeEventListener("lostpointercapture", finishDrag);
    };
  }, []);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={trackRef}
      data-slot="overlay-scrollbar"
      aria-hidden="true"
      className="pointer-events-none fixed z-[60] w-[10px] select-none"
    >
      <div
        ref={thumbRef}
        data-slot="overlay-scrollbar-thumb"
        data-visible="false"
        data-dragging="false"
        className="pointer-events-none absolute right-[2px] w-[6px] rounded-full bg-[var(--scrollbar-thumb)] opacity-0 transition-[opacity,background-color] duration-200 hover:bg-[var(--scrollbar-thumb-hover)] data-[dragging=true]:bg-[var(--scrollbar-thumb-active)] data-[visible=true]:pointer-events-auto data-[visible=true]:opacity-100"
      />
    </div>,
    document.body
  );
}
