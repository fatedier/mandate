/** Whether the person lets things move: false once they ask their system
 *  for less motion (prefers-reduced-motion), and where it cannot be asked. */
export function motionAllowed(): boolean {
  return typeof window.matchMedia !== "function" || !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Duration matching the `setting-flash` keyframe in globals.css. */
export const FLASH_MS = 1400;

/**
 * Re-triggers a one-shot CSS flash keyed on a data attribute (attributes survive
 * React re-renders that rewrite `className`). Returns a cancel handle that
 * clears the timer and removes the attribute immediately.
 */
export function flashElement(el: HTMLElement, attr: string, durationMs = FLASH_MS): () => void {
  el.removeAttribute(attr);
  // Force a reflow so re-flashing the same element restarts the animation.
  void el.offsetWidth;
  el.setAttribute(attr, "");
  const timer = setTimeout(() => el.removeAttribute(attr), durationMs);
  return () => {
    clearTimeout(timer);
    el.removeAttribute(attr);
  };
}
