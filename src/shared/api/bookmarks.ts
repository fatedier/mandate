import type { ApiErrorResponse } from "./common.js";

/** Saved item kinds: a model reply snapshot, a canvas (report or design), a thread, or a task. */
export type BookmarkKind = "reply" | "canvas" | "thread" | "task";

export const BOOKMARK_KINDS: readonly BookmarkKind[] = ["reply", "canvas", "thread", "task"];

export function isBookmarkKind(value: unknown): value is BookmarkKind {
  return value === "reply" || value === "canvas" || value === "thread" || value === "task";
}

/** Longest saved reply snapshot (matches MAX_REPLY_TAB_CHARS). */
export const MAX_BOOKMARK_REPLY_CHARS = 200_000;
export const MAX_BOOKMARK_TITLE_CHARS = 200;
export const MAX_BOOKMARK_EXCERPT_CHARS = 280;
export const MAX_BOOKMARK_NOTE_CHARS = 1_000;

/** List-level bookmark metadata (reply body omitted so list and SSE payloads stay narrow). */
export interface BookmarkDto {
  id: string;
  kind: BookmarkKind;
  /** Target identifier: messageId for reply, canvasId for canvas, threadId for thread, taskId for task. */
  targetId: string;
  /** For reply bookmarks: source thread id; null for non-reply bookmarks. */
  threadId: string | null;
  /** Display title (custom title when edited, otherwise live for existing targets or snapshot fallback). */
  title: string;
  /** True when the user or agent explicitly set a custom display title. */
  customTitle?: boolean;
  /** Optional personal note / annotation attached to this bookmark. */
  note?: string;
  /** Short plain-text excerpt for scanning in the bookmarks list. */
  excerpt: string;
  /** Human-readable origin label (e.g. thread title, Personal Agent, Report, Task status). */
  sourceLabel: string | null;
  /** True when the underlying canvas/thread/task still exists (reply snapshots remain readable even when false). */
  targetExists: boolean;
  /** For reply bookmarks: original reply timestamp. */
  repliedAt: string | null;
  /** True when a Markdown snapshot body is stored and can be fetched via GET /api/bookmarks/:id. */
  hasBody: boolean;
  /** Secondary tag: canvas kind ("report" | "design"), task status, or thread state ("active" | "archived"). */
  meta: string | null;
  /** In-app route to open the target or source conversation, or null when unavailable. */
  href: string | null;
  createdAt: string;
}

/** Full bookmark detail including the stored Markdown reply snapshot when present. */
export interface BookmarkDetailDto extends BookmarkDto {
  body: string | null;
}

export interface BookmarksListResponse {
  bookmarks: BookmarkDto[];
}

export interface BookmarkDetailResponse {
  bookmark: BookmarkDetailDto;
}

export interface CreateBookmarkBody {
  kind: BookmarkKind;
  targetId: string;
  /** Required when kind === "reply". */
  threadId?: string;
  /** Required when kind === "reply": the full Markdown reply text. */
  text?: string;
  /** Optional explicit title; derived automatically when omitted. */
  title?: string;
  /** Optional personal note / annotation. */
  note?: string;
}

export interface UpdateBookmarkBody {
  /** Custom display title; pass empty string or null to restore the automatic/live title. */
  title?: string | null;
  /** Personal note / annotation; pass empty string or null to clear. */
  note?: string | null;
}

export type BookmarksApiResponse = BookmarksListResponse | ApiErrorResponse;
export type BookmarkDetailApiResponse = BookmarkDetailResponse | ApiErrorResponse;
