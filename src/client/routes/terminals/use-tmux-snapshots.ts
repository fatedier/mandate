import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { api } from "@/lib/api-paths";
import type {
  TmuxRestoreResponse,
  TmuxSnapshotCreateResponse,
  TmuxSnapshotDetailDto,
  TmuxSnapshotsResponse,
  TmuxSnapshotSummaryDto
} from "@shared/api-contracts";

export interface TmuxSnapshotsState {
  snapshots: TmuxSnapshotSummaryDto[];
  selected: TmuxSnapshotDetailDto | null;
  frozen: boolean;
  lastCapturedAt: string | null;
  loading: boolean;
  saving: boolean;
  restoring: boolean;
  refresh: (snapshotId?: string) => Promise<void>;
  captureNow: () => Promise<void>;
  restore: (opts: {
    snapshotId?: string;
    sessionNames?: string[];
    banner?: boolean;
  }) => Promise<boolean>;
}

const SNAPSHOT_POLL_MS = 30_000;

export function useTmuxSnapshots(
  onRestored?: () => void,
  /** Re-syncs snapshots whenever live terminal count/topology changes (e.g., tmux crash or restore). */
  syncKey?: string
): TmuxSnapshotsState {
  const [snapshots, setSnapshots] = useState<TmuxSnapshotSummaryDto[]>([]);
  const [selected, setSelected] = useState<TmuxSnapshotDetailDto | null>(null);
  const [frozen, setFrozen] = useState(false);
  const [lastCapturedAt, setLastCapturedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // Tracks an explicit historical snapshot selection so passive polling never
  // snaps the user back to `latest` while they are reviewing an older snapshot.
  const pinnedSnapshotIdRef = useRef<string | null>(null);
  // Monotonic request generation so slower in-flight passive responses cannot
  // overwrite a newer explicit snapshot selection.
  const requestSeqRef = useRef(0);

  const refresh = useCallback(async (snapshotId?: string) => {
    if (snapshotId !== undefined) {
      pinnedSnapshotIdRef.current = snapshotId || null;
    }
    const seq = ++requestSeqRef.current;
    const targetId = snapshotId ?? pinnedSnapshotIdRef.current ?? undefined;
    setLoading(true);
    try {
      let res = await fetch(api.terminalSnapshots(targetId));
      // If a previously pinned historical snapshot was pruned, fall back to latest.
      if (res.status === 404 && targetId) {
        if (seq !== requestSeqRef.current) return;
        pinnedSnapshotIdRef.current = null;
        res = await fetch(api.terminalSnapshots());
      }
      if (seq !== requestSeqRef.current || !res.ok) return;
      const body = (await res.json().catch(() => null)) as TmuxSnapshotsResponse | null;
      if (seq !== requestSeqRef.current || !body || !("snapshots" in body)) return;
      if (pinnedSnapshotIdRef.current && body.snapshots[0]?.id === pinnedSnapshotIdRef.current) {
        pinnedSnapshotIdRef.current = null;
      }
      setSnapshots(body.snapshots);
      setSelected(body.selected);
      setFrozen(body.frozen);
      setLastCapturedAt(body.lastCapturedAt);
    } catch {
      // Quietly ignore transient network errors on passive snapshot fetch.
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const pull = () => {
      const seq = ++requestSeqRef.current;
      const pinned = pinnedSnapshotIdRef.current ?? undefined;
      void fetch(api.terminalSnapshots(pinned))
        .then(async (res) => {
          if (!active || seq !== requestSeqRef.current) return;
          let finalRes = res;
          if (res.status === 404 && pinned) {
            pinnedSnapshotIdRef.current = null;
            finalRes = await fetch(api.terminalSnapshots());
            if (!active || seq !== requestSeqRef.current) return;
          }
          if (!finalRes.ok) return;
          const body = (await finalRes.json().catch(() => null)) as TmuxSnapshotsResponse | null;
          if (!active || seq !== requestSeqRef.current || !body || !("snapshots" in body)) return;
          setSnapshots(body.snapshots);
          setSelected(body.selected);
          setFrozen(body.frozen);
          setLastCapturedAt(body.lastCapturedAt);
        })
        .catch(() => {});
    };
    pull();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") pull();
    }, SNAPSHOT_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") pull();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [syncKey]);

  const captureNow = useCallback(async () => {
    setSaving(true);
    try {
      const res = await fetch(api.terminalSnapshots(), { method: "POST" });
      const body = (await res.json().catch(() => null)) as TmuxSnapshotCreateResponse | null;
      if (!res.ok || !body || "error" in body) {
        toast.error("Couldn't save tmux snapshot.", {
          description: body && "error" in body ? body.error : `HTTP ${res.status}`
        });
        return;
      }
      if (!body.snapshot) {
        toast.info(body.message ?? "No live tmux sessions to snapshot.");
        return;
      }
      toast.success(
        `Snapshot saved (${body.snapshot.sessionCount} sessions · ${body.snapshot.paneCount} panes)`
      );
      await refresh(body.snapshot.id);
    } catch (err) {
      toast.error("Couldn't save tmux snapshot.", {
        description: err instanceof Error ? err.message : String(err)
      });
    } finally {
      setSaving(false);
    }
  }, [refresh]);

  const restore = useCallback(async (opts: {
    snapshotId?: string;
    sessionNames?: string[];
    banner?: boolean;
  }): Promise<boolean> => {
    setRestoring(true);
    try {
      const res = await fetch(api.terminalSnapshotsRestore, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(opts)
      });
      const body = (await res.json().catch(() => null)) as TmuxRestoreResponse | null;
      if (!res.ok || !body || !("result" in body)) {
        toast.error("Couldn't restore tmux sessions.", {
          description: body && "error" in body ? body.error : `HTTP ${res.status}`
        });
        return false;
      }
      const { result } = body;
      const parts: string[] = [];
      if (result.restoredSessions > 0) {
        parts.push(`Restored ${result.restoredSessions} session${result.restoredSessions === 1 ? "" : "s"} (${result.restoredPanes} pane${result.restoredPanes === 1 ? "" : "s"})`);
      }
      if (result.skippedSessions > 0) {
        parts.push(`skipped ${result.skippedSessions} already running`);
      }
      const failed = result.sessions.filter((s) => s.status === "failed");
      if (failed.length > 0) {
        toast.warning(parts.join(" · ") || "Restore finished with errors", {
          description: failed.map((f) => `${f.name}: ${f.error ?? "failed"}`).join("; ")
        });
      } else {
        toast.success(parts.join(" · ") || "Nothing needed restoring.", {
          description: result.restoredPanes > 0 ? "No commands were auto-executed." : undefined
        });
      }
      onRestored?.();
      await refresh();
      return true;
    } catch (err) {
      toast.error("Couldn't restore tmux sessions.", {
        description: err instanceof Error ? err.message : String(err)
      });
      return false;
    } finally {
      setRestoring(false);
    }
  }, [onRestored, refresh]);

  return {
    snapshots,
    selected,
    frozen,
    lastCapturedAt,
    loading,
    saving,
    restoring,
    refresh,
    captureNow,
    restore
  };
}
