import type { MandateModule } from "../module.js";
import { mountSchedulesRoutes } from "./schedules-routes.js";
import { initializeSchedulesSchema } from "./schema.js";

export const schedulesModule: MandateModule = {
  id: "schedules",
  schema: [initializeSchedulesSchema],
  // The user changes a schedule by asking the personal agent; on the On duty page
  // they may only pause, resume or run one now, and put a duty thread in
  // or out of their sidebar.
  mountRoutes: (app, { deps }) => {
    if (deps.schedules) mountSchedulesRoutes(app, deps.schedules);
  }
};
