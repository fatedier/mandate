const encoder = new TextEncoder();

/** Hard UTF-8 byte cap per OpenAI Live API append event
 *  (`session.commentary.append`, `session.thinking.append`). Because byte-level
 *  BPE tokenizers map every token to >= 1 UTF-8 byte, <= 500 UTF-8 bytes is a
 *  strict upper bound guaranteeing <= 500 tokens for any ASCII, numeric,
 *  punctuation, CJK, or emoji input without ever splitting a code point.
 *  Empty string returns `[""]` so callers can suppress Live auto-ack with
 *  `thinking.append({ content: "" })`. */
export function splitForLiveAppend(text: string, maxBytes = 500): string[] {
  if (text.length === 0) return [""];
  const cap = Math.max(4, Math.floor(maxBytes));
  const chars = Array.from(text);
  const byteLens = chars.map((ch) => encoder.encode(ch).length);
  const chunks: string[] = [];
  let start = 0;

  while (start < chars.length) {
    let bytes = 0;
    let end = start;
    let lastBreak = -1;

    while (end < chars.length) {
      const ch = chars[end]!;
      const len = byteLens[end]!;
      if (bytes + len > cap && end > start) break;
      bytes += len;
      end += 1;
      if (ch === "\n" || ch === " " || ch === "," || ch === "。" || ch === "！" || ch === "？" || ch === "." || ch === "!" || ch === "?") {
        lastBreak = end;
      }
    }

    // Prefer a natural boundary in the back half of the chunk to keep words/sentences intact.
    if (end < chars.length && lastBreak > start + Math.floor((end - start) / 2)) {
      end = lastBreak;
    }

    chunks.push(chars.slice(start, end).join(""));
    start = end;
  }

  return chunks;
}
