import type { MandateModule } from "../module.js";
import { mountAnalysisRoutes } from "./analysis-routes.js";

export const analysisModule: MandateModule = {
  id: "analysis",
  mountRoutes: (app, { deps }) => mountAnalysisRoutes(app, deps)
};
