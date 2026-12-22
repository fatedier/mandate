import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { Sidebar } from "@/shell/Sidebar";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useThreadStatusStore } from "@/store/thread-status";
import { API_PATHS } from "@shared/api-contracts";
import type { ManagerThreadDto } from "@shared/api/agents";
import type { ThreadDot } from "@shared/thread-dot";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount } from "../helpers/mount.js";
import { dutySummaryDto, managerThreadDto, scheduleDto } from "../helpers/client-builders.js";

afterEach(() => {
  // Unmount before the stores the lists read are reset under them.
  runCleanups();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
    useThreadStatusStore.getState().replace({ threads: [], waiting: [] });
  });
});

const HOUR = 3_600_000;
// Later today, whenever the test runs; and three days on.
const soon = new Date(new Date().setHours(23, 59, 0, 0)).toISOString();
const later = new Date(Date.now() + 3 * 24 * HOUR).toISOString();

const thread = (id: string, patch: Partial<ManagerThreadDto> = {}) => managerThreadDto(id, { title: `Thread ${id}`, ...patch });
const duty = (nextDueAt: string | null, status: "active" | "paused" = "active", over: { off?: boolean; sidebarAddedAt?: string | null; running?: boolean; reportedSeq?: number | null } = {}) =>
  dutySummaryDto({
    schedulesOff: over.off ?? false, sidebarAddedAt: over.sidebarAddedAt ?? null, reportedSeq: over.reportedSeq ?? null,
    schedules: [scheduleDto("sch_1", { nextDueAt, status, running: over.running ?? false })]
  });

/** Duty threads D1 (due within the day, put in the sidebar second), D2 (paused, not put there), D3 (due in three days, put there first) and ordinary T. */
function threads(over: { off?: boolean; d1?: Parameters<typeof duty>[2] } = {}) {
  return [
    thread("T", { lastActivityAt: "2026-09-27T13:00:00.000Z" }),
    thread("D1", { lastActivityAt: "2026-09-27T12:00:00.000Z", duty: duty(soon, "active", { off: over.off, sidebarAddedAt: "2026-11-05T10:00:00.000Z", ...over.d1 }) }),
    thread("D2", { lastActivityAt: "2026-09-27T11:00:00.000Z", duty: duty(null, "paused", { off: over.off }) }),
    thread("D3", { lastActivityAt: "2026-09-27T08:00:00.000Z", duty: duty(later, "active", { off: over.off, sidebarAddedAt: "2026-11-05T09:00:00.000Z" }) })
  ];
}
function seed(over: Parameters<typeof threads>[0] = {}) {
  act(() => {
    useManagerThreadsStore.getState().replaceAll(threads(over));
    useThreadStatusStore.getState().replace({
      threads: (Object.entries({ T: "idle", D1: "idle", D2: "idle", D3: "needs_you" }) as Array<[string, ThreadDot]>).map(([threadId, state]) => ({ threadId, state })),
      waiting: []
    });
  });
}

const render = (node: React.ReactNode) => mount(<MemoryRouter initialEntries={["/projects"]}>{node}</MemoryRouter>).host;
test("a duty row's sidebar menu offers Remove from sidebar and deletes its sidebar pin, while an ordinary thread row does not", async () => {
  seed();
  const calls = mockFetch(() => jsonResponse({ ok: true }));
  const host = render(<Sidebar />);

  // Duty row menu in On duty section offers Remove from sidebar.
  const dutyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Actions for Thread D3"]')!;
  await act(async () => {
    dutyBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const dutyItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const removeItem = dutyItems.find((item) => item.textContent?.trim() === "Remove from sidebar");
  expect(removeItem === undefined).toBe(false);
  await act(async () => {
    removeItem!.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(calls.some((c) => c.method === "DELETE" && c.url.endsWith(API_PATHS.dutySidebar("D3")))).toBe(true);

  // Ordinary thread row menu under Threads does not offer Remove from sidebar.
  const plainBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Actions for Thread T"]')!;
  await act(async () => {
    plainBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  const plainItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((i) => i.textContent?.trim());
  expect(plainItems).not.toContain("Remove from sidebar");
});
