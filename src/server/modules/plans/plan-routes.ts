import type { Database } from "bun:sqlite";
import type { Hono } from "hono";
import {
  API_ROUTES,
  PLAN_HISTORY_DEFAULT_LIMIT,
  PLAN_HISTORY_MAX_LIMIT,
  type WorkerPlanHistoryResponse,
  type WorkerPlanResponse,
  type WorkerRecordResponse
} from "../../../shared/api-contracts.js";
import type { WorkersStore } from "../workers/workers-store.js";
import { PlanStore } from "./plan-store.js";
import { WorkerRecordStore } from "./record-store.js";

function parseHistoryLimit(raw: string | undefined): number {
  if (!raw) return PLAN_HISTORY_DEFAULT_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return PLAN_HISTORY_DEFAULT_LIMIT;
  return Math.min(PLAN_HISTORY_MAX_LIMIT, parsed);
}

export interface PlanRoutesDeps {
  store: { db: Database };
  workers: Pick<WorkersStore, "getById">;
  planStore?: PlanStore;
  workerRecordStore?: WorkerRecordStore;
}

export function mountPlanRoutes(app: Hono, deps: PlanRoutesDeps): void {
  const plans = deps.planStore ?? new PlanStore(deps.store.db);
  const records = deps.workerRecordStore ?? new WorkerRecordStore(deps.store.db);
  app.get(API_ROUTES.workerPlan, (c) => {
    c.header("Cache-Control", "no-store");
    const worker = deps.workers.getById(c.req.param("id"));
    if (!worker) return c.json({ error: "worker not found" } satisfies WorkerPlanResponse, 404);
    // The page's plan, as pushes send it; the whole one when ?history=1 is asked.
    const plan = c.req.query("history") === "1" ? plans.get(worker.id) : plans.pagePlan(worker.id);
    return c.json({ plan } satisfies WorkerPlanResponse);
  });
  app.get(API_ROUTES.workerPlanHistory, (c) => {
    c.header("Cache-Control", "no-store");
    const worker = deps.workers.getById(c.req.param("id"));
    if (!worker) return c.json({ error: "worker not found" } satisfies WorkerPlanHistoryResponse, 404);
    const before = c.req.query("before") ?? null;
    const limit = parseHistoryLimit(c.req.query("limit"));
    return c.json(plans.historyPage(worker.id, { before, limit }) satisfies WorkerPlanHistoryResponse);
  });
  // The worker's task record, for its Plan tab.
  app.get(API_ROUTES.workerRecord, (c) => {
    c.header("Cache-Control", "no-store");
    const worker = deps.workers.getById(c.req.param("id"));
    if (!worker) return c.json({ error: "worker not found" } satisfies WorkerRecordResponse, 404);
    const record = records.get(worker.id);
    return c.json({ record: record ? { id: record.id, content: record.content, updatedAt: record.updatedAt } : null } satisfies WorkerRecordResponse);
  });
}
