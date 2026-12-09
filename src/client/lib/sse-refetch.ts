export interface CoalescedSseRefetchOptions {
  /** Window CustomEvent names that trigger a coalesced refetch. */
  events: ReadonlyArray<string | { name: string; matches?: (event: Event) => boolean }>;
  /** Fixed coalescing delay for event-triggered refetches (ms, default 100). */
  delayMs?: number;
  /** Runs one serialized fetch. `isDirty()` reports whether another event
   *  arrived while this fetch was in flight (useful to avoid flashing an error
   *  when a retry is already queued). */
  run: (signal: AbortSignal, isDirty: () => boolean) => Promise<void>;
}

/**
 * Starts a serialized, AbortController-guarded fetch loop: executes once
 * immediately, then coalesces bursts of matching window SSE events over a
 * fixed window so rapid updates never pile up or overwrite newer answers.
 * Returns a cleanup function suitable for `useEffect`.
 */
export function startCoalescedSseRefetch(options: CoalescedSseRefetchOptions): () => void {
  const delayMs = options.delayMs ?? 100;
  let disposed = false;
  let dirty = false;
  let timer: number | undefined;
  let request: AbortController | undefined;

  // Fixed window coalesces bursts without postponing refresh indefinitely.
  const schedule = (delay = delayMs) => {
    if (disposed) return;
    dirty = true;
    if (request || timer !== undefined) return;
    timer = window.setTimeout(() => {
      timer = undefined;
      void refresh();
    }, delay);
  };

  const refresh = async () => {
    dirty = false;
    const controller = new AbortController();
    request = controller;
    try {
      await options.run(controller.signal, () => dirty);
    } finally {
      request = undefined;
      if (dirty) schedule();
    }
  };

  const listeners = options.events.map((entry) => {
    const name = typeof entry === "string" ? entry : entry.name;
    const matches = typeof entry === "string" ? undefined : entry.matches;
    const handler = (event: Event) => {
      if (matches && !matches(event)) return;
      schedule();
    };
    window.addEventListener(name, handler);
    return { name, handler };
  });

  schedule(0);

  return () => {
    disposed = true;
    window.clearTimeout(timer);
    request?.abort();
    for (const { name, handler } of listeners) {
      window.removeEventListener(name, handler);
    }
  };
}
