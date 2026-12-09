import { useCallback, useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "@/lib/clipboard";

const DEFAULT_COPIED_MS = 1500;

/**
 * Copies text to the clipboard and holds `copied` true for `durationMs`
 * (default 1.5s). Re-copying while active resets the window; unmounting
 * cancels any pending timer. `swapped` stays false until the first copy so
 * icons animate only on transitions rather than initial mount.
 */
export function useCopyFeedback(durationMs = DEFAULT_COPIED_MS) {
  const [copied, setCopied] = useState(false);
  const [swapped, setSwapped] = useState(false);
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, []);

  const copy = useCallback(async (text: string): Promise<boolean> => {
    const ok = await copyTextToClipboard(text);
    if (!ok || !mounted.current) return false;
    setCopied(true);
    setSwapped(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setCopied(false);
    }, durationMs);
    return true;
  }, [durationMs]);

  return { copied, swapped, copy };
}
