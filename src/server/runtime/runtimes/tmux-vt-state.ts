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

const VT_PREFIX_CAP = 2048;
const EMPTY_BUFFER = Buffer.alloc(0);

export type VtParserState = "ground" | "esc" | "csi" | "osc" | "osc_esc" | "string" | "string_esc";
export type OrphanedVtState = Exclude<VtParserState, "ground" | "esc">;

export interface VtScanContext {
  suppressed: boolean;
  burstActive: boolean;
  hasUndeliveredClients: boolean;
  syncOpen: boolean;
  hasHeldClients: boolean;
}

export interface VtScanResult {
  savedCursorDesync: boolean;
  touchedNormal: boolean;
  touchedAlt: boolean;
  savedNormal: boolean;
  savedAlt: boolean;
}

export interface VtBoundarySnapshot {
  prefix: Buffer | null;
  orphaned: OrphanedVtState | null;
}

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

/** Strips the orphaned tail of an oversized (>VT_PREFIX_CAP) interrupted
 *  sequence for a client until its terminator so stray payload bytes are
 *  never rendered visibly in xterm. */
export function stripOrphanedSequencePrefix(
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

/**
 * Pure VT100/ANSI stream parser and authoritative terminal mode/state tracker
 * for a single tmux pane pipe. Tracks modes, SGR, charsets, OSC 8 hyperlinks,
 * dynamic palette colors, scroll margins, tab stops, saved-cursor staleness,
 * buffer dirty generations, and in-flight VT/UTF-8 boundaries across live and
 * suppressed pipe chunks with zero I/O or timer dependencies.
 */
export class PaneVtState {
  /** Continuous authoritative terminal input/drawing/protocol mode state
   *  tracked in exact FIFO stream order across live and suppressed chunks. */
  private readonly modeDec = new Map<string, string>();
  private mouseTracking: "9" | "1000" | "1002" | "1003" | "off" | null = null;
  private mouseEncoding: "1006" | "1016" | "default" | null = null;
  /** Charset banks G0..G3, active GL shift level (0..3), and effective charset
   *  when restored via DECRC (ESC 8 / CSI u / ?1048l / ?1049l). */
  private charsets: [string | null, string | null, string | null, string | null] = [null, null, null, null];
  private gLevel: 0 | 1 | 2 | 3 | null = null;
  private effectiveCharset: string | null = null;
  /** Substitute bank (0..3) selected by the last recovery paint as active GL
   *  when restoring a DECRC-divergent effective charset. */
  private charsetAliasBank: 0 | 1 | 2 | 3 | null = null;
  /** Bank (0..3) whose client-side designation was overwritten to hold a
   *  DECRC-divergent charset; kept until live designation, reset, or recovery
   *  restores that bank's real designation even if GL shifted away meanwhile. */
  private overwrittenCharsetBank: 0 | 1 | 2 | 3 | null = null;
  private charsetGen = 0;
  private savedNormalCharset: string | null = null;
  private savedAltCharset: string | null = null;
  /** Active SGR rendition attributes and per-buffer saved SGR (ESC 7 / CSI s). */
  private sgr: SgrState = emptySgr();
  private savedNormalSgr: SgrState | null = null;
  private savedAltSgr: SgrState | null = null;
  /** Active OSC 8 hyperlink opener (`\x1b]8;params;uri\x1b\\`). Note: xterm's
   *  DECSC/DECRC does not save or restore `extended.urlId`, so activeHyperlink
   *  is preserved across cursor saves/restores and cleared on RIS/DECSTR. */
  private activeHyperlink: string | null = null;
  /** Dynamic/palette color overrides (OSC 4/104 and OSC 10-12/110-112).
   *  `null` marks an explicit reset (OSC 104;i or 110/111/112); `undefined`
   *  means untouched. Note: RIS does not reset colors in xterm. */
  private readonly paletteColors = new Map<number, string | null>();
  private paletteResetAll = false;
  private specialColors: [string | null | undefined, string | null | undefined, string | null | undefined] = [
    undefined,
    undefined,
    undefined
  ];
  /** Per-buffer saved-cursor staleness: true when a suppressed burst updated
   *  ESC 7 / CSI s / ?1048h / ?1049h so a subsequent live DECRC self-heals
   *  against tmux's authoritative cursor & screen instead of jumping to an
   *  outdated client-side saved position. */
  private savedNormalCursorStale = false;
  private savedAltCursorStale = false;
  private syncSavedNormalCursor = false;
  private syncSavedAltCursor = false;
  private heldSavedNormalCursor = false;
  private heldSavedAltCursor = false;
  private vtSyncOpen = false;
  private resetNormalSavedCursor = false;
  private resetAltSavedCursor = false;
  /** Scroll margins (DECSTBM) per buffer and whether alt-screen transitions
   *  have been observed on this pipe. */
  private altScreen = false;
  private altScreenKnown = false;
  /** Whether a buffer's contents were modified while suppressed (or by a
   *  suppressed RIS) and have not yet been repainted on all viewers, plus
   *  monotonic generation counters so an older capture completing cannot clear
   *  dirty/reset flags set by a newer burst. */
  private normalBufferDirty = false;
  private altBufferDirty = false;
  private syncNormalDirty = false;
  private syncAltDirty = false;
  private heldNormalDirty = false;
  private heldAltDirty = false;
  private normalDirtyGen = 0;
  private altDirtyGen = 0;
  private normalResetGen = 0;
  private altResetGen = 0;
  private normalScrollRegion: ScrollRegion | null = null;
  private altScrollRegion: ScrollRegion | null = null;
  /** Fallback tab stops tracked when tmux omits `tabs=#{pane_tabs}`, and last
   *  known 0-based cursor column from explicit horizontal positioning. */
  private tabStops: Set<number> | "default" | null = null;
  private knownCursorCol: number | null = null;
  /** True immediately after a recovery paint (whose CUP/SGR clears xterm's
   *  `precedingJoinState`) until the next live byte/sequence establishes fresh
   *  parser state; causes an immediately following combining mark or CSI REP
   *  to self-heal against tmux's authoritative screen. */
  private precedingJoinStale = false;
  private vtState: VtParserState = "ground";
  private vtBuf: number[] = [];
  private vtOverflow = false;
  /** Trailing 0..3 bytes of an incomplete multibyte UTF-8 sequence in ground
   *  state so recovery snapshots preserve split characters across TextDecoder
   *  resets. */
  private readonly utf8Tail: number[] = [];

  get isAltScreen(): boolean {
    return this.altScreen;
  }

  get isGround(): boolean {
    return this.vtState === "ground";
  }

  /** Seeds whether the pane is currently in alternate screen before any
   *  in-stream `?1049h/l` transition has been observed on this pipe,
   *  transferring any provisional normal-buffer margins and saved-cursor state
   *  if the pane was already on the alternate screen. */
  syncPaneScreen(altOn: boolean): void {
    if (this.altScreenKnown) return;
    this.altScreen = altOn;
    this.altScreenKnown = true;
    if (altOn) {
      if (this.normalScrollRegion !== null) {
        this.altScrollRegion = this.normalScrollRegion;
        this.normalScrollRegion = null;
      }
      if (this.savedNormalSgr !== null) {
        this.savedAltSgr = this.savedNormalSgr;
        this.savedNormalSgr = null;
      }
      if (this.savedNormalCharset !== null) {
        this.savedAltCharset = this.savedNormalCharset;
        this.savedNormalCharset = null;
      }
      if (this.savedNormalCursorStale) {
        this.savedAltCursorStale = true;
        this.savedNormalCursorStale = false;
      }
      if (this.syncSavedNormalCursor) {
        this.syncSavedAltCursor = true;
        this.syncSavedNormalCursor = false;
      }
      if (this.heldSavedNormalCursor) {
        this.heldSavedAltCursor = true;
        this.heldSavedNormalCursor = false;
      }
      if (this.resetNormalSavedCursor) {
        this.resetAltSavedCursor = true;
        this.altResetGen += 1;
        this.resetNormalSavedCursor = false;
      }
      if (this.normalBufferDirty) {
        this.altBufferDirty = true;
        this.altDirtyGen += 1;
        this.normalBufferDirty = false;
      }
      if (this.syncNormalDirty) {
        this.syncAltDirty = true;
        this.syncNormalDirty = false;
      }
      if (this.heldNormalDirty) {
        this.heldAltDirty = true;
        this.heldNormalDirty = false;
      }
    }
  }

  /** Invalidates cached fallback scroll margins after a terminal resize
   *  (tmux's own `scroll_region_upper`/`lower` remains primary on real tmux). */
  clearScrollMargins(): void {
    this.normalScrollRegion = null;
    this.altScrollRegion = null;
    this.tabStops = null;
    this.knownCursorCol = null;
  }

  markScrollbackRebuilt(): void {
    this.savedNormalCursorStale = true;
  }

  clearPrecedingJoinStale(): void {
    this.precedingJoinStale = false;
  }

  /** Records completion of a recovery paint batch; only clears buffer-dirty and
   *  saved-cursor reset flags for the painted buffer if every affected viewer
   *  received the snapshot AND no newer burst bumped the generation meanwhile. */
  markRecoveryCompleted(info: {
    altOn: boolean;
    rebuiltScrollback: boolean;
    resetSavedCursor: boolean;
    allViewersRepaired: boolean;
    hasUndeliveredClients: boolean;
    generations?: {
      normalDirtyGen: number;
      altDirtyGen: number;
      normalResetGen: number;
      altResetGen: number;
      charsetGen: number;
      clearOverwrittenCharsetBank: boolean;
    };
  }): void {
    this.precedingJoinStale = true;
    this.syncPaneScreen(info.altOn);
    if (info.rebuiltScrollback) {
      this.savedNormalCursorStale = true;
    }
    if (!info.allViewersRepaired || info.hasUndeliveredClients) return;
    const gens = info.generations;
    if (gens?.clearOverwrittenCharsetBank && this.charsetGen === gens.charsetGen) {
      this.overwrittenCharsetBank = null;
    }
    if (info.altOn) {
      if (!gens || this.altDirtyGen === gens.altDirtyGen) {
        this.altBufferDirty = false;
      }
      if (info.resetSavedCursor && (!gens || this.altResetGen === gens.altResetGen)) {
        this.savedAltCursorStale = false;
        this.resetAltSavedCursor = false;
      }
    } else {
      if (!gens || this.normalDirtyGen === gens.normalDirtyGen) {
        this.normalBufferDirty = false;
      }
      if (info.resetSavedCursor && (!gens || this.normalResetGen === gens.normalResetGen)) {
        this.savedNormalCursorStale = false;
        this.resetNormalSavedCursor = false;
      }
    }
  }

  /** Reconciles tmux's authoritative live mode and default-color flags queried
   *  atomically alongside `capture-pane` into the mode tracker so even if tmux
   *  dropped backpressured pipe output on rotation, core modes & fg/bg stay
   *  authoritative. */
  reconcileTmuxModes(modes?: TmuxAuthoritativeModes): void {
    if (!modes) return;
    this.setDecMode("dec:25", modes.cursorVisible ? "\x1b[?25h" : "\x1b[?25l");
    this.setDecMode("dec:7", modes.wraparound ? "\x1b[?7h" : "\x1b[?7l");
    this.setDecMode("dec:6", modes.originMode ? "\x1b[?6h" : "\x1b[?6l");
    this.setDecMode("ansi:4", modes.insertMode ? "\x1b[4h" : "\x1b[4l");
    this.setDecMode("dec:2004", modes.bracketedPaste ? "\x1b[?2004h" : "\x1b[?2004l");
    this.setDecMode("dec:1", modes.appCursorKeys ? "\x1b[?1h" : "\x1b[?1l");
    this.setDecMode("keypad", modes.appKeypad ? "\x1b=" : "\x1b>");
    // Preserve X10 mouse (?9h) if tracked and tmux reports no standard/button/all mode.
    if (modes.mouseTracking !== "off") {
      this.mouseTracking = modes.mouseTracking;
    } else if (this.mouseTracking !== "9") {
      this.mouseTracking = "off";
    }
    if (modes.mouseSgr) {
      this.mouseEncoding = "1006";
    } else if (this.mouseEncoding === "1006") {
      this.mouseEncoding = "default";
    }
    if (modes.fg !== null) {
      this.specialColors[0] = modes.fg;
    } else if (typeof this.specialColors[0] === "string") {
      this.specialColors[0] = null;
    }
    if (modes.bg !== null) {
      this.specialColors[1] = modes.bg;
    } else if (typeof this.specialColors[1] === "string") {
      this.specialColors[1] = null;
    }
  }

  /** Builds the authoritative input, drawing, margin, charset, SGR, and
   *  protocol recovery options for `capturePaneRefresh` burst recovery. */
  buildRecoverySnapshot(
    onPainted: (info: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }) => void
  ): CapturePaneRecoveryOptions {
    const parts: string[] = [];
    for (const [key, seq] of this.modeDec.entries()) {
      if (key === "dec:6") continue;
      parts.push(seq);
    }
    if (this.mouseTracking === "off") {
      parts.push("\x1b[?1000l");
    } else if (this.mouseTracking !== null) {
      parts.push(`\x1b[?${this.mouseTracking}h`);
    }
    if (this.mouseEncoding === "default") {
      parts.push("\x1b[?1006l");
    } else if (this.mouseEncoding !== null) {
      parts.push(`\x1b[?${this.mouseEncoding}h`);
    }
    const charsetDesignators = ["(", ")", "*", "+"] as const;
    const shiftSeqs = ["\x0f", "\x0e", "\x1bn", "\x1bo"] as const;
    for (let i = 0; i < 4; i += 1) {
      const bank = this.charsets[i];
      if (bank !== null) parts.push(`\x1b${charsetDesignators[i]}${bank}`);
    }
    const activeBank = this.gLevel ?? 0;
    if (this.gLevel !== null) parts.push(shiftSeqs[this.gLevel]);
    this.charsetAliasBank = null;
    // If an earlier recovery overwrote a spare bank, emitting all tracked banks
    // above repairs it unless it is null (never explicitly designated -> reset to B).
    // Defer clearing `overwrittenCharsetBank` until `markRecoveryCompleted`
    // confirms the paint succeeded so retries still emit the repair.
    let clearOverwrittenCharsetBank = false;
    if (this.overwrittenCharsetBank !== null) {
      if (this.charsets[this.overwrittenCharsetBank] === null) {
        parts.push(`\x1b${charsetDesignators[this.overwrittenCharsetBank]}B`);
      }
      clearOverwrittenCharsetBank = true;
    }
    if (this.effectiveCharset !== null) {
      const bankCharset = this.charsets[activeBank] ?? "B";
      if (this.effectiveCharset !== bankCharset) {
        // Restore a DECRC-divergent effective charset without overwriting the
        // designated active bank (so SI/SO still switches back to the real
        // active bank designation): prefer a non-active bank already matching
        // effectiveCharset, then an undesignated bank, else a spare non-active bank.
        let targetBank: 0 | 1 | 2 | 3 | null = null;
        for (const candidate of [3, 2, 1, 0] as const) {
          if (candidate === activeBank) continue;
          if (this.charsets[candidate] === this.effectiveCharset) {
            targetBank = candidate;
            break;
          }
        }
        if (targetBank === null) {
          for (const candidate of [3, 2, 1, 0] as const) {
            if (candidate === activeBank) continue;
            if (this.charsets[candidate] === null) {
              targetBank = candidate;
              break;
            }
          }
        }
        if (targetBank === null) {
          targetBank = activeBank === 3 ? 2 : 3;
        }
        if (this.charsets[targetBank] !== this.effectiveCharset) {
          parts.push(`\x1b${charsetDesignators[targetBank]}${this.effectiveCharset}`);
          this.overwrittenCharsetBank = targetBank;
          this.charsetGen += 1;
          clearOverwrittenCharsetBank = false;
        }
        parts.push(shiftSeqs[targetBank]);
        this.charsetAliasBank = targetBank;
      }
    }

    const sgrSeq = serializeSgr(this.sgr);
    if (sgrSeq) parts.push(sgrSeq);
    if (this.activeHyperlink) parts.push(this.activeHyperlink);
    if (this.paletteResetAll) parts.push("\x1b]104\x1b\\");
    for (const [idx, spec] of this.paletteColors.entries()) {
      parts.push(spec === null ? `\x1b]104;${idx}\x1b\\` : `\x1b]4;${idx};${spec}\x1b\\`);
    }
    for (let k = 0; k < 3; k += 1) {
      const spec = this.specialColors[k];
      if (spec === null) parts.push(`\x1b]${110 + k}\x1b\\`);
      else if (typeof spec === "string") parts.push(`\x1b]${10 + k};${spec}\x1b\\`);
    }

    return {
      prePaint: BURST_RECOVERY_PRE_PAINT,
      normalScrollRegion: this.normalScrollRegion ? { ...this.normalScrollRegion } : null,
      altScrollRegion: this.altScrollRegion ? { ...this.altScrollRegion } : null,
      altScreenKnown: this.altScreenKnown,
      tabStops: this.tabStops === "default"
        ? "default"
        : this.tabStops !== null
          ? Array.from(this.tabStops).sort((a, b) => a - b)
          : undefined,
      resetNormalSavedCursor: this.resetNormalSavedCursor,
      resetAltSavedCursor: this.resetAltSavedCursor,
      originMode: this.modeDec.get("dec:6") === "\x1b[?6h",
      wraparound: this.modeDec.get("dec:7") !== "\x1b[?7l",
      generations: {
        normalDirtyGen: this.normalDirtyGen,
        altDirtyGen: this.altDirtyGen,
        normalResetGen: this.normalResetGen,
        altResetGen: this.altResetGen,
        charsetGen: this.charsetGen,
        clearOverwrittenCharsetBank
      },
      postPaint: parts.join(""),
      onPainted
    };
  }

  /** Captures the current incomplete VT escape sequence or UTF-8 multibyte tail
   *  at a recovery paint boundary. */
  captureBoundary(): VtBoundarySnapshot {
    if (this.vtState !== "ground") {
      if (!this.vtOverflow && this.vtBuf.length > 0) {
        return { prefix: Buffer.from(this.vtBuf), orphaned: null };
      }
      return { prefix: null, orphaned: this.vtState === "esc" ? null : this.vtState };
    }
    if (this.utf8Tail.length > 0) {
      return { prefix: Buffer.from(this.utf8Tail), orphaned: null };
    }
    return { prefix: null, orphaned: null };
  }

  retireHeldCursorSaves(hasUndeliveredClients: boolean): void {
    if (this.heldSavedNormalCursor) {
      this.heldSavedNormalCursor = false;
      this.savedNormalCursorStale = hasUndeliveredClients;
    }
    if (this.heldSavedAltCursor) {
      this.heldSavedAltCursor = false;
      this.savedAltCursorStale = hasUndeliveredClients;
    }
    if (this.heldNormalDirty) {
      this.heldNormalDirty = false;
      if (hasUndeliveredClients) {
        this.normalBufferDirty = true;
        this.normalDirtyGen += 1;
      }
    }
    if (this.heldAltDirty) {
      this.heldAltDirty = false;
      if (hasUndeliveredClients) {
        this.altBufferDirty = true;
        this.altDirtyGen += 1;
      }
    }
  }

  retireDeliveredSyncSaves(hasUndeliveredClients: boolean, hasHeldClients: boolean): void {
    if (this.syncSavedNormalCursor) {
      this.syncSavedNormalCursor = false;
      if (hasUndeliveredClients) this.savedNormalCursorStale = true;
      else if (hasHeldClients) this.heldSavedNormalCursor = true;
      else this.savedNormalCursorStale = false;
    }
    if (this.syncSavedAltCursor) {
      this.syncSavedAltCursor = false;
      if (hasUndeliveredClients) this.savedAltCursorStale = true;
      else if (hasHeldClients) this.heldSavedAltCursor = true;
      else this.savedAltCursorStale = false;
    }
    if (this.syncNormalDirty) {
      this.syncNormalDirty = false;
      if (hasUndeliveredClients) {
        this.normalBufferDirty = true;
        this.normalDirtyGen += 1;
      } else if (hasHeldClients) {
        this.heldNormalDirty = true;
      }
    }
    if (this.syncAltDirty) {
      this.syncAltDirty = false;
      if (hasUndeliveredClients) {
        this.altBufferDirty = true;
        this.altDirtyGen += 1;
      } else if (hasHeldClients) {
        this.heldAltDirty = true;
      }
    }
  }

  promoteHeldFlags(): void {
    if (this.heldSavedNormalCursor) {
      this.savedNormalCursorStale = true;
      this.normalResetGen += 1;
      this.heldSavedNormalCursor = false;
    }
    if (this.heldSavedAltCursor) {
      this.savedAltCursorStale = true;
      this.altResetGen += 1;
      this.heldSavedAltCursor = false;
    }
    if (this.heldNormalDirty) {
      this.normalBufferDirty = true;
      this.normalDirtyGen += 1;
      this.heldNormalDirty = false;
    }
    if (this.heldAltDirty) {
      this.altBufferDirty = true;
      this.altDirtyGen += 1;
      this.heldAltDirty = false;
    }
  }

  promoteDiscardedOutput(
    touchedNormal: boolean,
    touchedAlt: boolean,
    savedNormal = false,
    savedAlt = false
  ): void {
    if (savedNormal || this.syncSavedNormalCursor || this.heldSavedNormalCursor) {
      this.savedNormalCursorStale = true;
      this.normalResetGen += 1;
      this.syncSavedNormalCursor = false;
      this.heldSavedNormalCursor = false;
    }
    if (savedAlt || this.syncSavedAltCursor || this.heldSavedAltCursor) {
      this.savedAltCursorStale = true;
      this.altResetGen += 1;
      this.syncSavedAltCursor = false;
      this.heldSavedAltCursor = false;
    }
    if (touchedNormal || this.syncNormalDirty || this.heldNormalDirty) {
      this.normalBufferDirty = true;
      this.normalDirtyGen += 1;
      this.syncNormalDirty = false;
      this.heldNormalDirty = false;
    }
    if (touchedAlt || this.syncAltDirty || this.heldAltDirty) {
      this.altBufferDirty = true;
      this.altDirtyGen += 1;
      this.syncAltDirty = false;
      this.heldAltDirty = false;
    }
  }

  resetParser(clearUtf8Tail = false): void {
    this.vtState = "ground";
    this.vtBuf.length = 0;
    this.vtOverflow = false;
    if (clearUtf8Tail) {
      this.utf8Tail.length = 0;
    }
  }

  resetAll(): void {
    this.modeDec.clear();
    this.mouseTracking = null;
    this.mouseEncoding = null;
    this.charsets = [null, null, null, null];
    this.gLevel = null;
    this.effectiveCharset = null;
    this.charsetAliasBank = null;
    this.overwrittenCharsetBank = null;
    this.charsetGen = 0;
    this.savedNormalCharset = null;
    this.savedAltCharset = null;
    resetSgr(this.sgr);
    this.savedNormalSgr = null;
    this.savedAltSgr = null;
    this.activeHyperlink = null;
    this.paletteColors.clear();
    this.paletteResetAll = false;
    this.specialColors = [undefined, undefined, undefined];
    this.savedNormalCursorStale = false;
    this.savedAltCursorStale = false;
    this.syncSavedNormalCursor = false;
    this.syncSavedAltCursor = false;
    this.heldSavedNormalCursor = false;
    this.heldSavedAltCursor = false;
    this.vtSyncOpen = false;
    this.resetNormalSavedCursor = false;
    this.resetAltSavedCursor = false;
    this.altScreen = false;
    this.altScreenKnown = false;
    this.normalBufferDirty = false;
    this.altBufferDirty = false;
    this.syncNormalDirty = false;
    this.syncAltDirty = false;
    this.heldNormalDirty = false;
    this.heldAltDirty = false;
    this.normalDirtyGen = 0;
    this.altDirtyGen = 0;
    this.normalResetGen = 0;
    this.altResetGen = 0;
    this.normalScrollRegion = null;
    this.altScrollRegion = null;
    this.tabStops = null;
    this.knownCursorCol = null;
    this.precedingJoinStale = false;
    this.resetParser(true);
  }

  /** Fast VT byte-stream scanner run on every pipe chunk in exact arrival order
   *  to track general VT/UTF-8 boundaries and authoritative terminal modes,
   *  SGR, margins, charsets, OSC 8 hyperlinks, and resets without decoding
   *  megabytes of UTF-8. */
  scanStreamModeChanges(chunk: Buffer, ctx: VtScanContext): VtScanResult {
    if (chunk.byteLength === 0) {
      return { savedCursorDesync: false, touchedNormal: false, touchedAlt: false, savedNormal: false, savedAlt: false };
    }
    const { suppressed } = ctx;
    let touchedNormal = !this.altScreen;
    let touchedAlt = this.altScreen;
    const chunkMarks = { savedNormal: false, savedAlt: false };
    this.markBufferDirty(this.altScreen, suppressed, ctx);
    let savedCursorDesync = false;
    let pos = 0;
    const len = chunk.length;
    // Fast-path check for SO/SI once per chunk via native memchr so chunks
    // without charset shifts scan only for ESC (0x1b) in ground state.
    let nextSo = chunk.indexOf(0x0e);
    let nextSi = chunk.indexOf(0x0f);
    while (pos < len) {
      const state = this.vtState;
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
        if (!suppressed && !savedCursorDesync && this.precedingJoinStale) {
          const segmentEnd = earliest === -1 ? len : earliest;
          if (segmentEnd > pos) {
            const status = this.checkLeadingPrecedingJoin(chunk, pos, segmentEnd);
            if (status === "desync") {
              savedCursorDesync = true;
              this.precedingJoinStale = false;
            } else if (status === "resolved") {
              this.precedingJoinStale = false;
            }
          } else if (earliest !== -1 && (kind === "so" || kind === "si")) {
            this.precedingJoinStale = false;
          }
        }
        if (earliest === -1) {
          if (pos < len) this.knownCursorCol = null;
          break;
        }
        if (earliest > pos) this.knownCursorCol = null;
        if (kind === "so") {
          if (this.applyCharsetShift(1, suppressed || savedCursorDesync)) savedCursorDesync = true;
          pos = earliest + 1;
          continue;
        }
        if (kind === "si") {
          if (this.applyCharsetShift(0, suppressed || savedCursorDesync)) savedCursorDesync = true;
          pos = earliest + 1;
          continue;
        }
        this.vtState = "esc";
        this.vtBuf = [0x1b];
        this.vtOverflow = false;
        pos = earliest + 1;
        continue;
      }

      const b = chunk[pos++]!;

      if (state === "esc") {
        if (b === 0x1b) {
          this.vtBuf = [0x1b];
          this.vtOverflow = false;
          continue;
        }
        if (b === 0x18 || b === 0x1a) {
          this.precedingJoinStale = false;
          this.resetParser();
          continue;
        }
        if (b === 0x0e) {
          this.precedingJoinStale = false;
          if (this.applyCharsetShift(1, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b === 0x0f) {
          this.precedingJoinStale = false;
          if (this.applyCharsetShift(0, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b < 0x20) {
          this.precedingJoinStale = false;
          continue;
        }

        if (this.vtBuf.length === 1) {
          if (b === 0x5b) {
            this.vtBuf.push(b);
            this.vtState = "csi";
          } else if (b === 0x5d) {
            this.vtBuf.push(b);
            this.vtState = "osc";
          } else if (b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) {
            this.vtBuf.push(b);
            this.vtState = "string";
          } else if (b === 0x37) {
            this.precedingJoinStale = false;
            this.saveCursorState(suppressed || savedCursorDesync, ctx);
            if (this.altScreen) chunkMarks.savedAlt = true;
            else chunkMarks.savedNormal = true;
            this.resetParser();
          } else if (b === 0x38) {
            this.precedingJoinStale = false;
            this.knownCursorCol = null;
            if (this.restoreCursorState(ctx.burstActive)) savedCursorDesync = true;
            this.resetParser();
          } else if (b === 0x48) {
            this.precedingJoinStale = false;
            // HTS (ESC H): set horizontal tab stop at current column.
            if (this.tabStops instanceof Set && this.knownCursorCol !== null) {
              this.tabStops.add(this.knownCursorCol);
            } else {
              this.tabStops = null;
            }
            this.markBufferDirty(false, suppressed || savedCursorDesync, ctx);
            this.markBufferDirty(true, suppressed || savedCursorDesync, ctx);
            this.resetParser();
          } else if (b === 0x3d) {
            this.precedingJoinStale = false;
            this.setDecMode("keypad", "\x1b=");
            this.resetParser();
          } else if (b === 0x3e) {
            this.precedingJoinStale = false;
            this.setDecMode("keypad", "\x1b>");
            this.resetParser();
          } else if (b === 0x63) {
            this.precedingJoinStale = false;
            this.applyFullReset(suppressed || savedCursorDesync, ctx);
            chunkMarks.savedNormal = true;
            chunkMarks.savedAlt = true;
            this.resetParser();
          } else if (b === 0x6e || b === 0x7d) {
            this.precedingJoinStale = false;
            if (this.applyCharsetShift(2, suppressed || savedCursorDesync)) savedCursorDesync = true;
            this.resetParser();
          } else if (b === 0x6f || b === 0x7c) {
            this.precedingJoinStale = false;
            if (this.applyCharsetShift(3, suppressed || savedCursorDesync)) savedCursorDesync = true;
            this.resetParser();
          } else if (b === 0x7e) {
            this.precedingJoinStale = false;
            if (this.applyCharsetShift(1, suppressed || savedCursorDesync)) savedCursorDesync = true;
            this.resetParser();
          } else if (b >= 0x20 && b <= 0x2f) {
            this.pushVtByte(b);
          } else {
            this.precedingJoinStale = false;
            this.resetParser();
          }
          continue;
        }

        if (b >= 0x20 && b <= 0x2f) {
          this.pushVtByte(b);
        } else if (b >= 0x30 && b <= 0x7e) {
          this.precedingJoinStale = false;
          if (!this.vtOverflow && this.vtBuf.length === 2) {
            const inter = this.vtBuf[1];
            const ch = String.fromCharCode(b);
            let designatedBank: 0 | 1 | 2 | 3 | null = null;
            if (inter === 0x28) {
              this.charsets[0] = ch;
              designatedBank = 0;
            } else if (inter === 0x29 || inter === 0x2d) {
              this.charsets[1] = ch;
              designatedBank = 1;
            } else if (inter === 0x2a || inter === 0x2e) {
              this.charsets[2] = ch;
              designatedBank = 2;
            } else if (inter === 0x2b || inter === 0x2f) {
              this.charsets[3] = ch;
              designatedBank = 3;
            } else if (inter === 0x25 && (b === 0x40 || b === 0x47)) {
              this.charsets[0] = "B";
              if (this.applyCharsetShift(0, suppressed || savedCursorDesync)) savedCursorDesync = true;
            }
            if (designatedBank !== null) {
              const activeBank = this.gLevel ?? 0;
              if (designatedBank === activeBank) {
                this.effectiveCharset = null;
                if (!suppressed && this.charsetAliasBank !== null) {
                  this.charsetAliasBank = null;
                  savedCursorDesync = true;
                }
              } else if (!suppressed && this.charsetAliasBank === designatedBank) {
                // Live designation updated the bank currently aliased on the
                // client for a DECRC-divergent charset: resync so the client's
                // effective charset stays intact while this bank takes `ch`.
                this.charsetAliasBank = null;
                this.overwrittenCharsetBank = null;
                savedCursorDesync = true;
              } else if (!suppressed && this.overwrittenCharsetBank === designatedBank) {
                // Live designation overwrote the stale bank directly while GL
                // is elsewhere, repairing xterm's bank slot cleanly.
                this.overwrittenCharsetBank = null;
              }
            }
          }
          this.resetParser();
        } else {
          this.resetParser();
        }
        continue;
      }

      if (state === "csi") {
        if (b === 0x1b) {
          this.vtState = "esc";
          this.vtBuf = [0x1b];
          this.vtOverflow = false;
          continue;
        }
        if (b === 0x18 || b === 0x1a) {
          this.precedingJoinStale = false;
          this.resetParser();
          continue;
        }
        if (b === 0x0e) {
          this.precedingJoinStale = false;
          if (this.applyCharsetShift(1, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b === 0x0f) {
          this.precedingJoinStale = false;
          if (this.applyCharsetShift(0, suppressed || savedCursorDesync)) savedCursorDesync = true;
          continue;
        }
        if (b < 0x20 || b === 0x7f) {
          if (b < 0x20) this.precedingJoinStale = false;
          continue;
        }
        if (b >= 0x20 && b <= 0x3f) {
          this.pushVtByte(b);
          continue;
        }
        if (b >= 0x40 && b <= 0x7e) {
          if (this.dispatchCsiMode(b, suppressed || savedCursorDesync, chunkMarks, ctx)) {
            savedCursorDesync = true;
          }
          this.precedingJoinStale = false;
          if (this.altScreen) touchedAlt = true;
          else touchedNormal = true;
        } else {
          this.precedingJoinStale = false;
        }
        this.resetParser();
        continue;
      }

      if (state === "osc" || state === "string") {
        if (state === "osc" && b === 0x07) {
          this.precedingJoinStale = false;
          this.dispatchOsc(false);
          this.resetParser();
          continue;
        }
        if (b === 0x18 || b === 0x1a) {
          this.precedingJoinStale = false;
          this.resetParser();
          continue;
        }
        if (b === 0x1b) {
          this.pushVtByte(b);
          this.vtState = state === "osc" ? "osc_esc" : "string_esc";
          continue;
        }
        this.pushVtByte(b);
        continue;
      }

      // state === "osc_esc" || state === "string_esc"
      if (b === 0x5c) {
        this.precedingJoinStale = false;
        if (state === "osc_esc") this.dispatchOsc(true);
        this.resetParser();
      } else {
        // ESC inside OSC/DCS/APC not followed by '\' aborts the string and
        // starts a new ESC sequence with `b`.
        this.vtState = "esc";
        this.vtBuf = [0x1b];
        this.vtOverflow = false;
        pos -= 1;
      }
    }
    this.updateUtf8Tail(chunk);
    return {
      savedCursorDesync,
      touchedNormal,
      touchedAlt,
      savedNormal: chunkMarks.savedNormal,
      savedAlt: chunkMarks.savedAlt
    };
  }

  private setDecMode(key: string, seq: string): void {
    // Delete before set so iteration order reflects most-recent update order.
    this.modeDec.delete(key);
    this.modeDec.set(key, seq);
  }

  private pushVtByte(byte: number): void {
    if (this.vtOverflow) return;
    if (this.vtBuf.length < VT_PREFIX_CAP) {
      this.vtBuf.push(byte);
    } else {
      this.vtOverflow = true;
    }
  }

  /** Applies xterm's `coreService.reset()` default modes + charset + SGR reset
   *  so a suppressed reset explicitly restores viewers back to default state
   *  rather than leaving earlier modes stuck enabled. */
  private applyCoreModeReset(): void {
    this.setDecMode("ansi:4", "\x1b[4l");
    this.setDecMode("dec:1", "\x1b[?1l");
    this.setDecMode("dec:6", "\x1b[?6l");
    this.setDecMode("dec:7", "\x1b[?7h");
    this.setDecMode("dec:45", "\x1b[?45l");
    this.setDecMode("dec:1004", "\x1b[?1004l");
    this.setDecMode("dec:2004", "\x1b[?2004l");
    this.setDecMode("keypad", "\x1b>");
    this.setDecMode("cursor-style", "\x1b[0 q");
    this.charsets = ["B", "B", "B", "B"];
    this.gLevel = 0;
    this.effectiveCharset = null;
    this.activeHyperlink = null;
    resetSgr(this.sgr);
  }

  private markBufferDirty(alt: boolean, suppressed: boolean, ctx: VtScanContext): void {
    if (suppressed || ctx.hasUndeliveredClients) {
      if (alt) {
        this.altBufferDirty = true;
        this.altDirtyGen += 1;
      } else {
        this.normalBufferDirty = true;
        this.normalDirtyGen += 1;
      }
    } else if (ctx.syncOpen || this.vtSyncOpen) {
      if (alt) this.syncAltDirty = true;
      else this.syncNormalDirty = true;
    } else if (ctx.hasHeldClients) {
      if (alt) this.heldAltDirty = true;
      else this.heldNormalDirty = true;
    }
  }

  private saveCursorState(suppressed: boolean, ctx: VtScanContext): void {
    const activeCharset = this.effectiveCharset ?? this.charsets[this.gLevel ?? 0] ?? "B";
    if (this.altScreen) {
      this.savedAltSgr = cloneSgr(this.sgr);
      this.savedAltCharset = activeCharset;
      this.resetAltSavedCursor = false;
      this.altResetGen += 1;
      if (suppressed || ctx.hasUndeliveredClients) {
        this.savedAltCursorStale = true;
      } else if (ctx.syncOpen || this.vtSyncOpen) {
        this.syncSavedAltCursor = true;
      } else if (ctx.hasHeldClients) {
        this.heldSavedAltCursor = true;
      } else {
        this.savedAltCursorStale = false;
      }
    } else {
      this.savedNormalSgr = cloneSgr(this.sgr);
      this.savedNormalCharset = activeCharset;
      this.resetNormalSavedCursor = false;
      this.normalResetGen += 1;
      if (suppressed || ctx.hasUndeliveredClients) {
        this.savedNormalCursorStale = true;
      } else if (ctx.syncOpen || this.vtSyncOpen) {
        this.syncSavedNormalCursor = true;
      } else if (ctx.hasHeldClients) {
        this.heldSavedNormalCursor = true;
      } else {
        this.savedNormalCursorStale = false;
      }
    }
  }

  /** Updates SGR and effective charset from saved state (matching xterm's
   *  DECRC, which preserves active OSC 8 hyperlinks); returns true when a live
   *  DECRC references a stale saved cursor so the caller can self-heal. */
  private restoreCursorState(burstActive: boolean): boolean {
    const savedSgr = this.altScreen ? this.savedAltSgr : this.savedNormalSgr;
    const savedCharset = this.altScreen ? this.savedAltCharset : this.savedNormalCharset;
    if (savedSgr) this.sgr = cloneSgr(savedSgr);
    if (savedCharset !== null) this.effectiveCharset = savedCharset;
    const stale = this.altScreen ? this.savedAltCursorStale : this.savedNormalCursorStale;
    return !burstActive && stale;
  }

  /** DECSTR (`CSI ! p`): matches xterm `softReset()` (core modes + cursor
   *  visible + charset + active buffer scroll margins + SGR + saved cursor
   *  reset to (0, 0), preserving mouse protocol/encoding). */
  private applySoftReset(suppressed: boolean, ctx: VtScanContext): void {
    this.applyCoreModeReset();
    this.charsetAliasBank = null;
    this.overwrittenCharsetBank = null;
    this.charsetGen = 0;
    this.setDecMode("dec:25", "\x1b[?25h");
    const undelivered = suppressed || ctx.hasUndeliveredClients;
    if (this.altScreen) {
      this.altScrollRegion = null;
      this.savedAltSgr = emptySgr();
      this.savedAltCharset = "B";
      this.syncSavedAltCursor = false;
      this.heldSavedAltCursor = false;
      if (undelivered) {
        this.savedAltCursorStale = true;
        this.resetAltSavedCursor = true;
        this.altResetGen += 1;
      } else if (ctx.syncOpen || this.vtSyncOpen) {
        this.syncSavedAltCursor = true;
        this.resetAltSavedCursor = true;
        this.altResetGen += 1;
      } else if (ctx.hasHeldClients) {
        this.heldSavedAltCursor = true;
        this.resetAltSavedCursor = true;
        this.altResetGen += 1;
      } else {
        this.savedAltCursorStale = false;
        this.resetAltSavedCursor = false;
      }
    } else {
      this.normalScrollRegion = null;
      this.savedNormalSgr = emptySgr();
      this.savedNormalCharset = "B";
      this.syncSavedNormalCursor = false;
      this.heldSavedNormalCursor = false;
      if (undelivered) {
        this.savedNormalCursorStale = true;
        this.resetNormalSavedCursor = true;
        this.normalResetGen += 1;
      } else if (ctx.syncOpen || this.vtSyncOpen) {
        this.syncSavedNormalCursor = true;
        this.resetNormalSavedCursor = true;
        this.normalResetGen += 1;
      } else if (ctx.hasHeldClients) {
        this.heldSavedNormalCursor = true;
        this.resetNormalSavedCursor = true;
        this.normalResetGen += 1;
      } else {
        this.savedNormalCursorStale = false;
        this.resetNormalSavedCursor = false;
      }
    }
  }

  /** RIS (`ESC c`): matches xterm `fullReset()` (core modes + charset + both
   *  buffers' scroll margins + SGR + saved cursor + mouse protocol/encoding).
   *  When suppressed, marks both buffers' saved cursors stale so an unpainted
   *  buffer (e.g. RIS + ?1047h) still self-heals on later DECRC. */
  private applyFullReset(suppressed: boolean, ctx: VtScanContext): void {
    this.applyCoreModeReset();
    this.charsetAliasBank = null;
    this.overwrittenCharsetBank = null;
    this.charsetGen = 0;
    this.altScreen = false;
    this.altScreenKnown = true;
    this.normalScrollRegion = null;
    this.altScrollRegion = null;
    this.tabStops = "default";
    this.knownCursorCol = 0;
    this.savedNormalSgr = emptySgr();
    this.savedAltSgr = emptySgr();
    this.savedNormalCharset = "B";
    this.savedAltCharset = "B";
    this.syncSavedNormalCursor = false;
    this.syncSavedAltCursor = false;
    this.heldSavedNormalCursor = false;
    this.heldSavedAltCursor = false;
    const undelivered = suppressed || ctx.hasUndeliveredClients;
    if (undelivered) {
      this.normalBufferDirty = true;
      this.altBufferDirty = true;
      this.normalDirtyGen += 1;
      this.altDirtyGen += 1;
      this.savedNormalCursorStale = true;
      this.savedAltCursorStale = true;
      this.resetNormalSavedCursor = true;
      this.resetAltSavedCursor = true;
      this.normalResetGen += 1;
      this.altResetGen += 1;
    } else if (ctx.syncOpen || this.vtSyncOpen) {
      this.syncNormalDirty = true;
      this.syncAltDirty = true;
      this.syncSavedNormalCursor = true;
      this.syncSavedAltCursor = true;
      this.resetNormalSavedCursor = true;
      this.resetAltSavedCursor = true;
      this.normalResetGen += 1;
      this.altResetGen += 1;
    } else if (ctx.hasHeldClients) {
      this.heldNormalDirty = true;
      this.heldAltDirty = true;
      this.heldSavedNormalCursor = true;
      this.heldSavedAltCursor = true;
      this.resetNormalSavedCursor = true;
      this.resetAltSavedCursor = true;
      this.normalResetGen += 1;
      this.altResetGen += 1;
    } else {
      this.savedNormalCursorStale = false;
      this.savedAltCursorStale = false;
      this.resetNormalSavedCursor = false;
      this.resetAltSavedCursor = false;
    }
    this.mouseTracking = "off";
    this.mouseEncoding = "default";
    if (this.modeDec.has("kitty-kbd")) {
      this.setDecMode("kitty-kbd", "\x1b[<u");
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
    finalByte: number,
    suppressed: boolean,
    chunkMarks: { savedNormal: boolean; savedAlt: boolean },
    ctx: VtScanContext
  ): boolean {
    if (this.vtOverflow || this.vtBuf.length < 2) return false;
    const body = Buffer.from(this.vtBuf.slice(2)).toString("ascii");

    // SGR rendition: CSI ... m
    if (finalByte === 0x6d && /^[0-9;:]*$/.test(body)) {
      this.applySgr(this.sgr, body);
      return false;
    }

    // DECSTBM scroll margins: CSI Pt ; Pb r
    if (finalByte === 0x72 && /^[0-9;]*$/.test(body)) {
      const parts = body.split(";");
      const top = Number.parseInt(parts[0] || "1", 10) || 1;
      const bottom = parts.length >= 2 ? (Number.parseInt(parts[1] || "0", 10) || 0) : 0;
      if (bottom > 0 && bottom <= top) return false;
      const region: ScrollRegion | null = top === 1 && bottom === 0 ? null : { top, bottom };
      if (this.altScreen) this.altScrollRegion = region;
      else this.normalScrollRegion = region;
      this.knownCursorCol = 0;
      return false;
    }

    // CHA (CSI Pn G) / HPA (CSI Pn `): explicit 1-based column positioning.
    if ((finalByte === 0x47 || finalByte === 0x60) && /^[0-9]*$/.test(body)) {
      this.knownCursorCol = Math.max(0, (Number.parseInt(body || "1", 10) || 1) - 1);
      return false;
    }

    // CUP (CSI Pr ; Pc H) / HVP (CSI Pr ; Pc f): explicit 1-based row/col positioning.
    if ((finalByte === 0x48 || finalByte === 0x66) && /^[0-9;]*$/.test(body)) {
      const parts = body.split(";");
      this.knownCursorCol = Math.max(0, (Number.parseInt(parts[1] || "1", 10) || 1) - 1);
      return false;
    }

    // TBC (CSI Ps g): tab-stop clear (0 = current column, 3 = all stops).
    if (finalByte === 0x67 && /^[0-9]*$/.test(body)) {
      const mode = body === "" ? 0 : Number.parseInt(body, 10);
      if (mode === 3) {
        this.tabStops = new Set();
        this.markBufferDirty(false, suppressed, ctx);
        this.markBufferDirty(true, suppressed, ctx);
      } else if (mode === 0) {
        if (this.tabStops instanceof Set && this.knownCursorCol !== null) {
          this.tabStops.delete(this.knownCursorCol);
        } else {
          this.tabStops = null;
        }
        this.markBufferDirty(false, suppressed, ctx);
        this.markBufferDirty(true, suppressed, ctx);
      }
      return false;
    }

    // DECST8C (CSI ? 5 W): reset tab stops to every 8 columns.
    if (finalByte === 0x57 && body === "?5") {
      this.tabStops = "default";
      this.markBufferDirty(false, suppressed, ctx);
      this.markBufferDirty(true, suppressed, ctx);
      return false;
    }

    // REP (CSI Ps b): repeat preceding graphic character. If xterm's
    // `precedingJoinState` was cleared by a recovery paint right before this
    // sequence, self-heal against tmux's authoritative screen.
    if (finalByte === 0x62 && /^[0-9]*$/.test(body)) {
      this.knownCursorCol = null;
      const desync = !suppressed && this.precedingJoinStale;
      this.precedingJoinStale = false;
      return desync;
    }

    // ANSI save/restore cursor: CSI s / CSI u (no params/prefix)
    if (finalByte === 0x73 && body === "") {
      this.saveCursorState(suppressed, ctx);
      if (this.altScreen) chunkMarks.savedAlt = true;
      else chunkMarks.savedNormal = true;
      return false;
    }
    if (finalByte === 0x75 && body === "") {
      this.knownCursorCol = null;
      return this.restoreCursorState(ctx.burstActive);
    }

    // DECSTR: CSI ! p (optional numeric params before !)
    if (finalByte === 0x70 && body.endsWith("!") && /^[0-9;]*!$/.test(body)) {
      this.applySoftReset(suppressed, ctx);
      if (this.altScreen) chunkMarks.savedAlt = true;
      else chunkMarks.savedNormal = true;
      return false;
    }

    // DECSCUSR: CSI Ps SP q
    if (finalByte === 0x71 && body.endsWith(" ")) {
      const numStr = body.slice(0, -1);
      if (/^[0-9]*$/.test(numStr)) {
        const num = numStr === "" ? 1 : Number.parseInt(numStr, 10);
        if (num >= 0 && num <= 6) {
          this.setDecMode("cursor-style", `\x1b[${numStr} q`);
        }
      }
      return false;
    }

    // Kitty keyboard protocol: CSI > ... u / CSI < ... u / CSI = ... u
    if (finalByte === 0x75 && body.length >= 1) {
      const prefix = body[0]!;
      if ((prefix === ">" || prefix === "<" || prefix === "=") && /^[0-9;]*$/.test(body.slice(1))) {
        this.setDecMode("kitty-kbd", `\x1b[${body}u`);
      }
      return false;
    }

    if (finalByte !== 0x68 && finalByte !== 0x6c) {
      this.knownCursorCol = null;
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
          this.setDecMode(`dec:${num}`, `\x1b[?${num}${suffix}`);
        } else if (num === 66) {
          this.setDecMode("keypad", enabled ? "\x1b=" : "\x1b>");
        } else if (num === 2 && enabled) {
          this.charsets = ["B", "B", "B", "B"];
          this.effectiveCharset = null;
          this.overwrittenCharsetBank = null;
          if (!suppressed && this.charsetAliasBank !== null) {
            this.charsetAliasBank = null;
            desync = true;
          }
        } else if (num === 1048) {
          if (enabled) {
            this.saveCursorState(suppressed || desync, ctx);
            if (this.altScreen) chunkMarks.savedAlt = true;
            else chunkMarks.savedNormal = true;
          } else if (this.restoreCursorState(ctx.burstActive)) {
            desync = true;
          }
        } else if (num === 47 || num === 1047 || num === 1049) {
          if (enabled) {
            if (num === 1049) {
              this.saveCursorState(suppressed || desync, ctx);
              if (this.altScreen) chunkMarks.savedAlt = true;
              else chunkMarks.savedNormal = true;
            }
            this.altScreen = true;
            this.altScreenKnown = true;
            this.markBufferDirty(true, suppressed || desync, ctx);
            if (!(suppressed || desync) && this.altBufferDirty) desync = true;
          } else {
            // If the first alt-screen sequence seen on this pipe is an exit,
            // the pane was already in alternate screen when attached, so any
            // provisional margins/saved-cursor state belonged to the alternate
            // buffer, not normal.
            if (!this.altScreenKnown) {
              this.normalScrollRegion = null;
              this.savedNormalSgr = null;
              this.savedNormalCharset = null;
              this.savedNormalCursorStale = false;
              this.syncSavedNormalCursor = false;
              this.heldSavedNormalCursor = false;
              this.resetNormalSavedCursor = false;
              this.normalBufferDirty = false;
              this.syncNormalDirty = false;
              this.heldNormalDirty = false;
            }
            this.altScreen = false;
            this.altScreenKnown = true;
            this.altScrollRegion = null;
            this.altBufferDirty = false;
            this.syncAltDirty = false;
            this.heldAltDirty = false;
            this.markBufferDirty(false, suppressed || desync, ctx);
            if (!(suppressed || desync) && this.normalBufferDirty) desync = true;
            if (num === 1049 && this.restoreCursorState(ctx.burstActive)) desync = true;
          }
        } else if (num === 2026) {
          this.vtSyncOpen = enabled;
          if (enabled) this.markBufferDirty(this.altScreen, suppressed || desync, ctx);
        } else if (MOUSE_TRACKING_MODES.has(num)) {
          this.mouseTracking = enabled ? (String(num) as "9" | "1000" | "1002" | "1003") : "off";
        } else if (MOUSE_ENCODING_MODES.has(num)) {
          this.mouseEncoding = enabled ? (String(num) as "1006" | "1016") : "default";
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
          this.setDecMode(`ansi:${num}`, `\x1b[${num}${suffix}`);
        }
      }
    }
    return false;
  }

  /** Updates the O(1) trailing incomplete multibyte UTF-8 sequence (0..3 bytes)
   *  when the VT parser finishes a chunk in ground state. */
  private updateUtf8Tail(chunk: Buffer): void {
    if (this.vtState !== "ground") {
      this.utf8Tail.length = 0;
      return;
    }
    // Only the last 4 bytes of (previous utf8Tail + chunk) can form an
    // incomplete 2..4 byte UTF-8 sequence at the end of the stream.
    const takeFromChunk = Math.min(chunk.length, 4);
    const tail: number[] = [];
    if (takeFromChunk < 4 && this.utf8Tail.length > 0) {
      const keepPrev = Math.min(this.utf8Tail.length, 4 - takeFromChunk);
      for (let i = this.utf8Tail.length - keepPrev; i < this.utf8Tail.length; i += 1) {
        tail.push(this.utf8Tail[i]!);
      }
    }
    for (let i = chunk.length - takeFromChunk; i < chunk.length; i += 1) {
      tail.push(chunk[i]!);
    }

    this.utf8Tail.length = 0;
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
          for (let k = idx; k < n; k += 1) this.utf8Tail.push(tail[k]!);
        }
      }
      return;
    }
  }

  private dispatchOsc(stripTrailingEsc: boolean): void {
    if (this.vtOverflow || this.vtBuf.length < 3) return;
    if (this.vtBuf[0] !== 0x1b || this.vtBuf[1] !== 0x5d) return;
    const end = stripTrailingEsc && this.vtBuf[this.vtBuf.length - 1] === 0x1b
      ? this.vtBuf.length - 1
      : this.vtBuf.length;
    const raw = Buffer.from(this.vtBuf.slice(2, end)).toString("utf8");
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
        this.activeHyperlink = `\x1b]8;${data}\x1b\\`;
      } else if (params === "") {
        this.activeHyperlink = null;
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
          this.paletteColors.set(idx, spec);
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
          this.specialColors[slot] = spec;
        }
      }
      return;
    }

    // OSC 104 reset indexed palette colors (empty resets all 0..255).
    if (oscNum === 104) {
      if (data === "") {
        this.paletteColors.clear();
        this.paletteResetAll = true;
      } else {
        for (const idxStr of data.split(";")) {
          if (!/^\d+$/.test(idxStr)) continue;
          const idx = Number.parseInt(idxStr, 10);
          if (idx >= 0 && idx <= 255) this.paletteColors.set(idx, null);
        }
      }
      return;
    }

    // OSC 110/111/112 reset default fg / bg / cursor color.
    if (oscNum === 110) this.specialColors[0] = null;
    else if (oscNum === 111) this.specialColors[1] = null;
    else if (oscNum === 112) this.specialColors[2] = null;
  }

  private checkLeadingPrecedingJoin(
    chunk: Buffer,
    start: number,
    end: number
  ): "desync" | "resolved" | "pending" {
    const prefix = start === 0 ? this.utf8Tail : [];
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

  private applyCharsetShift(level: 0 | 1 | 2 | 3, suppressed: boolean): boolean {
    this.gLevel = level;
    this.effectiveCharset = null;
    this.charsetAliasBank = null;
    // If live output shifts into a bank whose client-side designation was
    // overwritten by an earlier recovery paint (even after visiting another
    // bank like G0 first), keep overwrittenCharsetBank intact until
    // buildRecoverySnapshot emits the bank's restoration and clears it.
    return !suppressed && this.overwrittenCharsetBank === level;
  }
}
