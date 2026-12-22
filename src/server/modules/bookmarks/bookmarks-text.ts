import { MAX_BOOKMARK_EXCERPT_CHARS, MAX_BOOKMARK_TITLE_CHARS, type BookmarkDetailDto, type BookmarkDto } from "../../../shared/api/bookmarks.js";
import { formatAgentTime } from "../../platform/time/agent-time.js";
import { redactForReader } from "../agent/reader-redaction.js";

/** Strips common Markdown punctuation into readable plain text for list titles and excerpts. */
export function stripMarkdownLine(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, "")
    .replace(/^>\s?/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/^\d+\.\s+/, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__|\*|_)(.*?)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
}

function clampText(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** Derives a concise title from a Markdown reply (first non-empty, non-fence line). */
export function deriveReplyTitle(markdown: string, fallback = "Saved reply"): string {
  let inFence = false;
  for (const raw of markdown.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (!trimmed) continue;
    const cleaned = inFence ? trimmed.replace(/\s+/g, " ") : stripMarkdownLine(trimmed);
    if (cleaned) return clampText(cleaned, MAX_BOOKMARK_TITLE_CHARS);
  }
  return fallback;
}

/** Builds a short plain-text excerpt from Markdown content, skipping the title line when possible. */
export function derivePlainExcerpt(markdown: string, skipTitleLine = false): string {
  const parts: string[] = [];
  let inFence = false;
  let skippedFirst = false;
  for (const raw of markdown.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (!trimmed) continue;
    const cleaned = inFence ? trimmed.replace(/\s+/g, " ") : stripMarkdownLine(trimmed);
    if (!cleaned) continue;
    if (skipTitleLine && !skippedFirst) {
      skippedFirst = true;
      continue;
    }
    parts.push(cleaned);
    if (parts.join(" ").length >= MAX_BOOKMARK_EXCERPT_CHARS) break;
  }
  if (parts.length === 0 && skipTitleLine) {
    return derivePlainExcerpt(markdown, false);
  }
  return clampText(parts.join(" "), MAX_BOOKMARK_EXCERPT_CHARS);
}

export function normalizeBookmarkTitle(title: string, fallback: string): string {
  const cleaned = title.replace(/\s+/g, " ").trim();
  return clampText(cleaned || fallback, MAX_BOOKMARK_TITLE_CHARS);
}

function redactBookmarkText(text: string): string {
  return redactForReader(text).text;
}

function bookmarkMetaLine(bookmark: BookmarkDto, timeZone: string): string {
  const parts: string[] = [`target: ${bookmark.targetId}`];
  if (bookmark.threadId) parts.push(`thread: ${bookmark.threadId}`);
  if (bookmark.sourceLabel) parts.push(`source: ${redactBookmarkText(bookmark.sourceLabel)}`);
  if (!bookmark.targetExists) parts.push(bookmark.kind === "reply" ? "source thread gone" : "target removed");
  const savedAt = formatAgentTime(bookmark.createdAt, timeZone);
  if (savedAt) parts.push(`saved ${savedAt}`);
  if (bookmark.repliedAt) {
    const repliedAt = formatAgentTime(bookmark.repliedAt, timeZone);
    if (repliedAt) parts.push(`replied ${repliedAt}`);
  }
  return parts.join(" · ");
}

/** First line format shared by add/read answers so transcript summaries extract
 *  the title unambiguously even when titles or source names contain quotes. */
export function renderBookmarkHeading(bookmark: BookmarkDto): string {
  return `\`${bookmark.id}\` (${bookmark.kind}) "${redactBookmarkText(bookmark.title)}"`;
}

export function renderBookmarkSaved(bookmark: BookmarkDto, timeZone: string): string {
  const lines = [renderBookmarkHeading(bookmark), bookmarkMetaLine(bookmark, timeZone)];
  if (bookmark.note?.trim()) lines.push(`Note: ${redactBookmarkText(bookmark.note.trim())}`);
  return lines.join("\n");
}

export function renderBookmarkList(
  items: readonly BookmarkDto[],
  totalMatched: number,
  timeZone: string,
  filtered: boolean
): string {
  if (items.length === 0) {
    return filtered ? "No matching bookmarks." : "No bookmarks saved.";
  }
  const header = items.length < totalMatched
    ? `Bookmarks (showing ${items.length} of ${totalMatched}):`
    : `Bookmarks (${totalMatched}):`;
  const lines: string[] = [header];
  for (const item of items) {
    lines.push(`- ${renderBookmarkHeading(item)} · ${bookmarkMetaLine(item, timeZone)}`);
    if (item.note?.trim()) lines.push(`  Note: ${redactBookmarkText(item.note.trim())}`);
    if (item.excerpt) lines.push(`  ${redactBookmarkText(item.excerpt)}`);
  }
  return lines.join("\n");
}

export function renderBookmarkDetail(bookmark: BookmarkDetailDto, timeZone: string): string {
  const lines: string[] = [
    renderBookmarkHeading(bookmark),
    bookmarkMetaLine(bookmark, timeZone)
  ];
  if (bookmark.note?.trim()) {
    lines.push(`Note: ${redactBookmarkText(bookmark.note.trim())}`);
  }
  if (bookmark.body !== null) {
    lines.push("", redactBookmarkText(bookmark.body));
  } else {
    if (bookmark.excerpt) lines.push("", redactBookmarkText(bookmark.excerpt));
    if (bookmark.targetExists) {
      const followUp = bookmark.kind === "canvas"
        ? `Use canvas (read) with canvasId "${bookmark.targetId}" to inspect the full canvas.`
        : bookmark.kind === "thread"
          ? `Use threads (read) with threadId "${bookmark.targetId}" to read this thread.`
          : bookmark.kind === "task"
            ? `Use task_board (read) with taskId "${bookmark.targetId}" to inspect the full task.`
            : null;
      if (followUp) lines.push("", followUp);
    }
  }
  return lines.join("\n");
}
