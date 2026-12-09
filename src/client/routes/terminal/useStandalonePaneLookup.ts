import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-paths";
import type { SnapshotPane, SnapshotWindow } from "@/lib/snapshot-types";
import type { PaneByIdResponse, PaneLookupDto } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";

/** How often a pane opened by id is read again. No snapshot carries it, and
 *  its program changes while the page stays open (a shell starts Codex):
 *  where a scroll goes depends on that program. */
const STANDALONE_PANE_REFRESH_MS = 3_000;

interface LookupState {
  /** The pane these answers are for. The page moves between panes in place
   *  and the hook lives on: what it read for the previous pane says nothing
   *  of the next. */
  paneId: string;
  pane: SnapshotPane | null;
  windowData: SnapshotWindow | null;
  // "missing": the server says there is no such pane. "error": the first read
  // got no answer about it (Mandate unreachable, a failing server), which is
  // not the same as a pane that was closed.
  status: "idle" | "loading" | "found" | "missing" | "error";
  error: string | null;
  /** Incremented each time a lookup finishes after resuming from a hidden/background pause. */
  resumeSeq: number;
}

const NOTHING_READ = { pane: null, windowData: null, error: null };

function sameProcesses(
  a: SnapshotPane["foregroundProcesses"],
  b: SnapshotPane["foregroundProcesses"]
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const l = left[i]!;
    const r = right[i]!;
    if (l.pid !== r.pid || l.ppid !== r.ppid || l.state !== r.state || l.command !== r.command) return false;
  }
  return true;
}

function samePane(a: SnapshotPane, b: SnapshotPane): boolean {
  return a.paneId === b.paneId
    && a.sessionName === b.sessionName
    && a.windowId === b.windowId
    && a.windowName === b.windowName
    && a.windowIndex === b.windowIndex
    && a.paneIndex === b.paneIndex
    && a.paneActive === b.paneActive
    && a.currentCommand === b.currentCommand
    && a.currentPath === b.currentPath
    && a.panePid === b.panePid
    && a.paneWidth === b.paneWidth
    && a.paneHeight === b.paneHeight
    && a.metadata?.name === b.metadata?.name
    && a.metadata?.description === b.metadata?.description
    && a.metadata?.updatedAt === b.metadata?.updatedAt
    && sameProcesses(a.foregroundProcesses, b.foregroundProcesses);
}

export function useStandalonePaneLookup({
  enabled,
  active = true,
  paneId,
  expectPid = null,
  refreshMs = STANDALONE_PANE_REFRESH_MS
}: {
  enabled: boolean;
  /** False while kept hidden behind another tab: the first load still runs,
   *  then polling pauses until shown again (without resetting to "loading"). */
  active?: boolean;
  paneId: string;
  /** The pid the page knows the pane by: a pane gone, or one that now holds
   *  the id with another pid, is missing for good, and is read no more. */
  expectPid?: number | null;
  refreshMs?: number;
}) {
  const [state, setState] = useState<LookupState>({ paneId: "", ...NOTHING_READ, status: "idle", resumeSeq: 0 });
  const [attempt, setAttempt] = useState(0);
  const activeRef = useRef(active);
  const syncActiveRef = useRef<((isActive: boolean) => void) | null>(null);

  useEffect(() => {
    activeRef.current = active;
    syncActiveRef.current?.(active);
  }, [active]);

  useEffect(() => {
    if (!enabled || !paneId) return;
    let cancelled = false;
    let stopped = false;
    let inFlight = false;
    let paused = false;
    let resumeRefreshPending = false;
    let immediateReadNeeded = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Has a read found the pane yet? Until one has, each answer stands; a
    // read that got no answer does not undo a 404 (it is not news).
    let known = false;
    let saidMissing = false;
    const isPageVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    // Read again for the same pane (Retry): it loads. Another pane already
    // reads as loading until its own answer.
    queueMicrotask(() => {
      if (!cancelled) setState((s) => (s.paneId === paneId ? { ...s, status: "loading" } : s));
    });
    const scheduleNext = () => {
      clearTimer();
      if (cancelled || stopped) return;
      if (immediateReadNeeded && activeRef.current && isPageVisible()) {
        void read();
        return;
      }
      if (known && (!activeRef.current || !isPageVisible())) {
        paused = true;
        return;
      }
      paused = false;
      timer = setTimeout(() => { void read(); }, refreshMs);
    };
    const read = async () => {
      if (cancelled || stopped || inFlight) return;
      clearTimer();
      const wasResume = resumeRefreshPending;
      resumeRefreshPending = false;
      immediateReadNeeded = false;
      paused = false;
      inFlight = true;
      let dto: PaneLookupDto | null = null;
      let failure: string | null = null;
      try {
        const response = await fetch(api.paneById(paneId));
        if (response.ok) {
          const body = await response.json() as PaneByIdResponse;
          dto = "error" in body ? null : body;
        } else if (response.status !== 404) {
          const body = await response.json().catch(() => null) as { error?: string } | null;
          failure = body?.error || `request failed (${response.status})`;
        }
      } catch (caught) {
        failure = errorText(caught);
      } finally {
        inFlight = false;
      }
      if (cancelled) return;
      // Known by its pid: gone (a 404), or the id another pane's now. Final.
      if (expectPid !== null && !failure && (!dto || dto.pid !== expectPid)) {
        stopped = true;
        setState((prev) => ({ paneId, ...NOTHING_READ, status: "missing", resumeSeq: prev.resumeSeq }));
        return;
      }
      if (!dto) {
        if (wasResume) resumeRefreshPending = true;
        // Once the pane has been found, a later read only refreshes what the
        // page knows and changes nothing when it fails: the terminal's own
        // connection reports a pane that went away. Until then each answer
        // stands, so a first read that got no answer can still turn into a
        // missing pane (a 404) or a found one.
        if (!known && !(failure && saidMissing)) {
          setState((prev) => ({ paneId, ...NOTHING_READ, error: failure, status: failure ? "error" : "missing", resumeSeq: prev.resumeSeq }));
          saidMissing = !failure;
        }
      } else {
        const nextPane: SnapshotPane = {
          paneId: dto.paneId,
          sessionName: dto.sessionName,
          windowId: dto.windowId,
          windowName: dto.windowName,
          windowIndex: dto.windowIndex,
          paneIndex: dto.paneIndex,
          paneActive: dto.active,
          currentCommand: dto.currentCommand,
          currentPath: dto.currentPath,
          panePid: dto.pid,
          paneWidth: dto.paneWidth,
          paneHeight: dto.paneHeight,
          foregroundProcesses: dto.foregroundProcesses ?? [],
          metadata: dto.metadata
        };
        const nextWindow: SnapshotWindow = {
          sessionName: dto.sessionName,
          windowId: dto.windowId,
          windowIndex: dto.windowIndex,
          windowName: dto.windowName,
          windowActive: false,
          windowPanes: 1,
          windowLayout: "",
          windowZoomed: false,
          panes: [nextPane]
        };
        setState((prev) => {
          const nextResumeSeq = prev.resumeSeq + (wasResume ? 1 : 0);
          if (prev.paneId === paneId && prev.status === "found" && prev.error === null && prev.pane && samePane(prev.pane, nextPane)) {
            return wasResume ? { ...prev, resumeSeq: nextResumeSeq } : prev;
          }
          return { paneId, pane: nextPane, windowData: nextWindow, error: null, status: "found", resumeSeq: nextResumeSeq };
        });
        known = true;
      }
      scheduleNext();
    };
    const syncPolling = () => {
      if (cancelled || stopped) return;
      if (activeRef.current && isPageVisible()) {
        if (paused) {
          paused = false;
          resumeRefreshPending = true;
          if (inFlight) immediateReadNeeded = true;
          else void read();
        }
      } else if (known) {
        clearTimer();
        immediateReadNeeded = false;
        paused = true;
      }
    };
    syncActiveRef.current = () => syncPolling();
    const onVisibility = () => syncPolling();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    void read();
    return () => {
      cancelled = true;
      syncActiveRef.current = null;
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
      clearTimer();
    };
  }, [enabled, paneId, expectPid, refreshMs, attempt]);

  const current = state.paneId === paneId
    ? state
    : { ...NOTHING_READ, status: enabled && paneId ? "loading" as const : "idle" as const, resumeSeq: state.resumeSeq };
  const { pane, windowData, status, error, resumeSeq } = current;
  return { pane, windowData, status, error, resumeSeq, retry: () => setAttempt((n) => n + 1) };
}
