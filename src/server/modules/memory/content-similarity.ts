/** Lexical similarity between two memories' content, from 0 to 1. The dream
 *  uses it, beside stored embeddings, to flag possible duplicates for its model
 *  to read; nothing merges on it alone. Words alike are not meaning alike: a
 *  changed value or an added "not" scores above the threshold. */

/** At or above this, two memories are flagged as possible duplicates. */
export const SIMILAR_MEMORY_THRESHOLD = 0.82;

/** Pre-normalized text plus lazily built token/bigram set for repeated comparisons. */
export interface PreparedContent {
  readonly normalized: string;
  tokens: Set<string> | null;
}

export function prepareContentForComparison(value: string): PreparedContent {
  return { normalized: normalizeForComparison(value), tokens: null };
}

function tokensOf(prepared: PreparedContent): Set<string> {
  if (prepared.tokens === null) {
    prepared.tokens = workerSet(prepared.normalized);
  }
  return prepared.tokens;
}

/** 1 for the same words, the length ratio when one contains the other, and
 *  otherwise the Jaccard overlap of their words and character pairs (pairs so
 *  text without spaces between words, such as Chinese, still compares). */
export function contentSimilarity(a: string, b: string): number {
  return preparedContentSimilarity(
    prepareContentForComparison(a),
    prepareContentForComparison(b)
  );
}

/** Exact same score as `contentSimilarity`, reusing pre-normalized inputs. */
export function preparedContentSimilarity(a: PreparedContent, b: PreparedContent): number {
  const normalizedA = a.normalized;
  const normalizedB = b.normalized;
  if (!normalizedA || !normalizedB) return 0;
  if (normalizedA === normalizedB) return 1;
  if (normalizedA.includes(normalizedB) || normalizedB.includes(normalizedA)) {
    return Math.min(normalizedA.length, normalizedB.length) / Math.max(normalizedA.length, normalizedB.length);
  }
  return jaccard(tokensOf(a), tokensOf(b));
}

/** Equivalent to `preparedContentSimilarity(a, b) >= threshold`, with exact
 *  length-ratio and set-size upper-bound short-circuits so non-matching pairs
 *  reject in O(1) without scanning sets. */
export function isPreparedContentSimilar(
  a: PreparedContent,
  b: PreparedContent,
  threshold = SIMILAR_MEMORY_THRESHOLD
): boolean {
  const normalizedA = a.normalized;
  const normalizedB = b.normalized;
  if (!normalizedA || !normalizedB) return false;
  if (normalizedA === normalizedB) return 1 >= threshold;
  const minLen = Math.min(normalizedA.length, normalizedB.length);
  const maxLen = Math.max(normalizedA.length, normalizedB.length);
  const lengthRatioCanReach = minLen / maxLen >= threshold;
  const setA = tokensOf(a);
  const setB = tokensOf(b);
  const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  const jaccardCanReach = small.size > 0 && large.size > 0 && small.size / large.size >= threshold;
  // Neither containment nor Jaccard can reach `threshold`.
  if (!lengthRatioCanReach && !jaccardCanReach) return false;
  if (normalizedA.includes(normalizedB) || normalizedB.includes(normalizedA)) {
    return lengthRatioCanReach;
  }
  if (!jaccardCanReach) return false;
  let intersection = 0;
  let remaining = small.size;
  for (const value of small) {
    if (large.has(value)) {
      intersection += 1;
    }
    remaining -= 1;
    // Upper bound on final intersection is `intersection + remaining`.
    const maxInter = intersection + remaining;
    if (maxInter / (small.size + large.size - maxInter) < threshold) {
      return false;
    }
  }
  return intersection / (small.size + large.size - intersection) >= threshold;
}

/** Lower case, letters and digits only, single spaces. */
export function normalizeForComparison(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

function workerSet(value: string): Set<string> {
  const workers = new Set<string>();
  for (const token of value.split(/\s+/).filter(Boolean)) workers.add(token);
  const compact = value.replace(/\s+/g, "");
  for (let i = 0; i < compact.length - 1; i += 1) workers.add(compact.slice(i, i + 2));
  return workers;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const value of small) if (large.has(value)) intersection += 1;
  return intersection / (small.size + large.size - intersection);
}
