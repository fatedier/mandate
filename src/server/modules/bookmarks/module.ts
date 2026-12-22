import type { MandateModule } from "../module.js";
import { initializeBookmarksSchema } from "./schema.js";
import { mountBookmarksRoutes } from "./bookmarks-routes.js";

/** User-curated bookmarks for model replies, canvases, threads, and tasks. */
export const bookmarksModule: MandateModule = {
  id: "bookmarks",
  schema: [initializeBookmarksSchema],
  mountRoutes: (app, { deps }) => {
    if (deps.bookmarks) mountBookmarksRoutes(app, deps.bookmarks);
  }
};
