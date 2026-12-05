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
  codePointDisplayWidth,
  type CapturePaneRecoveryOptions,
  type TmuxAuthoritativeModes
} from "./tmux-terminal-capture.js";

interface ScrollRegion {
  top: number;
  bottom: number;
}

interface SgrState {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: string | null;
  blink: boolean;
  inverse: boolean;
  invisible: boolean;
  strikethrough: boolean;
  overline: boolean;
  fg: string | null;
  bg: string | null;
  ulColor: string | null;
}

function emptySgr(): SgrState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: null,
    blink: false,
    inverse: false,
    invisible: false,
    strikethrough: false,
    overline: false,
    fg: null,
    bg: null,
    ulColor: null
  };
}

function cloneSgr(sgr: SgrState): SgrState {
  return { ...sgr };
}

function resetSgr(sgr: SgrState): void {
  sgr.bold = false;
  sgr.dim = false;
  sgr.italic = false;
  sgr.underline = null;
  sgr.blink = false;
  sgr.inverse = false;
  sgr.invisible = false;
  sgr.strikethrough = false;
  sgr.overline = false;
  sgr.fg = null;
  sgr.bg = null;
  sgr.ulColor = null;
}

function serializeSgr(sgr: SgrState): string {
  const params: string[] = [];
  if (sgr.bold) params.push("1");
  if (sgr.dim) params.push("2");
  if (sgr.italic) params.push("3");
  if (sgr.underline) params.push(sgr.underline);
  if (sgr.blink) params.push("5");
  if (sgr.inverse) params.push("7");
  if (sgr.invisible) params.push("8");
  if (sgr.strikethrough) params.push("9");
  if (sgr.overline) params.push("53");
  if (sgr.fg) params.push(sgr.fg);
  if (sgr.bg) params.push(sgr.bg);
  if (sgr.ulColor) params.push(sgr.ulColor);
  return params.length > 0 ? `\x1b[${params.join(";")}m` : "";
}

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
  /** Continuous authoritative terminal input/drawing/protocol mode state
   *  tracked in exact FIFO stream order across live and suppressed chunks. */
  modeDec: Map<string, string>;
  mouseTracking: "9" | "1000" | "1002" | "1003" | "off" | null;
  mouseEncoding: "1006" | "1016" | "default" | null;
  /** Charset banks G0..G3, active GL shift level (0..3), and effective charset
   *  when restored via DECRC (ESC 8 / CSI u / ?1048l / ?1049l). */
  charsets: [string | null, string | null, string | null, string | null];
  gLevel: 0 | 1 | 2 | 3 | null;
  effectiveCharset: string | null;
  /** Substitute bank (0..3) selected by the last recovery paint as active GL
   *  when restoring a DECRC-divergent effective charset. */
  charsetAliasBank: 0 | 1 | 2 | 3 | null;
  /** Bank (0..3) whose client-side designation was overwritten to hold a
   *  DECRC-divergent charset; kept until live designation, reset, or recovery
   *  restores that bank's real designation even if GL shifted away meanwhile. */
  overwrittenCharsetBank: 0 | 1 | 2 | 3 | null;
  charsetGen: number;
  savedNormalCharset: string | null;
  savedAltCharset: string | null;
  /** Active SGR rendition attributes and per-buffer saved SGR (ESC 7 / CSI s). */
  sgr: SgrState;
  savedNormalSgr: SgrState | null;
  savedAltSgr: SgrState | null;
  /** Active OSC 8 hyperlink opener (`\x1b]8;params;uri\x1b\\`). Note: xterm's
   *  DECSC/DECRC does not save or restore `extended.urlId`, so activeHyperlink
   *  is preserved across cursor saves/restores and cleared on RIS/DECSTR. */
  activeHyperlink: string | null;
  /** Dynamic/palette color overrides (OSC 4/104 and OSC 10-12/110-112).
   *  `null` marks an explicit reset (OSC 104;i or 110/111/112); `undefined`
   *  means untouched. Note: RIS does not reset colors in xterm. */
  paletteColors: Map<number, string | null>;
  paletteResetAll: boolean;
  specialColors: [string | null | undefined, string | null | undefined, string | null | undefined];
  /** Per-buffer saved-cursor staleness: true when a suppressed burst updated
   *  ESC 7 / CSI s / ?1048h / ?1049h so a subsequent live DECRC self-heals
   *  against tmux's authoritative cursor & screen instead of jumping to an
   *  outdated client-side saved position. */
  savedNormalCursorStale: boolean;
  savedAltCursorStale: boolean;
  syncSavedNormalCursor: boolean;
  syncSavedAltCursor: boolean;
  heldSavedNormalCursor: boolean;
  heldSavedAltCursor: boolean;
  vtSyncOpen: boolean;
  resetNormalSavedCursor: boolean;
  resetAltSavedCursor: boolean;
  /** Scroll margins (DECSTBM) per buffer and whether alt-screen transitions
   *  have been observed on this pipe. */
  altScreen: boolean;
  altScreenKnown: boolean;
  /** Whether a buffer's contents were modified while suppressed (or by a
   *  suppressed RIS) and have not yet been repainted on all viewers, plus
   *  monotonic generation counters so an older capture completing cannot clear
   *  dirty/reset flags set by a newer burst. */
  normalBufferDirty: boolean;
  altBufferDirty: boolean;
  syncNormalDirty: boolean;
  syncAltDirty: boolean;
  heldNormalDirty: boolean;
  heldAltDirty: boolean;
  normalDirtyGen: number;
  altDirtyGen: number;
  normalResetGen: number;
  altResetGen: number;
  normalScrollRegion: ScrollRegion | null;
  altScrollRegion: ScrollRegion | null;
  /** Fallback tab stops tracked when tmux omits `tabs=#{pane_tabs}`, and last
   *  known 0-based cursor column from explicit horizontal positioning. */
  tabStops: Set<number> | "default" | null;
  knownCursorCol: number | null;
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
  /** True immediately after a recovery paint (whose CUP/SGR clears xterm's
   *  `precedingJoinState`) until the next live byte/sequence establishes fresh
   *  parser state; causes an immediately following combining mark or CSI REP
   *  to self-heal against tmux's authoritative screen. */
  precedingJoinStale: boolean;
  vtState: VtParserState;
  vtBuf: number[];
  vtOverflow: boolean;
  /** Trailing 0..3 bytes of an incomplete multibyte UTF-8 sequence in ground
   *  state so recovery snapshots preserve split characters across TextDecoder
   *  resets. */
  utf8Tail: number[];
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
const VT_PREFIX_CAP = 2048;
const EMPTY_BUFFER = Buffer.alloc(0);

type VtParserState = "ground" | "esc" | "csi" | "osc" | "osc_esc" | "string" | "string_esc";
type OrphanedVtState = Exclude<VtParserState, "ground" | "esc">;

/** Pre-paint normalization sent immediately before a burst-recovery
 *  `capturePaneRefresh` so any incomplete pre-burst escape sequence is aborted
 *  (`CAN`), any open OSC 8 hyperlink is closed, and drawing/charset state
 *  (`DECOM`, `DECAWM`, `IRM`, `GL/G0`) is standard while the snapshot paints;
 *  authoritative pane state is then restored by `paneRecoverySnapshot`. */
export const BURST_RECOVERY_PRE_PAINT = "\x18\x1b]8;;\x1b\\\x1b[?6l\x1b[?7h\x1b[4l\x0f\x1b(B";

/** Independent boolean DEC private modes not reconstructed by `capture-pane`. */
const INDEPENDENT_DEC_MODES = new Set([
  1,    // DECCKM application cursor keys
  6,    // DECOM origin mode
  7,    // DECAWM auto-wraparound
  12,   // att610 cursor blink
  25,   // DECTCEM cursor visibility
  45,   // reverse wraparound
  1004, // focus reporting
  2004  // bracketed paste
]);

/** Independent boolean ANSI modes (`CSI Ps h/l`) not reconstructed by `capture-pane`. */
const INDEPENDENT_ANSI_MODES = new Set([
  4,  // IRM insert mode
  20  // LNM / convertEol
]);

/** Mutually exclusive mouse tracking protocol modes supported by xterm
 *  (enabling one replaces the others; disabling any resets tracking to off). */
const MOUSE_TRACKING_MODES = new Set([9, 1000, 1002, 1003]);

/** Mutually exclusive mouse coordinate encoding modes supported by xterm
 *  (1005 and 1015 are ignored by xterm and must not alter SGR encoding). */
const MOUSE_ENCODING_MODES = new Set([1006, 1016]);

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
      modeDec: new Map(),
      mouseTracking: null,
      mouseEncoding: null,
      charsets: [null, null, null, null],
      gLevel: null,
      effectiveCharset: null,
      charsetAliasBank: null,
      overwrittenCharsetBank: null,
      charsetGen: 0,
      savedNormalCharset: null,
      savedAltCharset: null,
      sgr: emptySgr(),
      savedNormalSgr: null,
      savedAltSgr: null,
      activeHyperlink: null,
      paletteColors: new Map(),
      paletteResetAll: false,
      specialColors: [undefined, undefined, undefined],
      savedNormalCursorStale: false,
      savedAltCursorStale: false,
      syncSavedNormalCursor: false,
      syncSavedAltCursor: false,
      heldSavedNormalCursor: false,
      heldSavedAltCursor: false,
      vtSyncOpen: false,
      resetNormalSavedCursor: false,
      resetAltSavedCursor: false,
      altScreen: false,
      altScreenKnown: false,
      normalBufferDirty: false,
      altBufferDirty: false,
      syncNormalDirty: false,
      syncAltDirty: false,
      heldNormalDirty: false,
      heldAltDirty: false,
      normalDirtyGen: 0,
      altDirtyGen: 0,
      normalResetGen: 0,
      altResetGen: 0,
      normalScrollRegion: null,
      altScrollRegion: null,
      tabStops: null,
      knownCursorCol: null,
      dataSeq: 0,
      lastDataAt: 0,
      fifoGen: 0,
      rotatingFifo: false,
      rotatingPrevEnded: false,
      rotatingDrainedBytes: 0,
      rotatingRecoveringClients: null,
      onRotatingPrevEnded: null,
      precedingJoinStale: false,
      vtState: "ground",
      vtBuf: [],
      vtOverflow: false,
      utf8Tail: [],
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
    if (!pipe || pipe.closing || pipe.altScreenKnown) return;
    pipe.altScreen = altOn;
    pipe.altScreenKnown = true;
    if (altOn) {
      if (pipe.normalScrollRegion !== null) {
        pipe.altScrollRegion = pipe.normalScrollRegion;
        pipe.normalScrollRegion = null;
      }
      if (pipe.savedNormalSgr !== null) {
        pipe.savedAltSgr = pipe.savedNormalSgr;
        pipe.savedNormalSgr = null;
      }
      if (pipe.savedNormalCharset !== null) {
        pipe.savedAltCharset = pipe.savedNormalCharset;
        pipe.savedNormalCharset = null;
      }
      if (pipe.savedNormalCursorStale) {
        pipe.savedAltCursorStale = true;
        pipe.savedNormalCursorStale = false;
      }
      if (pipe.syncSavedNormalCursor) {
        pipe.syncSavedAltCursor = true;
        pipe.syncSavedNormalCursor = false;
      }
      if (pipe.heldSavedNormalCursor) {
        pipe.heldSavedAltCursor = true;
        pipe.heldSavedNormalCursor = false;
      }
      if (pipe.resetNormalSavedCursor) {
        pipe.resetAltSavedCursor = true;
        pipe.altResetGen += 1;
        pipe.resetNormalSavedCursor = false;
      }
      if (pipe.normalBufferDirty) {
        pipe.altBufferDirty = true;
        pipe.altDirtyGen += 1;
        pipe.normalBufferDirty = false;
      }
      if (pipe.syncNormalDirty) {
        pipe.syncAltDirty = true;
        pipe.syncNormalDirty = false;
      }
      if (pipe.heldNormalDirty) {
        pipe.heldAltDirty = true;
        pipe.heldNormalDirty = false;
      }
    }
  }

  /** Invalidates cached fallback scroll margins after a terminal resize
   *  (tmux's own `scroll_region_upper`/`lower` remains primary on real tmux). */
  clearScrollMargins(paneId: string): void {
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    pipe.normalScrollRegion = null;
    pipe.altScrollRegion = null;
    pipe.tabStops = null;
    pipe.knownCursorCol = null;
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
    pipe.precedingJoinStale = true;
    this.syncPaneScreen(paneId, info.altOn);
    if (info.rebuiltScrollback) {
      pipe.savedNormalCursorStale = true;
    }
    if (!info.allViewersRepaired || this.hasUndeliveredClients(pipe)) return;
    const gens = info.generations;
    if (gens?.clearOverwrittenCharsetBank && pipe.charsetGen === gens.charsetGen) {
      pipe.overwrittenCharsetBank = null;
    }
    if (info.altOn) {
      if (!gens || pipe.altDirtyGen === gens.altDirtyGen) {
        pipe.altBufferDirty = false;
      }
      if (info.resetSavedCursor && (!gens || pipe.altResetGen === gens.altResetGen)) {
        pipe.savedAltCursorStale = false;
        pipe.resetAltSavedCursor = false;
      }
    } else {
      if (!gens || pipe.normalDirtyGen === gens.normalDirtyGen) {
        pipe.normalBufferDirty = false;
      }
      if (info.resetSavedCursor && (!gens || pipe.normalResetGen === gens.normalResetGen)) {
        pipe.savedNormalCursorStale = false;
        pipe.resetNormalSavedCursor = false;
      }
    }
  }

  /** Reconciles tmux's authoritative live mode and default-color flags queried
   *  atomically alongside `capture-pane` into the pipe's mode tracker so even
   *  if tmux dropped backpressured pipe output on rotation, core modes & fg/bg
   *  stay authoritative. */
  reconcileTmuxModes(paneId: string, modes?: TmuxAuthoritativeModes): void {
    if (!modes) return;
    const pipe = this.activePipes.get(paneId);
    if (!pipe || pipe.closing) return;
    this.setDecMode(pipe, "dec:25", modes.cursorVisible ? "\x1b[?25h" : "\x1b[?25l");
    this.setDecMode(pipe, "dec:7", modes.wraparound ? "\x1b[?7h" : "\x1b[?7l");
    this.setDecMode(pipe, "dec:6", modes.originMode ? "\x1b[?6h" : "\x1b[?6l");
    this.setDecMode(pipe, "ansi:4", modes.insertMode ? "\x1b[4h" : "\x1b[4l");
    this.setDecMode(pipe, "dec:2004", modes.bracketedPaste ? "\x1b[?2004h" : "\x1b[?2004l");
    this.setDecMode(pipe, "dec:1", modes.appCursorKeys ? "\x1b[?1h" : "\x1b[?1l");
    this.setDecMode(pipe, "keypad", modes.appKeypad ? "\x1b=" : "\x1b>");
    // Preserve X10 mouse (?9h) if tracked and tmux reports no standard/button/all mode.
    if (modes.mouseTracking !== "off") {
      pipe.mouseTracking = modes.mouseTracking;
    } else if (pipe.mouseTracking !== "9") {
      pipe.mouseTracking = "off";
    }
    if (modes.mouseSgr) {
      pipe.mouseEncoding = "1006";
    } else if (pipe.mouseEncoding === "1006") {
      pipe.mouseEncoding = "default";
    }
    if (modes.fg !== null) {
      pipe.specialColors[0] = modes.fg;
    } else if (typeof pipe.specialColors[0] === "string") {
      pipe.specialColors[0] = null;
    }
    if (modes.bg !== null) {
      pipe.specialColors[1] = modes.bg;
    } else if (typeof pipe.specialColors[1] === "string") {
      pipe.specialColors[1] = null;
    }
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
        pipe.savedNormalCursorStale = true;
      }
      opts.onPainted?.(info);
    };
    if (!pipe || pipe.closing) {
      return { prePaint: BURST_RECOVERY_PRE_PAINT, onPainted };
    }
    if (!includeModes) {
      return { prePaint: BURST_RECOVERY_PRE_PAINT, onPainted };
    }
    const parts: string[] = [];
    for (const [key, seq] of pipe.modeDec.entries()) {
      if (key === "dec:6") continue;
      parts.push(seq);
    }
    if (pipe.mouseTracking === "off") {
      parts.push("\x1b[?1000l");
    } else if (pipe.mouseTracking !== null) {
      parts.push(`\x1b[?${pipe.mouseTracking}h`);
    }
    if (pipe.mouseEncoding === "default") {
      parts.push("\x1b[?1006l");
    } else if (pipe.mouseEncoding !== null) {
      parts.push(`\x1b[?${pipe.mouseEncoding}h`);
    }
    const charsetDesignators = ["(", ")", "*", "+"] as const;
    const shiftSeqs = ["\x0f", "\x0e", "\x1bn", "\x1bo"] as const;
    for (let i = 0; i < 4; i += 1) {
      const bank = pipe.charsets[i];
      if (bank !== null) parts.push(`\x1b${charsetDesignators[i]}${bank}`);
    }
    const activeBank = pipe.gLevel ?? 0;
    if (pipe.gLevel !== null) parts.push(shiftSeqs[pipe.gLevel]);
    pipe.charsetAliasBank = null;
    // If an earlier recovery overwrote a spare bank, emitting all tracked banks
    // above repairs it unless it is null (never explicitly designated -> reset to B).
    // Defer clearing `overwrittenCharsetBank` until `markRecoveryCompleted`
    // confirms the paint succeeded so retries still emit the repair.
    let clearOverwrittenCharsetBank = false;
    if (pipe.overwrittenCharsetBank !== null) {
      if (pipe.charsets[pipe.overwrittenCharsetBank] === null) {
        parts.push(`\x1b${charsetDesignators[pipe.overwrittenCharsetBank]}B`);
      }
      clearOverwrittenCharsetBank = true;
    }
    if (pipe.effectiveCharset !== null) {
      const bankCharset = pipe.charsets[activeBank] ?? "B";
      if (pipe.effectiveCharset !== bankCharset) {
        // Restore a DECRC-divergent effective charset without overwriting the
        // designated active bank (so SI/SO still switches back to the real
        // active bank designation): prefer a non-active bank already matching
        // effectiveCharset, then an undesignated bank, else a spare non-active bank.
        let targetBank: 0 | 1 | 2 | 3 | null = null;
        for (const candidate of [3, 2, 1, 0] as const) {
          if (candidate === activeBank) continue;
          if (pipe.charsets[candidate] === pipe.effectiveCharset) {
            targetBank = candidate;
            break;
          }
        }
        if (targetBank === null) {
          for (const candidate of [3, 2, 1, 0] as const) {
            if (candidate === activeBank) continue;
            if (pipe.charsets[candidate] === null) {
              targetBank = candidate;
              break;
            }
          }
        }
        if (targetBank === null) {
          targetBank = activeBank === 3 ? 2 : 3;
        }
        if (pipe.charsets[targetBank] !== pipe.effectiveCharset) {
          parts.push(`\x1b${charsetDesignators[targetBank]}${pipe.effectiveCharset}`);
          pipe.overwrittenCharsetBank = targetBank;
          pipe.charsetGen += 1;
          clearOverwrittenCharsetBank = false;
        }
        parts.push(shiftSeqs[targetBank]);
        pipe.charsetAliasBank = targetBank;
      }
    }

    const sgrSeq = serializeSgr(pipe.sgr);
    if (sgrSeq) parts.push(sgrSeq);
    if (pipe.activeHyperlink) parts.push(pipe.activeHyperlink);
    if (pipe.paletteResetAll) parts.push("\x1b]104\x1b\\");
    for (const [idx, spec] of pipe.paletteColors.entries()) {
      parts.push(spec === null ? `\x1b]104;${idx}\x1b\\` : `\x1b]4;${idx};${spec}\x1b\\`);
    }
    for (let k = 0; k < 3; k += 1) {
      const spec = pipe.specialColors[k];
      if (spec === null) parts.push(`\x1b]${110 + k}\x1b\\`);
      else if (typeof spec === "string") parts.push(`\x1b]${10 + k};${spec}\x1b\\`);
    }

    return {
      prePaint: BURST_RECOVERY_PRE_PAINT,
      normalScrollRegion: pipe.normalScrollRegion ? { ...pipe.normalScrollRegion } : null,
      altScrollRegion: pipe.altScrollRegion ? { ...pipe.altScrollRegion } : null,
      altScreenKnown: pipe.altScreenKnown,
      tabStops: pipe.tabStops === "default"
        ? "default"
        : pipe.tabStops !== null
          ? Array.from(pipe.tabStops).sort((a, b) => a - b)
          : undefined,
      resetNormalSavedCursor: pipe.resetNormalSavedCursor,
      resetAltSavedCursor: pipe.resetAltSavedCursor,
      originMode: pipe.modeDec.get("dec:6") === "\x1b[?6h",
      wraparound: pipe.modeDec.get("dec:7") !== "\x1b[?7l",
      generations: {
        normalDirtyGen: pipe.normalDirtyGen,
        altDirtyGen: pipe.altDirtyGen,
        normalResetGen: pipe.normalResetGen,
        altResetGen: pipe.altResetGen,
        charsetGen: pipe.charsetGen,
        clearOverwrittenCharsetBank
      },
      postPaint: parts.join(""),
      onPainted
    };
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
    if (pipe.vtState !== "ground") {
      if (!pipe.vtOverflow && pipe.vtBuf.length > 0) {
        return { prefix: Buffer.from(pipe.vtBuf), orphaned: null };
      }
      return { prefix: null, orphaned: pipe.vtState === "esc" ? null : pipe.vtState };
    }
    if (pipe.utf8Tail.length > 0) {
      return { prefix: Buffer.from(pipe.utf8Tail), orphaned: null };
    }
    return { prefix: null, orphaned: null };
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
          const res = this.stripOrphanedSequencePrefix(state, Buffer.from(chunk));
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
    if (pipe.vtState !== "ground") {
      if (!pipe.vtOverflow && pipe.vtBuf.length > 0) {
        pipe.pendingClientPrefix.set(ws, Buffer.from(pipe.vtBuf));
        pipe.dropClientOrphaned.delete(ws);
      } else {
        pipe.pendingClientPrefix.delete(ws);
        if (pipe.vtState === "esc") pipe.dropClientOrphaned.delete(ws);
        else pipe.dropClientOrphaned.set(ws, pipe.vtState);
      }
    } else if (pipe.utf8Tail.length > 0) {
      pipe.pendingClientPrefix.set(ws, Buffer.from(pipe.utf8Tail));
      pipe.dropClientOrphaned.delete(ws);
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
    const undelivered = this.hasUndeliveredClients(pipe);
    if (pipe.heldSavedNormalCursor) {
      pipe.heldSavedNormalCursor = false;
      pipe.savedNormalCursorStale = undelivered;
    }
    if (pipe.heldSavedAltCursor) {
      pipe.heldSavedAltCursor = false;
      pipe.savedAltCursorStale = undelivered;
    }
    if (pipe.heldNormalDirty) {
      pipe.heldNormalDirty = false;
      if (undelivered) {
        pipe.normalBufferDirty = true;
        pipe.normalDirtyGen += 1;
      }
    }
    if (pipe.heldAltDirty) {
      pipe.heldAltDirty = false;
      if (undelivered) {
        pipe.altBufferDirty = true;
        pipe.altDirtyGen += 1;
      }
    }
  }

  private retireDeliveredSyncSaves(pipe: PanePipe): void {
    const undelivered = this.hasUndeliveredClients(pipe);
    if (pipe.syncSavedNormalCursor) {
      pipe.syncSavedNormalCursor = false;
      if (undelivered) pipe.savedNormalCursorStale = true;
      else if (pipe.heldOutput.size > 0) pipe.heldSavedNormalCursor = true;
      else pipe.savedNormalCursorStale = false;
    }
    if (pipe.syncSavedAltCursor) {
      pipe.syncSavedAltCursor = false;
      if (undelivered) pipe.savedAltCursorStale = true;
      else if (pipe.heldOutput.size > 0) pipe.heldSavedAltCursor = true;
      else pipe.savedAltCursorStale = false;
    }
    if (pipe.syncNormalDirty) {
      pipe.syncNormalDirty = false;
      if (undelivered) {
        pipe.normalBufferDirty = true;
        pipe.normalDirtyGen += 1;
      } else if (pipe.heldOutput.size > 0) {
        pipe.heldNormalDirty = true;
      }
    }
    if (pipe.syncAltDirty) {
      pipe.syncAltDirty = false;
      if (undelivered) {
        pipe.altBufferDirty = true;
        pipe.altDirtyGen += 1;
      } else if (pipe.heldOutput.size > 0) {
        pipe.heldAltDirty = true;
      }
    }
  }

  private promoteHeldFlags(pipe: PanePipe): void {
    if (pipe.heldSavedNormalCursor) {
      pipe.savedNormalCursorStale = true;
      pipe.normalResetGen += 1;
      pipe.heldSavedNormalCursor = false;
    }
    if (pipe.heldSavedAltCursor) {
      pipe.savedAltCursorStale = true;
      pipe.altResetGen += 1;
      pipe.heldSavedAltCursor = false;
    }
    if (pipe.heldNormalDirty) {
      pipe.normalBufferDirty = true;
      pipe.normalDirtyGen += 1;
      pipe.heldNormalDirty = false;
    }
    if (pipe.heldAltDirty) {
      pipe.altBufferDirty = true;
      pipe.altDirtyGen += 1;
      pipe.heldAltDirty = false;
    }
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
        this.resetVtParser(pipe);
      } else {
        this.resetVtParser(pipe);
        pipe.utf8Tail.length = 0;
        const pendingBuf = Buffer.from(tmuxPendingEscape, "utf8");
        this.scanStreamModeChanges(pipe, pendingBuf, true);
      }
    } else if (backpressured && pipe.vtState !== "ground") {
      this.resetVtParser(pipe);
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
        const res = this.stripOrphanedSequencePrefix(orphaned, chunk);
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

  private setDecMode(pipe: PanePipe, key: string, seq: string): void {
    // Delete before set so iteration order reflects most-recent update order.
    pipe.modeDec.delete(key);
    pipe.modeDec.set(key, seq);
  }

  private resetVtParser(pipe: PanePipe): void {
    pipe.vtState = "ground";
    pipe.vtBuf.length = 0;
    pipe.vtOverflow = false;
  }

  private pushVtByte(pipe: PanePipe, byte: number): void {
    if (pipe.vtOverflow) return;
    if (pipe.vtBuf.length < VT_PREFIX_CAP) {
      pipe.vtBuf.push(byte);
    } else {
      pipe.vtOverflow = true;
    }
  }

  /** Applies xterm's `coreService.reset()` default modes + charset + SGR reset
   *  so a suppressed reset explicitly restores viewers back to default state
   *  rather than leaving earlier modes stuck enabled. */
  private applyCoreModeReset(pipe: PanePipe): void {
    this.setDecMode(pipe, "ansi:4", "\x1b[4l");
    this.setDecMode(pipe, "dec:1", "\x1b[?1l");
    this.setDecMode(pipe, "dec:6", "\x1b[?6l");
    this.setDecMode(pipe, "dec:7", "\x1b[?7h");
    this.setDecMode(pipe, "dec:45", "\x1b[?45l");
    this.setDecMode(pipe, "dec:1004", "\x1b[?1004l");
    this.setDecMode(pipe, "dec:2004", "\x1b[?2004l");
    this.setDecMode(pipe, "keypad", "\x1b>");
    this.setDecMode(pipe, "cursor-style", "\x1b[0 q");
    pipe.charsets = ["B", "B", "B", "B"];
    pipe.gLevel = 0;
    pipe.effectiveCharset = null;
    pipe.activeHyperlink = null;
    resetSgr(pipe.sgr);
  }

  private markBufferDirty(pipe: PanePipe, alt: boolean, suppressed: boolean): void {
    if (suppressed || this.hasUndeliveredClients(pipe)) {
      if (alt) {
        pipe.altBufferDirty = true;
        pipe.altDirtyGen += 1;
      } else {
        pipe.normalBufferDirty = true;
        pipe.normalDirtyGen += 1;
      }
    } else if (pipe.syncOpen || pipe.vtSyncOpen) {
      if (alt) pipe.syncAltDirty = true;
      else pipe.syncNormalDirty = true;
    } else if (pipe.heldOutput.size > 0) {
      if (alt) pipe.heldAltDirty = true;
      else pipe.heldNormalDirty = true;
    }
  }

  private saveCursorState(pipe: PanePipe, suppressed: boolean): void {
    const activeCharset = pipe.effectiveCharset ?? pipe.charsets[pipe.gLevel ?? 0] ?? "B";
    const undelivered = this.hasUndeliveredClients(pipe);
    if (pipe.altScreen) {
      pipe.savedAltSgr = cloneSgr(pipe.sgr);
      pipe.savedAltCharset = activeCharset;
      pipe.resetAltSavedCursor = false;
      pipe.altResetGen += 1;
      if (suppressed || undelivered) {
        pipe.savedAltCursorStale = true;
      } else if (pipe.syncOpen || pipe.vtSyncOpen) {
        pipe.syncSavedAltCursor = true;
      } else if (pipe.heldOutput.size > 0) {
        pipe.heldSavedAltCursor = true;
      } else {
        pipe.savedAltCursorStale = false;
      }
    } else {
      pipe.savedNormalSgr = cloneSgr(pipe.sgr);
      pipe.savedNormalCharset = activeCharset;
      pipe.resetNormalSavedCursor = false;
      pipe.normalResetGen += 1;
      if (suppressed || undelivered) {
        pipe.savedNormalCursorStale = true;
      } else if (pipe.syncOpen || pipe.vtSyncOpen) {
        pipe.syncSavedNormalCursor = true;
      } else if (pipe.heldOutput.size > 0) {
        pipe.heldSavedNormalCursor = true;
      } else {
        pipe.savedNormalCursorStale = false;
      }
    }
  }

  /** Updates SGR and effective charset from saved state (matching xterm's
   *  DECRC, which preserves active OSC 8 hyperlinks); returns true when a live
   *  DECRC references a stale saved cursor so the caller can self-heal. */
  private restoreCursorState(pipe: PanePipe): boolean {
    const savedSgr = pipe.altScreen ? pipe.savedAltSgr : pipe.savedNormalSgr;
    const savedCharset = pipe.altScreen ? pipe.savedAltCharset : pipe.savedNormalCharset;
    if (savedSgr) pipe.sgr = cloneSgr(savedSgr);
    if (savedCharset !== null) pipe.effectiveCharset = savedCharset;
    const stale = pipe.altScreen ? pipe.savedAltCursorStale : pipe.savedNormalCursorStale;
    return !pipe.burstActive && stale;
  }

  /** DECSTR (`CSI ! p`): matches xterm `softReset()` (core modes + cursor
   *  visible + charset + active buffer scroll margins + SGR + saved cursor
   *  reset to (0, 0), preserving mouse protocol/encoding). */
  private applySoftReset(pipe: PanePipe, suppressed: boolean): void {
    this.applyCoreModeReset(pipe);
    pipe.charsetAliasBank = null;
    pipe.overwrittenCharsetBank = null;
    pipe.charsetGen = 0;
    this.setDecMode(pipe, "dec:25", "\x1b[?25h");
    const undelivered = suppressed || this.hasUndeliveredClients(pipe);
    if (pipe.altScreen) {
      pipe.altScrollRegion = null;
      pipe.savedAltSgr = emptySgr();
      pipe.savedAltCharset = "B";
      pipe.syncSavedAltCursor = false;
      pipe.heldSavedAltCursor = false;
      if (undelivered) {
        pipe.savedAltCursorStale = true;
        pipe.resetAltSavedCursor = true;
        pipe.altResetGen += 1;
      } else if (pipe.syncOpen || pipe.vtSyncOpen) {
        pipe.syncSavedAltCursor = true;
        pipe.resetAltSavedCursor = true;
        pipe.altResetGen += 1;
      } else if (pipe.heldOutput.size > 0) {
        pipe.heldSavedAltCursor = true;
        pipe.resetAltSavedCursor = true;
        pipe.altResetGen += 1;
      } else {
        pipe.savedAltCursorStale = false;
        pipe.resetAltSavedCursor = false;
      }
    } else {
      pipe.normalScrollRegion = null;
      pipe.savedNormalSgr = emptySgr();
      pipe.savedNormalCharset = "B";
      pipe.syncSavedNormalCursor = false;
      pipe.heldSavedNormalCursor = false;
      if (undelivered) {
        pipe.savedNormalCursorStale = true;
        pipe.resetNormalSavedCursor = true;
        pipe.normalResetGen += 1;
      } else if (pipe.syncOpen || pipe.vtSyncOpen) {
        pipe.syncSavedNormalCursor = true;
        pipe.resetNormalSavedCursor = true;
        pipe.normalResetGen += 1;
      } else if (pipe.heldOutput.size > 0) {
        pipe.heldSavedNormalCursor = true;
        pipe.resetNormalSavedCursor = true;
        pipe.normalResetGen += 1;
      } else {
        pipe.savedNormalCursorStale = false;
        pipe.resetNormalSavedCursor = false;
      }
    }
  }

  /** RIS (`ESC c`): matches xterm `fullReset()` (core modes + charset + both
   *  buffers' scroll margins + SGR + saved cursor + mouse protocol/encoding).
   *  When suppressed, marks both buffers' saved cursors stale so an unpainted
   *  buffer (e.g. RIS + ?1047h) still self-heals on later DECRC. */
  private applyFullReset(pipe: PanePipe, suppressed: boolean): void {
    this.applyCoreModeReset(pipe);
    pipe.charsetAliasBank = null;
    pipe.overwrittenCharsetBank = null;
    pipe.charsetGen = 0;
    pipe.altScreen = false;
    pipe.altScreenKnown = true;
    pipe.normalScrollRegion = null;
    pipe.altScrollRegion = null;
    pipe.tabStops = "default";
    pipe.knownCursorCol = 0;
    pipe.savedNormalSgr = emptySgr();
    pipe.savedAltSgr = emptySgr();
    pipe.savedNormalCharset = "B";
    pipe.savedAltCharset = "B";
    pipe.syncSavedNormalCursor = false;
    pipe.syncSavedAltCursor = false;
    pipe.heldSavedNormalCursor = false;
    pipe.heldSavedAltCursor = false;
    const undelivered = suppressed || this.hasUndeliveredClients(pipe);
    if (undelivered) {
      pipe.normalBufferDirty = true;
      pipe.altBufferDirty = true;
      pipe.normalDirtyGen += 1;
      pipe.altDirtyGen += 1;
      pipe.savedNormalCursorStale = true;
      pipe.savedAltCursorStale = true;
      pipe.resetNormalSavedCursor = true;
      pipe.resetAltSavedCursor = true;
      pipe.normalResetGen += 1;
      pipe.altResetGen += 1;
    } else if (pipe.syncOpen || pipe.vtSyncOpen) {
      pipe.syncNormalDirty = true;
      pipe.syncAltDirty = true;
      pipe.syncSavedNormalCursor = true;
      pipe.syncSavedAltCursor = true;
      pipe.resetNormalSavedCursor = true;
      pipe.resetAltSavedCursor = true;
      pipe.normalResetGen += 1;
      pipe.altResetGen += 1;
    } else if (pipe.heldOutput.size > 0) {
      pipe.heldNormalDirty = true;
      pipe.heldAltDirty = true;
      pipe.heldSavedNormalCursor = true;
      pipe.heldSavedAltCursor = true;
      pipe.resetNormalSavedCursor = true;
      pipe.resetAltSavedCursor = true;
      pipe.normalResetGen += 1;
      pipe.altResetGen += 1;
    } else {
      pipe.savedNormalCursorStale = false;
      pipe.savedAltCursorStale = false;
      pipe.resetNormalSavedCursor = false;
      pipe.resetAltSavedCursor = false;
    }
    pipe.mouseTracking = "off";
    pipe.mouseEncoding = "default";
    if (pipe.modeDec.has("kitty-kbd")) {
      this.setDecMode(pipe, "kitty-kbd", "\x1b[<u");
    }
  }

  private applySgr(sgr: SgrState, body: string): void {
    if (body === "" || body === "0") {
      resetSgr(sgr);
      return;
    }
    const tokens = body.split(";");
    for (let idx = 0; idx < tokens.length; idx += 1) {
      const tok = tokens[idx]!;
      if (tok === "" || tok === "0") {
        resetSgr(sgr);
        continue;
      }
      if (tok.includes(":")) {
        const parts = tok.split(":");
        const head = Number.parseInt(parts[0] || "0", 10);
        if (head === 4) {
          const sub = Number.parseInt(parts[1] || "1", 10);
          sgr.underline = sub === 0 ? null : tok;
        } else if (head === 38) {
          sgr.fg = tok;
        } else if (head === 48) {
          sgr.bg = tok;
        } else if (head === 58) {
          sgr.ulColor = tok;
        }
        continue;
      }
      const code = Number.parseInt(tok, 10);
      if (Number.isNaN(code)) continue;
      if (code === 0) resetSgr(sgr);
      else if (code === 1) sgr.bold = true;
      else if (code === 2) sgr.dim = true;
      else if (code === 3) sgr.italic = true;
      else if (code === 4) sgr.underline = "4";
      else if (code === 5) sgr.blink = true;
      else if (code === 7) sgr.inverse = true;
      else if (code === 8) sgr.invisible = true;
      else if (code === 9) sgr.strikethrough = true;
      else if (code === 21) sgr.underline = "21";
      else if (code === 22) {
        sgr.bold = false;
        sgr.dim = false;
      } else if (code === 23) sgr.italic = false;
      else if (code === 24) sgr.underline = null;
      else if (code === 25) sgr.blink = false;
      else if (code === 27) sgr.inverse = false;
      else if (code === 28) sgr.invisible = false;
      else if (code === 29) sgr.strikethrough = false;
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) sgr.fg = String(code);
      else if (code === 39) sgr.fg = null;
      else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) sgr.bg = String(code);
      else if (code === 49) sgr.bg = null;
      else if (code === 53) sgr.overline = true;
      else if (code === 55) sgr.overline = false;
      else if (code === 59) sgr.ulColor = null;
      else if (code === 38 || code === 48 || code === 58) {
        const mode = Number.parseInt(tokens[idx + 1] ?? "", 10);
        if (mode === 5 && idx + 2 < tokens.length) {
          const val = `${code};5;${Number.parseInt(tokens[idx + 2] || "0", 10)}`;
          if (code === 38) sgr.fg = val;
          else if (code === 48) sgr.bg = val;
          else sgr.ulColor = val;
          idx += 2;
        } else if (mode === 2 && idx + 4 < tokens.length) {
          const r = Number.parseInt(tokens[idx + 2] || "0", 10);
          const g = Number.parseInt(tokens[idx + 3] || "0", 10);
          const b = Number.parseInt(tokens[idx + 4] || "0", 10);
          const val = `${code};2;${r};${g};${b}`;
          if (code === 38) sgr.fg = val;
          else if (code === 48) sgr.bg = val;
          else sgr.ulColor = val;
          idx += 4;
        }
      }
    }
  }

  private dispatchCsiMode(
    pipe: PanePipe,
    finalByte: number,
    suppressed: boolean,
    chunkMarks: { savedNormal: boolean; savedAlt: boolean }
  ): boolean {
    if (pipe.vtOverflow || pipe.vtBuf.length < 2) return false;
    const body = Buffer.from(pipe.vtBuf.slice(2)).toString("ascii");

    // SGR rendition: CSI ... m
    if (finalByte === 0x6d && /^[0-9;:]*$/.test(body)) {
      this.applySgr(pipe.sgr, body);
      return false;
    }

    // DECSTBM scroll margins: CSI Pt ; Pb r
    if (finalByte === 0x72 && /^[0-9;]*$/.test(body)) {
      const parts = body.split(";");
      const top = Number.parseInt(parts[0] || "1", 10) || 1;
      const bottom = parts.length >= 2 ? (Number.parseInt(parts[1] || "0", 10) || 0) : 0;
      if (bottom > 0 && bottom <= top) return false;
      const region: ScrollRegion | null = top === 1 && bottom === 0 ? null : { top, bottom };
      if (pipe.altScreen) pipe.altScrollRegion = region;
      else pipe.normalScrollRegion = region;
      pipe.knownCursorCol = 0;
      return false;
    }

    // CHA (CSI Pn G) / HPA (CSI Pn `): explicit 1-based column positioning.
    if ((finalByte === 0x47 || finalByte === 0x60) && /^[0-9]*$/.test(body)) {
      pipe.knownCursorCol = Math.max(0, (Number.parseInt(body || "1", 10) || 1) - 1);
      return false;
    }

    // CUP (CSI Pr ; Pc H) / HVP (CSI Pr ; Pc f): explicit 1-based row/col positioning.
    if ((finalByte === 0x48 || finalByte === 0x66) && /^[0-9;]*$/.test(body)) {
      const parts = body.split(";");
      pipe.knownCursorCol = Math.max(0, (Number.parseInt(parts[1] || "1", 10) || 1) - 1);
      return false;
    }

    // TBC (CSI Ps g): tab-stop clear (0 = current column, 3 = all stops).
    if (finalByte === 0x67 && /^[0-9]*$/.test(body)) {
      const mode = body === "" ? 0 : Number.parseInt(body, 10);
      if (mode === 3) {
        pipe.tabStops = new Set();
        this.markBufferDirty(pipe, false, suppressed);
        this.markBufferDirty(pipe, true, suppressed);
      } else if (mode === 0) {
        if (pipe.tabStops instanceof Set && pipe.knownCursorCol !== null) {
          pipe.tabStops.delete(pipe.knownCursorCol);
        } else {
          pipe.tabStops = null;
        }
        this.markBufferDirty(pipe, false, suppressed);
        this.markBufferDirty(pipe, true, suppressed);
      }
      return false;
    }

    // DECST8C (CSI ? 5 W): reset tab stops to every 8 columns.
    if (finalByte === 0x57 && body === "?5") {
      pipe.tabStops = "default";
      this.markBufferDirty(pipe, false, suppressed);
      this.markBufferDirty(pipe, true, suppressed);
      return false;
    }

    // REP (CSI Ps b): repeat preceding graphic character. If xterm's
    // `precedingJoinState` was cleared by a recovery paint right before this
    // sequence, self-heal against tmux's authoritative screen.
    if (finalByte === 0x62 && /^[0-9]*$/.test(body)) {
      pipe.knownCursorCol = null;
      const desync = !suppressed && pipe.precedingJoinStale;
      pipe.precedingJoinStale = false;
      return desync;
    }

    // ANSI save/restore cursor: CSI s / CSI u (no params/prefix)
    if (finalByte === 0x73 && body === "") {
      this.saveCursorState(pipe, suppressed);
      if (pipe.altScreen) chunkMarks.savedAlt = true;
      else chunkMarks.savedNormal = true;
      return false;
    }
    if (finalByte === 0x75 && body === "") {
      pipe.knownCursorCol = null;
      return this.restoreCursorState(pipe);
    }

    // DECSTR: CSI ! p (optional numeric params before !)
    if (finalByte === 0x70 && body.endsWith("!") && /^[0-9;]*!$/.test(body)) {
      this.applySoftReset(pipe, suppressed);
      if (pipe.altScreen) chunkMarks.savedAlt = true;
      else chunkMarks.savedNormal = true;
      return false;
    }

    // DECSCUSR: CSI Ps SP q
    if (finalByte === 0x71 && body.endsWith(" ")) {
      const numStr = body.slice(0, -1);
      if (/^[0-9]*$/.test(numStr)) {
        const num = numStr === "" ? 1 : Number.parseInt(numStr, 10);
        if (num >= 0 && num <= 6) {
          this.setDecMode(pipe, "cursor-style", `\x1b[${numStr} q`);
        }
      }
      return false;
    }

    // Kitty keyboard protocol: CSI > ... u / CSI < ... u / CSI = ... u
    if (finalByte === 0x75 && body.length >= 1) {
      const prefix = body[0]!;
      if ((prefix === ">" || prefix === "<" || prefix === "=") && /^[0-9;]*$/.test(body.slice(1))) {
        this.setDecMode(pipe, "kitty-kbd", `\x1b[${body}u`);
      }
      return false;
    }

    if (finalByte !== 0x68 && finalByte !== 0x6c) {
      pipe.knownCursorCol = null;
      return false;
    }
    const enabled = finalByte === 0x68;
    const suffix = enabled ? "h" : "l";

    // DEC private modes: CSI ? Ps ; Ps ... h/l
    if (body.startsWith("?")) {
      const paramStr = body.slice(1);
      if (!/^[0-9;]+$/.test(paramStr)) return false;
      let desync = false;
      for (const raw of paramStr.split(";")) {
        if (raw === "") continue;
        const num = Number.parseInt(raw, 10);
        if (INDEPENDENT_DEC_MODES.has(num)) {
          this.setDecMode(pipe, `dec:${num}`, `\x1b[?${num}${suffix}`);
        } else if (num === 66) {
          this.setDecMode(pipe, "keypad", enabled ? "\x1b=" : "\x1b>");
        } else if (num === 2 && enabled) {
          pipe.charsets = ["B", "B", "B", "B"];
          pipe.effectiveCharset = null;
          pipe.overwrittenCharsetBank = null;
          if (!suppressed && pipe.charsetAliasBank !== null) {
            pipe.charsetAliasBank = null;
            desync = true;
          }
        } else if (num === 1048) {
          if (enabled) {
            this.saveCursorState(pipe, suppressed || desync);
            if (pipe.altScreen) chunkMarks.savedAlt = true;
            else chunkMarks.savedNormal = true;
          } else if (this.restoreCursorState(pipe)) {
            desync = true;
          }
        } else if (num === 47 || num === 1047 || num === 1049) {
          if (enabled) {
            if (num === 1049) {
              this.saveCursorState(pipe, suppressed || desync);
              if (pipe.altScreen) chunkMarks.savedAlt = true;
              else chunkMarks.savedNormal = true;
            }
            pipe.altScreen = true;
            pipe.altScreenKnown = true;
            this.markBufferDirty(pipe, true, suppressed || desync);
            if (!(suppressed || desync) && pipe.altBufferDirty) desync = true;
          } else {
            // If the first alt-screen sequence seen on this pipe is an exit,
            // the pane was already in alternate screen when attached, so any
            // provisional margins/saved-cursor state belonged to the alternate
            // buffer, not normal.
            if (!pipe.altScreenKnown) {
              pipe.normalScrollRegion = null;
              pipe.savedNormalSgr = null;
              pipe.savedNormalCharset = null;
              pipe.savedNormalCursorStale = false;
              pipe.syncSavedNormalCursor = false;
              pipe.heldSavedNormalCursor = false;
              pipe.resetNormalSavedCursor = false;
              pipe.normalBufferDirty = false;
              pipe.syncNormalDirty = false;
              pipe.heldNormalDirty = false;
            }
            pipe.altScreen = false;
            pipe.altScreenKnown = true;
            pipe.altScrollRegion = null;
            pipe.altBufferDirty = false;
            pipe.syncAltDirty = false;
            pipe.heldAltDirty = false;
            this.markBufferDirty(pipe, false, suppressed || desync);
            if (!(suppressed || desync) && pipe.normalBufferDirty) desync = true;
            if (num === 1049 && this.restoreCursorState(pipe)) desync = true;
          }
        } else if (num === 2026) {
          pipe.vtSyncOpen = enabled;
          if (enabled) this.markBufferDirty(pipe, pipe.altScreen, suppressed || desync);
        } else if (MOUSE_TRACKING_MODES.has(num)) {
          pipe.mouseTracking = enabled ? (String(num) as "9" | "1000" | "1002" | "1003") : "off";
        } else if (MOUSE_ENCODING_MODES.has(num)) {
          pipe.mouseEncoding = enabled ? (String(num) as "1006" | "1016") : "default";
        }
      }
      return desync;
    }

    // ANSI modes: CSI Ps ; Ps ... h/l
    if (/^[0-9;]+$/.test(body)) {
      for (const raw of body.split(";")) {
        if (raw === "") continue;
        const num = Number.parseInt(raw, 10);
        if (INDEPENDENT_ANSI_MODES.has(num)) {
          this.setDecMode(pipe, `ansi:${num}`, `\x1b[${num}${suffix}`);
        }
      }
    }
    return false;
  }

  /** Updates the O(1) trailing incomplete multibyte UTF-8 sequence (0..3 bytes)
   *  when the VT parser finishes a chunk in ground state. */
  private updateUtf8Tail(pipe: PanePipe, chunk: Buffer): void {
    if (pipe.vtState !== "ground") {
      pipe.utf8Tail.length = 0;
      return;
    }
    // Only the last 4 bytes of (previous utf8Tail + chunk) can form an
    // incomplete 2..4 byte UTF-8 sequence at the end of the stream.
    const takeFromChunk = Math.min(chunk.length, 4);
    const tail: number[] = [];
    if (takeFromChunk < 4 && pipe.utf8Tail.length > 0) {
      const keepPrev = Math.min(pipe.utf8Tail.length, 4 - takeFromChunk);
      for (let i = pipe.utf8Tail.length - keepPrev; i < pipe.utf8Tail.length; i += 1) {
        tail.push(pipe.utf8Tail[i]!);
      }
    }
    for (let i = chunk.length - takeFromChunk; i < chunk.length; i += 1) {
      tail.push(chunk[i]!);
    }

    pipe.utf8Tail.length = 0;
    const n = tail.length;
    if (n === 0 || tail[n - 1]! < 0x80) return;

    // Walk back across up to 3 trailing bytes looking for a valid UTF-8 lead byte.
    const maxBack = Math.min(n, 3);
    for (let back = 1; back <= maxBack; back += 1) {
      const idx = n - back;
      const b = tail[idx]!;
      if (b >= 0x80 && b <= 0xbf) continue; // continuation byte
      if (b >= 0xc2 && b <= 0xf4) {
        const need = b <= 0xdf ? 2 : b <= 0xef ? 3 : 4;
        if (back < need) {
          for (let k = idx; k < n; k += 1) pipe.utf8Tail.push(tail[k]!);
        }
      }
      return;
    }
  }

  private dispatchOsc(pipe: PanePipe, stripTrailingEsc: boolean): void {
    if (pipe.vtOverflow || pipe.vtBuf.length < 3) return;
    if (pipe.vtBuf[0] !== 0x1b || pipe.vtBuf[1] !== 0x5d) return;
    const end = stripTrailingEsc && pipe.vtBuf[pipe.vtBuf.length - 1] === 0x1b
      ? pipe.vtBuf.length - 1
      : pipe.vtBuf.length;
    const raw = Buffer.from(pipe.vtBuf.slice(2, end)).toString("utf8");
    const semi = raw.indexOf(";");
    const cmdStr = semi === -1 ? raw : raw.slice(0, semi);
    if (!/^\d+$/.test(cmdStr)) return;
    const oscNum = Number.parseInt(cmdStr, 10);
    const data = semi === -1 ? "" : raw.slice(semi + 1);

    // OSC 8 hyperlink: ESC ] 8 ; params ; uri (BEL | ST)
    if (oscNum === 8) {
      const pSemi = data.indexOf(";");
      if (pSemi === -1) return;
      const params = data.slice(0, pSemi).trim();
      const uri = data.slice(pSemi + 1);
      if (uri !== "") {
        pipe.activeHyperlink = `\x1b]8;${data}\x1b\\`;
      } else if (params === "") {
        pipe.activeHyperlink = null;
      }
      return;
    }

    // OSC 4 indexed palette colors: ESC ] 4 ; index ; color [; index ; color ...]
    if (oscNum === 4) {
      const tokens = data.split(";");
      for (let i = 0; i + 1 < tokens.length; i += 2) {
        const idxStr = tokens[i]!;
        const spec = tokens[i + 1]!;
        if (!/^\d+$/.test(idxStr)) continue;
        const idx = Number.parseInt(idxStr, 10);
        if (idx < 0 || idx > 255) continue;
        if (spec !== "" && spec !== "?") {
          pipe.paletteColors.set(idx, spec);
        }
      }
      return;
    }

    // OSC 10/11/12 default fg / bg / cursor colors (supports chained `;` specs).
    if (oscNum === 10 || oscNum === 11 || oscNum === 12) {
      const tokens = data.split(";");
      let slot = oscNum - 10;
      for (let i = 0; i < tokens.length && slot < 3; i += 1, slot += 1) {
        const spec = tokens[i]!;
        if (spec !== "" && spec !== "?") {
          pipe.specialColors[slot] = spec;
        }
      }
      return;
    }

    // OSC 104 reset indexed palette colors (empty resets all 0..255).
    if (oscNum === 104) {
      if (data === "") {
        pipe.paletteColors.clear();
        pipe.paletteResetAll = true;
      } else {
        for (const idxStr of data.split(";")) {
          if (!/^\d+$/.test(idxStr)) continue;
          const idx = Number.parseInt(idxStr, 10);
          if (idx >= 0 && idx <= 255) pipe.paletteColors.set(idx, null);
        }
      }
      return;
    }

    // OSC 110/111/112 reset default fg / bg / cursor color.
    if (oscNum === 110) pipe.specialColors[0] = null;
    else if (oscNum === 111) pipe.specialColors[1] = null;
    else if (oscNum === 112) pipe.specialColors[2] = null;
  }

  private checkLeadingPrecedingJoin(
    pipe: PanePipe,
    chunk: Buffer,
    start: number,
    end: number
  ): "desync" | "resolved" | "pending" {
    const prefix = start === 0 ? pipe.utf8Tail : [];
    const totalLen = prefix.length + (end - start);
    if (totalLen === 0) return "pending";
    const byteAt = (idx: number): number =>
      idx < prefix.length ? prefix[idx]! : chunk[start + idx - prefix.length]!;
    const b0 = byteAt(0);
    if (b0 < 0x80) return "resolved";
    if (b0 < 0xc2 || b0 > 0xf4) return "resolved";
    const need = b0 <= 0xdf ? 2 : b0 <= 0xef ? 3 : 4;
    const available = Math.min(totalLen, need);
    for (let k = 1; k < available; k += 1) {
      const bk = byteAt(k);
      if (bk < 0x80 || bk > 0xbf) return "resolved";
    }
    if (totalLen < need) return "pending";
    let cp: number;
    if (need === 2) {
      cp = ((b0 & 0x1f) << 6) | (byteAt(1) & 0x3f);
      if (cp < 0x80) return "resolved";
    } else if (need === 3) {
      cp = ((b0 & 0x0f) << 12) | ((byteAt(1) & 0x3f) << 6) | (byteAt(2) & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return "resolved";
    } else {
      cp = ((b0 & 0x07) << 18) | ((byteAt(1) & 0x3f) << 12) | ((byteAt(2) & 0x3f) << 6) | (byteAt(3) & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) return "resolved";
    }
    if (cp >= 0x80 && cp < 0xa0) return "resolved";
    return codePointDisplayWidth(String.fromCodePoint(cp)) === 0 ? "desync" : "resolved";
  }

  private applyCharsetShift(pipe: PanePipe, level: 0 | 1 | 2 | 3, suppressed: boolean): boolean {
    pipe.gLevel = level;
    pipe.effectiveCharset = null;
    pipe.charsetAliasBank = null;
    // If live output shifts into a bank whose client-side designation was
    // overwritten by an earlier recovery paint (even after visiting another
    // bank like G0 first), keep overwrittenCharsetBank intact until
    // paneRecoverySnapshot emits the bank's restoration and clears it.
    return !suppressed && pipe.overwrittenCharsetBank === level;
  }

  /** Fast VT byte-stream scanner run on every pipe chunk in exact arrival order
   *  to track general VT/UTF-8 boundaries and authoritative terminal modes,
   *  SGR, margins, charsets, OSC 8 hyperlinks, and resets without decoding
   *  megabytes of UTF-8. */
  private scanStreamModeChanges(
    pipe: PanePipe,
    chunk: Buffer,
    suppressed: boolean
  ): { savedCursorDesync: boolean; touchedNormal: boolean; touchedAlt: boolean; savedNormal: boolean; savedAlt: boolean } {
    if (chunk.byteLength === 0) {
      return { savedCursorDesync: false, touchedNormal: false, touchedAlt: false, savedNormal: false, savedAlt: false };
    }
    let touchedNormal = !pipe.altScreen;
    let touchedAlt = pipe.altScreen;
    const chunkMarks = { savedNormal: false, savedAlt: false };
    this.markBufferDirty(pipe, pipe.altScreen, suppressed);
    let savedCursorDesync = false;
    let pos = 0;
    const len = chunk.length;
    // Fast-path check for SO/SI once per chunk via native memchr so chunks
    // without charset shifts scan only for ESC (0x1b) in ground state.
    let nextSo = chunk.indexOf(0x0e);
    let nextSi = chunk.indexOf(0x0f);
    while (pos < len) {
      const state = pipe.vtState;
      if (state === "ground") {
        const nextEsc = chunk.indexOf(0x1b, pos);
        if (nextSo !== -1 && nextSo < pos) nextSo = chunk.indexOf(0x0e, pos);
        if (nextSi !== -1 && nextSi < pos) nextSi = chunk.indexOf(0x0f, pos);
        let earliest = nextEsc;
        let kind: "esc" | "so" | "si" = "esc";
        if (nextSo !== -1 && (earliest === -1 || nextSo < earliest)) {
          earliest = nextSo;
          kind = "so";
        }
        if (nextSi !== -1 && (earliest === -1 || nextSi < earliest)) {
          earliest = nextSi;
          kind = "si";
        }
        if (!suppressed && !savedCursorDesync && pipe.precedingJoinStale) {
          const segmentEnd = earliest === -1 ? len : earliest;
          if (segmentEnd > pos) {
            const status = this.checkLeadingPrecedingJoin(pipe, chunk, pos, segmentEnd);
            if (status === "desync") {
              savedCursorDesync = true;
              pipe.precedingJoinStale = false;
            } else if (status === "resolved") {
              pipe.precedingJoinStale = false;
            }
          } else if (earliest !== -1 && (kind === "so" || kind === "si")) {
            pipe.precedingJoinStale = false;
          }
        }
        if (earliest === -1) {
          if (pos < len) pipe.knownCursorCol = null;
          break;
        }
        if (earliest > pos) pipe.knownCursorCol = null;
        if (kind === "so") {
          if (this.applyCharsetShift(pipe, 1, suppressed || savedCursorDesync)) savedCursorDesync = true;
          pos = earliest + 1;
          continue;
        }
        if (kind === "si") {
          if (this.applyCharsetShift(pipe, 0, suppressed || savedCursorDesync)) savedCursorDesync = true;
          pos = earliest + 1;
          continue;
        }
        pipe.vtState = "esc";
        pipe.vtBuf = [0x1b];
        pipe.vtOverflow = false;
        pos = earliest + 1;
        continue;
      }

      const b = chunk[pos++]!;

      if (state === "esc") {
        if (b === 0x1b) {
          pipe.vtBuf = [0x1b];
          pipe.vtOverflow = false;
          continue;
        }
        if (b === 0x18 || b === 0x1a) {
          pipe.precedingJoinStale = false;
          this.resetVtParser(pipe);
          continue;
        }
        if (b === 0x0e) {
          pipe.precedingJoinStale = false;
          if (this.applyCharsetShift(pipe, 1, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b === 0x0f) {
          pipe.precedingJoinStale = false;
          if (this.applyCharsetShift(pipe, 0, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b < 0x20) {
          pipe.precedingJoinStale = false;
          continue;
        }

        if (pipe.vtBuf.length === 1) {
          if (b === 0x5b) {
            pipe.vtBuf.push(b);
            pipe.vtState = "csi";
          } else if (b === 0x5d) {
            pipe.vtBuf.push(b);
            pipe.vtState = "osc";
          } else if (b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) {
            pipe.vtBuf.push(b);
            pipe.vtState = "string";
          } else if (b === 0x37) {
            pipe.precedingJoinStale = false;
            this.saveCursorState(pipe, suppressed || savedCursorDesync);
            if (pipe.altScreen) chunkMarks.savedAlt = true;
            else chunkMarks.savedNormal = true;
            this.resetVtParser(pipe);
          } else if (b === 0x38) {
            pipe.precedingJoinStale = false;
            pipe.knownCursorCol = null;
            if (this.restoreCursorState(pipe)) savedCursorDesync = true;
            this.resetVtParser(pipe);
          } else if (b === 0x48) {
            pipe.precedingJoinStale = false;
            // HTS (ESC H): set horizontal tab stop at current column.
            if (pipe.tabStops instanceof Set && pipe.knownCursorCol !== null) {
              pipe.tabStops.add(pipe.knownCursorCol);
            } else {
              pipe.tabStops = null;
            }
            this.markBufferDirty(pipe, false, suppressed || savedCursorDesync);
            this.markBufferDirty(pipe, true, suppressed || savedCursorDesync);
            this.resetVtParser(pipe);
          } else if (b === 0x3d) {
            pipe.precedingJoinStale = false;
            this.setDecMode(pipe, "keypad", "\x1b=");
            this.resetVtParser(pipe);
          } else if (b === 0x3e) {
            pipe.precedingJoinStale = false;
            this.setDecMode(pipe, "keypad", "\x1b>");
            this.resetVtParser(pipe);
          } else if (b === 0x63) {
            pipe.precedingJoinStale = false;
            this.applyFullReset(pipe, suppressed || savedCursorDesync);
            chunkMarks.savedNormal = true;
            chunkMarks.savedAlt = true;
            this.resetVtParser(pipe);
          } else if (b === 0x6e || b === 0x7d) {
            pipe.precedingJoinStale = false;
            if (this.applyCharsetShift(pipe, 2, suppressed || savedCursorDesync)) savedCursorDesync = true;
            this.resetVtParser(pipe);
          } else if (b === 0x6f || b === 0x7c) {
            pipe.precedingJoinStale = false;
            if (this.applyCharsetShift(pipe, 3, suppressed || savedCursorDesync)) savedCursorDesync = true;
            this.resetVtParser(pipe);
          } else if (b === 0x7e) {
            pipe.precedingJoinStale = false;
            if (this.applyCharsetShift(pipe, 1, suppressed || savedCursorDesync)) savedCursorDesync = true;
            this.resetVtParser(pipe);
          } else if (b >= 0x20 && b <= 0x2f) {
            this.pushVtByte(pipe, b);
          } else {
            pipe.precedingJoinStale = false;
            this.resetVtParser(pipe);
          }
          continue;
        }

        if (b >= 0x20 && b <= 0x2f) {
          this.pushVtByte(pipe, b);
        } else if (b >= 0x30 && b <= 0x7e) {
          pipe.precedingJoinStale = false;
          if (!pipe.vtOverflow && pipe.vtBuf.length === 2) {
            const inter = pipe.vtBuf[1];
            const ch = String.fromCharCode(b);
            let designatedBank: 0 | 1 | 2 | 3 | null = null;
            if (inter === 0x28) {
              pipe.charsets[0] = ch;
              designatedBank = 0;
            } else if (inter === 0x29 || inter === 0x2d) {
              pipe.charsets[1] = ch;
              designatedBank = 1;
            } else if (inter === 0x2a || inter === 0x2e) {
              pipe.charsets[2] = ch;
              designatedBank = 2;
            } else if (inter === 0x2b || inter === 0x2f) {
              pipe.charsets[3] = ch;
              designatedBank = 3;
            } else if (inter === 0x25 && (b === 0x40 || b === 0x47)) {
              pipe.charsets[0] = "B";
              if (this.applyCharsetShift(pipe, 0, suppressed || savedCursorDesync)) savedCursorDesync = true;
            }
            if (designatedBank !== null) {
              const activeBank = pipe.gLevel ?? 0;
              if (designatedBank === activeBank) {
                pipe.effectiveCharset = null;
                if (!suppressed && pipe.charsetAliasBank !== null) {
                  pipe.charsetAliasBank = null;
                  savedCursorDesync = true;
                }
              } else if (!suppressed && pipe.charsetAliasBank === designatedBank) {
                // Live designation updated the bank currently aliased on the
                // client for a DECRC-divergent charset: resync so the client's
                // effective charset stays intact while this bank takes `ch`.
                pipe.charsetAliasBank = null;
                pipe.overwrittenCharsetBank = null;
                savedCursorDesync = true;
              } else if (!suppressed && pipe.overwrittenCharsetBank === designatedBank) {
                // Live designation overwrote the stale bank directly while GL
                // is elsewhere, repairing xterm's bank slot cleanly.
                pipe.overwrittenCharsetBank = null;
              }
            }
          }
          this.resetVtParser(pipe);
        } else {
          this.resetVtParser(pipe);
        }
        continue;
      }

      if (state === "csi") {
        if (b === 0x1b) {
          pipe.vtState = "esc";
          pipe.vtBuf = [0x1b];
          pipe.vtOverflow = false;
          continue;
        }
        if (b === 0x18 || b === 0x1a) {
          pipe.precedingJoinStale = false;
          this.resetVtParser(pipe);
          continue;
        }
        if (b === 0x0e) {
          pipe.precedingJoinStale = false;
          if (this.applyCharsetShift(pipe, 1, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b === 0x0f) {
          pipe.precedingJoinStale = false;
          if (this.applyCharsetShift(pipe, 0, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b < 0x20 || b === 0x7f) {
          if (b < 0x20) pipe.precedingJoinStale = false;
          continue;
        }
        if (b >= 0x20 && b <= 0x3f) {
          this.pushVtByte(pipe, b);
          continue;
        }
        if (b >= 0x40 && b <= 0x7e) {
          if (this.dispatchCsiMode(pipe, b, suppressed || savedCursorDesync, chunkMarks)) {
            savedCursorDesync = true;
          }
          pipe.precedingJoinStale = false;
          if (pipe.altScreen) touchedAlt = true;
          else touchedNormal = true;
        } else {
          pipe.precedingJoinStale = false;
        }
        this.resetVtParser(pipe);
        continue;
      }

      if (state === "osc" || state === "string") {
        if (state === "osc" && b === 0x07) {
          pipe.precedingJoinStale = false;
          this.dispatchOsc(pipe, false);
          this.resetVtParser(pipe);
          continue;
        }
        if (b === 0x18 || b === 0x1a) {
          pipe.precedingJoinStale = false;
          this.resetVtParser(pipe);
          continue;
        }
        if (b === 0x1b) {
          this.pushVtByte(pipe, b);
          pipe.vtState = state === "osc" ? "osc_esc" : "string_esc";
          continue;
        }
        this.pushVtByte(pipe, b);
        continue;
      }

      // state === "osc_esc" || state === "string_esc"
      if (b === 0x5c) {
        pipe.precedingJoinStale = false;
        if (state === "osc_esc") this.dispatchOsc(pipe, true);
        this.resetVtParser(pipe);
      } else {
        // ESC inside OSC/DCS/APC not followed by '\' aborts the string and
        // starts a new ESC sequence with `b`.
        pipe.vtState = "esc";
        pipe.vtBuf = [0x1b];
        pipe.vtOverflow = false;
        pos -= 1;
      }
    }
    this.updateUtf8Tail(pipe, chunk);
    return {
      savedCursorDesync,
      touchedNormal,
      touchedAlt,
      savedNormal: chunkMarks.savedNormal,
      savedAlt: chunkMarks.savedAlt
    };
  }

  /** Strips the orphaned tail of an oversized (>VT_PREFIX_CAP) interrupted
   *  sequence for a client until its terminator so stray payload bytes are
   *  never rendered visibly in xterm. */
  private stripOrphanedSequencePrefix(
    initialState: OrphanedVtState,
    chunk: Buffer
  ): { nextState: OrphanedVtState | null; rest: Buffer } {
    let state: OrphanedVtState = initialState;
    let pos = 0;
    const len = chunk.length;
    while (pos < len) {
      const b = chunk[pos++]!;
      if (state === "csi") {
        if (b === 0x1b) return { nextState: null, rest: chunk.subarray(pos - 1) };
        if (b === 0x18 || b === 0x1a || (b >= 0x40 && b <= 0x7e) || b >= 0x80) {
          return { nextState: null, rest: chunk.subarray(pos) };
        }
        continue;
      }
      if (state === "osc" || state === "string") {
        if ((state === "osc" && b === 0x07) || b === 0x18 || b === 0x1a) {
          return { nextState: null, rest: chunk.subarray(pos) };
        }
        if (b === 0x1b) state = state === "osc" ? "osc_esc" : "string_esc";
        continue;
      }
      // osc_esc / string_esc
      if (b === 0x5c) return { nextState: null, rest: chunk.subarray(pos) };
      return { nextState: null, rest: Buffer.concat([Buffer.from([0x1b]), chunk.subarray(pos - 1)]) };
    }
    return { nextState: state, rest: EMPTY_BUFFER };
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
    if (savedNormal || pipe.syncSavedNormalCursor || pipe.heldSavedNormalCursor) {
      pipe.savedNormalCursorStale = true;
      pipe.normalResetGen += 1;
      pipe.syncSavedNormalCursor = false;
      pipe.heldSavedNormalCursor = false;
    }
    if (savedAlt || pipe.syncSavedAltCursor || pipe.heldSavedAltCursor) {
      pipe.savedAltCursorStale = true;
      pipe.altResetGen += 1;
      pipe.syncSavedAltCursor = false;
      pipe.heldSavedAltCursor = false;
    }
    if (touchedNormal || pipe.syncNormalDirty || pipe.heldNormalDirty) {
      pipe.normalBufferDirty = true;
      pipe.normalDirtyGen += 1;
      pipe.syncNormalDirty = false;
      pipe.heldNormalDirty = false;
    }
    if (touchedAlt || pipe.syncAltDirty || pipe.heldAltDirty) {
      pipe.altBufferDirty = true;
      pipe.altDirtyGen += 1;
      pipe.syncAltDirty = false;
      pipe.heldAltDirty = false;
    }
    pipe.syncChunks.length = 0;
    pipe.syncBytes = 0;
    for (const held of pipe.heldOutput.values()) held.length = 0;
  }

  private enterBurst(pipe: PanePipe, now: number): void {
    if (!pipe.burstActive) {
      pipe.burstActive = true;
      pipe.burstStartedAt = now;
      pipe.burstCoolBytes = 0;
      pipe.precedingJoinStale = false;
      // Mode state was already tracked in exact FIFO stream order as chunks
      // arrived; promote any dirty/saved-cursor markers from discarded queues.
      this.promoteDiscardedOutput(pipe, !pipe.altScreen, pipe.altScreen);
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
    this.scanStreamModeChanges(pipe, rawChunk, true);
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
    this.resetVtParser(pipe);
    pipe.utf8Tail.length = 0;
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
        const scanDone = this.scanStreamModeChanges(pipe, completedPart, false);
        if (scanDone.savedCursorDesync && this.options.onBurstSettled) {
          const scanRest = this.scanStreamModeChanges(pipe, openPart, true);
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
        const scanOpen = this.scanStreamModeChanges(pipe, openPart, false);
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
      const scan = this.scanStreamModeChanges(pipe, rawChunk, bursting);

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
    pipe.modeDec.clear();
    pipe.mouseTracking = null;
    pipe.mouseEncoding = null;
    pipe.charsets = [null, null, null, null];
    pipe.gLevel = null;
    pipe.effectiveCharset = null;
    pipe.charsetAliasBank = null;
    pipe.overwrittenCharsetBank = null;
    pipe.charsetGen = 0;
    pipe.savedNormalCharset = null;
    pipe.savedAltCharset = null;
    resetSgr(pipe.sgr);
    pipe.savedNormalSgr = null;
    pipe.savedAltSgr = null;
    pipe.activeHyperlink = null;
    pipe.savedNormalCursorStale = false;
    pipe.savedAltCursorStale = false;
    pipe.syncSavedNormalCursor = false;
    pipe.syncSavedAltCursor = false;
    pipe.heldSavedNormalCursor = false;
    pipe.heldSavedAltCursor = false;
    pipe.vtSyncOpen = false;
    pipe.resetNormalSavedCursor = false;
    pipe.resetAltSavedCursor = false;
    pipe.altScreen = false;
    pipe.altScreenKnown = false;
    pipe.normalBufferDirty = false;
    pipe.altBufferDirty = false;
    pipe.syncNormalDirty = false;
    pipe.syncAltDirty = false;
    pipe.heldNormalDirty = false;
    pipe.heldAltDirty = false;
    pipe.normalDirtyGen = 0;
    pipe.altDirtyGen = 0;
    pipe.normalResetGen = 0;
    pipe.altResetGen = 0;
    pipe.normalScrollRegion = null;
    pipe.altScrollRegion = null;
    this.resetVtParser(pipe);
    pipe.utf8Tail.length = 0;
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
