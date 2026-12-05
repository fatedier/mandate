import type { WSContext } from "hono/ws";
import * as os from "node:os";
import type {
  Pane, ViewerHandle,
  SpawnPaneInput, ReadScrollbackOptions
} from "../pane-runtime.js";
import { type TmuxClient, isTmuxPaneGoneStderr, tmuxCommand, tmuxPanePid } from "../../platform/tmux/tmux.js";
import { createKeyedExclusion } from "../../platform/process/keyed-exclusion.js";
import { logError } from "../../platform/logger.js";
import {
  commandDidNotAnswer,
  CommandDidNotAnswerError,
  commandFailureMessage,
  type CommandRunOptions
} from "../../platform/process/command-runner.js";
import type { ProjectsStore } from "../../modules/projects/projects-store.js";
import type { WorkersStore } from "../../modules/workers/workers-store.js";
import type { WorkerRow } from "../../modules/workers/workers-store.js";
import type { ProjectRow } from "../../modules/projects/projects-store.js";
import { reconcileWorker, reconcileProject } from "../../modules/projects/project-reconcile.js";
import { tmuxReconcileAdapter } from "../../modules/projects/tmux-reconcile-adapter.js";
import {
  DEFAULT_INITIAL_HISTORY_ROWS,
  INITIAL_FIT_SETTLE_FIRST_SAMPLE_MS,
  INITIAL_FIT_SETTLE_MAX_MS,
  INITIAL_FIT_SETTLE_SAMPLE_MS,
  INPUT_CHUNK_BYTES,
  MAX_INITIAL_HISTORY_ROWS,
  MIN_INITIAL_HISTORY_ROWS,
  TMUX_FIELD_SEP,
  WS_OPEN,
  ACTIVE_TERMINAL_CHECK_MS,
  GIVEN_BACK_PAINT_MS
} from "./tmux-runtime-constants.js";
import { FitSettle } from "./tmux-fit-settle.js";
import { TmuxFitManager } from "./tmux-fit-manager.js";
import {
  TmuxPipeManager,
  type CompletedPipeRotation,
  type RecoveryPipeRotation,
  type TerminalBurstOptions
} from "./tmux-pipe-manager.js";
import {
  capturePaneInitial,
  capturePaneRaw,
  capturePaneRefresh,
  capturePaneRows,
  formatPaneRefresh,
  type CapturedPane
} from "./tmux-terminal-capture.js";
import {
  clampNumber,
  messageToString,
  terminalSizeFromPayload,
  type TerminalGeometry
} from "./tmux-runtime-utils.js";
import { isRecord } from "../../../shared/guards.js";

interface TmuxRuntimeDeps {
  tmuxClient: TmuxClient;
  projectsStore: ProjectsStore;
  workersStore: WorkersStore;
  /** Optional notifier called when a tmux window's geometry changes
   *  (apply-fit / release-fit / resize). The app container wires this to
   *  `poller.poll({ forceWindowIds: [id] })` so snapshot freshness is
   *  immediate instead of waiting up to pollIntervalMs. */
  onWindowChanged?: (windowId: string) => void;
  fitRestoreGraceMs?: number;
  activeTerminalCheckMs?: number;
  /** Fit sampling cadence. The stability criteria and paint cap apply at any cadence. */
  fitSettleIntervals?: { firstSampleMs: number; sampleMs: number };
  /** Burst coalescing thresholds/timings (used by tests). */
  terminalBurst?: TerminalBurstOptions;
}

/** A message to the viewer itself, not pane output: a text frame that
 *  starts with NUL, which a capture of a pane never does (the browser reads
 *  it as a control, in order with what the socket sends around it). Sent
 *  past a mute: a muted viewer is still told. */
function sendTerminalControl(ws: WSContext, message: { type: "given-back"; cols?: number; rows?: number }): void {
  if (ws.readyState === WS_OPEN) ws.send(`\u0000${JSON.stringify(message)}`);
}

const PID_MISMATCH_SENTINEL = "__MANDATE_PID_MISMATCH__";
const SAFE_TMUX_PANE_ID = /^%\d+$/;

export function parseRawInputMessage(message: unknown): { data: string; passive: boolean } | null {
  try {
    const payload = JSON.parse(messageToString(message)) as unknown;
    if (isRecord(payload) && payload.type === "input" && typeof payload.data === "string") {
      return { data: payload.data, passive: payload.passive === true };
    }
  } catch {
    return null;
  }
  return null;
}

function splitDirectionForTarget(target: { width: number; height: number }): "right" | "down" {
  const visualWidth = Math.max(0, target.width) * 0.56;
  const visualHeight = Math.max(0, target.height);
  return visualWidth >= visualHeight ? "right" : "down";
}

export class TmuxRuntime {
  private readonly fitSettleTimers = new Map<WSContext, ReturnType<typeof setTimeout>>();
  /** Each fitted viewer's size, as it last asked: a viewer whose window
   *  another took takes it back at this size when it types. */
  private readonly fitSizes = new Map<WSContext, TerminalGeometry>();
  /** Fitted viewers on Auto: a terminal on their window used after them
   *  takes it back. */
  private readonly fitAuto = new Set<WSContext>();
  private activeTerminalCheck: ReturnType<typeof setInterval> | null = null;
  /** Viewers given back whose output waits for them to take the pane's size
   *  and let go (their fit:false); painted anyway when that does not come. */
  private readonly givenBack = new Map<WSContext, ReturnType<typeof setTimeout>>();
  /** Each viewer's newest settled-frame run: an older one whose paint is
   *  still waiting its turn gives way. */
  private readonly settleRuns = new Map<WSContext, number>();
  /** Cleanup called if a pending settled-frame run is replaced or cancelled
   *  before it delivers (used by initial fit attach to settle `ready`). */
  private readonly settleSuperseded = new Map<WSContext, () => void>();
  /** Each attached viewer's requested history depth, used by burst recovery to
   *  refresh wrapped scrollback cleanly after a suppressed flood. */
  private readonly viewerHistoryRows = new Map<WSContext, number>();
  /** Viewers whose initial scrollback history has not yet been painted (kept
   *  across superseded initial fit settles so a replacement fit or early
   *  refresh still delivers the requested initial scrollback). */
  private readonly pendingInitialHistory = new Set<WSContext>();
  /** Viewers that missed a burst recovery (paused/muted during recovery or
   *  whose capturePaneRefresh transiently failed) and still need full-history
   *  + authoritative mode replay on their next paint or retry. */
  private readonly pendingBurstRecovery = new Set<WSContext>();
  /** Bounded retry timers for panes whose final burst recovery capture failed. */
  private readonly burstRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Each pane's turn: what is typed into it (by any viewer or agent), each
   * viewer's frames, a viewer's hand-over to live bytes (its first paint,
   * then its pipe armed) and a repaint run one at a time, in the order they
   * came. tmux answers while the server goes on; in this one order a paste
   * and its Enter are never split by another sender, and nothing typed runs
   * between a paint being taken and the live bytes that follow it.
   */
  private readonly paneWork = createKeyedExclusion();
  /** Latest queued raw input frame still at the tail of `paneWork` for each
   *  pane: consecutive input frames from the same viewer merge into one turn
   *  without reordering across other viewers, `sendKeys`, or control frames. */
  private readonly tailInputs = new Map<string, { ws: WSContext; data: string; passive: boolean; started: boolean; promise: Promise<void> }>();
  /** Per-pane listeners notified when a pane's output pipe unexpectedly ends
   *  so viewers can immediately re-verify pane identity (`pane_pid`). */
  private readonly pipeEndedListeners = new Map<string, Set<() => void>>();
  /** Shutting down: a step still waiting its turn does nothing. */
  private closing = false;

  /** A step in the pane's turn whose failure is logged, not thrown. */
  private inPaneTurn(paneId: string, step: () => Promise<unknown> | unknown, what: string): Promise<void> {
    this.tailInputs.delete(paneId);
    return this.paneWork.run(paneId, () => (this.closing ? undefined : step()))
      .then(() => undefined, (err: unknown) => logError(`terminal ${paneId}`, err, what));
  }
  private readonly fitManager: TmuxFitManager;
  private readonly pipeManager: TmuxPipeManager;

  // Process-scoped prefix for pipe-pane fifos so a crashed instance can't
  // collide with the next one. init() sweeps stale fifos from previous runs.
  // These are scratch files with no reason to outlive the process, so tmpdir
  // rather than the data dir.
  private readonly pipeDir = os.tmpdir();
  private readonly pipePrefix = `mandate-pipe-${process.pid}`;

  constructor(private deps: TmuxRuntimeDeps) {
    this.fitManager = new TmuxFitManager({
      tmuxClient: deps.tmuxClient,
      onWindowChanged: deps.onWindowChanged,
      restoreDelayMs: deps.fitRestoreGraceMs,
      onFitTaken: (ws) => this.pipeManager.muteTerminalClient(ws),
      onFitReturned: (ws, paneId) => this.fitReturned(paneId, ws)
    });
    this.pipeManager = new TmuxPipeManager({
      tmuxClient: deps.tmuxClient,
      pipeDir: this.pipeDir,
      pipePrefix: this.pipePrefix,
      onBurstSettled: (paneId, opts) => this.handleBurstSettled(paneId, opts),
      onPipeEnded: (paneId) => this.handlePipeEnded(paneId),
      ...(deps.terminalBurst ? { burst: deps.terminalBurst } : {})
    });
  }

  /** Server boot: sweep stale pipes and fit leases. */
  async init(): Promise<void> {
    await this.pipeManager.sweepStalePipes();
    await this.fitManager.sweepStaleFitLeases();
    this.activeTerminalCheck = setInterval(() => { void this.giveBackToUsedTerminals(); }, this.deps.activeTerminalCheckMs ?? ACTIVE_TERMINAL_CHECK_MS);
    this.activeTerminalCheck.unref?.();
  }

  /** Windows held for viewers on Auto that a terminal on them was used on
   *  since go back to it. Each of those viewers is told so, with the pane's
   *  size, on its own socket (a control frame, ahead of anything after it),
   *  and painted once it has taken that size: muted until its let-go, sent
   *  after it resized, so nothing is drawn at the size it had; without one
   *  in GIVEN_BACK_PAINT_MS it is painted anyway. */
  private async giveBackToUsedTerminals(): Promise<void> {
    if (this.closing) return;
    let yielded: Array<{ ws: WSContext; paneId: string; size: TerminalGeometry | null }>;
    try {
      // Sent nothing from the first change on (muted: no live bytes, no
      // held ones, no paint; a paint of its fit still settling stops), so
      // what the pane redraws as the window is put back is not drawn at the
      // size they had; their let-go (or the fallback) makes it theirs again.
      yielded = await this.fitManager.yieldToActiveClients((holders) => {
        for (const ws of holders) {
          this.pipeManager.muteTerminalClient(ws);
          this.cancelSettledFrame(ws);
        }
      });
    } catch (err: unknown) {
      logError("terminal", err, "giving windows back failed");
      return;
    }
    for (const { ws, paneId, size } of yielded) {
      this.pipeManager.clearScrollMargins(paneId);
      sendTerminalControl(ws, { type: "given-back", ...(size ? { cols: size.cols, rows: size.rows } : {}) });
      this.fitSizes.delete(ws);
      this.fitAuto.delete(ws);
      const paintAnyway = setTimeout(() => {
        if (this.givenBack.get(ws) !== paintAnyway) return;
        this.givenBack.delete(ws);
        void this.inPaneTurn(paneId, () => this.paintAsItsOwn(paneId, ws), "repaint after giving the window back failed");
      }, GIVEN_BACK_PAINT_MS);
      paintAnyway.unref?.();
      this.givenBack.set(ws, paintAnyway);
    }
  }

  /** Its pane's bytes its own again, from a paint of the pane as it is. */
  private paintAsItsOwn(paneId: string, ws: WSContext): void {
    this.pipeManager.unmuteTerminalClient(ws);
    this.scheduleSettledFrame(paneId, ws, {
      requireFitLease: false,
      onSettled: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws),
      onCancel: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws)
    });
  }

  private recordPendingBurstRecovery(ws: WSContext): void {
    if (!this.viewerHistoryRows.has(ws)) return;
    this.pendingBurstRecovery.add(ws);
  }

  private clearBurstRetryTimer(paneId: string): void {
    const timer = this.burstRetryTimers.get(paneId);
    if (!timer) return;
    clearTimeout(timer);
    this.burstRetryTimers.delete(paneId);
  }

  private scheduleBurstRecoveryRetry(paneId: string, attempt: number, syncDefers = 0): void {
    const MAX_RETRIES = 3;
    const MAX_SYNC_DEFERS = 8;
    if (this.closing || attempt >= MAX_RETRIES) return;
    this.clearBurstRetryTimer(paneId);
    const baseMs = this.deps.terminalBurst?.retryWaitMs ?? 150;
    const delayMs = syncDefers > 0 ? baseMs : baseMs * (2 ** attempt);
    const timer = setTimeout(() => {
      this.burstRetryTimers.delete(paneId);
      void this.inPaneTurn(paneId, async () => {
        if (this.closing || this.pipeManager.isPaneBursting(paneId)) return;
        if (this.pipeManager.isPaneSyncing(paneId)) {
          if (syncDefers < MAX_SYNC_DEFERS) {
            this.scheduleBurstRecoveryRetry(paneId, attempt, syncDefers + 1);
          }
          return;
        }
        const pendingClients = this.pipeManager.holdLiveClientsForRecovery(paneId, (ws) => this.pendingBurstRecovery.has(ws));
        if (pendingClients.length === 0) return;
        const extraLiveClients = this.pipeManager.holdAdditionalLiveClientsForRecovery(paneId, new Set(pendingClients));
        const allClients = extraLiveClients.length > 0 ? [...pendingClients, ...extraLiveClients] : pendingClients;
        const { retryNeeded } = await this.captureAndSendBurstRecovery(paneId, allClients, {
          final: true,
          skippedClientsCount: 0,
          visibleOnlyClients: extraLiveClients.length > 0 ? new Set(extraLiveClients) : undefined
        });
        if (retryNeeded && !this.closing) {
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
        if (this.closing) return { retryNeeded: false };
        if (opts.final && this.pipeManager.isPaneBursting(paneId)) {
          for (const ws of clients) this.recordPendingBurstRecovery(ws);
          this.pipeManager.discardHeldBurstRecovery(paneId, clients);
          released = true;
          return { retryNeeded: false };
        }

        const byHistory = new Map<number, WSContext[]>();
        for (const ws of clients) {
          const rows = opts.final && !opts.visibleOnlyClients?.has(ws)
            ? (this.viewerHistoryRows.get(ws) ?? DEFAULT_INITIAL_HISTORY_ROWS)
            : 0;
          const group = byHistory.get(rows);
          if (group) group.push(ws);
          else byHistory.set(rows, [ws]);
        }
        const groups = Array.from(byHistory.entries());
        const rotation: RecoveryPipeRotation | null = opts.final
          ? await this.pipeManager.prepareRecoveryPipeRotation(paneId, clients)
          : null;
        if (this.closing) {
          if (rotation) this.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
          return { retryNeeded: false };
        }

        const seqBefore = this.pipeManager.pipeDataSeq(paneId);
        const captured: Array<{ rows: number; group: WSContext[]; pane: CapturedPane | null }> = [];
        let invalidatedBeforeRotation = false;
        let rotationExecuted = false;
        for (let idx = 0; idx < groups.length; idx += 1) {
          const [rows, group] = groups[idx]!;
          const isLast = idx === groups.length - 1;
          if (this.closing) {
            if (rotation && !rotationExecuted) this.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
            return { retryNeeded: false };
          }
          const pane = await capturePaneRaw(
            this.deps.tmuxClient,
            paneId,
            rows,
            isLast && rotation ? { rotatePipeFifoPath: rotation.nextFifoPath } : undefined
          );
          if (isLast && rotation && pane !== null) rotationExecuted = true;
          if (this.closing) {
            if (rotation) {
              if (rotationExecuted) {
                const doneRot = await this.pipeManager.completeRecoveryPipeRotation(paneId, rotation, clients);
                doneRot.finish();
              } else {
                this.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
              }
            }
            return { retryNeeded: false };
          }
          if (opts.final && !isLast && (this.pipeManager.isPaneBursting(paneId) || this.pipeManager.pipeDataSeq(paneId) !== seqBefore)) {
            invalidatedBeforeRotation = true;
            break;
          }
          captured.push({ rows, group, pane });
        }

        let completedRotation: CompletedPipeRotation | null = null;
        if (rotation) {
          if (rotationExecuted) {
            const lastPendingEsc = captured.at(-1)?.pane?.tmuxPendingEscape;
            completedRotation = await this.pipeManager.completeRecoveryPipeRotation(paneId, rotation, clients, lastPendingEsc);
          } else {
            this.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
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
          || this.pipeManager.isPaneBursting(paneId)
          || ((groups.length > 1 || !completedRotation?.rotated) && this.pipeManager.pipeDataSeq(paneId) !== seqBefore)
        );
        if (invalidated) {
          if (this.pipeManager.isPaneBursting(paneId)) {
            for (const ws of clients) this.recordPendingBurstRecovery(ws);
            this.pipeManager.discardHeldBurstRecovery(paneId, clients);
            released = true;
            completedRotation?.finish();
            return { retryNeeded: false };
          }
          if (!drainIncomplete && !capturedSyncOpen && pass < MAX_RECAPTURES && !this.pipeManager.isPaneSyncing(paneId)) {
            this.pipeManager.resetHeldOutputForRecapture(paneId, clients);
            completedRotation?.finish();
            continue;
          }
          for (const ws of clients) this.recordPendingBurstRecovery(ws);
          this.pipeManager.discardHeldBurstRecovery(paneId, clients);
          released = true;
          completedRotation?.finish();
          return { retryNeeded: true };
        }

        // Reconcile tmux's authoritative live modes & default colors queried
        // atomically alongside capture-pane, then snapshot postPaint state.
        const lastCapturedPane = captured.findLast(({ pane }) => pane !== null)?.pane ?? null;
        if (opts.final) {
          this.pipeManager.reconcileTmuxModes(paneId, lastCapturedPane?.tmuxModes);
        }
        let paintedInfo: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean } | null = null;
        const recoveryOpts = this.pipeManager.paneRecoverySnapshot(paneId, {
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
              this.viewerHistoryRows.has(ws) &&
              ws.readyState === WS_OPEN &&
              !this.pipeManager.isTerminalClientMuted(ws) &&
              (allowedPause || !this.pipeManager.isTerminalClientPaused(paneId, ws))
            ) {
              ws.send(paint);
              if (opts.final) {
                this.pipeManager.commitClientBurstRecoveryBoundary(paneId, ws);
                this.pendingBurstRecovery.delete(ws);
              }
            } else if (opts.final) {
              this.recordPendingBurstRecovery(ws);
            }
          }
        }
        if (opts.final && paintedInfo !== null) {
          const allViewersRepaired = !failed
            && opts.skippedClientsCount === 0
            && !this.pipeManager.hasMatchingClient(paneId, (c) => this.pendingBurstRecovery.has(c));
          this.pipeManager.markRecoveryCompleted(paneId, {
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
            this.pipeManager.endBurstRecovery(paneId, clientsToRelease);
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
          this.pipeManager.endBurstRecovery(paneId, clientsToRelease);
        }
      }
    }
  }

  /** Captures and delivers a pending burst-recovery snapshot for a single
   *  held viewer (`handOver`, `scheduleSettledFrame`, `refresh`), rotating
   *  the FIFO atomically when available and scheduling a retry on failure. */
  private async capturePendingClientRecovery(
    paneId: string,
    ws: WSContext,
    historyRows: number,
    canDeliver: () => boolean
  ): Promise<boolean> {
    const extraLiveClients = this.pipeManager.holdAdditionalLiveClientsForRecovery(paneId, new Set([ws]));
    if (extraLiveClients.length > 0) {
      const { retryNeeded } = await this.captureAndSendBurstRecovery(paneId, [ws, ...extraLiveClients], {
        final: true,
        skippedClientsCount: 0,
        visibleOnlyClients: new Set(extraLiveClients),
        allowPausedClients: new Set([ws]),
        canDeliverClient: (client) => (client === ws ? canDeliver() : true)
      });
      if (retryNeeded && !this.closing) {
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      return false;
    }
    const MAX_RECAPTURES = 3;
    for (let pass = 0; pass <= MAX_RECAPTURES; pass += 1) {
      if (!canDeliver()) return false;
      if (this.pipeManager.isPaneBursting(paneId)) {
        this.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        return true;
      }
      const rotation = await this.pipeManager.prepareRecoveryPipeRotation(paneId, [ws]);
      if (!canDeliver()) {
        if (rotation) this.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
        return false;
      }
      const seqBefore = this.pipeManager.pipeDataSeq(paneId);
      const pane = await capturePaneRaw(
        this.deps.tmuxClient,
        paneId,
        historyRows,
        rotation ? { rotatePipeFifoPath: rotation.nextFifoPath } : undefined
      );
      let completedRotation: CompletedPipeRotation | null = null;
      if (rotation) {
        if (pane !== null) {
          completedRotation = await this.pipeManager.completeRecoveryPipeRotation(paneId, rotation, [ws], pane.tmuxPendingEscape);
        } else {
          this.pipeManager.abortRecoveryPipeRotation(paneId, rotation);
        }
      }
      if (!canDeliver()) {
        completedRotation?.finish();
        return false;
      }
      if (pane === null) {
        this.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      if (this.pipeManager.isPaneBursting(paneId)) {
        this.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        completedRotation?.finish();
        return true;
      }
      const drainIncomplete = Boolean(completedRotation?.rotated && !completedRotation.drained);
      const capturedSyncOpen = pane.tmuxModes?.syncOpen === true;
      if (drainIncomplete || capturedSyncOpen) {
        this.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        completedRotation?.finish();
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      if (!completedRotation?.rotated && this.pipeManager.pipeDataSeq(paneId) !== seqBefore) {
        completedRotation?.finish();
        if (pass < MAX_RECAPTURES && !this.pipeManager.isPaneSyncing(paneId)) {
          this.pipeManager.resetHeldOutputForRecapture(paneId, [ws]);
          continue;
        }
        this.pipeManager.discardHeldBurstRecovery(paneId, [ws]);
        this.scheduleBurstRecoveryRetry(paneId, 0);
        return true;
      }
      this.pipeManager.reconcileTmuxModes(paneId, pane.tmuxModes);
      let paintedInfo: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean } | null = null;
      const recoveryOpts = this.pipeManager.paneRecoverySnapshot(paneId, {
        onPainted: (info) => { paintedInfo = info; }
      });
      const paint = formatPaneRefresh(pane, historyRows, recoveryOpts);
      if (ws.readyState === WS_OPEN && !this.pipeManager.isTerminalClientMuted(ws)) {
        ws.send(paint);
        this.pipeManager.commitClientBurstRecoveryBoundary(paneId, ws);
        this.pendingBurstRecovery.delete(ws);
        if (paintedInfo !== null) {
          this.pipeManager.markRecoveryCompleted(paneId, {
            ...(paintedInfo as { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }),
            allViewersRepaired: !this.pipeManager.hasMatchingClient(paneId, (c) => this.pendingBurstRecovery.has(c)),
            generations: recoveryOpts.generations
          });
        }
      }
      completedRotation?.finish();
      return false;
    }
    return false;
  }

  /** Replaces a suppressed high-volume output burst with a clean tmux capture
   *  for every live (unpaused, unmuted) viewer on `paneId`. Periodic progress
   *  frames during a sustained flood capture only the visible screen (`0`
   *  history rows); the final frame once the burst settles refreshes each
   *  viewer's requested scrollback depth and replays the pane's current
   *  authoritative input/protocol mode state. */
  private handleBurstSettled(paneId: string, opts: { final: boolean }): void {
    void this.inPaneTurn(paneId, async () => {
      if (this.closing) return;
      const recovery = this.pipeManager.beginBurstRecovery(paneId, opts);
      if (!recovery.active) return;
      if (opts.final) {
        this.clearBurstRetryTimer(paneId);
        for (const ws of recovery.skippedClients) {
          this.recordPendingBurstRecovery(ws);
        }
      }
      if (recovery.clients.length === 0) return;
      const { retryNeeded } = await this.captureAndSendBurstRecovery(paneId, recovery.clients, {
        final: opts.final,
        skippedClientsCount: recovery.skippedClients.length
      });
      if (retryNeeded && !this.closing) {
        this.scheduleBurstRecoveryRetry(paneId, 0);
      }
    }, "burst recovery paint failed");
  }

  private forgetGivenBack(ws: WSContext): void {
    const timer = this.givenBack.get(ws);
    if (timer) clearTimeout(timer);
    this.givenBack.delete(ws);
  }

  /** Server shutdown. */
  async dispose(): Promise<void> {
    // Runs on shutdown: SIGTERM/SIGINT/SIGHUP call container.dispose(),
    // which calls this.
    // The container gives this 500 ms: nothing new starts, and the fit leases
    // and the pipes are put back and taken down side by side.
    this.closing = true;
    if (this.activeTerminalCheck) clearInterval(this.activeTerminalCheck);
    for (const timer of this.givenBack.values()) clearTimeout(timer);
    this.givenBack.clear();
    for (const timer of this.fitSettleTimers.values()) clearTimeout(timer);
    this.fitSettleTimers.clear();
    for (const onSuperseded of this.settleSuperseded.values()) onSuperseded();
    this.settleSuperseded.clear();
    this.pendingInitialHistory.clear();
    this.pipeEndedListeners.clear();
    for (const timer of this.burstRetryTimers.values()) clearTimeout(timer);
    this.burstRetryTimers.clear();
    this.pendingBurstRecovery.clear();
    this.tailInputs.clear();
    await Promise.all([this.fitManager.restoreAll(), this.pipeManager.disposeAll()]);
  }

  async spawnPane(input: SpawnPaneInput): Promise<Pane> {
    const worker = this.deps.workersStore.getById(input.workerId);
    if (!worker) throw new Error(`worker ${input.workerId} not found`);
    const project = this.deps.projectsStore.getById(worker.projectId);
    if (!project) throw new Error(`project ${worker.projectId} not found`);
    // Read when the split's turn comes: an archived worker's window, rebuilt
    // below, would be left open with no worker to close it.
    if (worker.archivedAt || project.archivedAt) throw new Error(`worker ${input.workerId} is archived`);
    const cwd = input.cwd ?? worker.worktreePath ?? project.workingDir;

    // Splitting needs a window to split. When the worker's window has gone,
    // rebuild it first — the same reconcile the Create pane button runs before
    // it reaches here.
    //
    // Without this the two are not the same operation: the button recovers a
    // vanished window and the agent's `spawn_pane` only ever answers "can't
    // find window", so the one action that would unblock the worker is
    // reachable from the UI and from nowhere else. An agent that cannot see
    // the second path has nothing left but to wait for someone to take it.
    await this.ensureWorkerWindow(worker, project);

    const windowTarget = `${project.tmuxSessionName}:${worker.tmuxWindowName}`;
    const target = await this.resolveSpawnTarget(windowTarget, input.targetPaneId);
    const direction = input.direction ?? splitDirectionForTarget(target);
    const args = [
      "split-window",
      direction === "right" ? "-h" : "-v",
      "-d",
      "-t",
      target.paneId ?? windowTarget,
      "-c",
      cwd,
      "-P",
      "-F",
      "#{pane_id}"
    ];
    if (input.command && input.command.length > 0) args.push(input.command.join(" "));
    const r = await this.tmux(args, { timeout: 3000 });
    if (r.status !== 0) {
      throw new Error(commandFailureMessage(r, `tmux split-window failed (status ${r.status})`));
    }
    const paneId = r.stdout.trim();
    return {
      id: paneId, workerId: input.workerId,
      command: input.command ?? [], cwd,
      pid: null,
      spawnedAt: new Date().toISOString()
    };
  }

  private async resolveSpawnTarget(
    windowTarget: string,
    requestedPaneId?: string
  ): Promise<{ paneId?: string; width: number; height: number }> {
    const panes = await this.listPaneGeometries(windowTarget);
    if (requestedPaneId) {
      const pane = panes.find((candidate) => candidate.paneId === requestedPaneId);
      if (!pane) throw new Error(`target pane ${requestedPaneId} is not in ${windowTarget}`);
      return pane;
    }
    return panes
      .sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] ?? { width: 0, height: 0 };
  }

  private async listPaneGeometries(windowTarget: string): Promise<Array<{ paneId: string; width: number; height: number }>> {
    const fmt = ["#{pane_id}", "#{pane_width}", "#{pane_height}"].join(TMUX_FIELD_SEP);
    const r = await this.tmux(["list-panes", "-t", windowTarget, "-F", fmt], { timeout: 1500 });
    if (commandDidNotAnswer(r)) throw new CommandDidNotAnswerError("tmux list-panes");
    if (r.status !== 0) return [];
    return r.stdout.split("\n").flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed) return [];
      const [paneId, width, height] = trimmed.split(TMUX_FIELD_SEP);
      if (!paneId) return [];
      return [{ paneId, width: Number(width) || 0, height: Number(height) || 0 }];
    });
  }

  async killPane(paneId: string): Promise<void> {
    await this.tmux(["kill-pane", "-t", paneId], { timeout: 1500 });
  }

  async listPanes(workerId: string): Promise<Pane[]> {
    const worker = this.deps.workersStore.getById(workerId);
    if (!worker) return [];
    const project = this.deps.projectsStore.getById(worker.projectId);
    if (!project) return [];
    const target = `${project.tmuxSessionName}:${worker.tmuxWindowName}`;
    const fmt = [
      "#{pane_id}",
      "#{pane_current_command}",
      "#{pane_current_path}",
      "#{pane_pid}",
      "#{pane_start_time}"
    ].join(TMUX_FIELD_SEP);
    const r = await this.tmux(["list-panes", "-t", target, "-F", fmt], { timeout: 1500 });
    if (commandDidNotAnswer(r)) throw new CommandDidNotAnswerError("tmux list-panes");
    if (r.status !== 0) return [];
    const panes: Pane[] = [];
    for (const line of r.stdout.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      const [paneId, command, cwd, pidStr, startTime] = t.split(TMUX_FIELD_SEP);
      if (!paneId) continue;
      panes.push({
        id: paneId,
        workerId,
        command: command ? [command] : [],
        cwd: cwd ?? "",
        pid: pidStr ? Number(pidStr) : null,
        spawnedAt: startTime ?? new Date().toISOString()
      });
    }
    return panes;
  }

  async sendKeys(paneId: string, args: string[]): Promise<void> {
    for (const arg of args) {
      if (arg === "--") break;
      if (arg === "-t" || arg.startsWith("-t") || arg === "--target-pane" || arg.startsWith("--target-pane=")) {
        throw new Error("tmux send-keys target is managed by Mandate; do not include -t/--target-pane in args");
      }
    }
    this.tailInputs.delete(paneId);
    await this.paneWork.run(paneId, async () => {
      const r = await this.tmux(["send-keys", "-t", paneId, ...args], { timeout: 1500 });
      if (r.status !== 0) {
        throw new Error(commandFailureMessage(r, `tmux send-keys failed (status ${r.status})`));
      }
    });
  }

  async readScrollback(paneId: string, opts?: ReadScrollbackOptions): Promise<string> {
    const lines = opts?.tailLines ?? 200;
    const r = await this.tmux(["capture-pane", "-t", paneId, "-p", "-S", `-${lines}`], { timeout: 1500 });
    if (r.status !== 0) return "";
    return r.stdout;
  }

  /** The handle comes back at once, before tmux is asked anything: from the
   *  first frame on, what the viewer sends takes its place in the pane's turn
   *  as it comes, behind the attach's own steps. */
  attachViewer(
    paneId: string,
    ws: WSContext,
    geometry: { cols: number; rows: number },
    options: {
      fit?: boolean;
      auto?: boolean;
      resume?: boolean;
      historyRows?: number;
      expectPid?: number | null;
      onPidMismatch?: () => void;
      onPipeEnded?: () => void;
    } = {}
  ): ViewerHandle {
    const initialHistoryRows = clampNumber(
      options.historyRows,
      MIN_INITIAL_HISTORY_ROWS,
      MAX_INITIAL_HISTORY_ROWS,
      DEFAULT_INITIAL_HISTORY_ROWS
    );
    const expectPid = options.expectPid ?? null;
    const inputChecksPid = expectPid !== null
      && SAFE_TMUX_PANE_ID.test(paneId)
      && Number.isSafeInteger(expectPid)
      && expectPid > 0;
    let pidMismatched = false;
    const notifyPidMismatch = () => {
      if (pidMismatched) return;
      pidMismatched = true;
      options.onPidMismatch?.();
    };
    this.viewerHistoryRows.set(ws, initialHistoryRows);
    if (initialHistoryRows > 0) this.pendingInitialHistory.add(ws);
    if (options.onPipeEnded) {
      let listeners = this.pipeEndedListeners.get(paneId);
      if (!listeners) {
        listeners = new Set();
        this.pipeEndedListeners.set(paneId, listeners);
      }
      listeners.add(options.onPipeEnded);
    }

    // Gone, the viewer stops every sample and step still on its way.
    let detached = false;

    // Settles once the viewer is handed over: its first paint sent and its
    // pipe live (or the pipe failed), or once it went.
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => {});

    const inTurn = (step: () => Promise<unknown> | unknown, what: string): Promise<void> =>
      this.inPaneTurn(paneId, () => (detached ? undefined : step()), what);

    const attachOutputPipe = () => this.pipeManager.attachTerminalClient(paneId, ws);
    const handedOver = (live: Promise<void>) => live.then(resolveReady, rejectReady);
    // As every paint: the viewer is on the pane's pipe, its bytes kept, and
    // the pipe live (a new one is armed first, perhaps after other panes'
    // pipe work) before its first paint is taken; the bytes are sent after
    // the paint, so what the pane writes meanwhile, on its own as well as
    // from input, reaches neither nowhere nor ahead of the paint. A pipe
    // that failed still lets the paint go; `ready` then says it failed.
    const joinPipeHeld = () => {
      const live = attachOutputPipe();
      this.pipeManager.holdTerminalClientOutput(paneId, ws);
      return live;
    };

    // 2. The hand-over to live bytes, one step in the pane's turn: the pipe
    // live, then the first paint. What is typed before it shows in the paint;
    // what is typed after waits for the hand-over, so it never echoes into
    // the gap between the two. Without a fit it runs at once, seeding
    // scrollback; with one it waits for the resize to settle, as an
    // immediate capture after a resize can briefly show stale rows before the
    // TUI redraw catches up.
    // In the pane's turn: the first paint at the pane's own size.
    const paintAtPaneSize = async () => {
      const live = joinPipeHeld();
      try {
        await live.catch(() => {});
        if (detached) return;
        const initialCapture = await capturePaneInitial(
          this.deps.tmuxClient,
          paneId,
          initialHistoryRows,
          (altOn) => this.pipeManager.syncPaneScreen(paneId, altOn)
        );
        if (detached) return;
        if (initialCapture !== null && ws.readyState === WS_OPEN) {
          ws.send(initialCapture);
          this.pendingInitialHistory.delete(ws);
        }
      } finally {
        this.pipeManager.releaseTerminalClientOutput(paneId, ws);
      }
      await handedOver(live);
    };
    if (!options.fit) void inTurn(paintAtPaneSize, "first paint failed");

    if (options.fit) {
      // 1. With Web fit already on in the browser, the fit lease comes first,
      // in the pane's turn: taken after the first capture, the snapshot would
      // be at the old tmux rows and the prompt land halfway up the screen
      // after the later fit resize.
      //
      // Full-screen TUIs process SIGWINCH asynchronously after tmux resize.
      // Sample tmux's visible grid until it settles (FitSettle), then hand over:
      // one authoritative first frame and only then live pipe bytes. When the
      // pane was already full-window at the requested geometry (no resize),
      // skip the settle wait and hand over immediately.
      let pipeLive: Promise<void> | null = null;
      let readySettled = false;
      const settleReady = (live: Promise<void>) => {
        if (readySettled) return Promise.resolve();
        readySettled = true;
        return handedOver(live);
      };
      const stillHere = () => !detached && !this.closing && ws.readyState === WS_OPEN;
      const fitted = () => this.fitManager.hasClientLease(ws, paneId);
      // Handed over with its first paint; without one when another pane's
      // viewer took the window first: it is sent nothing then until it fits
      // again, which paints it (TmuxPipeManager.muteTerminalClient).
      const handOver = async (paint: boolean, stillCurrent: () => boolean) => {
        if (!stillHere() || !stillCurrent()) return;
        const live = joinPipeHeld();
        pipeLive = live;
        try {
          await live.catch(() => {});
          if (!stillHere() || !stillCurrent()) return;
          if (paint && fitted()) {
            if (this.pendingBurstRecovery.has(ws)) {
              const failed = await this.capturePendingClientRecovery(paneId, ws, initialHistoryRows, () => stillHere() && stillCurrent() && fitted());
              if (!failed) this.pendingInitialHistory.delete(ws);
            } else {
              const initialBytes = await capturePaneRefresh(this.deps.tmuxClient, paneId, initialHistoryRows);
              if (!stillHere() || !stillCurrent()) return;
              // Taken meanwhile: its screen stays as it is.
              if (initialBytes !== null && !this.pipeManager.isTerminalClientMuted(ws)) {
                ws.send(initialBytes);
                this.pendingInitialHistory.delete(ws);
              }
            }
          }
        } finally {
          this.pipeManager.releaseTerminalClientOutput(paneId, ws);
        }
        await settleReady(live);
      };
      this.fitSizes.set(ws, geometry);
      if (options.auto) this.fitAuto.add(ws);
      void inTurn(async () => {
        // `resume`: asked by a socket come back on Auto, not by the terminal
        // used; decided here, ahead of the first paint.
        const fit = await this.fitManager.applyFit(paneId, ws, geometry, {
          auto: options.auto === true,
          resume: options.resume === true,
          beforeResize: async (willChange) => {
            if (detached) return;
            const live = attachOutputPipe();
            pipeLive = live;
            this.pipeManager.pauseTerminalClientOutput(paneId, ws);
            if (willChange) this.pipeManager.clearScrollMargins(paneId);
            await live.catch(() => {});
          }
        });
        if (detached) return;
        if (!fit) {
          this.pipeManager.detachTerminalClient(paneId, ws);
          ws.close(1011, "tmux fit failed");
          return;
        }
        if (fit.type === "given-back") {
          // Not fitted: told so first, then painted at the pane's size.
          this.fitSizes.delete(ws);
          this.fitAuto.delete(ws);
          sendTerminalControl(ws, { type: "given-back", ...(fit.size ? { cols: fit.size.cols, rows: fit.size.rows } : {}) });
          await paintAtPaneSize();
          return;
        }
        const immediate = Boolean(fit.unchanged)
          && !this.pipeManager.isPaneBursting(paneId)
          && !this.pipeManager.isPaneSyncing(paneId);
        this.scheduleSettledFrame(paneId, ws, {
          requireFitLease: true,
          immediate,
          deliver: handOver,
          onCancel: () => {
            this.pipeManager.resumeTerminalClientOutput(paneId, ws);
            void settleReady(pipeLive ?? attachOutputPipe());
          },
          onSuperseded: () => { void settleReady(pipeLive ?? attachOutputPipe()); }
        });
      }, "fit failed");
    }

    // 3. The pipe broadcasts every tmux byte to every connected viewer for
    //    this pane. The handle does NOT wait for pipe.ready — that adds a
    //    100-300ms gate on every attach where the handle isn't returned until
    //    tmux pipe-pane starts its command, which is user-perceptible as
    //    "terminal feels laggy on open" for active panes. Tests that need live
    //    output before typing await `ready`.

    // NOTE: do NOT call applyFit here unless options.fit was explicitly set
    // above. A fit-lease must only be applied when the client explicitly
    // sends {type:"fit", enabled:true} from the "Fit browser" button.
    // Calling applyFit on every attach resizes + zooms the tmux window to
    // the browser's reported geometry on every viewer connect — invisible
    // in tests but causes weird widths in real use.
    // The geometry parameter is otherwise captured by the message handler in
    // case the client sends a "fit" later, but that's currently driven by the
    // payload itself.

    // Define the message handler. Hono's WSContext exposes no
    // addEventListener / on API — message dispatch is the dispatcher's
    // job (modules/panes/terminal-route.ts). It calls handleMessage on the
    // returned ViewerHandle for each browser→server frame.
    // Each frame takes its place in the pane's turn as it comes, so a
    // viewer's frames keep their order and what anyone types keeps the order
    // it was sent in.
    // A frame received is the viewer's word even if it goes before its turn
    // comes: what it typed still reaches the pane, the rest no longer applies.
    const onMessage = (data: unknown): Promise<void> => {
      const input = parseRawInputMessage(data);
      if (input !== null) {
        if (!input.data) return Promise.resolve();
        const existing = this.tailInputs.get(paneId);
        if (existing && existing.ws === ws && !existing.started) {
          existing.data += input.data;
          existing.passive = existing.passive && input.passive;
          return existing.promise;
        }
        const entry = { ws, data: input.data, passive: input.passive, started: false, promise: Promise.resolve() };
        const promise = this.inPaneTurn(paneId, async () => {
          entry.started = true;
          if (this.tailInputs.get(paneId) === entry) this.tailInputs.delete(paneId);
          if (pidMismatched) return;
          await this.handleInputMessage(
            paneId,
            ws,
            entry.data,
            () => detached,
            inputChecksPid ? expectPid : null,
            inputChecksPid ? notifyPidMismatch : undefined,
            entry.passive
          );
        }, "terminal message failed");
        entry.promise = promise;
        if (!entry.started && !this.closing) this.tailInputs.set(paneId, entry);
        return promise;
      }
      return this.inPaneTurn(paneId, () => this.handleClientMessage(paneId, ws, data, () => detached), "terminal message failed");
    };

    return {
      ready,
      ...(inputChecksPid ? { inputChecksPid: true } : {}),
      detach: () => {
        detached = true;
        resolveReady();
        this.cancelSettledFrame(ws);
        this.settleRuns.delete(ws);
        this.viewerHistoryRows.delete(ws);
        this.pendingInitialHistory.delete(ws);
        this.pendingBurstRecovery.delete(ws);
        if (options.onPipeEnded) {
          const listeners = this.pipeEndedListeners.get(paneId);
          if (listeners) {
            listeners.delete(options.onPipeEnded);
            if (listeners.size === 0) this.pipeEndedListeners.delete(paneId);
          }
        }
        this.fitSizes.delete(ws);
        this.fitAuto.delete(ws);
        this.forgetGivenBack(ws);
        void this.fitManager.releaseClient(ws).catch((err: unknown) => logError(`terminal ${paneId}`, err, "fit release failed"));
        this.pipeManager.detachTerminalClient(paneId, ws);
      },
      resize: (newGeo) => {
        // Only honor explicit resize requests from the viewer (the "fit"
        // path). Without an active lease this is a noop on tmux.
        void this.fitManager.applyFit(paneId, ws, newGeo).catch((err: unknown) => logError(`terminal ${paneId}`, err, "fit failed"));
      },
      handleMessage: (data) => onMessage(data)
    };
  }

  // -------------------------------------------------------------------------
  // Private helpers
  // -------------------------------------------------------------------------

  /**
   * Make sure the worker's session and window exist, rebuilding what is
   * missing. A no-op in the ordinary case — `hasSession`/`hasWindow` are two
   * cheap tmux queries — and only ever additive: nothing here removes or
   * replaces a live window.
   *
   * A worker Mandate does not own (`ownership !== "app"`) is left alone;
   * reconcile reports it broken rather than recreating someone else's window,
   * and the split below then fails with tmux's own message.
   */
  private async ensureWorkerWindow(worker: WorkerRow, project: ProjectRow): Promise<void> {
    const adapter = tmuxReconcileAdapter(this.deps.tmuxClient);
    await reconcileProject(project, this.deps.workersStore.listActiveByProject(project.id), adapter);
    await reconcileWorker(worker, project, adapter);
  }

  private tmux(args: string[], options?: CommandRunOptions) {
    return tmuxCommand(this.deps.tmuxClient, args, options);
  }

  private handlePipeEnded(paneId: string): void {
    if (this.closing) return;
    const listeners = this.pipeEndedListeners.get(paneId);
    if (!listeners) return;
    for (const listener of [...listeners]) listener();
  }

  /** Its window given back (TmuxFitManager): its own bytes again, from a
   *  paint of the pane at its size on. */
  private fitReturned(paneId: string, ws: WSContext): void {
    this.pipeManager.unmuteTerminalClient(ws);
    this.pipeManager.pauseTerminalClientOutput(paneId, ws);
    this.scheduleSettledFrame(paneId, ws, {
      onSettled: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws),
      onCancel: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws)
    });
  }

  private clearFitSettleTimer(ws: WSContext): void {
    const timer = this.fitSettleTimers.get(ws);
    if (!timer) return;
    clearTimeout(timer);
    this.fitSettleTimers.delete(ws);
  }

  /** Cancels any pending settled-frame timer or queued paint for `ws` and runs
   *  its `onSuperseded` callback if it has not yet delivered. */
  private cancelSettledFrame(ws: WSContext): void {
    this.clearFitSettleTimer(ws);
    this.settleRuns.set(ws, (this.settleRuns.get(ws) ?? 0) + 1);
    const onSuperseded = this.settleSuperseded.get(ws);
    if (onSuperseded) {
      this.settleSuperseded.delete(ws);
      onSuperseded();
    }
  }

  /** Captures and sends a mode-preserving refresh to `ws` while its live
   *  output is held, preserving requested initial history if no first paint
   *  has landed yet and aligning the pre-hold VT/UTF-8 boundary. */
  private async paintVisibleRefresh(
    paneId: string,
    ws: WSContext,
    preHoldBoundary: ReturnType<TmuxPipeManager["captureClientVtBoundary"]>,
    canDeliver: () => boolean = () => !this.closing && ws.readyState === WS_OPEN
  ): Promise<void> {
    const historyRows = this.pendingInitialHistory.has(ws)
      ? (this.viewerHistoryRows.get(ws) ?? DEFAULT_INITIAL_HISTORY_ROWS)
      : 0;
    const pane = await capturePaneRaw(this.deps.tmuxClient, paneId, historyRows);
    if (
      pane !== null
      && canDeliver()
      && !this.pipeManager.isTerminalClientMuted(ws)
      && !this.pendingBurstRecovery.has(ws)
      && !this.pipeManager.isPaneBursting(paneId)
    ) {
      this.pipeManager.reconcileTmuxModes(paneId, pane.tmuxModes);
      const recoveryOpts = this.pipeManager.paneRecoverySnapshot(paneId);
      ws.send(formatPaneRefresh(pane, historyRows, {
        ...recoveryOpts,
        resetNormalSavedCursor: false,
        resetAltSavedCursor: false
      }));
      this.pendingInitialHistory.delete(ws);
      this.pipeManager.applyClientRefreshBoundary(paneId, ws, preHoldBoundary);
    }
  }

  private scheduleSettledFrame(
    paneId: string,
    ws: WSContext,
    options: {
      requireFitLease?: boolean;
      immediate?: boolean;
      deliver?: (paint: boolean, stillCurrent: () => boolean) => Promise<void>;
      onSettled?: () => void;
      onCancel?: () => void;
      onSuperseded?: () => void;
    } = {}
  ): void {
    this.cancelSettledFrame(ws);
    const run = (this.settleRuns.get(ws) ?? 0) + 1;
    this.settleRuns.set(ws, run);
    if (options.onSuperseded) this.settleSuperseded.set(ws, options.onSuperseded);

    const settle = new FitSettle();
    const startedAt = Date.now();
    const requireFitLease = options.requireFitLease ?? true;

    const gone = () => ws.readyState !== WS_OPEN || (requireFitLease && !this.fitManager.hasClientLease(ws, paneId));
    // A newer run (another fit change) owns the viewer's timer and its
    // resume: an older one stops where it stands, touching neither.
    const current = () => !this.closing && this.settleRuns.get(ws) === run;
    const clearSupersededIfCurrent = () => {
      if (this.settleRuns.get(ws) === run) this.settleSuperseded.delete(ws);
    };
    const deliver = (paint: boolean) => {
      // The paint, in the pane's turn: what is typed waits for it, and what
      // the pane writes while it is taken is kept and sent after it.
      void this.inPaneTurn(paneId, async () => {
        if (!current()) return;
        if (options.deliver) {
          try {
            await options.deliver(paint, current);
          } finally {
            clearSupersededIfCurrent();
          }
          return;
        }
        clearSupersededIfCurrent();
        if (!paint || gone()) {
          this.pipeManager.releaseTerminalClientOutput(paneId, ws);
          options.onCancel?.();
          return;
        }
        this.pipeManager.holdTerminalClientOutput(paneId, ws);
        const preHoldBoundary = this.pipeManager.captureClientVtBoundary(paneId, ws);
        try {
          if (this.pendingBurstRecovery.has(ws)) {
            const historyRows = this.viewerHistoryRows.get(ws) ?? DEFAULT_INITIAL_HISTORY_ROWS;
            const failed = await this.capturePendingClientRecovery(paneId, ws, historyRows, () => current() && !gone());
            if (!failed) this.pendingInitialHistory.delete(ws);
          } else {
            await this.paintVisibleRefresh(paneId, ws, preHoldBoundary, () => current() && !gone());
          }
        } finally {
          this.pipeManager.releaseTerminalClientOutput(paneId, ws);
        }
        if (current()) options.onSettled?.();
      }, "settled frame failed");
    };
    const handleGone = () => {
      if (options.deliver && !this.closing && ws.readyState === WS_OPEN) {
        deliver(false);
        return;
      }
      clearSupersededIfCurrent();
      options.onCancel?.();
    };
    if (options.immediate) {
      deliver(true);
      return;
    }

    const sampleSettledFrame = async () => {
      if (!current()) return;
      this.fitSettleTimers.delete(ws);
      if (gone()) {
        handleGone();
        return;
      }

      const elapsedBefore = Date.now() - startedAt;
      if (
        elapsedBefore < INITIAL_FIT_SETTLE_MAX_MS
        && (this.pipeManager.isPaneSyncing(paneId) || this.pipeManager.isPaneBursting(paneId))
      ) {
        settle.sample(null, elapsedBefore);
        const timer = setTimeout(sample, this.deps.fitSettleIntervals?.sampleMs ?? INITIAL_FIT_SETTLE_SAMPLE_MS);
        this.fitSettleTimers.set(ws, timer);
        timer.unref?.();
        return;
      }

      const rows = await capturePaneRows(this.deps.tmuxClient, paneId);
      // Asked again: the viewer may have gone, or a newer run started, while tmux answered.
      if (!current()) return;
      if (gone()) {
        handleGone();
        return;
      }
      const elapsed = Date.now() - startedAt;
      const timedOut = elapsed >= INITIAL_FIT_SETTLE_MAX_MS;
      const sampleRows = !timedOut
        && (this.pipeManager.isPaneSyncing(paneId) || this.pipeManager.isPaneBursting(paneId))
        ? null
        : rows;
      if (settle.sample(sampleRows, elapsed)) {
        deliver(true);
        return;
      }
      if (rows === null && timedOut) {
        if (options.deliver && !this.closing && ws.readyState === WS_OPEN) {
          deliver(true);
          return;
        }
        clearSupersededIfCurrent();
        options.onCancel?.();
        return;
      }

      const timer = setTimeout(sample, this.deps.fitSettleIntervals?.sampleMs ?? INITIAL_FIT_SETTLE_SAMPLE_MS);
      this.fitSettleTimers.set(ws, timer);
      timer.unref?.();
    };
    const sample = () => { sampleSettledFrame().catch((err: unknown) => logError(`terminal ${paneId}`, err, "settled frame failed")); };

    const timer = setTimeout(sample, this.deps.fitSettleIntervals?.firstSampleMs ?? INITIAL_FIT_SETTLE_FIRST_SAMPLE_MS);
    this.fitSettleTimers.set(ws, timer);
    timer.unref?.();
  }

  private async handleClientMessage(
    paneId: string,
    ws: WSContext,
    message: unknown,
    gone: () => boolean
  ) {
    let payload: unknown;
    try {
      payload = JSON.parse(messageToString(message));
    } catch {
      return null;
    }

    if (!isRecord(payload)) return null;
    if (gone() && payload.type !== "input") return null;

    if (payload.type === "input" && typeof payload.data === "string") {
      await this.handleInputMessage(paneId, ws, payload.data, gone, null, undefined, payload.passive === true);
      return { type: "input" };
    }
    if (payload.type === "fit") {
      if (payload.enabled === false) {
        this.fitSizes.delete(ws);
        this.fitAuto.delete(ws);
        // Given back, it has taken the pane's size: its paint comes now.
        this.forgetGivenBack(ws);
        this.pipeManager.pauseTerminalClientOutput(paneId, ws);
        // `grace`: a terminal hidden behind another tab lets go; the one
        // shown may take the same window at once, which then is not put
        // back in between.
        await this.fitManager.releaseClient(ws, true, payload.grace === true ? undefined : 0);
        this.pipeManager.clearScrollMargins(paneId);
        // No longer fitted, its pane's bytes are its own again.
        this.pipeManager.unmuteTerminalClient(ws);
        this.scheduleSettledFrame(paneId, ws, {
          requireFitLease: false,
          onSettled: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws),
          onCancel: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws)
        });
        return { type: "fit", enabled: false };
      }
      if (payload.enabled === true) {
        const size = terminalSizeFromPayload(payload);
        const auto = payload.auto === true;
        const ifHeld = payload.ifHeld === true;
        const revalidate = payload.revalidate === true;
        const dormant = payload.dormant === true;
        if (!ifHeld) this.fitSizes.set(ws, size);
        if (auto) this.fitAuto.add(ws);
        else this.fitAuto.delete(ws);
        return this.takeFit(paneId, ws, size, auto, ifHeld, revalidate, dormant);
      }
    }
    if (payload.type === "resize") {
      const size = terminalSizeFromPayload(payload);
      if (this.fitSizes.has(ws)) this.fitSizes.set(ws, size);
      const resized = await this.fitManager.resizeForClient(ws, paneId, size);
      if (resized) this.pipeManager.clearScrollMargins(paneId);
      return { type: "resize", size };
    }
    if (payload.type === "refresh") {
      this.cancelSettledFrame(ws);
      this.pipeManager.unmuteTerminalClient(ws);
      this.pipeManager.resumeTerminalClientOutput(paneId, ws);
      this.pipeManager.rearmTerminalPipe(paneId);
      // What the pane writes while the paint is taken is sent after it, not
      // ahead of it, where the paint would clear it.
      this.pipeManager.holdTerminalClientOutput(paneId, ws);
      const preHoldBoundary = this.pipeManager.captureClientVtBoundary(paneId, ws);
      try {
        if (this.pendingBurstRecovery.has(ws)) {
          const historyRows = this.viewerHistoryRows.get(ws) ?? DEFAULT_INITIAL_HISTORY_ROWS;
          const failed = await this.capturePendingClientRecovery(paneId, ws, historyRows, () => !this.closing && ws.readyState === WS_OPEN);
          if (!failed) this.pendingInitialHistory.delete(ws);
        } else {
          await this.paintVisibleRefresh(paneId, ws, preHoldBoundary);
        }
      } finally {
        this.pipeManager.releaseTerminalClientOutput(paneId, ws);
      }
      return { type: "refresh" };
    }
    return null;
  }

  /** The window fitted to this viewer at `size`, painted for it when that
   *  changed anything; in the pane's turn. */
  private async takeFit(
    paneId: string,
    ws: WSContext,
    size: TerminalGeometry,
    auto: boolean,
    ifHeld = false,
    revalidate = false,
    dormant = false
  ) {
    let paused = false;
    const fit = await this.fitManager.applyFit(paneId, ws, size, {
      auto,
      ifHeld,
      revalidate,
      ...(dormant ? { dormant: true } : {}),
      // Asked again by the viewer holding it, at its size (a terminal kept
      // behind another tab, shown again): nothing changes, nothing to paint.
      keep: true,
      beforeChange: () => {
        paused = true;
        this.pipeManager.pauseTerminalClientOutput(paneId, ws);
      }
    });
    // Given back only to a resume, which a frame never asks.
    if (!fit || fit.type !== "fit") {
      if (paused) this.pipeManager.resumeTerminalClientOutput(paneId, ws);
      return fit;
    }
    if (fit.kept) return fit;
    if (!fit.unchanged) this.pipeManager.clearScrollMargins(paneId);
    // Its own again: the pause holds its bytes back until the paint.
    this.pipeManager.unmuteTerminalClient(ws);
    const immediate = Boolean(fit.unchanged)
      && !this.pipeManager.isPaneBursting(paneId)
      && !this.pipeManager.isPaneSyncing(paneId);
    this.scheduleSettledFrame(paneId, ws, {
      immediate,
      onSettled: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws),
      onCancel: () => this.pipeManager.resumeTerminalClientOutput(paneId, ws)
    });
    return fit;
  }

  private async handleInputMessage(
    paneId: string,
    ws: WSContext,
    data: string,
    gone: () => boolean,
    expectPid: number | null = null,
    onPidMismatch?: () => void,
    passive = false
  ): Promise<void> {
    // Typed into a fitted viewer whose window another pane's viewer took:
    // the user is typing here, so the window comes back first and what is
    // typed shows, rather than going into the pane unseen.
    // Not for one on Auto or for passive xterm replies from a hidden tab: the
    // terminal answers its pane's queries through input with no one at it.
    const size = !gone() && !passive && this.pipeManager.isTerminalClientMuted(ws) && !this.fitAuto.has(ws) ? this.fitSizes.get(ws) : undefined;
    if (size) {
      if (expectPid !== null) {
        const livePid = await tmuxPanePid(paneId, this.deps.tmuxClient);
        if (livePid !== expectPid) {
          onPidMismatch?.();
          return;
        }
      }
      await this.takeFit(paneId, ws, size, false);
    }
    // Not counted as using it on Auto: the terminal answers its pane's
    // queries (cursor position, its kind) through input with no one at it.
    // The browser says when it was used (its fit asked again).
    await this.sendInputBytes(paneId, data, expectPid, onPidMismatch);
  }

  /** Runs in the pane's turn (a viewer's frame), so never takes it. */
  private async sendInputBytes(
    paneId: string,
    input: string,
    expectPid: number | null = null,
    onPidMismatch?: () => void
  ): Promise<void> {
    const bytes = Buffer.from(input, "utf8");
    const atomicPidCheck = expectPid !== null
      && SAFE_TMUX_PANE_ID.test(paneId)
      && Number.isSafeInteger(expectPid)
      && expectPid > 0;
    for (let offset = 0; offset < bytes.length; offset += INPUT_CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + INPUT_CHUNK_BYTES);
      const hex = Array.from(chunk, (byte) => byte.toString(16).padStart(2, "0"));
      if (hex.length === 0) continue;
      if (atomicPidCheck) {
        // Evaluate pane identity and deliver bytes inside one tmux command so
        // typing never pays a separate `display-message` round-trip and cannot
        // race against pane respawn or tmux server restart.
        const r = await this.tmux(
          [
            "if-shell",
            "-F",
            "-t",
            paneId,
            `#{&&:#{==:#{pane_id},${paneId}},#{==:#{pane_pid},${expectPid}}}`,
            `send-keys -H -t ${paneId} ${hex.join(" ")}`,
            `display-message -p ${PID_MISMATCH_SENTINEL}`
          ],
          { timeout: 1000 }
        );
        if (r.status === 0 && r.stdout.trim() === PID_MISMATCH_SENTINEL) {
          onPidMismatch?.();
          return;
        }
        if (r.status !== 0) {
          if (isTmuxPaneGoneStderr(r.stderr)) {
            onPidMismatch?.();
            return;
          }
          throw new Error(commandFailureMessage(r, `tmux send-keys literal input failed (status ${r.status})`));
        }
      } else {
        const r = await this.tmux(["send-keys", "-H", "-t", paneId, ...hex], { timeout: 1000 });
        if (r.status !== 0) {
          throw new Error(commandFailureMessage(r, `tmux send-keys literal input failed (status ${r.status})`));
        }
      }
    }
  }
}
