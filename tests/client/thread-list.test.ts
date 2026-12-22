import { expect, test } from "bun:test";
import { NO_VALUE } from "@/lib/filter-parts";
import { listedThreads, matchesFilters } from "@/routes/threads/thread-list";
import type { ArchivedThreadDto } from "@shared/api/agents";
import { managerThreadDto } from "../helpers/client-builders.js";

// What the Threads page lists and how it narrows it: pure, over the store's
// two lists.

const owner = (name: string) => ({ name, by: "owner" as const });
const archivedEntry = (id: string, patch: Partial<ArchivedThreadDto> = {}): ArchivedThreadDto => ({
  id, title: id, archivedAt: "2026-10-13T09:00:00.000Z", lastActivityAt: "2026-10-13T09:00:00.000Z", workers: 0, canvases: 0, labels: [], projects: [], ...patch
});

const OPEN = [
  managerThreadDto("thr_a", { title: "Scale recipes per serving", lastActivityAt: "2026-11-01T08:00:00.000Z", labels: [owner("billing"), owner("3.21")], projects: ["atlas-api"] }),
  managerThreadDto("thr_b", { title: "Prices from one source", lastActivityAt: "2026-11-03T08:00:00.000Z", labels: [owner("Billing")], projects: ["atlas-api", "search-server"] }),
  managerThreadDto("thr_duty", {
    title: "Watch the greenhouse", lastActivityAt: "2026-11-02T08:00:00.000Z",
    duty: { level: "investigate", schedules: [] } as never
  })
];
const ARCHIVED = [
  archivedEntry("thr_old", { title: "Cache expiry", archivedAt: "2026-10-12T09:00:00.000Z", labels: [owner("ops")], projects: ["search-server"] }),
  archivedEntry("thr_newer", { title: "Flaky upload", archivedAt: "2026-10-20T09:00:00.000Z" })
];

test("a thread passes a filter group with any ticked value of it, and must pass both groups", () => {
  const [b, duty, a] = listedThreads(OPEN, ARCHIVED, "active");
  const passes = (filters: { labels: string[]; projects: string[] }) => [a, b, duty].map((t) => matchesFilters(t!, filters));
  expect(passes({ labels: [], projects: [] })).toEqual([true, true, true]);
  // Labels are compared without regard to case.
  expect(passes({ labels: ["BILLING"], projects: [] })).toEqual([true, true, false]);
  expect(passes({ labels: ["3.21", "ops"], projects: [] })).toEqual([true, false, false]);
  expect(passes({ labels: [], projects: ["search-server"] })).toEqual([false, true, false]);
  expect(passes({ labels: ["billing"], projects: ["search-server"] })).toEqual([false, true, false]);
  // No label and No project: the threads that have none, alone or with others.
  expect(passes({ labels: [NO_VALUE], projects: [] })).toEqual([false, false, true]);
  expect(passes({ labels: ["3.21", NO_VALUE], projects: [] })).toEqual([true, false, true]);
  expect(passes({ labels: [], projects: [NO_VALUE] })).toEqual([false, false, true]);
});
