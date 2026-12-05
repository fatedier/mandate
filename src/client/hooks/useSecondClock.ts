import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
let refreshedThisTurn = false;

function tick() {
  now = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) {
    now = Date.now();
    timer = setInterval(tick, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
}

function getNow(): number {
  // While idle (no active timer), refresh once per microtask turn so the very
  // first render after an idle gap commits the current time rather than a stale
  // snapshot, while remaining referentially stable across repeated reads inside
  // the same render pass.
  if (timer === null && !refreshedThisTurn) {
    now = Date.now();
    refreshedThisTurn = true;
    queueMicrotask(() => { refreshedThisTurn = false; });
  }
  return now;
}

/** Shared 1-second timer for elapsed clocks, independent of network/state
 *  updates. Age labels that change by the minute use useNow. */
export function useSecondClock(): number {
  return useSyncExternalStore(subscribe, getNow, getNow);
}
