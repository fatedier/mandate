import { useMemo, useState } from "react";
import {
  Camera,
  ChevronDown,
  ChevronRight,
  Clock,
  RotateCcw,
  Search,
  Sparkles,
  X
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { compactPath } from "@/lib/format";
import { cn } from "@/lib/utils";
import type {
  TmuxSnapshotDetailDto,
  TmuxSnapshotSessionDto
} from "@shared/api-contracts";
import type { TmuxSnapshotsState } from "./use-tmux-snapshots";

function formatTime(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function sessionStats(session: TmuxSnapshotSessionDto): { windows: number; panes: number; ai: number } {
  let panes = 0;
  let ai = 0;
  for (const w of session.windows) {
    panes += w.panes.length;
    for (const p of w.panes) {
      if (p.commandKind === "ai") ai += 1;
    }
  }
  return { windows: session.windows.length, panes, ai };
}

/** Session-level selective restore card matching `mandate tmux restore --session`.
 *  Sessions start collapsed so users with many tmux sessions can scan, filter,
 *  expand to preview windows/commands, and restore whole sessions cleanly. */
export function TmuxRecoverySelector({
  snapshot,
  frozen,
  restoring,
  existingSessions,
  onRestore,
  onOpenHistory
}: {
  snapshot: TmuxSnapshotDetailDto;
  frozen: boolean;
  restoring: boolean;
  existingSessions: ReadonlySet<string>;
  onRestore: (opts: { snapshotId: string; sessionNames: string[]; banner: boolean }) => Promise<void>;
  onOpenHistory?: () => void;
}) {
  const restorableSessionNames = useMemo(
    () => snapshot.sessions.filter((s) => !existingSessions.has(s.name)).map((s) => s.name),
    [snapshot, existingSessions]
  );

  const [selectedSessions, setSelectedSessions] = useState<Set<string>>(() => new Set(restorableSessionNames));
  const [expandedSessions, setExpandedSessions] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState("");
  const [banner, setBanner] = useState(true);

  const filteredSessions = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return snapshot.sessions;
    return snapshot.sessions.filter((s) => {
      if (s.name.toLowerCase().includes(q)) return true;
      return s.windows.some((w) =>
        w.name.toLowerCase().includes(q) ||
        w.panes.some((p) =>
          p.cwd.toLowerCase().includes(q) ||
          (p.resumeCommand ?? "").toLowerCase().includes(q) ||
          (p.lastCommand ?? "").toLowerCase().includes(q) ||
          (p.metadata?.name ?? "").toLowerCase().includes(q)
        )
      );
    });
  }, [snapshot.sessions, filter]);

  const effectiveSelected = useMemo(
    () => restorableSessionNames.filter((name) => selectedSessions.has(name)),
    [restorableSessionNames, selectedSessions]
  );

  const selectedCounts = useMemo(() => {
    const chosen = new Set(effectiveSelected);
    let panes = 0;
    for (const s of snapshot.sessions) {
      if (!chosen.has(s.name)) continue;
      for (const w of s.windows) panes += w.panes.length;
    }
    return { sessions: effectiveSelected.length, panes };
  }, [snapshot.sessions, effectiveSelected]);

  const toggleSession = (name: string) => {
    if (existingSessions.has(name)) return;
    setSelectedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const toggleExpand = (name: string) => {
    setExpandedSessions((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const selectAiOnly = () => {
    const next = new Set<string>();
    for (const s of snapshot.sessions) {
      if (existingSessions.has(s.name)) continue;
      if (s.windows.some((w) => w.panes.some((p) => p.commandKind === "ai"))) {
        next.add(s.name);
      }
    }
    setSelectedSessions(next);
  };

  return (
    <div data-slot="tmux-recovery-card" className="overflow-hidden rounded-lg border border-border-soft bg-panel">
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border-soft bg-background/50 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <RotateCcw aria-hidden className="size-4 shrink-0 text-status-input-fg" />
            <span>Restore tmux workspace from snapshot</span>
            {frozen && (
              <span className="rounded bg-sel px-1.5 py-px text-2xs font-medium text-status-input-fg">
                Frozen
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Saved {formatDateTime(snapshot.createdAt)} · {snapshot.sessionCount} session{snapshot.sessionCount === 1 ? "" : "s"} · {snapshot.paneCount} pane{snapshot.paneCount === 1 ? "" : "s"}
            {snapshot.archivedIgnored > 0 ? ` · ${snapshot.archivedIgnored} archived md-* excluded` : ""}.
            Rebuilds layout and directories without auto-running any commands.
          </p>
        </div>
        {onOpenHistory && (
          <Button type="button" variant="outline" size="xs" onClick={onOpenHistory}>
            Snapshots
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b border-border-soft px-3.5 py-2">
        <label className="flex h-8 min-w-[160px] flex-1 items-center gap-1.5 rounded-md border border-border-soft bg-background px-2 text-xs pointer-coarse:h-9">
          <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
          <input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter sessions, directories, or commands"
            className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-faint"
          />
          {filter && (
            <button type="button" onClick={() => setFilter("")} aria-label="Clear filter" className="text-faint hover:text-foreground">
              <X aria-hidden className="size-3" />
            </button>
          )}
        </label>
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="xs" onClick={() => setSelectedSessions(new Set(restorableSessionNames))}>
            All
          </Button>
          {snapshot.aiCount > 0 && (
            <Button type="button" variant="ghost" size="xs" onClick={selectAiOnly}>
              <Sparkles aria-hidden className="size-3" />
              AI sessions
            </Button>
          )}
          <Button type="button" variant="ghost" size="xs" onClick={() => setSelectedSessions(new Set())}>
            None
          </Button>
        </div>
      </div>

      <div className="max-h-[340px] divide-y divide-border-soft overflow-y-auto">
        {filteredSessions.length === 0 ? (
          <div className="px-4 py-6 text-center text-xs text-faint">No sessions match your filter.</div>
        ) : (
          filteredSessions.map((session) => {
            const exists = existingSessions.has(session.name);
            const stats = sessionStats(session);
            const expanded = expandedSessions.has(session.name);

            return (
              <div key={session.name} className="bg-panel">
                <div className="flex items-center gap-2 px-3.5 py-2 hover:bg-sel/60">
                  <input
                    type="checkbox"
                    disabled={exists}
                    checked={!exists && selectedSessions.has(session.name)}
                    onChange={() => toggleSession(session.name)}
                    aria-label={`Select session ${session.name}`}
                    className="size-3.5 shrink-0 accent-primary"
                  />
                  <button
                    type="button"
                    onClick={() => toggleExpand(session.name)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    {expanded
                      ? <ChevronDown aria-hidden className="size-3.5 shrink-0 text-faint" />
                      : <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />}
                    <span className="truncate font-mono text-xs font-semibold text-foreground">{session.name}</span>
                    {exists && (
                      <span className="rounded bg-sel px-1.5 py-px text-2xs text-live">Already running</span>
                    )}
                    {stats.ai > 0 && (
                      <span className="rounded bg-sel px-1.5 py-px text-2xs font-medium text-primary-soft">
                        {stats.ai} AI
                      </span>
                    )}
                    <span className="num ml-auto shrink-0 text-2xs text-faint">
                      {stats.windows}w · {stats.panes}p
                    </span>
                  </button>
                </div>

                {expanded && (
                  <div className="divide-y divide-border-soft border-t border-border-soft bg-background/35">
                    {session.windows.map((win) => (
                      <div key={`${session.name}:${win.windowIndex}`} className="px-4 py-2 pl-9">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="font-mono font-medium text-foreground">
                            {win.windowIndex}: {win.name}
                          </span>
                          <span className="num text-2xs text-faint">
                            {win.panes.length} pane{win.panes.length === 1 ? "" : "s"}
                          </span>
                        </div>
                        <div className="mt-1.5 space-y-1 pl-2">
                          {win.panes.map((pane) => {
                            const cmd = pane.resumeCommand || pane.lastCommand;
                            return (
                              <div
                                key={pane.paneIndex}
                                className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded bg-code-bg px-2 py-1 text-2xs"
                              >
                                <span className="font-mono text-faint">.{pane.paneIndex}</span>
                                {pane.metadata?.name && (
                                  <span className="font-medium text-foreground">{pane.metadata.name}</span>
                                )}
                                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                                  {cmd ?? "(idle shell)"}
                                </span>
                                <span className="max-w-[40%] shrink-0 truncate font-mono text-faint">
                                  {compactPath(pane.cwd)}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-soft bg-background/50 px-4 py-2.5">
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={banner}
            onChange={(e) => setBanner(e.target.checked)}
            className="size-3.5 accent-primary"
          />
          <span>Print dim last-command banner at the top of restored panes</span>
        </label>
        <Button
          type="button"
          size="sm"
          disabled={restoring || selectedCounts.sessions === 0}
          onClick={() => void onRestore({
            snapshotId: snapshot.id,
            sessionNames: effectiveSelected,
            banner
          })}
        >
          {restoring
            ? "Restoring…"
            : `Restore ${selectedCounts.sessions} session${selectedCounts.sessions === 1 ? "" : "s"} (${selectedCounts.panes} pane${selectedCounts.panes === 1 ? "" : "s"})`}
        </Button>
      </div>
    </div>
  );
}

export function TmuxSnapshotsDialog({
  open,
  onOpenChange,
  state,
  existingSessions
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: TmuxSnapshotsState;
  existingSessions: ReadonlySet<string>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl gap-3">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div>
              <DialogTitle>tmux snapshots &amp; recovery</DialogTitle>
              <DialogDescription className="mt-0.5">
                Stored locally in SQLite. Also available offline via{" "}
                <code className="rounded bg-code-bg px-1 py-px font-mono text-2xs">mandate tmux restore</code>.
              </DialogDescription>
            </div>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={state.saving}
              onClick={() => void state.captureNow()}
            >
              <Camera aria-hidden className="size-3.5" />
              {state.saving ? "Saving…" : "Save snapshot now"}
            </Button>
          </div>
        </DialogHeader>

        {state.snapshots.length === 0 || !state.selected ? (
          <div className="rounded-lg border border-dashed border-border-soft bg-panel/50 px-4 py-10 text-center text-xs text-muted-foreground">
            No saved tmux snapshots yet. Snapshots are captured automatically while tmux sessions are running.
          </div>
        ) : (
          <div className="grid gap-3 md:grid-cols-[200px_1fr]">
            <div className="max-h-[420px] space-y-1 overflow-y-auto rounded-lg border border-border-soft bg-background/40 p-1.5">
              {state.snapshots.map((snap) => {
                const active = snap.id === state.selected?.id;
                return (
                  <button
                    key={snap.id}
                    type="button"
                    onClick={() => void state.refresh(snap.id)}
                    className={cn(
                      "w-full rounded-md px-2.5 py-2 text-left transition-colors",
                      active ? "bg-panel text-foreground shadow-xs ring-1 ring-border-soft" : "text-muted-foreground hover:bg-sel hover:text-foreground"
                    )}
                  >
                    <div className="flex items-center justify-between gap-1 text-xs font-medium">
                      <span className="truncate">{formatDateTime(snap.createdAt)}</span>
                      {snap.reason === "manual" && (
                        <span className="rounded bg-sel px-1 py-px text-2xs text-faint">manual</span>
                      )}
                    </div>
                    <div className="num mt-0.5 text-2xs text-faint">
                      {snap.sessionCount}s · {snap.windowCount}w · {snap.paneCount}p
                      {snap.aiCount > 0 ? ` · ${snap.aiCount} AI` : ""}
                    </div>
                  </button>
                );
              })}
            </div>

            <TmuxRecoverySelector
              key={state.selected.id}
              snapshot={state.selected}
              frozen={state.frozen}
              restoring={state.restoring}
              existingSessions={existingSessions}
              onRestore={async (opts) => {
                const ok = await state.restore(opts);
                if (ok) onOpenChange(false);
              }}
            />
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function TmuxSnapshotStatusChip({
  state,
  onClick
}: {
  state: TmuxSnapshotsState;
  onClick: () => void;
}) {
  if (!state.lastCapturedAt && state.snapshots.length === 0) return null;
  const label = state.frozen
    ? `Snapshot frozen · ${formatTime(state.lastCapturedAt)}`
    : `Snapshot · ${formatTime(state.lastCapturedAt)}`;
  return (
    <button
      type="button"
      data-slot="tmux-snapshot-chip"
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-2xs font-medium transition-colors pointer-coarse:min-h-11 pointer-coarse:px-3",
        state.frozen
          ? "border-border bg-sel text-status-input-fg hover:text-foreground"
          : "border-border-soft bg-panel text-muted-foreground hover:border-border hover:text-foreground"
      )}
    >
      <Clock aria-hidden className="size-3 shrink-0" />
      <span>{label}</span>
    </button>
  );
}
