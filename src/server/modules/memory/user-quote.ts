/** The fewest characters, after normalising, that count as the user's words.
 *  "ok" or "yes" is agreement, not a statement a memory can rest on. */
export const MIN_USER_QUOTE_CHARS = 4;

/** Full- and half-width forms alike (NFKC), whitespace collapsed, lower case:
 *  a quote copied from the transcript should match however the model
 *  re-spaced or re-cased it. */
export function normalizeQuoteText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** A message the user wrote, and when. */
export interface UserStatement {
  text: string;
  at: string;
}

/** Enclosing quote pairs models frequently wrap around a verbatim quote. */
const OUTER_QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["＂", "＂"],
  ["＇", "＇"]
];

const WORD_CHAR = /[\p{L}\p{N}]/u;

function isIntraWordApostrophe(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length - 1) return false;
  return WORD_CHAR.test(text[index - 1]!) && WORD_CHAR.test(text[index + 1]!);
}

function isPluralPossessiveApostrophe(text: string, index: number, followQuote: string, endExclusive: number): boolean {
  if (index <= 0 || index >= endExclusive - 1) return false;
  const prev = text[index - 1]!;
  const next = text[index + 1]!;
  return (prev === "s" || prev === "S")
    && /\s/.test(next)
    && !text.slice(index + 1, endExclusive).includes(followQuote);
}

function isWrappedByPair(text: string, open: string, close: string): boolean {
  if (text.length < open.length + close.length || !text.startsWith(open) || !text.endsWith(close)) {
    return false;
  }
  if (open === close) {
    // Reject separate quoted fragments like `"production" and "staging"` so
    // stripping outer quotes cannot drop meaningful word boundaries.
    const isSingleQuote = open === "'" || open === "＇";
    for (let i = 1; i < text.length - 1; i += 1) {
      if (text[i] !== open) continue;
      if (
        isSingleQuote
        && (isIntraWordApostrophe(text, i) || isPluralPossessiveApostrophe(text, i, open, text.length - 1))
      ) {
        continue;
      }
      return false;
    }
    return true;
  }
  // Ensure the opening quote pairs with the closing quote at the very end
  // rather than closing earlier (e.g. `「a」和「b」` is not one outer wrap).
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      if (
        close === "’"
        && (isIntraWordApostrophe(text, i)
          || (depth === 1 && isPluralPossessiveApostrophe(text, i, open, text.length)))
      ) {
        continue;
      }
      depth -= 1;
      if (depth === 0 && i < text.length - 1) return false;
    }
  }
  return depth === 0;
}

function quoteVariants(quote: string): Array<{ raw: string; normalized: string }> {
  const variants: Array<{ raw: string; normalized: string }> = [];
  let current = quote.trim();
  const push = (value: string) => {
    const normalized = normalizeQuoteText(value);
    if (normalized.length < MIN_USER_QUOTE_CHARS) return;
    if (variants.some((variant) => variant.normalized === normalized)) return;
    variants.push({ raw: value, normalized });
  };
  push(current);
  while (current.length >= 2) {
    const pair = OUTER_QUOTE_PAIRS.find(([open, close]) => isWrappedByPair(current, open, close));
    if (!pair) break;
    current = current.slice(pair[0].length, current.length - pair[1].length).trim();
    push(current);
  }
  return variants;
}

/** The exact (or outer-quote-unwrapped) text of `quote` that appears in `text`,
 *  or null when none of its valid variants appears. */
export function matchedUserQuote(quote: string, text: string): string | null {
  const variants = quoteVariants(quote);
  if (variants.length === 0) return null;
  const hay = normalizeQuoteText(text);
  for (const variant of variants) {
    if (hay.includes(variant.normalized)) return variant.raw;
  }
  return null;
}

/** Whether a message's words hold `quote`; null when the quote is too short
 *  to be the user's words at all. */
export function quoteMatcher(quote: string): ((text: string) => boolean) | null {
  const variants = quoteVariants(quote);
  if (variants.length === 0) return null;
  return (text) => {
    const hay = normalizeQuoteText(text);
    return variants.some((variant) => hay.includes(variant.normalized));
  };
}

/** The latest of the user's messages that holds `quote`, or null when none
 *  does: when they said it, and where. A memory of their words is dated by
 *  it, not by when an agent or an extraction got to it. */
export function quoteStatement<T extends UserStatement>(quote: string, said: readonly T[]): T | null {
  const matches = quoteMatcher(quote);
  if (!matches) return null;
  let latest: T | null = null;
  for (const message of said) {
    if (matches(message.text) && (latest === null || message.at > latest.at)) latest = message;
  }
  return latest;
}

/** A memory's metadata without when the user said it: what stays when its
 *  text no longer rests on their words. */
export function withoutStatedAt(metadata: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!metadata) return null;
  const { statedAt: _statedAt, ...rest } = metadata;
  return rest;
}
