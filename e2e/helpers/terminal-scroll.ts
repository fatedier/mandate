// Shared by terminal-scroll-routes and terminal-scroll-travel.

/** What the stand-in terminal server sends first: 300 lines of history, and
 *  then the screen a test needs. */
const HISTORY = Array.from({ length: 300 }, (_, i) => `line-${String(i + 1).padStart(3, "0")}`).join("\r\n");
export const SCREENS = {
  normal: HISTORY,
  alternate: `${HISTORY}\r\n\x1b[?1049h\x1b[2J\x1b[HFULL SCREEN VIEW`,
  mouse: `${HISTORY}\r\n\x1b[?1049h\x1b[2J\x1b[HFULL SCREEN VIEW\x1b[?1000h\x1b[?1006h`,
  // X10 reports presses only, never the wheel: as if no mouse was asked for.
  x10: `${HISTORY}\r\n\x1b[?1049h\x1b[2J\x1b[HFULL SCREEN VIEW\x1b[?9h`
} as const;

const INPUT_TOKEN_RE = /\x1b\[<64;\d+;\d+M|\x1b[[O]A/g;

/** Splits WS input frames into individual VT reports or arrows while preserving
 *  any unexpected bytes, so batching multiple reports in one frame keeps the
 *  real report count and catches stray sequences. */
export function inputTokens(inputs: string[]): string[] {
  const tokens: string[] = [];
  for (const data of inputs) {
    if (data.length === 0) {
      tokens.push(`other:${JSON.stringify(data)}`);
      continue;
    }
    let cursor = 0;
    for (const match of data.matchAll(INPUT_TOKEN_RE)) {
      const idx = match.index ?? 0;
      if (idx > cursor) tokens.push(`other:${JSON.stringify(data.slice(cursor, idx))}`);
      tokens.push(match[0].startsWith("\x1b[<64;") ? "wheel-up" : "up-arrow");
      cursor = idx + match[0].length;
    }
    if (cursor < data.length) tokens.push(`other:${JSON.stringify(data.slice(cursor))}`);
  }
  return tokens;
}

/** Each input by what it is, so a count that depends on pixels is not pinned. */
export function kinds(inputs: string[]): string[] {
  return [...new Set(inputTokens(inputs))];
}
