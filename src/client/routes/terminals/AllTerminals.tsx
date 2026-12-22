import { useMemo, useRef, useState } from "react";
import { NavButton } from "@/components/NavButton";
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Search, SquareTerminal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ListRowSkeleton } from "@/components/ui/skeleton";
import { StateAction, StateMessage } from "@/components/ViewState";
import { cn } from "@/lib/utils";
import { compactPath } from "@/lib/format";
import { searchTerminals, sessionLabel, terminalDisplayName, terminalHref, windowHref } from "@/lib/terminals-model";
import { useTerminalsStore } from "@/store/terminals";
import type { SessionDto, SessionPaneDto } from "@shared/api-contracts";
import { PinButton } from "./PinButton";
import {
  TmuxRecoverySelector,
  TmuxSnapshotsDialog,
  TmuxSnapshotStatusChip
} from "./TmuxRecoveryPanel";
import { useTmuxSnapshots } from "./use-tmux-snapshots";

const FOLDED_KEY = "mandate.terminals.folded";

function readFolded(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]") as unknown;
    return new Set(Array.isArray(raw) ? raw.filter((name): name is string => typeof name === "string") : []);
  } catch {
    return new Set();
  }
}

function writeFolded(folded: Set<string>): void {
  try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded])); } catch { /* kept for this visit only */ }
}

/** The All tab: every tmux session, its windows and their panes, and a search over them. */
export function AllTerminals() {
  const sessions = useTerminalsStore((s) => s.sessions);
  const status = useTerminalsStore((s) => s.status);
  const error = useTerminalsStore((s) => s.error);
  const pinCount = useTerminalsStore((s) => s.pins.length);
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState(readFolded);
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sessionSyncKey = useMemo(
    () => (sessions === null ? "null" : sessions.map((s) => `${s.name}:${s.windows.reduce((n, w) => n + w.panes.length, 0)}`).join(",")),
    [sessions]
  );
  const snapshots = useTmuxSnapshots(() => {
    void useTerminalsStore.getState().refresh();
  }, sessionSyncKey);
  const openSnapshotsDialog = () => {
    setSnapshotsOpen(true);
    void snapshots.refresh();
  };
  const existingSessionNames = useMemo(
    () => new Set((sessions ?? []).map((s) => s.name)),
    [sessions]
  );
  const toggle = (name: string) => setFolded((current) => {
    const next = new Set(current);
    if (next.has(name)) next.delete(name); else next.add(name);
    writeFolded(next);
    return next;
  });
  const trimmedQuery = query.trim();
  const showBatchToggle = sessions !== null && sessions.length > 1 && !trimmedQuery;
  const allFolded = sessions !== null && sessions.length > 0 && sessions.every((session) => folded.has(session.name));
  const batchLabel = allFolded ? "Expand all" : "Collapse all";
  const toggleAll = () => {
    if (!sessions || sessions.length === 0) return;
    setFolded((current) => {
      const next = new Set(current);
      const everyFolded = sessions.every((session) => next.has(session.name));
      for (const session of sessions) {
        if (everyFolded) next.delete(session.name);
        else next.add(session.name);
      }
      writeFolded(next);
      return next;
    });
  };
  const totalPanes = sessions
    ? sessions.reduce((sum, s) => sum + s.windows.reduce((wSum, w) => wSum + w.panes.length, 0), 0)
    : 0;

  let body;
  if (sessions === null) {
    body = status === "error"
      ? <StateMessage title="Couldn't load tmux sessions" detail={error} action={<StateAction onClick={() => void useTerminalsStore.getState().refresh()}>Retry</StateAction>} />
      : <ListRowSkeleton rows={3} />;
  } else if (sessions.length === 0) {
    body = snapshots.selected && snapshots.selected.sessions.length > 0 ? (
      <div className="flex flex-col gap-3">
        <TmuxRecoverySelector
          key={snapshots.selected.id}
          snapshot={snapshots.selected}
          frozen={snapshots.frozen}
          restoring={snapshots.restoring}
          existingSessions={existingSessionNames}
          onRestore={async (opts) => { await snapshots.restore(opts); }}
          onOpenHistory={openSnapshotsDialog}
        />
      </div>
    ) : (
      <div className="rounded-lg border border-dashed border-border-soft bg-panel/50 px-6 py-14 text-center">
        <SquareTerminal className="mx-auto h-8 w-8 text-chrome/50" aria-hidden />
        <h3 className="mt-3 text-base font-semibold">No tmux sessions detected</h3>
        <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">Start a terminal or run tmux locally.</p>
      </div>
    );
  } else if (trimmedQuery) {
    const hits = searchTerminals(sessions, query);
    body = hits.length === 0 ? (
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border-soft bg-panel/50 px-4 py-10 text-center">
        <p className="text-sm font-medium text-foreground">No terminals match.</p>
        <p className="text-xs text-faint">Try a session name, command, or directory.</p>
        <Button
          type="button"
          variant="outline"
          size="xs"
          className="mt-1"
          onClick={() => {
            setQuery("");
            searchInputRef.current?.focus();
          }}
        >
          Clear search
        </Button>
      </div>
    ) : (
      <div className="overflow-hidden rounded-lg border border-border-soft bg-panel">
        <div className="num border-b border-border-soft bg-background/45 px-3.5 py-1.5 text-2xs font-medium text-faint">
          {hits.length} {hits.length === 1 ? "match" : "matches"}
        </div>
        <div className="divide-y divide-border-soft">
          {hits.map((hit) => <PaneRow key={hit.pane.paneId} pane={hit.pane} where={`${hit.session} › ${hit.window.name}`} />)}
        </div>
      </div>
    );
  } else {
    body = (
      <div className="flex flex-col gap-3">
        {sessions.map((session) => <SessionRows key={session.name} session={session} folded={folded.has(session.name)} onToggle={() => toggle(session.name)} />)}
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[1040px] flex-col gap-3 px-4 pt-3 pb-6 md:px-8">
        <div className="flex items-center gap-2">
          <label className="flex h-9 min-w-0 flex-1 items-center gap-2 rounded-md border border-border-soft bg-panel px-2.5 text-sm shadow-[0_1px_2px_rgba(0,0,0,0.03)] focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20 max-md:h-11">
            <Search aria-hidden className="size-3.5 shrink-0 text-faint" />
            <input
              ref={searchInputRef}
              type="search"
              aria-label="Search terminals"
              placeholder="Search terminals"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Escape") {
                  if (query) {
                    event.preventDefault();
                    setQuery("");
                  }
                  searchInputRef.current?.blur();
                }
              }}
              className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-faint [&::-webkit-search-cancel-button]:hidden"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                className="hit relative flex size-6 shrink-0 items-center justify-center rounded-sm text-faint transition-colors hover:bg-sel hover:text-foreground pointer-coarse:size-8"
              >
                <X aria-hidden className="size-3.5" />
              </button>
            ) : null}
          </label>
          {showBatchToggle && (
            <button
              type="button"
              data-slot="terminals-toggle-all"
              aria-label={batchLabel}
              title={batchLabel}
              onClick={toggleAll}
              className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-md border border-border-soft bg-panel px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:bg-sel hover:text-foreground max-md:size-11 max-md:px-0"
            >
              {allFolded
                ? <ChevronsUpDown aria-hidden className="size-3.5 shrink-0" />
                : <ChevronsDownUp aria-hidden className="size-3.5 shrink-0" />}
              <span className="max-md:hidden">{batchLabel}</span>
            </button>
          )}
        </div>
        {sessions && sessions.length > 0 && !trimmedQuery && (
          <div data-slot="terminals-summary" className="flex flex-wrap items-center justify-between gap-2 px-0.5 text-xs text-faint">
            <span className="num">
              {sessions.length} {sessions.length === 1 ? "session" : "sessions"} · {totalPanes} {totalPanes === 1 ? "pane" : "panes"}
              {pinCount > 0 ? ` · ${pinCount} pinned` : ""}
            </span>
            <TmuxSnapshotStatusChip state={snapshots} onClick={openSnapshotsDialog} />
          </div>
        )}
        {body}
        <TmuxSnapshotsDialog
          open={snapshotsOpen}
          onOpenChange={setSnapshotsOpen}
          state={snapshots}
          existingSessions={existingSessionNames}
        />
      </div>
    </div>
  );
}

function SessionRows({ session, folded, onToggle }: { session: SessionDto; folded: boolean; onToggle: () => void }) {
  const label = sessionLabel(session);
  const paneCount = session.windows.reduce((sum, w) => sum + w.panes.length, 0);
  const windowCount = session.windows.length;
  return (
    <section className="overflow-hidden rounded-lg border border-border-soft bg-panel">
      <button
        type="button"
        aria-expanded={!folded}
        onClick={onToggle}
        className="flex min-h-10 w-full items-center gap-2 px-3 py-2 text-left text-sm font-semibold transition-colors hover:bg-sel pointer-coarse:min-h-11"
      >
        <ChevronDown aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", folded && "-rotate-90")} />
        <span className="min-w-0 truncate font-mono text-xs sm:text-sm">{session.name}</span>
        {label ? (
          <span className="max-w-[36%] shrink-0 truncate rounded bg-sel px-1.5 py-px text-2xs font-medium text-muted-foreground">
            {label}
          </span>
        ) : null}
        <span className="num ml-auto shrink-0 text-2xs font-normal text-faint">
          <span className="hidden sm:inline">
            {windowCount} {windowCount === 1 ? "window" : "windows"} · {paneCount} {paneCount === 1 ? "pane" : "panes"}
          </span>
          <span className="sm:hidden">
            {paneCount} {paneCount === 1 ? "pane" : "panes"}
          </span>
        </span>
      </button>
      {!folded && (
        <div className="divide-y divide-border-soft border-t border-border-soft">
          {session.windows.map((window) => (
            <div key={window.windowId || window.name} className="flex flex-col">
              <div className="flex items-center justify-between gap-2 border-b border-border-soft bg-background/45 px-3.5 py-1.5 text-2xs text-faint pointer-coarse:py-0">
                {window.windowId ? (
                  <NavButton
                    to={windowHref(window.windowId)}
                    className="inline-flex min-w-0 items-center gap-1 font-mono text-2xs text-muted-foreground transition-colors hover:text-foreground pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  >
                    <span className="truncate">{window.name}</span>
                    <ChevronRight aria-hidden className="size-3 shrink-0 opacity-60" />
                  </NavButton>
                ) : (
                  <span className="truncate font-mono text-2xs text-faint pointer-coarse:py-3">{window.name}</span>
                )}
                <span className="num shrink-0">
                  {window.panes.length} {window.panes.length === 1 ? "pane" : "panes"}
                </span>
              </div>
              <div className="divide-y divide-border-soft">
                {window.panes.map((pane) => <PaneRow key={pane.paneId} pane={pane} />)}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function PaneRow({ pane, where }: { pane: SessionPaneDto; where?: string }) {
  const name = terminalDisplayName(pane);
  const path = compactPath(pane.currentPath);
  const restoreCmd = pane.restoreHint?.resumeCommand || pane.restoreHint?.lastCommand || null;
  // The link opens the pane (a new browser tab too); the pin sits beside it,
  // not in it, so pinning never opens the pane.
  return (
    <div data-pane-row={pane.paneId} className="group relative flex min-h-9.5 items-center gap-2 pr-2 transition-colors hover:bg-sel pointer-coarse:min-h-11 pointer-coarse:pr-1">
      <NavButton
        to={terminalHref(pane.paneId, pane.pid)}
        data-open-pane={pane.paneId}
        className="flex min-w-0 flex-1 items-center gap-2 self-stretch py-1.5 pl-3.5 text-sm text-muted-foreground transition-colors group-hover:text-foreground"
      >
        <SquareTerminal aria-hidden className={cn("size-3.5 shrink-0", pane.active ? "text-live" : "text-faint")} />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
        {restoreCmd ? (
          <span
            data-slot="pane-restore-hint"
            title={`Last command: ${restoreCmd}`}
            className="hidden max-w-[34%] shrink-0 truncate rounded bg-sel px-1.5 py-px font-mono text-2xs text-primary-soft md:inline-block"
          >
            last: {restoreCmd}
          </span>
        ) : null}
        {where ? (
          <>
            {pane.currentCommand ? (
              <span data-slot="pane-command" className="hidden max-w-28 shrink-0 truncate rounded bg-sel px-1.5 py-px font-mono text-2xs text-muted-foreground sm:inline-block">
                {pane.currentCommand}
              </span>
            ) : null}
            <span className="max-w-[44%] shrink-0 truncate font-mono text-2xs text-faint">{where}</span>
          </>
        ) : (
          <>
            {pane.currentCommand ? (
              <span data-slot="pane-command" className="max-w-28 shrink-0 truncate rounded bg-sel px-1.5 py-px font-mono text-2xs text-muted-foreground">
                {pane.currentCommand}
              </span>
            ) : null}
            {path ? (
              <span className="hidden max-w-[36%] shrink-0 truncate font-mono text-2xs text-faint sm:inline">
                {path}
              </span>
            ) : null}
          </>
        )}
      </NavButton>
      <PinButton paneId={pane.paneId} pid={pane.pid} />
    </div>
  );
}
