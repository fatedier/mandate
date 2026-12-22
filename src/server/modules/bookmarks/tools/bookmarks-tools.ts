import type { z } from "zod";
import type { BookmarkDto } from "../../../../shared/api/bookmarks.js";
import type { ToolDefinition } from "../../agent/tool-registry.js";
import type { AgentStore } from "../../agent/agent-store.js";
import { redactForReader } from "../../agent/reader-redaction.js";
import { localTimeZone } from "../../../platform/time/agent-time.js";
import { BookmarkRefusal, type BookmarksService } from "../bookmarks-service.js";
import { renderBookmarkDetail, renderBookmarkList, renderBookmarkSaved } from "../bookmarks-text.js";
import { bookmarksParams } from "./bookmarks-tools-schema.js";

const DESCRIPTION = [
  "User's Bookmarks (`Desk -> Bookmarks`: saved replies, canvases, threads, tasks). Actions:",
  "- `list`: saved bookmarks (newest first; optional `kind`, `query`, `limit`).",
  "- `read`: full bookmark by `bookmarkId` (includes note and saved Markdown snapshot).",
  "- `add` / `update` / `remove`: only when the user asks (`add`: `kind` + `targetId`; `update`/`remove`: `bookmarkId`; empty `title`/`note` resets/clears)."
].join("\n");

const DEFAULT_LIST_LIMIT = 50;
const NO_BOOKMARK_ID = "Provide bookmarkId (bmk_...).";
const ADD_INCOMPLETE = "Provide both kind (reply, canvas, thread, or task) and targetId.";

/** A value the model gave, or undefined for a blank or null one. */
const given = (value: string | null | undefined): string | undefined => (value?.trim() ? value.trim() : undefined);

function matchesQuery(item: BookmarkDto, needle: string): boolean {
  const fields = [
    item.id,
    item.targetId,
    item.threadId ?? "",
    redactForReader(item.title).text,
    redactForReader(item.note ?? "").text,
    redactForReader(item.excerpt).text,
    redactForReader(item.sourceLabel ?? "").text
  ];
  return fields.some((field) => field.toLowerCase().includes(needle));
}

function extractReplyText(message: ReturnType<AgentStore["getMessageById"]>): string {
  if (!message || message.role !== "assistant") return "";
  if (message.content.type === "text") return message.content.text;
  if (message.content.type === "assistant") return message.content.text ?? "";
  return "";
}

export interface BookmarksToolDeps {
  bookmarks: BookmarksService;
  agentStore: Pick<AgentStore, "getMessageById">;
  timeZone?: () => string;
}

/** The personal agent's tool for the user's Bookmarks (Voice Layer 2 wraps `list` and `read` read-only). */
export function buildBookmarksTools(deps: BookmarksToolDeps): ToolDefinition[] {
  const zone = () => deps.timeZone?.() ?? localTimeZone();

  const tool: ToolDefinition<z.infer<typeof bookmarksParams>, unknown> = {
    name: "bookmarks",
    description: DESCRIPTION,
    parameters: bookmarksParams,
    handler: async (args) => {
      try {
        switch (args.action) {
          case "list": {
            const all = deps.bookmarks.list();
            const kind = args.kind || undefined;
            const query = given(args.query)?.toLowerCase();
            const limit = Math.min(100, Math.max(1, args.limit ?? DEFAULT_LIST_LIMIT));
            const filtered = all.filter((item) => {
              if (kind && item.kind !== kind) return false;
              if (query && !matchesQuery(item, query)) return false;
              return true;
            });
            return renderBookmarkList(
              filtered.slice(0, limit),
              filtered.length,
              zone(),
              Boolean(kind || query)
            );
          }
          case "read": {
            const id = given(args.bookmarkId);
            if (!id) return { error: NO_BOOKMARK_ID };
            const detail = deps.bookmarks.getDetail(id);
            return renderBookmarkDetail(detail, zone());
          }
          case "add": {
            const kind = args.kind || undefined;
            const targetId = given(args.targetId);
            if (!kind || !targetId) return { error: ADD_INCOMPLETE };
            const title = given(args.title);
            const note = given(args.note);
            if (kind === "reply") {
              const message = deps.agentStore.getMessageById(targetId);
              const threadId = given(args.threadId) ?? message?.threadId ?? "";
              const explicitText = typeof args.text === "string" && args.text.trim() ? args.text : undefined;
              const text = explicitText ?? extractReplyText(message);
              const saved = deps.bookmarks.create({
                kind: "reply",
                targetId,
                threadId,
                text,
                ...(title ? { title } : {}),
                ...(note ? { note } : {})
              });
              return renderBookmarkSaved(saved, zone());
            }
            const saved = deps.bookmarks.create({
              kind,
              targetId,
              ...(title ? { title } : {}),
              ...(note ? { note } : {})
            });
            return renderBookmarkSaved(saved, zone());
          }
          case "update": {
            const id = given(args.bookmarkId);
            if (!id) return { error: NO_BOOKMARK_ID };
            const patch: { title?: string | null; note?: string | null } = {};
            if (args.title !== undefined && args.title !== null) {
              patch.title = args.title;
            }
            if (args.note !== undefined && args.note !== null) {
              patch.note = args.note;
            }
            if (!("title" in patch) && !("note" in patch)) {
              return { error: "Provide title or note to update." };
            }
            const updated = deps.bookmarks.update(id, patch);
            return renderBookmarkSaved(updated, zone());
          }
          case "remove": {
            const id = given(args.bookmarkId);
            if (!id) return { error: NO_BOOKMARK_ID };
            const existing = deps.bookmarks.getDetail(id);
            deps.bookmarks.remove(id);
            return `Removed bookmark "${redactForReader(existing.title).text}".`;
          }
        }
      } catch (err) {
        if (err instanceof BookmarkRefusal) return { error: err.message };
        throw err;
      }
    }
  };

  return [tool as ToolDefinition];
}
