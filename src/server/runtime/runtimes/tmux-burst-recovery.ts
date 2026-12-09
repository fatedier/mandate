import type { WSContext } from "hono/ws";
import type { TmuxClient } from "../../platform/tmux/tmux.js";
import { DEFAULT_INITIAL_HISTORY_ROWS, WS_OPEN } from "./tmux-runtime-constants.js";
import type {
  CompletedPipeRotation,
  RecoveryPipeRotation,
  TmuxPipeManager
} from "./tmux-pipe-manager.js";
import {
  capturePaneRaw,
  formatPaneRefresh,
  type CapturedPane
} from "./tmux-terminal-capture.js";

export interface TmuxBurstRecoveryDeps {
  tmuxClient: TmuxClient;
  pipeManager: TmuxPipeManager;
  viewerHistoryRows: ReadonlyMap<WSContext, number>;
  retryWaitMs: number;
  isClosing: () => boolean;
  inPaneTurn: (paneId: string, step: () => Promise<unknown> | unknown, what: string) => Promise<void>;
}

/**
 * Coordinates snapshot capture, FIFO rotation, and bounded retries for viewers
 * recovering from suppressed high-volume terminal output bursts.
 */
export class TmuxBurstRecoveryCoordinator {
  /** Viewers that missed a burst recovery (paused/muted during recovery or
   *  whose capturePaneRefresh transiently failed) and still need full-history
   *  + authoritative mode replay on their next paint or retry. */
  readonly pendingClients = new Set<WSContext>();
  /** Bounded retry timers for panes whose final burst recovery capture failed. */
  private readonly burstRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: TmuxBurstRecoveryDeps) {}

  hasPending(ws: WSContext): boolean {
    return this.pendingClients.has(ws);
  }

  forgetClient(ws: WSContext): void {
    this.pendingClients.delete(ws);
  }

  dispose(): void {
    for (const timer of this.burstRetryTimers.values()) clearTimeout(timer);
    this.burstRetryTimers.clear();
    this.pendingClients.clear();
  }

  /** Replaces a suppressed high-volume output burst with a clean tmux capture
   *  for every live (unpaused, unmuted) viewer on `paneId`. Periodic progress
   *  frames during a sustained flood capture only the visible screen (`0`
   *  history rows); the final frame once the burst settles refreshes each
   *  viewer's requested scrollback depth and replays the pane's current
   *  authoritative input/protocol mode state. */
  handleBurstSettled(paneId: string, opts: { final: boolean }): void {
    void this.deps.inPaneTurn(paneId, async () => {
      if (this.deps.isClosing()) return;
      const recovery = this.deps.pipeManager.beginBurstRecovery(paneId, opts);
      if (!recovery.active) return;
      if (opts.final) {
        this.clearRetryTimer(paneId);
        for (const ws of recovery.skippedClients) {
          this.recordPendingBurstRecovery(ws);
        }
      }
      if (recovery.clients.length === 0) return;
      const { retryNeeded } = await this.captureAndSendBurstRecovery(paneId, recovery.clients, {
        final: opts.final,
        skippedClientsCount: recovery.skippedClients.length
      });
      if (retryNeeded && !this.deps.isClosing()) {
        this.scheduleBurstRecoveryRetry(paneId, 0);
      }
    }, "burst recovery paint failed");
  }

  /** Captures and delivers a pending burst-recovery snapshot for a single
   *  held viewer (`handOver`, `scheduleSettledFrame`, `refresh`), rotating
   *  the FIFO atomically when available and scheduling a retry on failure. */
  async capturePendingClient(
    paneId: string,
    ws: WSContext,
    historyRows: number,
    canDeliver: () => boolean
  ): Promise<boolean> {
    const extraLiveClients = this.deps.pipeManager.holdAdditionalLiveClientsForRecovery(paneId, new Set([ws]));
    if (extraLiveClients.length > 0) {
      const { retryNeeded } = await this.captureAndSendBurstRecovery(paneId, [ws, ...extraLiveClients], {
        final: true,
        skippedClientsCount: 0,
        visibleOnlyClients: new Set(extraLiveClients),
        allowPausedClients: new Set([ws]),
        canDeliverClient: (client) => (client === ws ? canDeliver() : true)
      });
      if (retryNeeded && !this.deps.isClosing()) {
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      return false;
    }
    const MAX_RECAPTURES = 3;
    for (let pass = 0; pass <= MAX_RECAPTURES; pass += 1) {
      if (!canDeliver()) return false;
      if (this.deps.pipeManager.isPaneBursting(paneId)) {
        this.deps.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        return true;
      }
      const rotation = await this.deps.pipeManager.prepareRecoveryPipeRotation(paneId, [ws]);
      if (!canDeliver()) {
        if (rotation) this.deps.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
        return false;
      }
      const seqBefore = this.deps.pipeManager.pipeDataSeq(paneId);
      const pane = await capturePaneRaw(
        this.deps.tmuxClient,
        paneId,
        historyRows,
        rotation ? { rotatePipeFifoPath: rotation.nextFifoPath } : undefined
      );
      let completedRotation: CompletedPipeRotation | null = null;
      if (rotation) {
        if (pane !== null) {
          completedRotation = await this.deps.pipeManager.completeRecoveryPipeRotation(paneId, rotation, [ws], pane.tmuxPendingEscape);
        } else {
          this.deps.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
        }
      }
      if (!canDeliver()) {
        completedRotation?.finish();
        return false;
      }
      if (pane === null) {
        this.deps.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      if (this.deps.pipeManager.isPaneBursting(paneId)) {
        this.deps.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        completedRotation?.finish();
        return true;
      }
      const drainIncomplete = Boolean(completedRotation?.rotated && !completedRotation.drained);
      const capturedSyncOpen = pane.tmuxModes?.syncOpen === true;
      if (drainIncomplete || capturedSyncOpen) {
        this.deps.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        completedRotation?.finish();
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      if (!completedRotation?.rotated && this.deps.pipeManager.pipeDataSeq(paneId) !== seqBefore) {
        completedRotation?.finish();
        if (pass < MAX_RECAPTURES && !this.deps.pipeManager.isPaneSyncing(paneId)) {
          this.deps.pipeManager.resetHeldOutputForRecapture(paneId, [ws]);
          continue;
        }
        this.deps.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      this.deps.pipeManager.reconcileTmuxModes(paneId, pane.tmuxModes);
      let paintedInfo: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean } | null = null;
      const recoveryOpts = this.deps.pipeManager.paneRecoverySnapshot(paneId, {
        onPainted: (info) => { paintedInfo = info; }
      });
      const paint = formatPaneRefresh(pane, historyRows, recoveryOpts);
      if (ws.readyState === WS_OPEN && !this.deps.pipeManager.isTerminalClientMuted(ws)) {
        ws.send(paint);
        this.deps.pipeManager.commitClientBurstRecoveryBoundary(paneId, ws);
        this.pendingClients.delete(ws);
        if (paintedInfo !== null) {
          this.deps.pipeManager.markRecoveryCompleted(paneId, {
            ...(paintedInfo as { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }),
            allViewersRepaired: !this.deps.pipeManager.hasMatchingClient(paneId, (c) => this.pendingClients.has(c)),
            generations: recoveryOpts.generations
          });
        }
      }
      completedRotation?.finish();
      return false;
    }
    return false;
  }

  private recordPendingBurstRecovery(ws: WSContext): void {
    if (!this.deps.viewerHistoryRows.has(ws)) return;
    this.pendingClients.add(ws);
  }

  clearRetryTimer(paneId: string): void {
    const timer = this.burstRetryTimers.get(paneId);
    if (!timer) return;
    clearTimeout(timer);
    this.burstRetryTimers.delete(paneId);
  }

  private scheduleBurstRecoveryRetry(paneId: string, attempt: number, syncDefers = 0): void {
    const MAX_RETRIES = 3;
    const MAX_SYNC_DEFERS = 8;
    if (this.deps.isClosing() || attempt >= MAX_RETRIES) return;
    this.clearRetryTimer(paneId);
    const baseMs = this.deps.retryWaitMs;
    const delayMs = syncDefers > 0 ? baseMs : baseMs * (2 ** attempt);
    const timer = setTimeout(() => {
      this.burstRetryTimers.delete(paneId);
      void this.deps.inPaneTurn(paneId, async () => {
        if (this.deps.isClosing() || this.deps.pipeManager.isPaneBursting(paneId)) return;
        if (this.deps.pipeManager.isPaneSyncing(paneId)) {
          if (syncDefers < MAX_SYNC_DEFERS) {
            this.scheduleBurstRecoveryRetry(paneId, attempt, syncDefers + 1);
          }
          return;
        }
        const pendingClients = this.deps.pipeManager.holdLiveClientsForRecovery(paneId, (ws) => this.pendingClients.has(ws));
        if (pendingClients.length === 0) return;
        const extraLiveClients = this.deps.pipeManager.holdAdditionalLiveClientsForRecovery(paneId, new Set(pendingClients));
        const allClients = extraLiveClients.length > 0 ? [...pendingClients, ...extraLiveClients] : pendingClients;
        const { retryNeeded } = await this.captureAndSendBurstRecovery(paneId, allClients, {
          final: true,
          skippedClientsCount: 0,
          visibleOnlyClients: extraLiveClients.length > 0 ? new Set(extraLiveClients) : undefined
        });
        if (retryNeeded && !this.deps.isClosing()) {
          this.scheduleBurstRecoveryRetry(paneId, attempt + 1);
        }
      }, "burst recovery retry failed");
    }, delayMs);
    timer.unref?.();
    this.burstRetryTimers.set(paneId, timer);
  }

  /** Captures and sends a burst-recovery snapshot batch while synchronizing
   *  the capture with the FIFO delivery boundary (rotating the pipe-pane FIFO
   *  atomically in tmux when available, and guarding with `dataSeq` otherwise)
   *  so bytes never appear in both the snapshot and live/held output. */
  private async captureAndSendBurstRecovery(
    paneId: string,
    clients: WSContext[],
    opts: {
      final: boolean;
      skippedClientsCount: number;
      visibleOnlyClients?: ReadonlySet<WSContext>;
      allowPausedClients?: ReadonlySet<WSContext>;
      canDeliverClient?: (ws: WSContext) => boolean;
    }
  ): Promise<{ retryNeeded: boolean }> {
    const MAX_RECAPTURES = 3;
    let released = false;
    try {
      for (let pass = 0; pass <= MAX_RECAPTURES; pass += 1) {
        if (this.deps.isClosing()) return { retryNeeded: false };
        if (opts.final && this.deps.pipeManager.isPaneBursting(paneId)) {
          for (const ws of clients) this.recordPendingBurstRecovery(ws);
          this.deps.pipeManager.discardHeldBurstRecovery(paneId, clients);
          released = true;
          return { retryNeeded: false };
        }

        const byHistory = new Map<number, WSContext[]>();
        for (const ws of clients) {
          const rows = opts.final && !opts.visibleOnlyClients?.has(ws)
            ? (this.deps.viewerHistoryRows.get(ws) ?? DEFAULT_INITIAL_HISTORY_ROWS)
            : 0;
          const group = byHistory.get(rows);
          if (group) group.push(ws);
          else byHistory.set(rows, [ws]);
        }
        const groups = Array.from(byHistory.entries());
        const rotation: RecoveryPipeRotation | null = opts.final
          ? await this.deps.pipeManager.prepareRecoveryPipeRotation(paneId, clients)
          : null;
        if (this.deps.isClosing()) {
          if (rotation) this.deps.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
          return { retryNeeded: false };
        }

        const seqBefore = this.deps.pipeManager.pipeDataSeq(paneId);
        const captured: Array<{ rows: number; group: WSContext[]; pane: CapturedPane | null }> = [];
        let invalidatedBeforeRotation = false;
        let rotationExecuted = false;
        for (let idx = 0; idx < groups.length; idx += 1) {
          const [rows, group] = groups[idx]!;
          const isLast = idx === groups.length - 1;
          if (this.deps.isClosing()) {
            if (rotation && !rotationExecuted) this.deps.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
            return { retryNeeded: false };
          }
          const pane = await capturePaneRaw(
            this.deps.tmuxClient,
            paneId,
            rows,
            isLast && rotation ? { rotatePipeFifoPath: rotation.nextFifoPath } : undefined
          );
          if (isLast && rotation && pane !== null) rotationExecuted = true;
          if (this.deps.isClosing()) {
            if (rotation) {
              if (rotationExecuted) {
                const doneRot = await this.deps.pipeManager.completeRecoveryPipeRotation(paneId, rotation, clients);
                doneRot.finish();
              } else {
                this.deps.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
              }
            }
            return { retryNeeded: false };
          }
          if (opts.final && !isLast && (this.deps.pipeManager.isPaneBursting(paneId) || this.deps.pipeManager.pipeDataSeq(paneId) !== seqBefore)) {
            invalidatedBeforeRotation = true;
            break;
          }
          captured.push({ rows, group, pane });
        }

        let completedRotation: CompletedPipeRotation | null = null;
        if (rotation) {
          if (rotationExecuted) {
            const lastPendingEsc = captured.at(-1)?.pane?.tmuxPendingEscape;
            completedRotation = await this.deps.pipeManager.completeRecoveryPipeRotation(paneId, rotation, clients, lastPendingEsc);
          } else {
            this.deps.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
          }
        }

        const drainIncomplete = Boolean(completedRotation?.rotated && !completedRotation.drained);
        const capturedSyncOpen = captured.some(({ pane }) => pane?.tmuxModes?.syncOpen === true);
        // Validate boundary across every history group: when multiple groups
        // exist, only the last group rotated the FIFO so any intervening output
        // before or between groups invalidates earlier captures.
        const invalidated = opts.final && (
          invalidatedBeforeRotation
          || drainIncomplete
          || capturedSyncOpen
          || this.deps.pipeManager.isPaneBursting(paneId)
          || ((groups.length > 1 || !completedRotation?.rotated) && this.deps.pipeManager.pipeDataSeq(paneId) !== seqBefore)
        );
        if (invalidated) {
          if (this.deps.pipeManager.isPaneBursting(paneId)) {
            for (const ws of clients) this.recordPendingBurstRecovery(ws);
            this.deps.pipeManager.discardHeldBurstRecovery(paneId, clients);
            released = true;
            completedRotation?.finish();
            return { retryNeeded: false };
          }
          if (!drainIncomplete && !capturedSyncOpen && pass < MAX_RECAPTURES && !this.deps.pipeManager.isPaneSyncing(paneId)) {
            this.deps.pipeManager.resetHeldOutputForRecapture(paneId, clients);
            completedRotation?.finish();
            continue;
          }
          for (const ws of clients) this.recordPendingBurstRecovery(ws);
          this.deps.pipeManager.discardHeldBurstRecovery(paneId, clients);
          released = true;
          completedRotation?.finish();
          return { retryNeeded: true };
        }

        // Reconcile tmux's authoritative live modes & default colors queried
        // atomically alongside capture-pane, then snapshot postPaint state.
        const lastCapturedPane = captured.findLast(({ pane }) => pane !== null)?.pane ?? null;
        if (opts.final) {
          this.deps.pipeManager.reconcileTmuxModes(paneId, lastCapturedPane?.tmuxModes);
        }
        let paintedInfo: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean } | null = null;
        const recoveryOpts = this.deps.pipeManager.paneRecoverySnapshot(paneId, {
          includeModes: opts.final,
          onPainted: (info) => {
            paintedInfo = {
              altOn: info.altOn,
              rebuiltScrollback: (paintedInfo?.rebuiltScrollback ?? false) || info.rebuiltScrollback,
              resetSavedCursor: info.resetSavedCursor
            };
          }
        });

        let failed = false;
        for (const { rows, group, pane } of captured) {
          if (pane === null) {
            if (opts.final) {
              failed = true;
              for (const ws of group) this.recordPendingBurstRecovery(ws);
            }
            continue;
          }
          const paint = formatPaneRefresh(pane, rows, recoveryOpts);
          for (const ws of group) {
            const allowedPause = opts.allowPausedClients?.has(ws) === true;
            const deliverable = opts.canDeliverClient ? opts.canDeliverClient(ws) : true;
            if (
              deliverable &&
              this.deps.viewerHistoryRows.has(ws) &&
              ws.readyState === WS_OPEN &&
              !this.deps.pipeManager.isTerminalClientMuted(ws) &&
              (allowedPause || !this.deps.pipeManager.isTerminalClientPaused(paneId, ws))
            ) {
              ws.send(paint);
              if (opts.final) {
                this.deps.pipeManager.commitClientBurstRecoveryBoundary(paneId, ws);
                this.pendingClients.delete(ws);
              }
            } else if (opts.final) {
              this.recordPendingBurstRecovery(ws);
            }
          }
        }
        if (opts.final && paintedInfo !== null) {
          const allViewersRepaired = !failed
            && opts.skippedClientsCount === 0
            && !this.deps.pipeManager.hasMatchingClient(paneId, (c) => this.pendingClients.has(c));
          this.deps.pipeManager.markRecoveryCompleted(paneId, {
            ...(paintedInfo as { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }),
            allViewersRepaired,
            generations: recoveryOpts.generations
          });
        }
        if (opts.final) {
          // Keep caller-owned holds for `allowPausedClients` intact across
          // `completedRotation.finish()` so post-capture bytes queued on the
          // new FIFO accumulate in their heldOutput until the caller unpauses
          // and flushes them via `releaseTerminalClientOutput`.
          const clientsToRelease = opts.allowPausedClients
            ? clients.filter((c) => !opts.allowPausedClients!.has(c))
            : clients;
          if (clientsToRelease.length > 0) {
            this.deps.pipeManager.endBurstRecovery(paneId, clientsToRelease);
          }
          released = true;
        }
        completedRotation?.finish();
        return { retryNeeded: failed };
      }
      return { retryNeeded: opts.final };
    } finally {
      if (opts.final && !released) {
        const clientsToRelease = opts.allowPausedClients
          ? clients.filter((c) => !opts.allowPausedClients!.has(c))
          : clients;
        if (clientsToRelease.length > 0) {
          this.deps.pipeManager.endBurstRecovery(paneId, clientsToRelease);
        }
      }
    }
  }
}
