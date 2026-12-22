import { useCallback, useEffect, useSyncExternalStore } from "react";
import { api } from "@/lib/api-paths";
import type { PinnedModelsResponseEnvelope, UpdatePinnedModelsRequest } from "@shared/api-contracts";

const MAX_PINNED_REF_LENGTH = 512;

const listeners = new Set<() => void>();
let cachedSet: ReadonlySet<string> = new Set();
let loaded = false;
let loadAttempted = false;
let inflightLoad: Promise<void> | null = null;
let pendingWrites = 0;
let writeQueue: Promise<void> = Promise.resolve();
/** Set when an SSE update or reconnect arrives while local writes are in flight,
 *  so we refetch server truth once the write queue drains. */
let staleWhileWriting = false;
/** Monotonic ticket space: every read takes a ticket; every write or SSE push
 *  advances `appliedTicket` past all in-flight reads so delayed stale GETs are
 *  discarded. */
let loadTicket = 0;
let appliedTicket = 0;
let generation = 0;

function isValidRef(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_PINNED_REF_LENGTH) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const slash = trimmed.indexOf("/");
  return slash > 0 && slash < trimmed.length - 1;
}

function getSnapshot(): ReadonlySet<string> {
  return cachedSet;
}

function setPinned(next: ReadonlySet<string>): void {
  cachedSet = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function parsePinnedRefs(body: unknown): string[] | null {
  if (!body || typeof body !== "object") return null;
  const record = body as Partial<PinnedModelsResponseEnvelope> & { pinned?: unknown };
  if (record.ok === false || !Array.isArray(record.pinned)) return null;
  return record.pinned.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

async function sendUpdate(payload: UpdatePinnedModelsRequest): Promise<string[] | null> {
  try {
    const res = await fetch(api.settingsPinnedModels, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) return null;
    const body = await res.json().catch(() => null);
    return parsePinnedRefs(body);
  } catch {
    return null;
  }
}

/** Hydrates pinned models from the server once per session (or when forced). */
export function ensurePinnedModelsLoaded(opts: { force?: boolean } = {}): Promise<void> {
  loadAttempted = true;
  if (!opts.force && loaded) return Promise.resolve();
  if (inflightLoad && !opts.force) return inflightLoad;
  if (typeof fetch !== "function") return Promise.resolve();

  const gen = generation;
  const ticket = ++loadTicket;
  let run: Promise<void> | null = null;
  run = (async () => {
    try {
      const res = await fetch(api.settingsPinnedModels, { method: "GET" });
      if (!res.ok || gen !== generation) return;
      const body = await res.json().catch(() => null);
      const pinned = parsePinnedRefs(body);
      if (!pinned || gen !== generation) return;
      if (ticket < appliedTicket) return;

      loaded = true;
      if (pendingWrites > 0) return;
      appliedTicket = ticket;
      setPinned(new Set(pinned));
    } catch {
      // Network unavailable or mocked test without pinned-models handler: keep current state.
    } finally {
      if (inflightLoad === run) inflightLoad = null;
    }
  })();

  inflightLoad = run;
  return run;
}

/** Applies a server-pushed pinned-models snapshot (e.g. from SSE). */
export function applyPinnedModelsFromServer(refs: readonly string[]): void {
  if (pendingWrites > 0) {
    staleWhileWriting = true;
    return;
  }
  const clean = refs.filter((ref) => typeof ref === "string" && ref.trim().length > 0);
  loaded = true;
  appliedTicket = ++loadTicket;
  setPinned(new Set(clean));
}

/** Refetches pinned models after an SSE reconnect if this session ever attempted to load them. */
export function refreshPinnedModelsIfLoaded(): void {
  if (!loadAttempted && !loaded && !inflightLoad) return;
  if (pendingWrites > 0) {
    staleWhileWriting = true;
    return;
  }
  void ensurePinnedModelsLoaded({ force: true });
}

function finishPendingWrite(opts: { applyServerPins?: readonly string[]; reconcileOnError?: boolean } = {}): void {
  pendingWrites = Math.max(0, pendingWrites - 1);
  if (pendingWrites > 0) return;
  if (opts.applyServerPins) {
    setPinned(new Set(opts.applyServerPins));
  }
  if (staleWhileWriting || opts.reconcileOnError) {
    staleWhileWriting = false;
    void ensurePinnedModelsLoaded({ force: true });
  }
}

function enqueueToggle(ref: string, nextPinned: boolean): void {
  if (typeof fetch !== "function") return;
  const gen = generation;
  pendingWrites += 1;
  writeQueue = writeQueue
    .catch(() => {})
    .then(async () => {
      try {
        const updated = await sendUpdate({ ref, pinned: nextPinned });
        if (gen !== generation) return;
        if (updated) {
          loaded = true;
          appliedTicket = ++loadTicket;
          finishPendingWrite({ applyServerPins: updated });
        } else {
          finishPendingWrite({ reconcileOnError: true });
        }
      } catch {
        if (gen !== generation) return;
        finishPendingWrite({ reconcileOnError: true });
      }
    });
}

/** Pinned model refs persisted in SQLite and synced across browsers/pickers. */
export function usePinnedModels(): { pinned: ReadonlySet<string>; togglePin: (ref: string) => void } {
  const pinned = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    void ensurePinnedModelsLoaded();
  }, []);
  const togglePin = useCallback((ref: string) => {
    if (!isValidRef(ref)) return;
    const next = new Set(cachedSet);
    const nextPinned = !next.has(ref);
    if (nextPinned) next.add(ref);
    else next.delete(ref);
    setPinned(next);
    enqueueToggle(ref, nextPinned);
  }, []);
  return { pinned, togglePin };
}

/** Clears cached pins (used in unit test cleanup). */
export function resetPinnedModels(): void {
  generation += 1;
  loaded = false;
  loadAttempted = false;
  inflightLoad = null;
  pendingWrites = 0;
  writeQueue = Promise.resolve();
  staleWhileWriting = false;
  loadTicket = 0;
  appliedTicket = 0;
  setPinned(new Set());
}
