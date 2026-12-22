/** Which sides of a horizontally scrolled box have content past its edges. */
export type ScrollMore = "none" | "left" | "right" | "both";

/** Half a pixel of slack either way: layout is sub-pixel, and a row scrolled
 *  to its end can stop 0.5px short of scrollWidth. */
export function scrollEdges({ scrollLeft, clientWidth, scrollWidth }: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
}): ScrollMore {
  if (fitsButForRounding(clientWidth, scrollWidth)) return "none";
  const left = scrollLeft > 0.5;
  const right = scrollLeft + clientWidth < scrollWidth - 0.5;
  return left && right ? "both" : left ? "left" : right ? "right" : "none";
}

/** The edge fade's width in .scroll-x-edges and .fade-x-edges (1.5rem). */
export const EDGE_FADE_PX = 24;

/** The scrollLeft that brings a child spanning [start, end) of a row's
 *  scroll width clear of the edge fades (and any sticky left-pinned tab);
 *  the current one when it already is. Never past the row's ends. */
export function revealScrollLeft({ start, end, scrollLeft, clientWidth, scrollWidth, leftInset = EDGE_FADE_PX }: {
  start: number;
  end: number;
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  leftInset?: number;
}): number {
  if (fitsButForRounding(clientWidth, scrollWidth)) return 0;
  const max = Math.max(0, scrollWidth - clientWidth);
  if (start < scrollLeft + leftInset) return Math.min(max, Math.max(0, start - leftInset));
  if (end > scrollLeft + clientWidth - EDGE_FADE_PX) {
    // Never push the child's start under a sticky left-pinned tab when the
    // available space between `leftInset` and the right fade is tighter than the child.
    const want = Math.min(end - clientWidth + EDGE_FADE_PX, start - leftInset);
    return Math.max(0, Math.min(max, want));
  }
  return scrollLeft;
}

/** A row as wide as its content, both fractional, reads a pixel apart:
 *  scrollWidth rounds its content up and clientWidth its box down (198.8px
 *  reads 200 and 199). That one pixel is not more to see. */
function fitsButForRounding(clientWidth: number, scrollWidth: number): boolean {
  return scrollWidth - clientWidth <= 1;
}
