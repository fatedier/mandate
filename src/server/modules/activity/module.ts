import type { MandateModule } from "../module.js";
import { mountActivityRoutes } from "./activity-routes.js";
import { initializeActivitySchema } from "./schema.js";
import { initializeActivitySliceSchema } from "./slice-schema.js";

export const activityModule: MandateModule = {
  id: "activity",
  schema: [initializeActivitySchema, initializeActivitySliceSchema],
  mountRoutes: (app, { deps }) => mountActivityRoutes(app, deps)
};
