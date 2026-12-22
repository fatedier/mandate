import { useEffect, useRef, useState, type RefObject } from "react";

interface UseInfiniteScrollOptions {
  /** Only observe and trigger when more items exist and no load/error is active. */
  enabled: boolean;
  onLoadMore: () => void;
  /** Optional scroll container element; omitted or null uses the viewport. */
  rootRef?: RefObject<Element | null>;
  /** Changes whenever the active scroll container swaps (e.g. split vs narrow layout). */
  rootKey?: unknown;
  rootMargin?: string;
}

/**
 * Attaches an `IntersectionObserver` to a footer sentinel and invokes `onLoadMore`
 * as the user scrolls near the bottom. Uses a state-backed callback ref so the
 * observer automatically re-binds when the sentinel mounts or moves between
 * responsive layout branches.
 */
export function useInfiniteScroll({
  enabled,
  onLoadMore,
  rootRef,
  rootKey,
  rootMargin = "200px"
}: UseInfiniteScrollOptions): (node: HTMLElement | null) => void {
  const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
  const onLoadMoreRef = useRef(onLoadMore);
  useEffect(() => {
    onLoadMoreRef.current = onLoadMore;
  }, [onLoadMore]);

  useEffect(() => {
    if (!enabled || !sentinel || typeof IntersectionObserver === "undefined") return undefined;
    const root = rootRef?.current ?? null;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onLoadMoreRef.current();
        }
      },
      { root, rootMargin }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [enabled, sentinel, rootRef, rootKey, rootMargin]);

  return setSentinel;
}
