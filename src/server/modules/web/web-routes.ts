import type { Hono } from "hono";
import { API_ROUTES } from "../../../shared/api/routes.js";
import type { Config } from "../../config.js";
import type { LlmCallWriteStore } from "../activity/llm-call-store.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import { checkWebSearch, createWebSearch } from "./web-search.js";

export interface WebRoutesDeps {
  config: Config;
  store?: LlmCallWriteStore | null;
  modelPauses?: ModelPauses;
}

/** The Settings check: one real search with the saved settings. It never
 *  runs by itself; each check spends a search. */
export function mountWebRoutes(app: Hono, deps: WebRoutesDeps, opts: { now?: () => number } = {}): void {
  app.post(API_ROUTES.settingsWebSearchCheck, async (c) => {
    const result = await checkWebSearch(createWebSearch({
      getConfig: () => deps.config,
      store: deps.store,
      // A check's answer or failure counts for its model as a search's does.
      ...(deps.modelPauses ? { modelPauses: deps.modelPauses } : {}),
      ...(opts.now ? { now: opts.now } : {})
    }));
    return c.json({ ok: true, ...result });
  });
}
