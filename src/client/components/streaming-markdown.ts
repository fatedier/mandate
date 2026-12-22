/**
 * Splits a streaming Markdown document into stable top-level blocks so
 * completed paragraphs, headings, tables, lists, and fenced code blocks above
 * the streaming tail can stay memoized instead of re-parsing the entire
 * transcript on every throttle tick.
 *
 * Conservatively falls back to a single block whenever document-wide
 * definitions (`]:`), container-nested fences, or multiline HTML blocks appear,
 * guaranteeing streaming output stays identical to single-pass Markdown.
 */

const MIN_SPLIT_LENGTH = 200;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const BLANK_LINE_RE = /^[ \t]*$/;
const LIST_MARKER_RE = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const CONTAINER_PREFIX_RE = /^(?:[ \t]*>[ \t]*|[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+|[ \t]+)*/;
// All 7 CommonMark HTML block types (pre/script/style/textarea, comments,
// processing instructions, declarations, CDATA, and block/inline tags such as
// `<details>`) can either span blank lines or consume fences before a blank
// line. Exclude autolinks like `<https://...>` (followed by `:` or `@`).
const HTML_BLOCK_START_RE = /^<(?:\/?[A-Za-z][A-Za-z0-9-]*(?:[\t >/]|$)|!|\?)/;
const ANY_FENCE_START_RE = /^(?:`{3,}|~{3,})/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;

function isClosingFence(line: string, fenceChar: "`" | "~", fenceLen: number): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line.charCodeAt(i) === 32) i++;
  let count = 0;
  while (i + count < line.length && line[i + count] === fenceChar) count++;
  if (count < fenceLen) return false;
  for (let j = i + count; j < line.length; j++) {
    const ch = line.charCodeAt(j);
    if (ch !== 32 && ch !== 9) return false;
  }
  return true;
}

export function splitMarkdownBlocks(text: string): string[] {
  if (text.length < MIN_SPLIT_LENGTH) return [text];
  // Bare carriage returns (`\r` not followed by `\n`) are treated as line
  // breaks by CommonMark; fall back rather than disagreeing on line boundaries.
  if (text.includes("\r") && /\r(?!\n)/.test(text)) return [text];

  const rawLines = text.split("\n");
  const blocks: string[] = [];
  let blockStart = 0;
  let lastContentLine = -1;
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let blockHasList = false;
  let seenBlankAfterContent = false;

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!.endsWith("\r") ? rawLines[i]!.slice(0, -1) : rawLines[i]!;

    if (fenceChar !== null) {
      lastContentLine = i;
      if (isClosingFence(line, fenceChar, fenceLen)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    if (BLANK_LINE_RE.test(line)) {
      if (lastContentLine >= blockStart) seenBlankAfterContent = true;
      continue;
    }

    // Any CommonMark reference link or footnote definition (including
    // indented, blockquote-nested, no-space, or multiline labels) ends its
    // label with `]:`. Fall back to single-pass parsing so links resolve.
    if (line.includes("]:")) {
      return [text];
    }

    const stripped = line.replace(CONTAINER_PREFIX_RE, "");

    // Any CommonMark HTML block (types 1–7) can span blank lines or consume
    // fences before a blank line; fall back to single-pass parsing.
    if (HTML_BLOCK_START_RE.test(stripped)) {
      return [text];
    }

    // Any 4-space/tab indented line outside a fenced code block can be an
    // indented code block (even one whose content begins with `- item`); fall
    // back to single-pass parsing to preserve exact whitespace and list context.
    if (INDENTED_CODE_RE.test(line)) {
      return [text];
    }

    if (seenBlankAfterContent) {
      const startsIndented = line.charCodeAt(0) === 32 || line.charCodeAt(0) === 9;
      const continuesList = blockHasList && LIST_MARKER_RE.test(line);
      if (!startsIndented && !continuesList && lastContentLine >= blockStart) {
        blocks.push(rawLines.slice(blockStart, lastContentLine + 1).join("\n"));
        blockStart = i;
        blockHasList = false;
      }
      seenBlankAfterContent = false;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    // Any indented or container-nested fence (including 1-3 space fences inside
    // lists like `- Example\n  ``` `) can close implicitly when the container
    // ends; only track unambiguous column-0 top-level fences.
    if (ANY_FENCE_START_RE.test(stripped)) {
      const startsAtCol0 = line.charCodeAt(0) !== 32 && line.charCodeAt(0) !== 9;
      if (!fenceMatch || !startsAtCol0 || blockHasList) {
        return [text];
      }
    }

    lastContentLine = i;
    const trimmedLeft = line.trimStart();
    if (LIST_MARKER_RE.test(trimmedLeft)) {
      blockHasList = true;
    }

    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? "";
      // CommonMark forbids backticks in the info string of a backtick fence.
      if (marker[0] === "~" || !info.includes("`")) {
        fenceChar = marker[0] as "`" | "~";
        fenceLen = marker.length;
      }
    }
  }

  const tail = rawLines.slice(blockStart).join("\n");
  if (tail.length > 0 || blocks.length === 0) {
    blocks.push(tail);
  }
  return blocks;
}
