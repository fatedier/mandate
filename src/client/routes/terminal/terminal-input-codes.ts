export interface TerminalModifiers {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export function xtermModifierParam(mods: TerminalModifiers): number {
  return 1 + (mods.shift ? 1 : 0) + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);
}

export function controlCodeFromInput(data: string): string | null {
  if (data.length !== 1) return null;
  const code = data.toUpperCase().charCodeAt(0);
  if (code >= 65 && code <= 90) return String.fromCharCode(code - 64);
  if (data === "@" || data === " ") return "\x00";
  if (data === "[") return "\x1b";
  if (data === "\\") return "\x1c";
  if (data === "]") return "\x1d";
  if (data === "^") return "\x1e";
  if (data === "/" || data === "_") return "\x1f";
  return null;
}

const DIGITS_ONLY = /^\d+$/;
const PASSIVE_CSI_REPLY = /^[?>]?[\d;]*(?:c|R|n|\$y)$/;

/** True for xterm.js automatic replies to terminal queries (DA/CPR/DSR/DECRPM/OSC/DCS). */
export function isPassiveTerminalReply(data: string): boolean {
  if (data.length < 3 || !data.startsWith("\x1b")) return false;
  const second = data[1];
  if (second === "]" || second === "P") return true;
  if (second === "[") return PASSIVE_CSI_REPLY.test(data.slice(2));
  return false;
}

/** Apply active mobile terminal modifiers to raw input from xterm or the extra keys bar. */
export function applyTerminalModifiers(data: string, mods: TerminalModifiers): string {
  if (!data || (!mods.ctrl && !mods.alt && !mods.shift)) return data;
  if (isPassiveTerminalReply(data)) return data;
  const mod = xtermModifierParam(mods);

  if (data === "\r" || data === "\n") {
    if (mods.alt && !mods.ctrl && !mods.shift) return "\x1b\r";
    return `\x1b[13;${mod}u`;
  }
  if (data === "\t") {
    if (mods.shift && !mods.ctrl && !mods.alt) return "\x1b[Z";
    if (mods.alt && !mods.ctrl && !mods.shift) return "\x1b\t";
    return `\x1b[9;${mod}u`;
  }
  if (data === "\x1b") return mods.alt ? "\x1b\x1b" : data;

  if (data.startsWith("\x1b[") || data.startsWith("\x1bO")) {
    const isSs3 = data.startsWith("\x1bO");
    const body = data.slice(2);
    const validFinals = isSs3 ? "ABCDHFPQRS" : "ABCDHF";
    if (body.length === 1 && validFinals.includes(body)) {
      if (mods.alt && !mods.ctrl && !mods.shift) {
        if (body === "D") return "\x1bb";
        if (body === "C") return "\x1bf";
      }
      return `\x1b[1;${mod}${body}`;
    }
    if (!isSs3 && body.endsWith("~")) {
      const codeStr = body.slice(0, -1);
      if (codeStr.length > 0 && DIGITS_ONLY.test(codeStr)) {
        return `\x1b[${codeStr};${mod}~`;
      }
    }
  }

  if (data.length === 1) {
    const code = data.charCodeAt(0);
    const isAsciiLetter = (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (mods.ctrl && mods.shift && isAsciiLetter) {
      // Kitty / CSI-u uses the lowercase unshifted codepoint with modifier bitmask.
      return `\x1b[${data.toLowerCase().charCodeAt(0)};${mod}u`;
    }
    if (mods.ctrl) {
      const ctrlChar = controlCodeFromInput(data);
      if (ctrlChar !== null) return mods.alt ? `\x1b${ctrlChar}` : ctrlChar;
    }
    let outgoing = data;
    if (mods.shift && isAsciiLetter) outgoing = data.toUpperCase();
    if (mods.alt) outgoing = `\x1b${outgoing}`;
    return outgoing;
  }

  return data;
}
