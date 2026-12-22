import { expect, test } from "bun:test";
import { Hono } from "hono";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { ScheduleStore } from "../src/server/modules/schedules/schedule-store.js";
import { dutySummary } from "../src/server/modules/schedules/schedule-dto.js";
import { schedulesModule } from "../src/server/modules/schedules/module.js";
import { withDutyMarks } from "../src/server/modules/agent/agent-message-dto.js";
import { API_PATHS } from "../src/shared/api-contracts.js";
import type { AppDeps } from "../src/server/app/deps.js";
import type { AgentClientMessageDto } from "../src/shared/api/agents.js";
const AT = "2026-11-04T08:21:00.000Z";

function setup() {
  const env = freshStoresEnv("md-duty-summary-");
  const store = new ScheduleStore(env.store.db);
  const duty = env.agentStore.createManagerThread("greenhouse watch");
  const ordinary = env.agentStore.createManagerThread("Release 3.21");
  const sch = store.insert({ threadId: duty.id, name: "greenhouse daily check", cron: "0 9 * * *", timezone: "UTC", checkScript: "c", checkTimeoutMs: 60_000, brief: "b", status: "active", nextDueAt: "2026-11-05T09:00:00.000Z" }, AT);
  store.ensureDutyThread(duty.id, "fix_for_review", "/tmp/n", AT);
  return { env, store, duty, ordinary, sch };
}

test("a summary says when the thread was put in the sidebar", () => {
  const s = setup();
  expect(dutySummary(s.store, false, s.duty.id)!.sidebarAddedAt).toBeNull();
  s.store.addToSidebar(s.duty.id, AT);
  s.store.addToSidebar(s.duty.id, "2026-11-05T10:00:00.000Z");
  expect(dutySummary(s.store, false, s.duty.id)!.sidebarAddedAt).toBe(AT);
  expect(s.store.removeFromSidebar(s.duty.id)).toBe(true);
  expect(s.store.removeFromSidebar(s.duty.id)).toBe(false);
  expect(dutySummary(s.store, false, s.duty.id)!.sidebarAddedAt).toBeNull();
});

test("a duty reply carries what became of it; others carry nothing", () => {
  const messages = [{ id: "m1" }, { id: "m2" }, { id: "m3" }] as unknown as AgentClientMessageDto[];
  const marked = withDutyMarks(messages, (ids) => new Map(ids.filter((id) => id !== "m2").map((id) => [id, id === "m1" ? "sent" : "no_report"] as const)));
  expect(marked.map((m) => m.dutyReport)).toStrictEqual(["sent", undefined, "no_report"]);
  expect(withDutyMarks(messages, undefined)).toBe(messages);
});

test("a schedule's last checks are read; nothing else is offered over HTTP", async () => {
  const calls: Array<[string, number]> = [];
  const app = new Hono();
  schedulesModule.mountRoutes!(app, { deps: { schedules: { runs: (id: string, limit: number) => { calls.push([id, limit]); return [{ dueAt: AT, startedAt: AT, outcome: "quiet", line: "", missed: 0, durationMs: 3 }]; } } } as unknown as AppDeps, upgradeWebSocket: (() => {}) as never });
  const res = await app.request(API_PATHS.scheduleRuns("sch_1"));
  expect(res.status).toBe(200);
  expect(await res.json()).toStrictEqual({ runs: [{ dueAt: AT, startedAt: AT, outcome: "quiet", line: "", missed: 0, durationMs: 3 }] });
  expect(calls).toStrictEqual([["sch_1", 10]]);
  for (const method of ["POST", "PATCH", "DELETE", "PUT"]) {
    expect((await app.request(API_PATHS.scheduleRuns("sch_1"), { method })).status).toBe(404);
  }
});
