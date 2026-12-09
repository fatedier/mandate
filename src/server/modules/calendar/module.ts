import type { MandateModule } from "../module.js";
import { mountCalendarRoutes } from "./calendar-routes.js";
import { initializeCalendarSchema } from "./schema.js";

/** The personal agent's calendar: the page reads a range and pauses, resumes,
 *  skips or deletes; the agent writes through its tool, never through these. */
export const calendarModule: MandateModule = {
  id: "calendar",
  schema: [initializeCalendarSchema],
  mountRoutes: (app, { deps }) => {
    if (deps.calendar) mountCalendarRoutes(app, deps.calendar);
  }
};
