import type { WSContext } from "hono/ws";
import * as fs from "node:fs";
import * as path from "node:path";
import { logError } from "../../platform/logger.js";
import { Mutex } from "async-mutex";
import { type TmuxClient, tmuxCommand } from "../../platform/tmux/tmux.js";
import { commandFailureMessage, nodeCommandRunner, type CommandRunner } from "../../platform/process/command-runner.js";
import { WS_CONNECTING, WS_OPEN } from "./tmux-runtime-constants.js";
import { shellSingleQuote } from "../../platform/process/shell-snapshot.js";

import {
  type CapturePaneRecoveryOptions,
  type TmuxAuthoritativeModes
} from "./tmux-terminal-capture.js";
import {
  BURST_RECOVERY_PRE_PAINT,
  PaneVtState,
  stripOrphanedSequencePrefix,
  type OrphanedVtState,
  type VtScanResult
} from "./tmux-vt-state.js";

export { BURST_RECOVERY_PRE_PAINT };

export interface RecoveryPipeRotation {
  prevFifoPath: string;
  prevSource: fs.ReadStream;
  nextFifoPath: string;
}

export interface CompletedPipeRotation {
  rotated: boolean;
  /** True only when the closing pre-capture FIFO reached confirmed EOF (all
   *  buffered pre-capture bytes drained into VT/mode state). False on timeout. */
  drained: boolean;
  /** True when the closing FIFO drained a full OS pipe slice (`>= 4096` bytes),
   *  indicating tmux's pipe output buffer may have been backpressured when
   *  `pipe-pane` replaced the old writer. */
  backpressured: boolean;
  /** Attaches normal listeners to the rotated pipe and replays any post-capture
   *  chunks buffered while the snapshot was being formatted/sent. */
  finish: () => void;
}

interface PanePipe {
  paneId: string;
  fifoPath: string;
  /** Read end of the fifo the current `cat` writes to. One reader per arm: a
   *  fifo read end sees EOF once its writer exits and cannot be reused after
   *  that, so re-arming opens a fresh one. */
  source: fs.ReadStream | null;
  clients: Set<WSContext>;
  pausedClients: Set<WSContext>;
  /** Viewers whose bytes are kept, not sent, while their paint is taken:
   *  sent after it, in order. */
  heldOutput: Map<WSContext, Uint8Array<ArrayBuffer>[]>;
  /** Chunks of an open DECSET 2026 synchronized update (\x1b[?2026h …
   *  \x1b[?2026l), held until its closing sequence so a multi-read TUI
   *  rebuild is sent to viewers as one frame. */
  syncOpen: boolean;
  syncChunks: Buffer[];
  syncBytes: number;
  syncTail: Buffer;
  syncTimer: ReturnType<typeof setTimeout> | null;
  /** Output-burst coalescing state: when a pane floods faster than
   *  `burstThresholdBytes` within `burstWindowMs` (or exceeds it inside a
   *  single DECSET 2026 sync block), raw chunks are dropped while tmux absorbs
   *  them locally in C, and live viewers receive a clean capturePaneRefresh
   *  once the burst subsides (or periodically during sustained floods). */
  burstActive: boolean;
  burstWindowStart: number;
  burstWindowBytes: number;
  burstCoolBytes: number;
  burstStartedAt: number;
  burstQuietTimer: ReturnType<typeof setTimeout> | null;
  burstMaxTimer: ReturnType<typeof setTimeout> | null;
  /** Pure VT100/ANSI stream parser and authoritative terminal mode/state tracker. */
  vt: PaneVtState;
  /** Monotonic counter incremented on every non-empty FIFO chunk so recovery
   *  captures can detect intervening live output and avoid duplicating bytes
   *  that appear in both the snapshot and `heldOutput`. */
  dataSeq: number;
  lastDataAt: number;
  fifoGen: number;
  rotatingFifo: boolean;
  rotatingPrevEnded: boolean;
  rotatingDrainedBytes: number;
  rotatingRecoveringClients: Set<WSContext> | null;
  onRotatingPrevEnded: (() => void) | null;
  /** Per-client trailing incomplete VT sequence cut off at a recovery-paint
   *  boundary (burst settle, retry, or pending settled paint), prepended to
   *  that client's next live/held chunk so xterm completes the sequence cleanly
   *  without disturbing other viewers. */
  pendingClientPrefix: Map<WSContext, Buffer>;
  /** Per-client orphaned sequence state when a recovery paint occurred inside
   *  an oversized (>VT_PREFIX_CAP) VT sequence. */
  dropClientOrphaned: Map<WSContext, OrphanedVtState>;
  closing: boolean;
  arming: boolean;
  rearmTimer: ReturnType<typeof setTimeout> | null;
  /** Settles once bytes flow: the first arm, or after the read end ended, the
   *  next one (or the pipe's take-down). A viewer is painted only then. */
  ready: Promise<void>;
  /** Settles `ready` while it waits for a re-arm. */
  settleRearm: (() => void) | null;
}

const PIPE_REARM_DELAY_MS = 100;
function toOwnedUint8Array(buf: Buffer, owned: boolean): Uint8Array<ArrayBuffer> {
  if (owned && buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength && buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, 0, buf.byteLength);
  }
  const view = new Uint8Array(buf.byteLength);
  view.set(buf);
  return view;
}

const SYNC_BEGIN = Buffer.from("\x1b[?2026h");
const SYNC_END = Buffer.from("\x1b[?2026l");
const SYNC_TAIL_BYTES = SYNC_BEGIN.length - 1;
const SYNC_HOLD_MAX_MS = 1000;
const SYNC_HOLD_MAX_BYTES = 8 * 1024 * 1024;
const BURST_WINDOW_MS = 250;
const BURST_THRESHOLD_BYTES = 512 * 1024;
const BURST_QUIET_MS = 120;
const BURST_MAX_WAIT_MS = 1500;
const EMPTY_BUFFER = Buffer.alloc(0);

export interface TerminalBurstOptions {
  windowMs?: number;
  thresholdBytes?: number;
  quietMs?: number;
  maxWaitMs?: number;
  retryWaitMs?: number;
}

export interface BurstRecoveryBatch {
  active: boolean;
  clients: WSContext[];
  skippedClients: WSContext[];
}

const PIPE_SUFFIX = ".fifo";

/**
 * Each pane's output, piped by tmux (`pipe-pane`) through a fifo to every
 * viewer of it. Setting a pipe up, re-arming it and taking it down are each a
 * few commands and files changed together, so they run alone, one after
 * another in the order asked: tmux answers while the server goes on. What a
 * step decided on before its turn (a pipe with no viewer left, one needing a
 * re-arm) is asked again when its turn comes.
 */
export class TmuxPipeManager {
  private readonly activePipes = new Map<string, PanePipe>();
  /** Viewers sent nothing until unmuted (muteTerminalClient). */
  private readonly mutedClients = new Set<WSContext>();
  private readonly ops = new Mutex();
  /** Shut down: no pipe is set up, re-armed or taken down in turn any more. */
  private closed = false;

  constructor(
    private readonly options: {
      tmuxClient: TmuxClient;
      pipeDir: string;
      pipePrefix: string;
      /** What runs mkfifo; tests give their own. */
      fifoRunner?: CommandRunner;
      /** Called when a suppressed output burst quiets down (`final: true`) or
       *  hits its periodic refresh interval (`final: false`) so the runtime
       *  can paint live viewers with a clean tmux capture instead of raw flood bytes. */
      onBurstSettled?: (paneId: string, opts: { final: boolean }) => void;
      /** Called when an active pane's output pipe unexpectedly ends (FIFO EOF
       *  outside internal rotation/teardown, or a failed re-arm) so viewers can
       *  invalidate cached pane-pid checks and detect closed/restarted panes. */
      onPipeEnded?: (paneId: string) => void;
      /** Overrides for burst coalescing thresholds/timings (used by tests). */
      burst?: TerminalBurstOptions;
    }
  ) {}

  private burstWindowMs(): number {
    return this.options.burst?.windowMs ?? BURST_WINDOW_MS;
  }

  private burstThresholdBytes(): number {
    return this.options.burst?.thresholdBytes ?? BURST_THRESHOLD_BYTES;
  }

  private burstQuietMs(): number {
    return this.options.burst?.quietMs ?? BURST_QUIET_MS;
  }

  private burstMaxWaitMs(): number {
    return this.options.burst?.maxWaitMs ?? BURST_MAX_WAIT_MS;
  }

  /** Maximum bytes allowed during one `burstQuietMs` cooling interval before
   *  the pane is considered still flooding (lets low-rate spinner updates exit
   *  burst suppression promptly once the actual flood finishes). */
  private burstQuietBytesLimit(): number {
    return Math.max(1, Math.floor(this.burstThresholdBytes() / 8));
  }

  private fifoRunner(): CommandRunner {
    return this.options.fifoRunner ?? nodeCommandRunner;
  }

  /** A fifo made after its pipe was taken down (or shutdown came) while
   *  mkfifo ran: its maker removes it, as nothing else will. */
  private takenDownMeanwhile(pipe: PanePipe): boolean {
    if (!pipe.closing && !this.closed) return false;
    try { fs.unlinkSync(pipe.fifoPath); } catch { /* not made */ }
    return true;
  }

  /** Clears fifos left by Mandate processes that are gone, and stops their
   *  panes' pipes. Another live Mandate on the same machine
   *  shares the temp dir and the tmux server: its fifos are
   *  in use, and removing one silenced its terminals. */
  sweepStalePipes(): Promise<void> {
    return this.ops.runExclusive(() => this.sweepStalePipesNow());
  }

  private async sweepStalePipesNow(): Promise<void> {
    let entries: string[] = [];
    try { entries = fs.readdirSync(this.options.pipeDir); } catch { return; }
    const paneIdsToStop = new Set<string>();
    for (const entry of entries) {
      if (!entry.startsWith("mandate-pipe-")) continue;
      if (!entry.endsWith(PIPE_SUFFIX)) continue;
      if (entry.startsWith(`${this.options.pipePrefix}-`)) continue;
      const stripped = entry.slice("mandate-pipe-".length, -PIPE_SUFFIX.length);
      const parts = stripped.split("-");
      if (processAlive(Number(parts[0]))) continue;
      if (parts.length >= 3) {
        const paneIdSafe = parts.slice(1, -1).join("-");
        const paneId = paneIdSafe.replace(/^_/, "%");
        paneIdsToStop.add(paneId);
      }
      try { fs.unlinkSync(path.join(this.options.pipeDir, entry)); } catch { /* ignore */ }
    }
    for (const paneId of paneIdsToStop) {
      await tmuxCommand(this.options.tmuxClient, ["pipe-pane", "-t", paneId], { timeout: 1000 });
    }
  }

  /** Shutdown has little time (the container gives it 500 ms): what is local
   *  goes first and at once — streams closed, fifos removed — whatever tmux
   *  does, then tmux is told to stop every pipe, side by side. Work still
   *  waiting its turn is dropped. */
  async disposeAll(): Promise<void> {
    this.closed = true;
    const pipes = [...this.activePipes.values()].filter((pipe) => !pipe.closing);
    for (const pipe of pipes) this.takeDownLocally(pipe);
    this.activePipes.clear();
    await Promise.all(pipes.map((pipe) => this.stopTmuxPipe(pipe.paneId, 500)));
  }

  attachTerminalClient(paneId: string, ws: WSContext): Promise<void> {
    const existing = this.activePipes.get(paneId);
    const pipe = this.ensurePanePipe(paneId);
    if (pipe.syncChunks.length > 0 && !pipe.clients.has(ws)) this.flushSyncBufferedBytes(pipe);
    pipe.clients.add(ws);
    if (existing === pipe && pipe.source === null) this.schedulePipeRearm(pipe, PIPE_REARM_DELAY_MS);
    return pipe.ready;
  }

  /** Work on the pipes, in turn; a failure is logged, never thrown, and none
   *  runs once shut down. */
  private inTurn(label: string, work: () => Promise<void>): void {
    void this.ops.runExclusive(() => (this.closed ? undefined : work()))
      .catch((err: unknown) => logError(`terminal pipe ${label}`, err, "pipe work failed"));
  }

  rearmTerminalPipe(paneId: string): boolean {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing || pipe.source !== null) return false;
    this.schedulePipeRearm(pipe, 0);
    return true;
  }

  private ensurePanePipe(paneId: string): PanePipe {
    const existing = this.activePipes.get(paneId);
    if (existing && !existing.closing) {
      return existing;
    }

    const fifoPath = this.pipeFifoPath(paneId);
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const pipe: PanePipe = {
      paneId,
      fifoPath,
      source: null,
      clients: new Set(),
      pausedClients: new Set(),
      heldOutput: new Map(),
      syncOpen: false,
      syncChunks: [],
      syncBytes: 0,
      syncTail: EMPTY_BUFFER,
      syncTimer: null,
      burstActive: false,
      burstWindowStart: 0,
      burstWindowBytes: 0,
      burstCoolBytes: 0,
      burstStartedAt: 0,
      burstQuietTimer: null,
      burstMaxTimer: null,
      vt: new PaneVtState(),
      dataSeq: 0,
      lastDataAt: 0,
      fifoGen: 0,
      rotatingFifo: false,
      rotatingPrevEnded: false,
      rotatingDrainedBytes: 0,
      rotatingRecoveringClients: null,
      onRotatingPrevEnded: null,
      pendingClientPrefix: new Map(),
      dropClientOrphaned: new Map(),
      closing: false,
      arming: false,
      rearmTimer: null,
      ready,
      settleRearm: null
    };

    if (this.closed) {
      // Shut down: a viewer that comes now gets no pipe.
      pipe.closing = true;
      resolveReady();
      return pipe;
    }
    this.activePipes.set(paneId, pipe);
    void this.ops.runExclusive(async () => {
      // Taken down (or shut down) before its turn came: nothing to set up.
      if (pipe.closing || this.closed) return resolveReady();
      const made = await this.fifoRunner().run("mkfifo", [fifoPath], { timeout: 1000 });
      if (this.takenDownMeanwhile(pipe)) return resolveReady();
      if (made.status !== 0) {
        const err = new Error(commandFailureMessage(made, `mkfifo failed (status ${made.status})`));
        logError(`terminal pipe ${paneId}`, err, "could not create pipe fifo");
        this.closePipeClients(pipe, 1011, "pipe fifo failed");
        await this.disposePanePipe(pipe);
        return rejectReady(err);
      }
      const result = await this.armTmuxPipe(pipe);
      if (result.status !== 0 && !pipe.closing) {
        this.closePipeClients(pipe, 1011, "tmux pipe-pane failed");
        await this.disposePanePipe(pipe);
        return rejectReady(new Error("tmux pipe-pane failed"));
      }
      // Taken down while tmux armed it (a shutdown): tmux is told to stop it
      // again, or its `cat` waits on a fifo nobody will open.
      if (result.status === 0 && pipe.closing) await this.stopTmuxPipe(paneId, 500);
      resolveReady();
    }).catch((err: unknown) => {
      logError(`terminal pipe ${paneId}`, err, "pipe setup failed");
      rejectReady(err instanceof Error ? err : new Error(String(err)));
    });

    return pipe;
  }

  detachTerminalClient(paneId: string, ws: WSContext): void {
    this.mutedClients.delete(ws);
    const pipe = this.activePipes.get(paneId);
    if (!pipe) return;
    pipe.clients.delete(ws);
    pipe.pausedClients.delete(ws);
    pipe.heldOutput.delete(ws);
    pipe.pendingClientPrefix.delete(ws);
    pipe.dropClientOrphaned.delete(ws);
    if (pipe.clients.size === 0) {
      // Taken down in turn, and only if still nobody's: a viewer may have
      // come to this pane meanwhile.
      this.inTurn(paneId, async () => {
        if (this.activePipes.get(paneId) === pipe && pipe.clients.size === 0) await this.disposePanePipe(pipe);
      });
    }
  }

  /** Sends the viewer nothing, held or live, until unmuted, whatever pauses
   *  and holds come and go meanwhile: a fitted viewer whose window another
   *  pane's viewer took, as its pane's bytes no longer fit its screen. Its
   *  screen stays as it was until it fits again, which paints it. */
  muteTerminalClient(ws: WSContext): void {
    if (!this.mutedClients.has(ws)) {
      for (const pipe of this.activePipes.values()) {
        if (pipe.clients.has(ws) && pipe.syncChunks.length > 0) this.flushSyncBufferedBytes(pipe);
      }
    }
    this.mutedClients.add(ws);
  }

  unmuteTerminalClient(ws: WSContext): void {
    if (this.mutedClients.has(ws)) {
      for (const pipe of this.activePipes.values()) {
        if (pipe.clients.has(ws) && pipe.syncChunks.length > 0) this.flushSyncBufferedBytes(pipe);
      }
    }
    this.mutedClients.delete(ws);
  }

  isTerminalClientMuted(ws: WSContext): boolean {
    return this.mutedClients.has(ws);
  }

  isTerminalClientPaused(paneId: string, ws: WSContext): boolean {
    const pipe = this.activePipes.get(paneId);
    return Boolean(pipe?.pausedClients.has(ws));
  }

  /** Whether the pane is currently mid-frame inside an unclosed DECSET 2026
   *  synchronized output block (\x1b[?2026h … \x1b[?2026l). */
  isPaneSyncing(paneId: string): boolean {
    const pipe = this.activePipes.get(paneId);
    return Boolean(pipe && !pipe.closing && pipe.syncOpen);
  }

  /** Whether the pane is currently suppressing a high-volume output burst so
   *  viewers can catch up with a single clean tmux capture instead of megabytes
   *  of raw PTY redraws. */
  isPaneBursting(paneId: string): boolean {
    const pipe = this.activePipes.get(paneId);
    return Boolean(pipe && !pipe.closing && pipe.burstActive);
  }

  /** Monotonic chunk counter for `paneId`; used by recovery captures to detect
   *  whether live output arrived while tmux was executing the capture. */
  pipeDataSeq(paneId: string): number {
    return this.activePipes.get(paneId)?.dataSeq ?? 0;
  }

  hasMatchingClient(paneId: string, predicate: (ws: WSContext) => boolean): boolean {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return false;
    for (const client of pipe.clients) {
      if (client.readyState === WS_OPEN && predicate(client)) return true;
    }
    return false;
  }

  /** Begins snapshot recovery for a pane whose burst settled (`final: true`)
   *  or reached its periodic progress cap (`final: false`).
   *  - For `final: true`: aborts if a new chunk re-armed the quiet timer or a
   *    DECSET 2026 sync block is still open; otherwise exits burst mode, resets
   *    rolling counters, and holds output for every currently-live (unpaused,
   *    unmuted) viewer so any bytes arriving during the tmux capture are
   *    delivered right after the snapshot.
   *  - For `final: false`: keeps burst mode active (continuing to drop flood
   *    bytes) and returns the currently-live viewers to paint with a visible-only
   *    progress snapshot without holding raw flood bytes. */
  /** Seeds the pipe's tracked active buffer from tmux's authoritative
   *  `alternate_on` flag when no alt-screen transition has been seen yet,
   *  transferring any provisional normal-buffer margins and saved-cursor state
   *  if the pane was already on the alternate screen. */
  syncPaneScreen(paneId: string, altOn: boolean): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    pipe.vt.syncPaneScreen(altOn);
  }

  /** Invalidates cached fallback scroll margins after a terminal resize
   *  (tmux's own `scroll_region_upper`/`lower` remains primary on real tmux). */
  clearScrollMargins(paneId: string): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    pipe.vt.clearScrollMargins();
  }

  /** Records completion of a recovery paint batch; only clears buffer-dirty and
   *  saved-cursor reset flags for the painted buffer if every affected viewer
   *  received the snapshot AND no newer burst bumped the generation meanwhile. */
  markRecoveryCompleted(
    paneId: string,
    info: {
      altOn: boolean;
      rebuiltScrollback: boolean;
      resetSavedCursor: boolean;
      allViewersRepaired: boolean;
      generations?: {
        normalDirtyGen: number;
        altDirtyGen: number;
        normalResetGen: number;
        altResetGen: number;
        charsetGen: number;
        clearOverwrittenCharsetBank: boolean;
      };
    }
  ): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    pipe.vt.markRecoveryCompleted({
      ...info,
      hasUndeliveredClients: this.hasUndeliveredClients(pipe)
    });
  }

  /** Reconciles tmux's authoritative live mode and default-color flags queried
   *  atomically alongside `capture-pane` into the pipe's mode tracker so even
   *  if tmux dropped backpressured pipe output on rotation, core modes & fg/bg
   *  stay authoritative. */
  reconcileTmuxModes(paneId: string, modes?: TmuxAuthoritativeModes): void {
    if (!modes) return;
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    pipe.vt.reconcileTmuxModes(modes);
  }

  /** Returns currently live (open, unmuted, unpaused) clients on `paneId` that
   *  are not in `exclude` and holds their output for synchronized recovery. */
  holdAdditionalLiveClientsForRecovery(paneId: string, exclude: ReadonlySet<WSContext>): WSContext[] {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return [];
    const added: WSContext[] = [];
    for (const client of pipe.clients) {
      if (exclude.has(client)) continue;
      if (client.readyState !== WS_OPEN) continue;
      if (this.mutedClients.has(client) || pipe.pausedClients.has(client) || pipe.heldOutput.has(client)) continue;
      pipe.heldOutput.set(client, []);
      added.push(client);
    }
    return added;
  }

  /** Snapshots the pane's current authoritative input, drawing, margin,
   *  charset, SGR, and protocol state for `capturePaneRefresh` burst recovery. */
  paneRecoverySnapshot(
    paneId: string,
    opts: {
      includeModes?: boolean;
      onPainted?: (info: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }) => void;
    } = {}
  ): CapturePaneRecoveryOptions {
    const pipe = this.activePipes.get(paneId);
    const includeModes = opts.includeModes ?? true;
    const onPainted = (info: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }) => {
      this.syncPaneScreen(paneId, info.altOn);
      if (info.rebuiltScrollback && pipe && !pipe.closing) {
        pipe.vt.markScrollbackRebuilt();
      }
      opts.onPainted?.(info);
    };
    if (!pipe || pipe.closing || !includeModes) {
      return { prePaint: BURST_RECOVERY_PRE_PAINT, onPainted };
    }
    return pipe.vt.buildRecoverySnapshot(onPainted);
  }

  /** Commits the pipe's current incomplete VT or UTF-8 boundary for `ws`
   *  immediately when a recovery text snapshot is actually sent (resetting the
   *  client's TextDecoder and emitting CAN), so failed/aborted captures never
   *  stage duplicate prefixes for already-delivered live bytes. */
  commitClientBurstRecoveryBoundary(paneId: string, ws: WSContext): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    this.snapshotClientVtBoundary(pipe, ws);
  }

  /** Captures the read-only VT/UTF-8 boundary at hold-start time so a normal
   *  `refresh` only restores bytes delivered to `ws` before `heldOutput` began
   *  recording (never duplicating bytes that will be replayed from `heldOutput`). */
  captureClientVtBoundary(paneId: string, ws: WSContext): {
    alreadyTracked?: boolean;
    prefix: Buffer | null;
    orphaned: OrphanedVtState | null;
  } {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return { prefix: null, orphaned: null };
    if (pipe.pendingClientPrefix.has(ws) || pipe.dropClientOrphaned.has(ws)) {
      return { alreadyTracked: true, prefix: null, orphaned: null };
    }
    return pipe.vt.captureBoundary();
  }

  /** Applies a boundary captured by `captureClientVtBoundary` right after a
   *  non-burst refresh text snapshot is sent to `ws` while output is held. */
  applyClientRefreshBoundary(
    paneId: string,
    ws: WSContext,
    boundary: { alreadyTracked?: boolean; prefix: Buffer | null; orphaned: OrphanedVtState | null }
  ): void {
    if (boundary.alreadyTracked) return;
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    const held = pipe.heldOutput.get(ws);
    if (held && held.length > 0) {
      if (boundary.orphaned !== null) {
        let state: OrphanedVtState | null = boundary.orphaned;
        const nextHeld: Uint8Array<ArrayBuffer>[] = [];
        for (const chunk of held) {
          if (state === null) {
            nextHeld.push(chunk);
            continue;
          }
          const res = stripOrphanedSequencePrefix(state, Buffer.from(chunk));
          state = res.nextState;
          if (res.rest.byteLength > 0) {
            const view = new Uint8Array(res.rest.byteLength);
            view.set(res.rest);
            nextHeld.push(view);
          }
        }
        held.splice(0, held.length, ...nextHeld);
        pipe.pendingClientPrefix.delete(ws);
        if (state !== null) pipe.dropClientOrphaned.set(ws, state);
        else pipe.dropClientOrphaned.delete(ws);
        return;
      }
      if (boundary.prefix !== null) {
        const first = held[0]!;
        const merged = new Uint8Array(boundary.prefix.byteLength + first.byteLength);
        merged.set(boundary.prefix, 0);
        merged.set(first, boundary.prefix.byteLength);
        held[0] = merged;
      }
      pipe.pendingClientPrefix.delete(ws);
      pipe.dropClientOrphaned.delete(ws);
      return;
    }
    if (boundary.orphaned !== null) {
      pipe.pendingClientPrefix.delete(ws);
      pipe.dropClientOrphaned.set(ws, boundary.orphaned);
    } else if (boundary.prefix !== null) {
      pipe.dropClientOrphaned.delete(ws);
      pipe.pendingClientPrefix.set(ws, boundary.prefix);
    } else {
      pipe.pendingClientPrefix.delete(ws);
      pipe.dropClientOrphaned.delete(ws);
    }
  }

  private snapshotClientVtBoundary(pipe: PanePipe, ws: WSContext): void {
    const boundary = pipe.vt.captureBoundary();
    if (boundary.orphaned !== null) {
      pipe.pendingClientPrefix.delete(ws);
      pipe.dropClientOrphaned.set(ws, boundary.orphaned);
    } else if (boundary.prefix !== null) {
      pipe.dropClientOrphaned.delete(ws);
      pipe.pendingClientPrefix.set(ws, boundary.prefix);
    } else {
      pipe.pendingClientPrefix.delete(ws);
      pipe.dropClientOrphaned.delete(ws);
    }
  }

  beginBurstRecovery(paneId: string, opts: { final: boolean }): BurstRecoveryBatch {
    const empty: BurstRecoveryBatch = { active: false, clients: [], skippedClients: [] };
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing || !pipe.burstActive) return empty;
    if (opts.final && (pipe.burstQuietTimer !== null || pipe.syncOpen || pipe.burstCoolBytes > this.burstQuietBytesLimit())) {
      return empty;
    }

    const clients: WSContext[] = [];
    const skippedClients: WSContext[] = [];
    for (const client of pipe.clients) {
      if (client.readyState !== WS_OPEN) continue;
      if (this.mutedClients.has(client) || pipe.pausedClients.has(client) || pipe.heldOutput.has(client)) {
        skippedClients.push(client);
        continue;
      }
      clients.push(client);
    }

    if (opts.final) {
      this.clearBurstState(pipe);
      for (const client of clients) {
        pipe.heldOutput.set(client, []);
      }
    } else {
      pipe.burstStartedAt = Date.now();
      this.armBurstMaxTimer(pipe);
    }
    return { active: true, clients, skippedClients };
  }

  /** Holds live (unpaused, unmuted, not already held) viewers matching
   *  `predicate` for a burst-recovery retry capture and snapshots each held
   *  client's in-flight VT/UTF-8 boundary. Defers when a DECSET 2026 sync
   *  frame is open and flushes any buffered pre-capture sync bytes before
   *  installing the hold so they are never replayed after the snapshot. */
  holdLiveClientsForRecovery(paneId: string, predicate: (ws: WSContext) => boolean): WSContext[] {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing || pipe.burstActive || pipe.syncOpen) return [];
    if (pipe.syncChunks.length > 0) this.flushSyncBufferedBytes(pipe);
    const held: WSContext[] = [];
    for (const client of pipe.clients) {
      if (client.readyState !== WS_OPEN) continue;
      if (!predicate(client)) continue;
      if (this.mutedClients.has(client) || pipe.pausedClients.has(client) || pipe.heldOutput.has(client)) continue;
      pipe.heldOutput.set(client, []);
      held.push(client);
    }
    return held;
  }

  private hasUndeliveredClients(pipe: PanePipe): boolean {
    if (pipe.pausedClients.size > 0) return true;
    for (const client of pipe.clients) {
      if (this.mutedClients.has(client)) return true;
    }
    return false;
  }

  private retireHeldCursorSaves(pipe: PanePipe): void {
    if (pipe.heldOutput.size > 0) return;
    pipe.vt.retireHeldCursorSaves(this.hasUndeliveredClients(pipe));
  }

  private retireDeliveredSyncSaves(pipe: PanePipe): void {
    pipe.vt.retireDeliveredSyncSaves(this.hasUndeliveredClients(pipe), pipe.heldOutput.size > 0);
  }

  private promoteHeldFlags(pipe: PanePipe): void {
    pipe.vt.promoteHeldFlags();
  }

  /** Clears held bytes for `clients` before re-running a recovery capture that
   *  saw intervening live output, promoting any held state flags and refreshing
   *  each client's in-flight VT/UTF-8 boundary. */
  resetHeldOutputForRecapture(paneId: string, clients: readonly WSContext[]): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    this.promoteHeldFlags(pipe);
    for (const ws of clients) {
      if (pipe.heldOutput.has(ws)) {
        pipe.heldOutput.set(ws, []);
      }
    }
  }

  /** Drops held output for `clients` without flushing when a recovery capture
   *  is superseded (e.g. a new burst started or retries were deferred). */
  discardHeldBurstRecovery(paneId: string, clients: readonly WSContext[]): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe) return;
    this.promoteHeldFlags(pipe);
    for (const ws of clients) {
      pipe.heldOutput.delete(ws);
    }
    this.retireHeldCursorSaves(pipe);
  }

  /** Unblocks any `cat > fifo` writer stuck in `open(O_WRONLY)` by briefly
   *  opening and closing the read end non-blockingly before unlinking the FIFO. */
  private unblockAndUnlinkFifo(fifoPath: string): void {
    try {
      const fd = fs.openSync(fifoPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      fs.closeSync(fd);
    } catch { /* FIFO already removed or not openable */ }
    try { fs.unlinkSync(fifoPath); } catch { /* ignore */ }
  }

  /** Creates a fresh FIFO and marks `pipe` as rotating so an atomic
   *  `capture-pane ; display-message ; pipe-pane` switches tmux onto the new
   *  FIFO at the exact capture instant without losing or duplicating bytes. */
  async prepareRecoveryPipeRotation(
    paneId: string,
    recoveringClients: readonly WSContext[]
  ): Promise<RecoveryPipeRotation | null> {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing || this.closed || pipe.source === null || pipe.rotatingFifo) return null;
    const prevSource = pipe.source;
    const prevFifoPath = pipe.fifoPath;
    const seqBeforeMkfifo = pipe.dataSeq;
    const nextFifoPath = this.nextPipeFifoPath(pipe);
    const created = await this.ensureFifo(nextFifoPath);
    if (!created || pipe.closing || this.closed || pipe.source !== prevSource) {
      this.unblockAndUnlinkFifo(nextFifoPath);
      return null;
    }
    // If the old FIFO has buffered bytes, was actively draining during mkfifo,
    // or received data moments ago, let queued bytes flush through the existing
    // reader before replacing `pipe-pane` (tmux's `cmd_pipe_pane_exec` frees
    // buffered output on the old pipe).
    if (pipe.dataSeq !== seqBeforeMkfifo || prevSource.readableLength > 0 || (pipe.lastDataAt > 0 && Date.now() - pipe.lastDataAt < 10)) {
      let lastSeq = pipe.dataSeq;
      for (let waitPass = 0; waitPass < 10; waitPass += 1) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 5);
          t.unref?.();
        });
        if (pipe.closing || this.closed || pipe.source !== prevSource || pipe.burstActive) {
          this.unblockAndUnlinkFifo(nextFifoPath);
          return null;
        }
        if (pipe.dataSeq === lastSeq && prevSource.readableLength === 0) break;
        lastSeq = pipe.dataSeq;
      }
    }
    pipe.rotatingFifo = true;
    pipe.rotatingPrevEnded = prevSource.readableEnded || prevSource.destroyed;
    pipe.rotatingDrainedBytes = 0;
    pipe.rotatingRecoveringClients = new Set(recoveringClients);
    pipe.onRotatingPrevEnded = null;
    return { prevFifoPath, prevSource, nextFifoPath };
  }

  /** Cleans up an unused rotation FIFO if the atomic capture failed before
   *  tmux switched `pipe-pane`. */
  abortRecoveryPipeRotation(paneId: string, rotation: RecoveryPipeRotation): void {
    this.unblockAndUnlinkFifo(rotation.nextFifoPath);
    const pipe = this.activePipes.get(paneId);
    if (!pipe || !pipe.rotatingFifo) return;
    const ended = pipe.rotatingPrevEnded;
    pipe.rotatingFifo = false;
    pipe.rotatingPrevEnded = false;
    pipe.rotatingDrainedBytes = 0;
    pipe.rotatingRecoveringClients = null;
    pipe.onRotatingPrevEnded = null;
    if (ended && pipe.source === rotation.prevSource) {
      this.handlePipeSourceEnded(pipe, rotation.prevSource);
    }
  }

  /** Completes an atomic pipe rotation after `capture-pane ; pipe-pane`
   *  succeeded: opens the new FIFO (buffering strictly post-capture bytes),
   *  drains the closed pre-capture FIFO into mode/VT state without forwarding
   *  to recovering clients, and returns `finish()` to replay buffered
   *  post-capture bytes once the recovery snapshot has been sent. */
  async completeRecoveryPipeRotation(
    paneId: string,
    rotation: RecoveryPipeRotation,
    recoveringClients: readonly WSContext[],
    tmuxPendingEscape?: string
  ): Promise<CompletedPipeRotation> {
    const noop: CompletedPipeRotation = { rotated: false, drained: false, backpressured: false, finish: () => {} };
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing || this.closed) {
      // Teardown overtook the async capture after tmux already armed the
      // replacement pipe: stop tmux's pipe first (closing cat's stdin), then
      // unblock any writer stuck opening the FIFO before unlinking both FIFOs.
      await this.stopTmuxPipe(paneId, 500);
      this.abortRecoveryPipeRotation(paneId, rotation);
      if (rotation.prevFifoPath !== rotation.nextFifoPath) {
        this.unblockAndUnlinkFifo(rotation.prevFifoPath);
      }
      return noop;
    }
    const nextSource = fs.createReadStream(rotation.nextFifoPath);
    if (nextSource === rotation.prevSource) {
      // Single-stream mock in tests: keep shared stream intact and fall back
      // to dataSeq boundary verification.
      if (rotation.nextFifoPath !== rotation.prevFifoPath) {
        this.unblockAndUnlinkFifo(rotation.nextFifoPath);
      }
      pipe.rotatingFifo = false;
      pipe.rotatingPrevEnded = false;
      pipe.rotatingDrainedBytes = 0;
      pipe.rotatingRecoveringClients = null;
      pipe.onRotatingPrevEnded = null;
      return noop;
    }

    const queuedNext: Buffer[] = [];
    let nextEnded = false;
    const onNextData = (chunk: Buffer) => {
      if (chunk.byteLength > 0) queuedNext.push(Buffer.from(chunk));
    };
    const onNextEnd = () => { nextEnded = true; };
    nextSource.on("data", onNextData);
    nextSource.on("error", onNextEnd);
    nextSource.on("end", onNextEnd);
    nextSource.on("close", onNextEnd);

    if (!pipe.rotatingPrevEnded && !rotation.prevSource.readableEnded && !rotation.prevSource.destroyed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          pipe.onRotatingPrevEnded = null;
          resolve();
        }, 250);
        timer.unref?.();
        pipe.onRotatingPrevEnded = () => {
          clearTimeout(timer);
          pipe.onRotatingPrevEnded = null;
          resolve();
        };
      });
    }

    const drained = pipe.rotatingPrevEnded || rotation.prevSource.readableEnded || rotation.prevSource.destroyed;
    const backpressured = pipe.rotatingDrainedBytes >= 4096;

    rotation.prevSource.removeAllListeners();
    try { rotation.prevSource.destroy(); } catch { /* ignore */ }
    if (rotation.prevFifoPath !== rotation.nextFifoPath) {
      this.unblockAndUnlinkFifo(rotation.prevFifoPath);
    }

    if (pipe.closing || this.closed) {
      nextSource.removeAllListeners();
      try { nextSource.destroy(); } catch { /* ignore */ }
      pipe.rotatingFifo = false;
      pipe.rotatingPrevEnded = false;
      pipe.rotatingDrainedBytes = 0;
      pipe.rotatingRecoveringClients = null;
      pipe.onRotatingPrevEnded = null;
      await this.stopTmuxPipe(paneId, 500);
      this.unblockAndUnlinkFifo(rotation.nextFifoPath);
      return noop;
    }

    if (pipe.rearmTimer !== null) {
      clearTimeout(pipe.rearmTimer);
      pipe.rearmTimer = null;
    }
    pipe.fifoPath = rotation.nextFifoPath;
    pipe.source = nextSource;
    pipe.rotatingFifo = false;
    pipe.rotatingPrevEnded = false;
    pipe.rotatingDrainedBytes = 0;
    pipe.rotatingRecoveringClients = null;
    pipe.onRotatingPrevEnded = null;
    pipe.syncChunks.length = 0;
    pipe.syncBytes = 0;
    pipe.syncOpen = false;
    this.clearSyncTimer(pipe);
    pipe.settleRearm?.();
    // Discard pre-boundary bytes that entered recovering clients' heldOutput
    // before rotatingFifo was armed (e.g. while awaiting mkfifo), preserving
    // any held state flags. Reconcile authoritative `capture-pane -P` pending
    // escape state without discarding genuine ground-state `utf8Tail` bytes.
    this.promoteHeldFlags(pipe);
    if (tmuxPendingEscape !== undefined) {
      if (tmuxPendingEscape === "") {
        pipe.vt.resetParser();
      } else {
        pipe.vt.resetParser(true);
        const pendingBuf = Buffer.from(tmuxPendingEscape, "utf8");
        this.scanPipeVt(pipe, pendingBuf, true);
      }
    } else if (backpressured && !pipe.vt.isGround) {
      pipe.vt.resetParser();
    }
    for (const ws of recoveringClients) {
      const held = pipe.heldOutput.get(ws);
      if (held) held.length = 0;
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      nextSource.off("data", onNextData);
      nextSource.off("error", onNextEnd);
      nextSource.off("end", onNextEnd);
      nextSource.off("close", onNextEnd);
      if (pipe.closing || this.closed || pipe.source !== nextSource) return;
      this.attachPipeSourceListeners(pipe, nextSource);
      for (const chunk of queuedNext) {
        if (pipe.closing || this.closed || pipe.source !== nextSource) break;
        this.processPipeData(pipe, chunk);
      }
      if (nextEnded && pipe.source === nextSource) {
        this.handlePipeSourceEnded(pipe, nextSource);
      }
    };
    return { rotated: true, drained, backpressured, finish };
  }

  /** Releases output held by `beginBurstRecovery(..., { final: true })` without
   *  disturbing any concurrent `pauseTerminalClientOutput` (e.g. fitReturned). */
  endBurstRecovery(paneId: string, clients: readonly WSContext[]): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe) return;
    for (const ws of clients) {
      const held = pipe.heldOutput.get(ws);
      pipe.heldOutput.delete(ws);
      if (held && ws.readyState === WS_OPEN && !this.mutedClients.has(ws) && !pipe.pausedClients.has(ws)) {
        for (const chunk of held) ws.send(chunk);
      }
    }
    this.retireHeldCursorSaves(pipe);
  }

  pauseTerminalClientOutput(paneId: string, ws: WSContext): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || !pipe.clients.has(ws)) return;
    if (!pipe.pausedClients.has(ws) && pipe.syncChunks.length > 0) this.flushSyncBufferedBytes(pipe);
    pipe.pausedClients.add(ws);
  }

  resumeTerminalClientOutput(paneId: string, ws: WSContext): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe) return;
    if (pipe.pausedClients.has(ws) && pipe.syncChunks.length > 0) this.flushSyncBufferedBytes(pipe);
    pipe.pausedClients.delete(ws);
  }

  /** Keeps the viewer's bytes instead of sending them, from now until
   *  released: what the pane writes while its paint is being taken. */
  holdTerminalClientOutput(paneId: string, ws: WSContext): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || !pipe.clients.has(ws) || pipe.heldOutput.has(ws)) return;
    if (pipe.syncChunks.length > 0) this.flushSyncBufferedBytes(pipe);
    pipe.heldOutput.set(ws, []);
  }

  /** Sends what was kept for the viewer, after its paint, and its live bytes
   *  from then on; a pause ends with it. */
  releaseTerminalClientOutput(paneId: string, ws: WSContext): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe) return;
    const held = pipe.heldOutput.get(ws);
    pipe.heldOutput.delete(ws);
    pipe.pausedClients.delete(ws);
    if (held && ws.readyState === WS_OPEN && !this.mutedClients.has(ws)) for (const chunk of held) ws.send(chunk);
    this.retireHeldCursorSaves(pipe);
  }

  private schedulePipeRearm(pipe: PanePipe, delayMs: number): void {
    if (pipe.closing || pipe.arming || pipe.rearmTimer !== null || pipe.clients.size === 0) return;
    pipe.rearmTimer = setTimeout(() => {
      pipe.rearmTimer = null;
      this.inTurn(pipe.paneId, async () => {
        if (pipe.closing || pipe.arming || pipe.clients.size === 0 || pipe.source !== null) return;
        const fifo = await this.ensureFifo(pipe.fifoPath);
        if (this.takenDownMeanwhile(pipe)) return;
        if (!fifo) {
          logError(`terminal pipe ${pipe.paneId}`, new Error("mkfifo failed"), "could not make the pipe fifo again");
          // No bytes will flow: a viewer waiting for them is painted anyway.
          pipe.settleRearm?.();
          return;
        }
        const result = await this.armTmuxPipe(pipe);
        if (result.status === 0 && pipe.closing) await this.stopTmuxPipe(pipe.paneId, 500);
        if (result.status !== 0 && !pipe.closing) {
          logError(
            `terminal pipe ${pipe.paneId}`,
            new Error(commandFailureMessage(result, `status ${result.status}`)),
            "tmux pipe-pane rearm failed"
          );
          this.options.onPipeEnded?.(pipe.paneId);
        }
      });
    }, delayMs);
    pipe.rearmTimer.unref?.();
  }

  private async armTmuxPipe(pipe: PanePipe) {
    pipe.arming = true;
    try {
      const result = await tmuxCommand(
        this.options.tmuxClient,
        [
          "pipe-pane",
          "-O",
          "-t",
          pipe.paneId,
          // Only into the fifo: removed meanwhile (a shutdown, a temp
          // cleaner), `>` would make a plain file there that nobody reads or
          // removes; the command ends instead, and a re-arm makes the fifo again.
          `[ -p '${shellSingleQuote(pipe.fifoPath)}' ] && exec cat > '${shellSingleQuote(pipe.fifoPath)}'`
        ],
        { timeout: 1000 }
      );
      if (result.status === 0 && !pipe.closing) this.openPipeSource(pipe);
      return result;
    } finally {
      pipe.arming = false;
      // Armed, or the arm failed (logged; a viewer is painted anyway).
      pipe.settleRearm?.();
    }
  }

  private sendPipeChunk(
    pipe: PanePipe,
    chunk: Buffer,
    excludeClients?: ReadonlySet<WSContext>,
    chunkOwned = false
  ): void {
    let sharedView: Uint8Array<ArrayBuffer> | null = null;
    for (const client of pipe.clients) {
      if (excludeClients?.has(client)) continue;
      if (this.mutedClients.has(client)) continue;
      const held = pipe.heldOutput.get(client);
      if (!held) {
        if (pipe.pausedClients.has(client)) continue;
        if (client.readyState !== WS_OPEN) continue;
      }

      let clientBuf = chunk;
      let clientBufOwned = chunkOwned;
      const orphaned = pipe.dropClientOrphaned.get(client);
      if (orphaned !== undefined) {
        const res = stripOrphanedSequencePrefix(orphaned, chunk);
        if (res.nextState === null) pipe.dropClientOrphaned.delete(client);
        else pipe.dropClientOrphaned.set(client, res.nextState);
        clientBuf = res.rest;
        clientBufOwned = false;
        if (clientBuf.byteLength === 0) continue;
      } else {
        const prefix = pipe.pendingClientPrefix.get(client);
        if (prefix !== undefined) {
          pipe.pendingClientPrefix.delete(client);
          clientBuf = Buffer.concat([prefix, chunk]);
          clientBufOwned = true;
        }
      }

      let view: Uint8Array<ArrayBuffer>;
      if (clientBuf === chunk) {
        if (sharedView === null) {
          sharedView = toOwnedUint8Array(chunk, chunkOwned);
        }
        view = sharedView;
      } else {
        view = toOwnedUint8Array(clientBuf, clientBufOwned);
      }

      if (held) held.push(view);
      else client.send(view);
    }
  }

  private clearSyncTimer(pipe: PanePipe): void {
    if (pipe.syncTimer === null) return;
    clearTimeout(pipe.syncTimer);
    pipe.syncTimer = null;
  }

  private armSyncTimer(pipe: PanePipe, restart = false): void {
    if (restart) this.clearSyncTimer(pipe);
    if (pipe.syncTimer !== null) return;
    const timer = setTimeout(() => {
      pipe.syncTimer = null;
      this.endSyncBlock(pipe);
    }, SYNC_HOLD_MAX_MS);
    timer.unref?.();
    pipe.syncTimer = timer;
  }

  private flushSyncBufferedBytes(pipe: PanePipe): void {
    if (pipe.syncChunks.length === 0) return;
    const isFreshConcat = pipe.syncChunks.length > 1;
    const combined = isFreshConcat
      ? Buffer.concat(pipe.syncChunks, pipe.syncBytes)
      : pipe.syncChunks[0]!;
    pipe.syncChunks.length = 0;
    pipe.syncBytes = 0;
    this.retireDeliveredSyncSaves(pipe);
    if (!pipe.closing) this.sendPipeChunk(pipe, combined, undefined, isFreshConcat);
  }

  private endSyncBlock(pipe: PanePipe): void {
    pipe.syncOpen = false;
    this.clearSyncTimer(pipe);
    if (pipe.burstActive) {
      pipe.syncChunks.length = 0;
      pipe.syncBytes = 0;
      this.armBurstQuietTimer(pipe);
      return;
    }
    this.flushSyncBufferedBytes(pipe);
  }

  private clearBurstTimers(pipe: PanePipe): void {
    if (pipe.burstQuietTimer !== null) {
      clearTimeout(pipe.burstQuietTimer);
      pipe.burstQuietTimer = null;
    }
    if (pipe.burstMaxTimer !== null) {
      clearTimeout(pipe.burstMaxTimer);
      pipe.burstMaxTimer = null;
    }
  }

  private clearBurstState(pipe: PanePipe): void {
    this.clearBurstTimers(pipe);
    pipe.burstActive = false;
    pipe.burstWindowStart = 0;
    pipe.burstWindowBytes = 0;
    pipe.burstCoolBytes = 0;
    pipe.burstStartedAt = 0;
  }

  private scanPipeVt(pipe: PanePipe, chunk: Buffer, suppressed: boolean): VtScanResult {
    return pipe.vt.scanStreamModeChanges(chunk, {
      suppressed,
      burstActive: pipe.burstActive,
      hasUndeliveredClients: this.hasUndeliveredClients(pipe),
      syncOpen: pipe.syncOpen,
      hasHeldClients: pipe.heldOutput.size > 0
    });
  }

  private armBurstQuietTimer(pipe: PanePipe): void {
    if (pipe.burstQuietTimer !== null) {
      clearTimeout(pipe.burstQuietTimer);
      pipe.burstQuietTimer = null;
    }
    if (pipe.closing || !pipe.burstActive) return;
    pipe.burstCoolBytes = 0;
    const timer = setTimeout(() => {
      pipe.burstQuietTimer = null;
      if (pipe.closing || !pipe.burstActive) return;
      // Stay in burst suppression only while the pane is still mid-sync-frame
      // or still exceeding the cooling byte rate; low-rate spinner ticks exit
      // cleanly instead of keeping burst suppression active indefinitely.
      if (pipe.syncOpen || pipe.burstCoolBytes > this.burstQuietBytesLimit()) {
        this.armBurstQuietTimer(pipe);
        return;
      }
      this.options.onBurstSettled?.(pipe.paneId, { final: true });
    }, this.burstQuietMs());
    timer.unref?.();
    pipe.burstQuietTimer = timer;
  }

  private armBurstMaxTimer(pipe: PanePipe): void {
    if (pipe.burstMaxTimer !== null) {
      clearTimeout(pipe.burstMaxTimer);
      pipe.burstMaxTimer = null;
    }
    if (pipe.closing || !pipe.burstActive) return;
    const timer = setTimeout(() => {
      pipe.burstMaxTimer = null;
      if (pipe.closing || !pipe.burstActive) return;
      this.options.onBurstSettled?.(pipe.paneId, { final: false });
    }, this.burstMaxWaitMs());
    timer.unref?.();
    pipe.burstMaxTimer = timer;
  }

  private promoteDiscardedOutput(
    pipe: PanePipe,
    touchedNormal: boolean,
    touchedAlt: boolean,
    savedNormal = false,
    savedAlt = false
  ): void {
    pipe.pendingClientPrefix.clear();
    pipe.dropClientOrphaned.clear();
    pipe.vt.promoteDiscardedOutput(touchedNormal, touchedAlt, savedNormal, savedAlt);
    pipe.syncChunks.length = 0;
    pipe.syncBytes = 0;
    for (const held of pipe.heldOutput.values()) held.length = 0;
  }

  private enterBurst(pipe: PanePipe, now: number): void {
    if (!pipe.burstActive) {
      pipe.burstActive = true;
      pipe.burstStartedAt = now;
      pipe.burstCoolBytes = 0;
      pipe.vt.clearPrecedingJoinStale();
      // Mode state was already tracked in exact FIFO stream order as chunks
      // arrived; promote any dirty/saved-cursor markers from discarded queues.
      this.promoteDiscardedOutput(pipe, !pipe.vt.isAltScreen, pipe.vt.isAltScreen);
      this.armBurstMaxTimer(pipe);
      this.armBurstQuietTimer(pipe);
    }
  }

  /** Tracks incoming byte rate and enters burst-coalescing mode when a pane
   *  exceeds `burstThresholdBytes` within `burstWindowMs`. Only activates when
   *  an `onBurstSettled` recovery handler is wired. */
  private recordBurstBytes(pipe: PanePipe, chunk: Buffer): boolean {
    if (!this.options.onBurstSettled) return false;
    const byteLength = chunk.byteLength;
    const now = Date.now();
    if (pipe.burstActive) {
      pipe.burstCoolBytes += byteLength;
      // Only re-arm the quiet timer if it is not already running (e.g. a new
      // flood arrived while final recovery was queued) and this cooling slice
      // is hot again.
      if (pipe.burstQuietTimer === null && pipe.burstCoolBytes > this.burstQuietBytesLimit()) {
        this.armBurstQuietTimer(pipe);
      }
      return true;
    }
    if (pipe.burstWindowStart === 0 || now - pipe.burstWindowStart > this.burstWindowMs()) {
      pipe.burstWindowStart = now;
      pipe.burstWindowBytes = byteLength;
    } else {
      pipe.burstWindowBytes += byteLength;
    }
    if (pipe.burstWindowBytes > this.burstThresholdBytes()) {
      this.enterBurst(pipe, now);
      return true;
    }
    return false;
  }

  /** Opens the read end, and only ever after the arm. `cat` is already blocked
   *  opening the write end by the time this runs, so the open returns at once;
   *  opening first would block here instead, and a fifo open waiting for its
   *  peer cannot be cancelled. */
  private openPipeSource(pipe: PanePipe): void {
    if (pipe.source !== null) return;
    const source = fs.createReadStream(pipe.fifoPath);
    pipe.source = source;
    this.attachPipeSourceListeners(pipe, source);
  }

  private attachPipeSourceListeners(pipe: PanePipe, source: fs.ReadStream): void {
    source.on("data", (rawChunk: Buffer) => {
      if (pipe.closing || rawChunk.byteLength === 0) return;
      if (pipe.rotatingFifo && pipe.source === source) {
        this.processRotatingDrainChunk(pipe, rawChunk);
        return;
      }
      if (pipe.source !== source) return;
      this.processPipeData(pipe, rawChunk);
    });
    const onEnded = () => this.handlePipeSourceEnded(pipe, source);
    source.on("error", () => {
      source.destroy();
      onEnded();
    });
    source.on("end", onEnded);
    source.on("close", onEnded);
  }

  /** Drains pre-capture chunks from a closing FIFO during atomic rotation:
   *  updates mode/VT/color state to the exact capture instant and forwards
   *  only to non-recovering live viewers using full per-client VT boundary
   *  handling (`pendingClientPrefix` / `dropClientOrphaned`). */
  private processRotatingDrainChunk(pipe: PanePipe, rawChunk: Buffer): void {
    pipe.dataSeq += 1;
    pipe.lastDataAt = Date.now();
    pipe.rotatingDrainedBytes += rawChunk.byteLength;
    const tailLen = pipe.syncTail.length;
    const search = tailLen > 0 ? Buffer.concat([pipe.syncTail, rawChunk]) : rawChunk;
    pipe.syncTail = Buffer.from(search.subarray(Math.max(0, search.length - SYNC_TAIL_BYTES)));
    this.scanPipeVt(pipe, rawChunk, true);
    this.sendPipeChunk(pipe, rawChunk, pipe.rotatingRecoveringClients ?? undefined);
  }

  private handlePipeSourceEnded(pipe: PanePipe, source: fs.ReadStream): void {
    if (pipe.source !== source) return;
    if (pipe.rotatingFifo) {
      pipe.rotatingPrevEnded = true;
      pipe.onRotatingPrevEnded?.();
      return;
    }
    const wasBursting = pipe.burstActive;
    this.clearBurstTimers(pipe);
    pipe.burstCoolBytes = 0;
    if (!pipe.closing) this.endSyncBlock(pipe);
    // Clear any quiet timer re-armed by endSyncBlock so recovery runs cleanly.
    this.clearBurstTimers(pipe);
    pipe.syncTail = EMPTY_BUFFER;
    pipe.vt.resetParser(true);
    pipe.pendingClientPrefix.clear();
    pipe.dropClientOrphaned.clear();
    pipe.source = null;
    if (pipe.closing) {
      this.clearBurstState(pipe);
      return;
    }
    this.awaitRearm(pipe);
    if (pipe.clients.size > 0) this.schedulePipeRearm(pipe, PIPE_REARM_DELAY_MS);
    if (wasBursting) {
      if (pipe.clients.size > 0 && this.options.onBurstSettled) {
        this.options.onBurstSettled(pipe.paneId, { final: true });
      } else {
        this.clearBurstState(pipe);
      }
    }
    this.options.onPipeEnded?.(pipe.paneId);
  }

  private processPipeData(pipe: PanePipe, rawChunk: Buffer): void {
      if (pipe.closing || rawChunk.byteLength === 0) return;
      pipe.dataSeq += 1;
      pipe.lastDataAt = Date.now();

      // Scan for DECSET 2026 markers directly in `rawChunk`, only assembling a
      // <=14-byte boundary slice when checking for a sequence split across reads.
      const tailLen = pipe.syncTail.length;
      const headLen = Math.min(rawChunk.length, SYNC_TAIL_BYTES);
      let boundary: Buffer | null = null;
      const getBoundary = (): Buffer => {
        if (boundary === null) {
          boundary = Buffer.concat([pipe.syncTail, rawChunk.subarray(0, headLen)], tailLen + headLen);
        }
        return boundary;
      };
      const findLastSyncMarker = (needle: Buffer): number => {
        const inChunk = rawChunk.lastIndexOf(needle);
        if (inChunk !== -1) return tailLen + inChunk;
        if (tailLen === 0 || tailLen + headLen < needle.length) return -1;
        return getBoundary().lastIndexOf(needle);
      };
      const lastBegin = findLastSyncMarker(SYNC_BEGIN);
      const lastEnd = findLastSyncMarker(SYNC_END);
      if (rawChunk.length >= SYNC_TAIL_BYTES) {
        pipe.syncTail = Buffer.from(rawChunk.subarray(rawChunk.length - SYNC_TAIL_BYTES));
      } else if (tailLen === 0) {
        pipe.syncTail = Buffer.from(rawChunk);
      } else {
        const keepFromTail = Math.min(tailLen, SYNC_TAIL_BYTES - rawChunk.length);
        pipe.syncTail = Buffer.concat(
          [pipe.syncTail.subarray(tailLen - keepFromTail), rawChunk],
          keepFromTail + rawChunk.length
        );
      }

      const bursting = this.recordBurstBytes(pipe, rawChunk);

      // When one read closes sync frame A and opens sync frame B, scan and
      // flush A before scanning B so A's delivery retires only A's cursor
      // saves and never retires buffered saves belonging to B.
      if (!bursting && lastBegin !== -1 && lastEnd !== -1 && lastBegin > lastEnd) {
        const splitAt = Math.max(0, Math.min(rawChunk.byteLength, lastEnd + SYNC_END.length - tailLen));
        const completedPart = rawChunk.subarray(0, splitAt);
        const openPart = rawChunk.subarray(splitAt);
        const scanDone = this.scanPipeVt(pipe, completedPart, false);
        if (scanDone.savedCursorDesync && this.options.onBurstSettled) {
          const scanRest = this.scanPipeVt(pipe, openPart, true);
          this.promoteDiscardedOutput(
            pipe,
            scanDone.touchedNormal || scanRest.touchedNormal,
            scanDone.touchedAlt || scanRest.touchedAlt,
            scanDone.savedNormal || scanRest.savedNormal,
            scanDone.savedAlt || scanRest.savedAlt
          );
          pipe.burstActive = true;
          pipe.burstStartedAt = Date.now();
          pipe.burstCoolBytes = 0;
          pipe.syncOpen = true;
          this.armSyncTimer(pipe, true);
          this.armBurstMaxTimer(pipe);
          this.armBurstQuietTimer(pipe);
          return;
        }
        if (pipe.syncChunks.length > 0) {
          pipe.syncChunks.push(Buffer.from(completedPart));
          pipe.syncBytes += completedPart.byteLength;
          this.flushSyncBufferedBytes(pipe);
        } else {
          this.sendPipeChunk(pipe, completedPart);
          this.retireDeliveredSyncSaves(pipe);
        }
        pipe.syncOpen = true;
        const scanOpen = this.scanPipeVt(pipe, openPart, false);
        if (scanOpen.savedCursorDesync && this.options.onBurstSettled) {
          this.promoteDiscardedOutput(pipe, scanOpen.touchedNormal, scanOpen.touchedAlt, scanOpen.savedNormal, scanOpen.savedAlt);
          this.enterBurst(pipe, Date.now());
          this.armSyncTimer(pipe, true);
          return;
        }
        pipe.syncChunks.push(Buffer.from(openPart));
        pipe.syncBytes += openPart.byteLength;
        if (this.options.onBurstSettled && pipe.syncBytes > this.burstThresholdBytes()) {
          this.enterBurst(pipe, Date.now());
          this.armSyncTimer(pipe, true);
          return;
        }
        if (pipe.syncBytes >= SYNC_HOLD_MAX_BYTES) {
          this.flushSyncBufferedBytes(pipe);
        }
        this.armSyncTimer(pipe, true);
        return;
      }

      // Continuously track terminal input/drawing/protocol state in exact
      // stream order across live and suppressed boundaries.
      const scan = this.scanPipeVt(pipe, rawChunk, bursting);

      if (bursting) {
        if (lastEnd !== -1 && lastEnd > lastBegin) {
          pipe.syncOpen = false;
          this.clearSyncTimer(pipe);
          if (pipe.burstQuietTimer === null) this.armBurstQuietTimer(pipe);
        } else if (lastBegin !== -1) {
          pipe.syncOpen = true;
          this.armSyncTimer(pipe, lastEnd !== -1);
        } else if (pipe.syncOpen) {
          this.armSyncTimer(pipe);
        }
        return;
      }

      // If this live chunk invoked DECRC (ESC 8 / CSI u / ?1048l / ?1049l)
      // against a saved cursor that was updated inside an earlier suppressed
      // burst, self-heal immediately via tmux's authoritative capture instead
      // of letting xterm jump to its stale saved position.
      if (scan.savedCursorDesync && this.options.onBurstSettled) {
        this.promoteDiscardedOutput(pipe, scan.touchedNormal, scan.touchedAlt, scan.savedNormal, scan.savedAlt);
        pipe.burstActive = true;
        pipe.burstStartedAt = Date.now();
        pipe.burstCoolBytes = 0;
        if (lastEnd !== -1 && lastEnd > lastBegin) {
          pipe.syncOpen = false;
          this.clearSyncTimer(pipe);
        } else if (lastBegin !== -1) {
          pipe.syncOpen = true;
          this.armSyncTimer(pipe, lastEnd !== -1);
        }
        if (pipe.syncOpen) {
          this.armBurstMaxTimer(pipe);
          this.armBurstQuietTimer(pipe);
        } else {
          this.options.onBurstSettled(pipe.paneId, { final: true });
        }
        return;
      }

      const chunk = rawChunk;
      if (lastEnd !== -1 && lastEnd > lastBegin) {
        if (pipe.syncChunks.length > 0) {
          pipe.syncChunks.push(Buffer.from(chunk));
          pipe.syncBytes += chunk.byteLength;
          if (this.options.onBurstSettled && pipe.syncBytes > this.burstThresholdBytes()) {
            this.enterBurst(pipe, Date.now());
          }
          this.endSyncBlock(pipe);
        } else {
          pipe.syncOpen = false;
          this.clearSyncTimer(pipe);
          this.sendPipeChunk(pipe, chunk);
          this.retireDeliveredSyncSaves(pipe);
        }
        return;
      }

      if (lastBegin !== -1) {
        let openPart = chunk;
        if (lastEnd !== -1) {
          const splitAt = Math.max(0, Math.min(chunk.byteLength, lastEnd + SYNC_END.length - tailLen));
          const completedPart = chunk.subarray(0, splitAt);
          openPart = chunk.subarray(splitAt);
          if (pipe.syncChunks.length > 0) {
            pipe.syncChunks.push(Buffer.from(completedPart));
            pipe.syncBytes += completedPart.byteLength;
            this.flushSyncBufferedBytes(pipe);
          } else {
            this.sendPipeChunk(pipe, completedPart);
          }
        }
        pipe.syncOpen = true;
        pipe.syncChunks.push(Buffer.from(openPart));
        pipe.syncBytes += openPart.byteLength;
        if (this.options.onBurstSettled && pipe.syncBytes > this.burstThresholdBytes()) {
          this.enterBurst(pipe, Date.now());
          this.armSyncTimer(pipe, lastEnd !== -1);
          return;
        }
        if (pipe.syncBytes >= SYNC_HOLD_MAX_BYTES) {
          this.flushSyncBufferedBytes(pipe);
        }
        this.armSyncTimer(pipe, lastEnd !== -1);
        return;
      }

      if (pipe.syncOpen) {
        pipe.syncChunks.push(Buffer.from(chunk));
        pipe.syncBytes += chunk.byteLength;
        if (this.options.onBurstSettled && pipe.syncBytes > this.burstThresholdBytes()) {
          this.enterBurst(pipe, Date.now());
          this.armSyncTimer(pipe);
          return;
        }
        if (pipe.syncBytes >= SYNC_HOLD_MAX_BYTES) {
          this.flushSyncBufferedBytes(pipe);
        } else {
          this.armSyncTimer(pipe);
        }
        return;
      }

      this.sendPipeChunk(pipe, chunk);
  }

  /** No bytes flow until the next arm: a viewer that comes meanwhile waits
   *  for it, or what the pane writes between its paint and the re-arm would
   *  reach it nowhere. */
  private awaitRearm(pipe: PanePipe): void {
    if (pipe.settleRearm) return;
    let settle!: () => void;
    pipe.ready = new Promise<void>((resolve) => { settle = resolve; });
    pipe.settleRearm = () => {
      pipe.settleRearm = null;
      settle();
    };
  }

  private pipeFifoPath(paneId: string): string {
    const safe = paneId.replace(/[^a-zA-Z0-9]/g, "_");
    return path.join(this.options.pipeDir, `${this.options.pipePrefix}-${safe}-${Date.now()}${PIPE_SUFFIX}`);
  }

  private nextPipeFifoPath(pipe: PanePipe): string {
    pipe.fifoGen += 1;
    const safe = pipe.paneId.replace(/[^a-zA-Z0-9]/g, "_");
    return path.join(this.options.pipeDir, `${this.options.pipePrefix}-${safe}-${Date.now()}_${pipe.fifoGen}${PIPE_SUFFIX}`);
  }

  private closePipeClients(pipe: PanePipe, code: number, reason: string): void {
    for (const client of pipe.clients) {
      if (client.readyState === WS_OPEN || client.readyState === WS_CONNECTING) {
        try { client.close(code, reason); } catch { /* ignore */ }
      }
    }
    pipe.clients.clear();
    pipe.pausedClients.clear();
    pipe.heldOutput.clear();
    pipe.pendingClientPrefix.clear();
    pipe.dropClientOrphaned.clear();
  }

  /** What is local goes at once (a shutdown meanwhile finds nothing left
   *  of it), then tmux is told to stop the pipe. */
  private async disposePanePipe(pipe: PanePipe, timeout = 1000): Promise<void> {
    if (pipe.closing) return;
    const wasActive = this.activePipes.get(pipe.paneId) === pipe;
    this.takeDownLocally(pipe);
    if (wasActive) await this.stopTmuxPipe(pipe.paneId, timeout);
  }

  /** The pipe's own side, at once: its re-arm, its read end and its fifo. */
  private takeDownLocally(pipe: PanePipe): void {
    pipe.closing = true;
    pipe.syncOpen = false;
    this.clearSyncTimer(pipe);
    this.clearBurstState(pipe);
    pipe.vt.resetAll();
    pipe.pendingClientPrefix.clear();
    pipe.dropClientOrphaned.clear();
    pipe.syncChunks.length = 0;
    pipe.syncBytes = 0;
    pipe.syncTail = EMPTY_BUFFER;
    pipe.settleRearm?.();
    if (pipe.rearmTimer !== null) {
      clearTimeout(pipe.rearmTimer);
      pipe.rearmTimer = null;
    }
    if (this.activePipes.get(pipe.paneId) === pipe) this.activePipes.delete(pipe.paneId);
    const source = pipe.source;
    pipe.source = null;
    if (source) {
      // A read end still waiting for its writer sits inside open(2) and cannot
      // be destroyed out from under itself. Opening the write end for a moment
      // releases it and hands it the EOF it needs to finish closing.
      try {
        const fd = fs.openSync(pipe.fifoPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
        fs.closeSync(fd);
      } catch { /* nothing was waiting, or the fifo is already gone */ }
      try { source.destroy(); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(pipe.fifoPath); } catch { /* ignore */ }
  }

  /** The fifo at `fifoPath`, made again if something removed it (a temp
   *  cleaner) or left a plain file there: `cat >` a missing path writes a
   *  regular file nobody reads, and the terminal goes silent. */
  private async ensureFifo(fifoPath: string): Promise<boolean> {
    try {
      if (fs.statSync(fifoPath).isFIFO()) return true;
      fs.unlinkSync(fifoPath);
    } catch { /* missing */ }
    return (await this.fifoRunner().run("mkfifo", [fifoPath], { timeout: 1000 })).status === 0;
  }

  private async stopTmuxPipe(paneId: string, timeout = 1000): Promise<void> {
    try {
      await tmuxCommand(this.options.tmuxClient, ["pipe-pane", "-t", paneId], { timeout });
    } catch { /* ignore */ }
  }
}

/** Whether a process exists (EPERM: it does, as another user's). */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
