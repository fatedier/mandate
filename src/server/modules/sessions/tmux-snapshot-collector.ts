import os from "node:os";
import { sha256 } from "../../platform/crypto/hash.js";
import type { RawTmuxPane, RawTmuxState, RawTmuxWindow } from "../../platform/tmux/tmux-types.js";
import type {
  TmuxCommandKind,
  TmuxSnapshotDetailDto,
  TmuxSnapshotPaneDto,
  TmuxSnapshotSessionDto,
  TmuxSnapshotWindowDto
} from "../../../shared/api-contracts.js";
import { isShellCommand, type InspectedPaneCommand, type TmuxCommandInspector } from "./tmux-command-inspector.js";
import { paneIdentityKey, type RememberedPaneCommand, type TmuxSnapshotStore } from "./tmux-snapshot-store.js";

const DEFAULT_DEBOUNCE_MS = 5_000;
const DEFAULT_INSPECT_MIN_INTERVAL_MS = 5_000;
const LOCAL_HOSTNAME = os.hostname();
const LOCAL_SHORT_HOSTNAME = LOCAL_HOSTNAME.split(".")[0];

export interface TmuxSnapshotCollectorDeps {
  store: TmuxSnapshotStore;
  inspector: TmuxCommandInspector;
  getActiveProjectSessions: () => Set<string>;
  getArchivedWorkerWindowKeys?: () => Set<string>;
  /** Called whenever active restore hints change (e.g. auto-dismissed on command start). */
  onHintsChanged?: () => void;
  now?: () => number;
  debounceMs?: number;
  inspectMinIntervalMs?: number;
}

function programTitle(title: string | undefined): string | null {
  const text = (title ?? "").trim();
  if (!text) return null;
  return text === LOCAL_HOSTNAME || text === LOCAL_SHORT_HOSTNAME ? null : text;
}

function fingerprintSessions(sessions: readonly TmuxSnapshotSessionDto[]): string {
  // Exclude volatile timestamps and TUI pane titles (e.g. animated Braille
  // spinners in Codex/Claude) so active TUIs do not churn snapshots.
  const stable = sessions.map((s) => ({
    name: s.name,
    ownership: s.ownership,
    windows: s.windows.map((w) => ({
      windowIndex: w.windowIndex,
      name: w.name,
      active: w.active,
      layout: w.layout,
      panes: w.panes.map((p) => ({
        paneIndex: p.paneIndex,
        active: p.active,
        cwd: p.cwd,
        currentCommand: p.currentCommand,
        metadata: p.metadata ?? null,
        lastCommand: p.lastCommand,
        resumeCommand: p.resumeCommand,
        commandKind: p.commandKind
      }))
    }))
  }));
  return sha256(JSON.stringify(stable));
}

function structuralKey(raw: RawTmuxState): string {
  const parts: string[] = [];
  for (const p of raw.panes) {
    parts.push(`${p.sessionName}|${p.windowIndex}|${p.windowName}|${p.paneId}|${p.paneIndex}|${p.currentPath}|${p.currentCommand}`);
  }
  return parts.join("\n");
}

function countPanes(sessions: readonly TmuxSnapshotSessionDto[]): number {
  let total = 0;
  for (const s of sessions) {
    for (const w of s.windows) total += w.panes.length;
  }
  return total;
}

/** Observes polled tmux state, enriches non-shell panes with foreground/AI
 *  resume commands, remembers last commands across shell exits, and persists
 *  deduplicated snapshots with anti-wipeout freeze protection. */
export class TmuxSnapshotCollector {
  private frozen = false;
  private lastStructureKey = "";
  private lastInspectAtMs = 0;
  private lastSavedAtMs = 0;
  private lastCapturedAt: string | null = null;
  private cachedInspections = new Map<string, InspectedPaneCommand>();
  private inFlight: Promise<void> | null = null;

  constructor(private readonly deps: TmuxSnapshotCollectorDeps) {
    const latest = deps.store.getLatestSummary();
    if (latest) this.lastCapturedAt = latest.createdAt;
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  getLastCapturedAt(): string | null {
    return this.lastCapturedAt ?? this.deps.store.getLatestSummary()?.createdAt ?? null;
  }

  /** Non-blocking hook called by TmuxPoller after each poll. */
  observeRawState(raw: RawTmuxState): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const run = this.processRawState(raw, { reason: "auto", force: false }).then(() => {});
    this.inFlight = run;
    void run.finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    return run;
  }

  /** Takes a manual snapshot immediately from the provided raw tmux state. */
  async captureNow(raw: RawTmuxState): Promise<TmuxSnapshotDetailDto | null> {
    if (this.inFlight) await this.inFlight.catch(() => {});
    return this.processRawState(raw, { reason: "manual", force: true });
  }

  private async processRawState(
    raw: RawTmuxState,
    opts: { reason: "auto" | "manual"; force: boolean }
  ): Promise<TmuxSnapshotDetailDto | null> {
    const nowMs = (this.deps.now ?? Date.now)();
    const nowIso = new Date(nowMs).toISOString();
    const latestSummary = this.deps.store.getLatestSummary();

    // If tmux is down, pane enumeration failed, or returned no sessions,
    // never overwrite healthy snapshots or destructively prune recovery records.
    if (
      raw.tmuxMissing
      || raw.windowsAnswered === false
      || raw.panesAnswered === false
      || raw.sessions.length === 0
      || raw.panes.length === 0
    ) {
      if (latestSummary && latestSummary.paneCount > 0) {
        this.frozen = true;
      }
      return null;
    }

    // Dismiss restore hints for live panes that have already started running
    // a non-shell command, even when snapshots remain frozen (e.g. after
    // selectively restoring 1 pane from a larger snapshot).
    let hintsChanged = false;
    for (const pane of raw.panes) {
      if (!isShellCommand(pane.currentCommand)) {
        if (this.deps.store.dismissRestoreHint(pane.paneId, pane.panePid)) {
          hintsChanged = true;
        }
      }
    }

    const activeProjectSessions = this.deps.getActiveProjectSessions();
    const archivedWorkerWindows = this.deps.getArchivedWorkerWindowKeys?.() ?? new Set<string>();

    const { filteredSessions, includedPanes, archivedIgnored } = this.filterState(
      raw,
      activeProjectSessions,
      archivedWorkerWindows
    );

    if (filteredSessions.length === 0) {
      if (hintsChanged) this.deps.onHintsChanged?.();
      if (latestSummary && latestSummary.paneCount > 0) {
        this.frozen = true;
      }
      return null;
    }

    // Anti-wipeout guard: if a previously healthy workspace (>=4 panes) suddenly
    // collapses to <=1 pane on an auto poll (e.g., fresh empty tmux after reboot),
    // freeze instead of replacing the newest snapshot or pruning recovery records.
    const livePaneCount = includedPanes.length;
    if (!opts.force && latestSummary && latestSummary.paneCount >= 4 && livePaneCount <= 1) {
      if (hintsChanged) this.deps.onHintsChanged?.();
      this.frozen = true;
      return null;
    }

    // Prune closed-pane hints and remembered commands only after confirming a
    // healthy, non-collapsed tmux enumeration, and only for records older than
    // when this enumeration began (so an older in-flight poll never wipes
    // freshly restored panes).
    const livePairs = raw.panes.map((p) => ({ paneId: p.paneId, pid: p.panePid }));
    const pruneCutoff = raw.enumeratedAt;
    if (this.deps.store.pruneDeadRestoreHints(livePairs, pruneCutoff) > 0) {
      hintsChanged = true;
    }
    if (hintsChanged) this.deps.onHintsChanged?.();
    this.deps.store.pruneDeadRememberedCommands(livePairs, pruneCutoff);

    const structKey = structuralKey(raw);
    const minInterval = this.deps.inspectMinIntervalMs ?? DEFAULT_INSPECT_MIN_INTERVAL_MS;
    const shouldInspect = opts.force
      || structKey !== this.lastStructureKey
      || nowMs - this.lastInspectAtMs >= minInterval;

    let inspected = this.cachedInspections;
    if (shouldInspect) {
      inspected = await this.deps.inspector.inspectPanes(includedPanes);
      this.cachedInspections = inspected;
      this.lastStructureKey = structKey;
      this.lastInspectAtMs = nowMs;
    }

    const remembered = this.deps.store.loadRememberedCommands();
    const sessions = this.buildSnapshotSessions(
      filteredSessions,
      inspected,
      remembered,
      nowIso
    );

    if (countPanes(sessions) === 0) {
      if (latestSummary && latestSummary.paneCount > 0) {
        this.frozen = true;
      }
      return null;
    }

    this.frozen = false;
    const fingerprint = fingerprintSessions(sessions);
    const previousFingerprint = this.deps.store.getLatestFingerprint();
    const debounceMs = this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;

    if (!opts.force) {
      if (fingerprint === previousFingerprint) return null;
      if (this.lastSavedAtMs > 0 && nowMs - this.lastSavedAtMs < debounceMs) return null;
    }

    const saved = this.deps.store.saveSnapshot({
      reason: opts.reason,
      fingerprint,
      archivedIgnored,
      sessions,
      createdAt: nowIso
    });
    this.lastSavedAtMs = nowMs;
    this.lastCapturedAt = saved.createdAt;
    return saved;
  }

  private filterState(
    raw: RawTmuxState,
    activeProjectSessions: Set<string>,
    archivedWorkerWindows: Set<string>
  ): {
    filteredSessions: Array<{
      name: string;
      ownership: "managed" | "unmanaged";
      windows: Array<{ window: RawTmuxWindow; panes: RawTmuxPane[] }>;
    }>;
    includedPanes: RawTmuxPane[];
    archivedIgnored: number;
  } {
    const windowsBySession = new Map<string, RawTmuxWindow[]>();
    for (const w of raw.windows) {
      let list = windowsBySession.get(w.sessionName);
      if (!list) {
        list = [];
        windowsBySession.set(w.sessionName, list);
      }
      list.push(w);
    }

    const panesByWindow = new Map<string, RawTmuxPane[]>();
    for (const p of raw.panes) {
      const key = `${p.sessionName}\0${p.windowId}`;
      let list = panesByWindow.get(key);
      if (!list) {
        list = [];
        panesByWindow.set(key, list);
      }
      list.push(p);
    }

    let archivedIgnored = 0;
    const filteredSessions: Array<{
      name: string;
      ownership: "managed" | "unmanaged";
      windows: Array<{ window: RawTmuxWindow; panes: RawTmuxPane[] }>;
    }> = [];
    const includedPanes: RawTmuxPane[] = [];

    const sortedSessions = [...raw.sessions].sort((a, b) => a.sessionName.localeCompare(b.sessionName));
    for (const sess of sortedSessions) {
      const name = sess.sessionName;
      const isManagedPrefix = name.startsWith("md-");
      const isActiveProject = activeProjectSessions.has(name);
      const rawWindows = [...(windowsBySession.get(name) ?? [])].sort((a, b) => a.windowIndex - b.windowIndex);

      if (isManagedPrefix && !isActiveProject) {
        archivedIgnored += Math.max(1, rawWindows.length);
        continue;
      }

      const keptWindows: Array<{ window: RawTmuxWindow; panes: RawTmuxPane[] }> = [];
      for (const win of rawWindows) {
        const winKey = `${name}:${win.windowName}`;
        if (isManagedPrefix && archivedWorkerWindows.has(winKey)) {
          archivedIgnored += 1;
          continue;
        }
        const panes = [...(panesByWindow.get(`${name}\0${win.windowId}`) ?? [])].sort((a, b) => a.paneIndex - b.paneIndex);
        if (panes.length === 0) continue;
        keptWindows.push({ window: win, panes });
        includedPanes.push(...panes);
      }

      if (keptWindows.length === 0) continue;
      filteredSessions.push({
        name,
        ownership: isActiveProject ? "managed" : "unmanaged",
        windows: keptWindows
      });
    }

    return { filteredSessions, includedPanes, archivedIgnored };
  }

  private buildSnapshotSessions(
    filtered: Array<{
      name: string;
      ownership: "managed" | "unmanaged";
      windows: Array<{ window: RawTmuxWindow; panes: RawTmuxPane[] }>;
    }>,
    inspected: Map<string, InspectedPaneCommand>,
    remembered: Map<string, RememberedPaneCommand>,
    nowIso: string
  ): TmuxSnapshotSessionDto[] {
    return filtered.map((sess) => ({
      name: sess.name,
      ownership: sess.ownership,
      windows: sess.windows.map(({ window: win, panes }): TmuxSnapshotWindowDto => ({
        windowIndex: win.windowIndex,
        name: win.windowName,
        active: win.windowActive,
        layout: win.windowLayout,
        panes: panes.map((pane): TmuxSnapshotPaneDto => {
          const live = inspected.get(pane.paneId);
          const identity = paneIdentityKey(pane.paneId, pane.panePid);
          const prev = remembered.get(identity);

          let commandKind: TmuxCommandKind = "idle";
          let lastCommand: string | null = null;
          let resumeCommand: string | null = null;
          let summary: string | null = null;
          let lastSeenAt: string | null = null;

          if (live) {
            commandKind = live.commandKind;
            lastCommand = live.lastCommand;
            resumeCommand = live.resumeCommand;
            summary = live.summary;
            lastSeenAt = nowIso;
            this.deps.store.upsertRememberedCommand({
              paneId: pane.paneId,
              panePid: pane.panePid,
              sessionName: sess.name,
              windowIndex: win.windowIndex,
              paneIndex: pane.paneIndex,
              cwd: pane.currentPath,
              lastCommand,
              resumeCommand,
              summary,
              commandKind,
              lastSeenAt: nowIso,
              updatedAt: nowIso
            });
          } else if (prev && (prev.resumeCommand || prev.lastCommand)) {
            commandKind = prev.commandKind === "ai" ? "ai" : "last";
            lastCommand = prev.lastCommand;
            resumeCommand = prev.resumeCommand;
            summary = prev.summary && !prev.summary.startsWith("Last command (")
              ? `Last command (${prev.summary})`
              : (prev.summary ?? "Last command in pane");
            lastSeenAt = prev.lastSeenAt;
          }

          return {
            paneIndex: pane.paneIndex,
            active: pane.paneActive,
            cwd: pane.currentPath,
            currentCommand: pane.currentCommand,
            title: programTitle(pane.paneTitle),
            ...(pane.metadata && (pane.metadata.name || pane.metadata.description)
              ? { metadata: { name: pane.metadata.name, description: pane.metadata.description } }
              : {}),
            lastCommand,
            resumeCommand,
            summary,
            commandKind,
            lastSeenAt
          };
        })
      }))
    }));
  }
}
