import { useCallback, useSyncExternalStore } from "react";

const STORAGE_KEY = "mandate:pinned-models:v1";

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedSet: ReadonlySet<string> = new Set();
let memoryOnly = false;

function readStorage(): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function getSnapshot(): ReadonlySet<string> {
  if (memoryOnly) return cachedSet;
  const raw = readStorage();
  if (raw === cachedRaw) return cachedSet;
  cachedRaw = raw;
  if (!raw) {
    cachedSet = new Set();
    return cachedSet;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      cachedSet = new Set(parsed.filter((item): item is string => typeof item === "string" && item.length > 0));
      return cachedSet;
    }
  } catch {
    // Ignore malformed storage values.
  }
  cachedSet = new Set();
  return cachedSet;
}

function writeSet(next: ReadonlySet<string>): void {
  const serialized = JSON.stringify([...next]);
  cachedRaw = serialized;
  cachedSet = next;
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, serialized);
    memoryOnly = false;
  } catch {
    // Storage quota or restricted browsing mode: retain pins in memory for this session.
    memoryOnly = true;
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Pinned model refs persisted in localStorage and synced across mounted pickers. */
export function usePinnedModels(): { pinned: ReadonlySet<string>; togglePin: (ref: string) => void } {
  const pinned = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const togglePin = useCallback((ref: string) => {
    const current = getSnapshot();
    const next = new Set(current);
    if (next.has(ref)) next.delete(ref);
    else next.add(ref);
    writeSet(next);
  }, []);
  return { pinned, togglePin };
}

/** Clears cached and persisted pins (used in unit test cleanup). */
export function resetPinnedModels(): void {
  memoryOnly = false;
  cachedRaw = null;
  cachedSet = new Set();
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors in tests.
  }
  for (const listener of listeners) listener();
}
