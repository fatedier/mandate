import { expect, test } from "bun:test";
import { dutyOrder } from "@/lib/duty";
import { dutySummaryDto, managerThreadDto, scheduleDto } from "../helpers/client-builders.js";
import type { ScheduleDto } from "@shared/api/schedules";

// Duty state helpers shared by the On duty page, the sidebar, and thread lists.

const duty = (schedules: Partial<ScheduleDto>[], over: { reportedSeq?: number | null; seenSeq?: number; createdAt?: string } = {}) =>
  managerThreadDto(`thr_${Math.random().toString(36).slice(2, 8)}`, {
    seenSeq: over.seenSeq ?? 0,
    createdAt: over.createdAt ?? "2026-11-01T00:00:00.000Z",
    duty: dutySummaryDto({ schedules: schedules.map((s, i) => scheduleDto(`sch_${i}`, s)), reportedSeq: over.reportedSeq ?? null })
  });

test("duty threads keep the order they were made in", () => {
  const a = duty([{}], { createdAt: "2026-11-03T00:00:00.000Z" });
  const b = duty([{}], { createdAt: "2026-11-01T00:00:00.000Z" });
  const c = duty([{ running: true }], { createdAt: "2026-11-02T00:00:00.000Z" });
  expect(dutyOrder([a, b, c, managerThreadDto("thr_plain")]).map((t) => t.id)).toEqual([b.id, c.id, a.id]);
});
