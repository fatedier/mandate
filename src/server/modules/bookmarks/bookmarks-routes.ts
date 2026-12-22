import type { Context, Hono } from "hono";
import {
  API_ROUTES,
  type BookmarkDetailResponse,
  type BookmarksListResponse,
  type CreateBookmarkBody,
  type UpdateBookmarkBody
} from "../../../shared/api-contracts.js";
import { INVALID_JSON, readJsonBody } from "../../platform/http/json-body.js";
import { isRecord } from "../../../shared/guards.js";
import { BookmarkRefusal, type BookmarksService } from "./bookmarks-service.js";

function answer(c: Context, run: () => Response): Response {
  try {
    return run();
  } catch (err) {
    if (err instanceof BookmarkRefusal) return c.json({ error: err.message }, err.status);
    throw err;
  }
}

export function mountBookmarksRoutes(app: Hono, bookmarks: BookmarksService): void {
  app.get(API_ROUTES.bookmarks, (c) => {
    return c.json({ bookmarks: bookmarks.list() } satisfies BookmarksListResponse);
  });

  app.get(API_ROUTES.bookmarkById, (c) => {
    return answer(c, () => c.json({ bookmark: bookmarks.getDetail(c.req.param("id")) } satisfies BookmarkDetailResponse));
  });

  app.post(API_ROUTES.bookmarks, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || !isRecord(body)) {
      return c.json({ error: "invalid JSON" }, 400);
    }
    return answer(c, () => {
      const bookmark = bookmarks.create(body as unknown as CreateBookmarkBody);
      return c.json({ bookmark } satisfies BookmarkDetailResponse);
    });
  });

  app.patch(API_ROUTES.bookmarkById, async (c) => {
    const body = await readJsonBody(c);
    if (body === INVALID_JSON || !isRecord(body)) {
      return c.json({ error: "invalid JSON" }, 400);
    }
    return answer(c, () => {
      const bookmark = bookmarks.update(c.req.param("id"), body as unknown as UpdateBookmarkBody);
      return c.json({ bookmark } satisfies BookmarkDetailResponse);
    });
  });

  app.delete(API_ROUTES.bookmarkById, (c) => {
    return answer(c, () => {
      bookmarks.remove(c.req.param("id"));
      return c.json({ ok: true });
    });
  });
}
