import { useEffect, useState } from "react";

interface VisualViewportInfo {
  /** Pixels between the bottom of the visual viewport and the bottom of the
   *  layout viewport — i.e. how tall the soft keyboard is. 0 when no
   *  keyboard / API unavailable. */
  keyboardOffset: number;
  /** Best-effort soft keyboard height. Unlike keyboardOffset, this also
   *  detects browsers that shrink the layout viewport via
   *  interactive-widget=resizes-content, where the bottom gap is 0. */
  keyboardHeight: number;
}

const ZERO_VIEWPORT_INFO: VisualViewportInfo = {
  keyboardOffset: 0,
  keyboardHeight: 0
};

// On mobile, opening the soft keyboard shrinks the visualViewport but does
// not (always) shrink the layout viewport — so something fixed to the bottom
// keeps its anchor and ends up behind the keyboard. Listening on
// visualViewport says how far the keyboard covers.
export function useVisualViewport(enabled = true): VisualViewportInfo {
  const [info, setInfo] = useState<VisualViewportInfo>(ZERO_VIEWPORT_INFO);

  useEffect(() => {
    if (!enabled) {
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        setInfo((prev) =>
          prev.keyboardOffset === 0 && prev.keyboardHeight === 0 ? prev : ZERO_VIEWPORT_INFO
        );
      });
      return () => {
        cancelled = true;
      };
    }
    const vv = window.visualViewport;
    if (!vv) return;
    let maxVisualHeight = vv.height;
    let lastWidth = vv.width;
    const update = () => {
      // Orientation or window width changes invalidate the previous baseline
      // height; without resetting, rotating portrait -> landscape keeps the
      // taller portrait maxVisualHeight and reports a phantom keyboard height.
      if (Math.abs(vv.width - lastWidth) > 1) {
        lastWidth = vv.width;
        maxVisualHeight = vv.height;
      } else {
        maxVisualHeight = Math.max(maxVisualHeight, vv.height);
      }
      const offset = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      const visualShrink = Math.max(0, Math.round(maxVisualHeight - vv.height));
      const keyboardHeight = Math.max(offset, visualShrink);
      setInfo((prev) =>
        prev.keyboardOffset === offset && prev.keyboardHeight === keyboardHeight
          ? prev
          : { keyboardOffset: offset, keyboardHeight }
      );
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, [enabled]);

  return enabled ? info : ZERO_VIEWPORT_INFO;
}
