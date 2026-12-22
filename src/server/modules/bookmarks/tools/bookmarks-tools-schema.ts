import { z } from "zod";
import { BOOKMARK_KINDS } from "../../../../shared/api/bookmarks.js";

/** One tool with an action. Every field besides `action` is optional; omit or
 *  pass null on `update` to keep `title`/`note` unchanged (empty string clears). */
export const bookmarksParams = z.object({
  action: z.enum(["list", "read", "add", "update", "remove"]),
  bookmarkId: z.string().nullable().optional().describe("Bookmark id (`bmk_…`, for read/update/remove)."),
  kind: z.enum([...BOOKMARK_KINDS, ""]).nullable().optional().describe("Item kind (optional filter for list; required for add)."),
  targetId: z.string().nullable().optional().describe("Add: assistant message id (`msg_…`, for reply), canvas id, manager/side_chat thread id (for thread), or task id."),
  threadId: z.string().nullable().optional().describe("Add (reply): optional source thread id (auto-inferred)."),
  title: z.string().nullable().optional().describe("Add/update: custom title (on update, omit or pass null to keep unchanged; empty string restores auto title)."),
  note: z.string().nullable().optional().describe("Add/update: personal note (on update, omit or pass null to keep unchanged; empty string clears)."),
  text: z.string().nullable().optional().describe("Add (reply): optional Markdown snapshot (auto-extracted)."),
  query: z.string().nullable().optional().describe("List: case-insensitive substring filter."),
  limit: z.number().int().min(1).max(100).nullable().optional().describe("List: max items (default 50, max 100).")
});
