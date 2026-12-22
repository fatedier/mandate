import type { Hono } from "hono";
import { API_ROUTES } from "../../../shared/api-contracts.js";
import type { DutyWakesResponse, ScheduleActionError, ScheduleRunsResponse } from "../../../shared/api/schedules.js";
import type { ScheduleManager } from "./schedule-manager.js";

/** How many of a schedule's checks its chip shows. */
const RUNS_SHOWN = 10;

/** How many recent woken/failed checks the On duty wake history returns by default. */
const WAKES_DEFAULT_LIMIT = 100;
const WAKES_MAX_LIMIT = 200;

export type SchedulesRoutesService = Pick<
  ScheduleManager,
  "runs" | "recentWakes" | "ownerPause" | "ownerResume" | "ownerRunNow" | "addToSidebar" | "removeFromSidebar"
>;

export function mountSchedulesRoutes(app: Hono, schedules: SchedulesRoutesService): void {
  const refused = (r: ScheduleActionError) => (r.code === "missing" ? 404 : 409) as 404 | 409;
  app.get(API_ROUTES.dutyWakes, (c) => {
    const raw = Number(c.req.query("limit"));
    const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, WAKES_MAX_LIMIT) : WAKES_DEFAULT_LIMIT;
    return c.json(schedules.recentWakes(limit) satisfies DutyWakesResponse);
  });
  app.get(API_ROUTES.scheduleRuns, (c) => c.json({ runs: schedules.runs(c.req.param("id"), RUNS_SHOWN) } satisfies ScheduleRunsResponse));
  app.post(API_ROUTES.schedulePause, (c) => {
    const r = schedules.ownerPause(c.req.param("id"));
    return "error" in r ? c.json(r, refused(r)) : c.json(r);
  });
  app.post(API_ROUTES.scheduleResume, (c) => {
    const r = schedules.ownerResume(c.req.param("id"));
    return "error" in r ? c.json(r, refused(r)) : c.json(r);
  });
  app.post(API_ROUTES.scheduleRun, async (c) => {
    const r = await schedules.ownerRunNow(c.req.param("id"));
    if ("error" in r) return c.json(r, refused(r));
    return "status" in r ? c.json(r, 202) : c.json(r);
  });
  app.put(API_ROUTES.dutySidebar, (c) => (schedules.addToSidebar(c.req.param("threadId")) ? c.json({ ok: true }) : c.json({ error: "not a duty thread" }, 404)));
  app.delete(API_ROUTES.dutySidebar, (c) => (schedules.removeFromSidebar(c.req.param("threadId")) ? c.json({ ok: true }) : c.json({ error: "not a duty thread" }, 404)));
}
