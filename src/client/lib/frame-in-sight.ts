import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Whether a frame kept while hidden is in sight, for the places it reports,
 * and a call each time it comes back in sight. It is hidden while its tab is
 * behind another (`shown` false) and while the page it is on is kept hidden
 * (shell/KeptPage: React's Activity tears its effects down). Hidden with
 * display:none, a browser may scroll a frame's document to its top (a desktop
 * Chrome was seen to, its test builds were not) and the frame reports that
 * place: a place reported while hidden is not the reader's, and `onShown`
 * puts the frame back where the reader left it.
 */
export function useFrameInSight(shown: boolean, onShown: () => void): RefObject<boolean> {
  const inSight = useRef(false);
  const latest = useRef(onShown);
  useLayoutEffect(() => {
    latest.current = onShown;
  });
  // A layout effect: its cleanup runs before the page kept hidden is hidden,
  // so a report the hiding brings is never taken for the reader's.
  useLayoutEffect(() => {
    if (!shown) return;
    inSight.current = true;
    latest.current();
    return () => {
      inSight.current = false;
    };
  }, [shown]);
  return inSight;
}
