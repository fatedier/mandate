import type { MandateModule } from "../module.js";
import { initializeStickyNotesSchema } from "./schema.js";
import { mountStickyNotesRoutes } from "./sticky-notes-routes.js";

/** The user's routes for the agent's sticky notes. The agent writes through
 *  its tool, never through these. */
export const stickyNotesModule: MandateModule = {
  id: "sticky-notes",
  schema: [initializeStickyNotesSchema],
  mountRoutes: (app, { deps }) => {
    if (deps.stickyNotes) mountStickyNotesRoutes(app, deps.stickyNotes);
  }
};
