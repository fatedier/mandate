import type { EditFileInput, EditItemInput } from "./edit-file-schema.js";

interface ReplacementSpan {
  start: number;
  end: number;
  replacement: string;
  editIndex: number;
}

/** Resolves single-edit or batch `edits[]` input while rejecting mixed forms.
 *  Blank/null/false filler values on unused sibling fields are ignored so models
 *  that populate every schema field do not fail validation. */
export function normalizeEditItems(input: EditFileInput): {
  items: readonly EditItemInput[];
  isBatch: boolean;
} {
  const hasTopLevelEdit =
    (typeof input.oldString === "string" && input.oldString.length > 0) ||
    (typeof input.newString === "string" && input.newString.length > 0) ||
    input.replaceAll === true;

  if (Array.isArray(input.edits)) {
    if (input.edits.length > 0) {
      if (hasTopLevelEdit) {
        throw new Error(
          "Cannot combine edits with top-level oldString, newString, or replaceAll; pass either edits or oldString/newString."
        );
      }
      return { items: input.edits, isBatch: true };
    }
    if (!hasTopLevelEdit) {
      throw new Error("edits must contain at least one edit");
    }
  }
  if (typeof input.oldString !== "string" || input.oldString.length === 0) {
    throw new Error("oldString is required");
  }
  if (typeof input.newString !== "string") {
    throw new Error("newString is required");
  }
  return {
    items: [
      {
        oldString: input.oldString,
        newString: input.newString,
        replaceAll: input.replaceAll ?? undefined
      }
    ],
    isBatch: false
  };
}

/**
 * Matches every edit against `original` (before any edit is applied), checks
 * for uniqueness (unless `replaceAll`) and non-overlapping spans, and builds
 * the updated text in a single pass. Throws with every failing edit reported
 * so partial changes are never applied.
 */
export function applyFileEdits(
  original: string,
  items: readonly EditItemInput[],
  opts: { batch?: boolean } = {}
): { updated: string; replacements: number } {
  const isBatch = opts.batch ?? items.length > 1;
  const errors: string[] = [];
  const spans: ReplacementSpan[] = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const prefix = isBatch ? `edits[${i}]: ` : "";
    if (item.oldString.length === 0) {
      errors.push(`${prefix}oldString is required`);
      continue;
    }
    if (item.newString === item.oldString) {
      errors.push(`${prefix}newString must be different from oldString`);
      continue;
    }

    const matches: number[] = [];
    let pos = 0;
    while ((pos = original.indexOf(item.oldString, pos)) !== -1) {
      matches.push(pos);
      pos += item.oldString.length;
    }

    if (matches.length === 0) {
      errors.push(`${prefix}oldString not found`);
      continue;
    }
    if (!item.replaceAll && matches.length > 1) {
      errors.push(`${prefix}oldString is not unique (found ${matches.length} occurrences)`);
      continue;
    }
    for (const start of matches) {
      spans.push({
        start,
        end: start + item.oldString.length,
        replacement: item.newString,
        editIndex: i
      });
    }
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end || a.editIndex - b.editIndex);
  const reportedOverlaps = new Set<string>();
  let maxEndSpan: ReplacementSpan | null = null;
  for (const curr of spans) {
    if (maxEndSpan && curr.start < maxEndSpan.end) {
      const a = Math.min(maxEndSpan.editIndex, curr.editIndex);
      const b = Math.max(maxEndSpan.editIndex, curr.editIndex);
      const key = `${a}:${b}`;
      if (!reportedOverlaps.has(key)) {
        reportedOverlaps.add(key);
        errors.push(
          `edits[${a}] and edits[${b}] overlap in the file; combine neighboring changes into a single edit`
        );
      }
    }
    if (!maxEndSpan || curr.end > maxEndSpan.end) {
      maxEndSpan = curr;
    }
  }

  if (errors.length > 0) {
    if (!isBatch && errors.length === 1) {
      throw new Error(errors[0]!);
    }
    throw new Error(`No edits were applied:\n${errors.map((e) => `- ${e}`).join("\n")}`);
  }

  // Splice literal chunks directly instead of `String.prototype.replace` so
  // `$'`, `$&`, `` $` ``, and `$$` in replacement text are never interpreted.
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    parts.push(original.slice(cursor, span.start), span.replacement);
    cursor = span.end;
  }
  parts.push(original.slice(cursor));
  return { updated: parts.join(""), replacements: spans.length };
}
