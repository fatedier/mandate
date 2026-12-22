import { act } from "react";
import { afterEach, expect, test } from "bun:test";
import { mount, settleUntil } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { dutySummaryDto, scheduleDto } from "../helpers/client-builders.js";
import { ScheduleChip } from "@/routes/threads/ScheduleChip";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { API_PATHS } from "@shared/api-contracts";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import type { ScheduleRunDto } from "@shared/api/schedules";

afterEach(() => {
  runCleanups();
  usePersonalAgentStore.setState({ agent: null });
});

// The clock is the reader's: these are local times.
const local = (month: number, day: number, hour: number, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

const run = (outcome: ScheduleRunDto["outcome"], over: Partial<ScheduleRunDto> = {}): ScheduleRunDto =>
  ({ startedAt: iso(local(11, 4, 9)), outcome, line: "", missed: 0, durationMs: 40, ...over });

const RUNS: ScheduleRunDto[] = [
  run("woke", { startedAt: iso(local(11, 4, 9)), line: '{"wake":true,"message":"2 new errors"}', missed: 2 }),
  run("quiet", { startedAt: iso(local(11, 3, 9)) }),
  run("failed", { startedAt: iso(local(11, 2, 9)), line: "exit code 7" })
];

function named(name: string) {
  act(() => usePersonalAgentStore.setState({ agent: { name, named: true } as PersonalAgentDto }));
}

function chip(duty = dutySummaryDto({ level: "fix_for_review" })) {
  const asked: string[] = [];
  mockFetch((call) => { asked.push(call.url); return jsonResponse({ runs: RUNS }); });
  named("Juno");
  const { host } = mount(<ScheduleChip duty={duty} />);
  return { host, asked, button: () => host.querySelector<HTMLButtonElement>('[data-slot="schedule-chip"]')! };
}

const card = () => document.querySelector<HTMLElement>('[data-slot="schedule-card"]');
const cardText = () => card()?.textContent ?? "";

test("pressing the chip reads the schedule's last checks and shows them, with no control to change anything", async () => {
  const s = chip();
  expect(s.button().textContent).toContain("Daily 09:00");
  expect(card() === null).toBe(true);
  await act(async () => { s.button().click(); });
  await settleUntil(() => cardText().includes("Woke the thread"), "the checks");
  expect(s.asked).toEqual([API_PATHS.scheduleRuns("sch_1")]);
  // A box at the chip, under its heading.
  expect(Boolean(card()!.closest('[data-slot="schedule-popover"]'))).toBe(true);
  expect(document.querySelector('[data-slot="schedule-popover"]')!.getAttribute("aria-label")).toBe("Schedule");
  for (const words of ["When", "Daily 09:00", "Level", "Fix for review", "Managed by", "Juno", "Checks", "Nothing new", "Failed", "exit code 7", "2 missed, ran once"]) {
    expect([words, cardText().includes(words)]).toEqual([words, true]);
  }
  expect(card()!.querySelector('[data-slot="schedule-card-ask"]')?.textContent).toBe("To change the schedule, ask Juno.");
  // Read only: nothing in it is a control.
  expect(card()!.querySelectorAll("button, input, select, textarea, a").length).toBe(0);
});

test("a paused schedule says why; the level reads in words", async () => {
  const s = chip(dutySummaryDto({ schedules: [scheduleDto("sch_1", { status: "paused", pausedReason: "its check failed 5 times in a row", nextDueAt: null })] }));
  expect(s.button().textContent).toBe("Paused");
  await act(async () => { s.button().click(); });
  await settleUntil(() => cardText().includes("Nothing new"), "the checks");
  expect(cardText()).toContain("Paused: its check failed 5 times in a row");
  expect(cardText()).toContain("Investigate and recommend");
});
