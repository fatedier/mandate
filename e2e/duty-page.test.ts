import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { ScheduleStore } from "../src/server/modules/schedules/schedule-store.js";
import { waitUntil } from "../tests/helpers/wait.js";
import { waitFor } from "./helpers/wait.js";

/**
 * The On duty page through the compiled server: every duty thread with its
 * checks; Run now, Pause and Resume; Show in sidebar and Remove from
 * sidebar; on a desktop and a phone.
 */

const browser = browserForFile();
const DAY = 24 * 3_600_000;
let server: RunningServer;

beforeAll(async () => {
  server = await startServer({
    configured: true,
    label: "duty-page",
    seed(dataDir) {
      const store = new MandateStore(dataDir);
      try {
        const agents = new AgentStore(store.db);
        const schedules = new ScheduleStore(store.db);
        const at = new Date(Date.now() - DAY).toISOString();
        const duty = (title: string, name: string, brief: string, status: "active" | "paused", cron = "0 9 * * *") => {
          const thread = agents.createManagerThread(title);
          const schedule = schedules.insert({
            threadId: thread.id, name, cron, timezone: "UTC", checkScript: `echo '{"wake":false}'`, checkTimeoutMs: 60_000,
            brief, status, nextDueAt: status === "active" ? new Date(Date.now() + DAY).toISOString() : null
          }, at);
          schedules.ensureDutyThread(thread.id, "investigate", `${dataDir}/notes-${thread.id}`, at);
          return { threadId: thread.id, scheduleId: schedule.id };
        };
        const sensors = duty("Greenhouse sensor watch", "sensors", "Odd readings from the bed sensors.", "active", "0 9 * * *");
        duty("Compost bin", "compost", "Fill level of the compost bin.", "paused", "0 9 * * 1");
        // A title as long as a thread's gets (60 characters), and a long brief, with a windowed cron.
        const windowed = duty("Nightly seed count for every tray and pot in the potting hut", "seeds", "New pests on the leaves of every bed in the greenhouse, with the spray and dose each one needs.", "active", "5 9-21/3 * * *");
        // Seed an unread duty report on the windowed duty so /duty and /threads verify it stays idle.
        const reportMsg = agents.appendMessage({ threadId: windowed.threadId, role: "assistant", source: "self", content: { type: "assistant", text: "Seed count updated." } });
        schedules.recordReport(reportMsg.id, windowed.threadId, "sent", at);
        // Seed past runs for the Wakes tab: one quiet (omitted), one woke paired with the report above, and one failed check.
        const wokeAt = new Date(Date.parse(at) - 30_000).toISOString();
        const wokeDone = new Date(Date.parse(at) - 28_000).toISOString();
        const failAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
        schedules.recordRun({ scheduleId: sensors.scheduleId, threadId: sensors.threadId, dueAt: wokeAt, startedAt: wokeAt, finishedAt: wokeDone, outcome: "quiet", exitCode: 0, durationMs: 400, line: "all quiet", missed: 0 });
        schedules.recordRun({ scheduleId: windowed.scheduleId, threadId: windowed.threadId, dueAt: wokeAt, startedAt: wokeAt, finishedAt: wokeDone, outcome: "woke", exitCode: 0, durationMs: 2000, line: "seed tray #4 low", missed: 0 });
        schedules.recordRun({ scheduleId: sensors.scheduleId, threadId: sensors.threadId, dueAt: failAt, startedAt: failAt, finishedAt: failAt, outcome: "failed", exitCode: 1, durationMs: 1500, line: "sensor probe timed out", missed: 0 });
      } finally {
        store.db.close();
      }
    }
  });
}, 60_000);

afterAll(() => { server?.cleanup(); });

async function open(viewport: { width: number; height: number }): Promise<Page> {
  const page = await browser.newPage({ viewport, ...(viewport.width < 768 ? { hasTouch: true, isMobile: true } : {}) });
  attachPageDiagnostics(page);
  await page.goto(`${server.baseUrl}/duty`);
  await waitFor(page.locator('[data-slot="duty-row"]').first(), { timeout: 15_000 });
  return page;
}

const row = (page: Page, title: string) => page.locator('[data-slot="duty-row"]', { hasText: title }).first();
const sidebarGroup = (page: Page) => page.locator('[role="group"][aria-label="On duty"]');

test("a long title or brief stays on its line inside the list, with room for the title, on a wide and a narrow desktop", async () => {
  // 768: a desktop window beside the sidebar, too narrow for the columns.
  for (const width of [1280, 1024, 768]) {
    const page = await open({ width, height: 800 });
    try {
      await page.waitForFunction(() => document.querySelector('[data-slot="duty-list"]')!.getBoundingClientRect().width > 0);
      const fits = await page.evaluate(() => {
        const list = document.querySelector('[data-slot="duty-list"]')!;
        const column = list.parentElement!.getBoundingClientRect();
        const title = [...document.querySelectorAll<HTMLElement>('[data-slot="duty-title"]')].find((t) => t.textContent!.startsWith("Nightly"))!;
        const box = title.getBoundingClientRect();
        return { list: list.getBoundingClientRect().right <= column.right + 1, oneLine: box.height < 24, room: box.width > 120 };
      });
      expect([width, fits]).toEqual([width, { list: true, oneLine: true, room: true }]);
      expect([width, await pageOverflow(page)]).toEqual([width, []]);
    } finally {
      await page.close();
    }
  }
}, 60_000);

test("the page lists the duty threads; a check runs, pauses and resumes; a thread goes in and out of the sidebar", async () => {
  const page = await open({ width: 1440, height: 900 });
  try {
    expect(await page.locator('[data-slot="duty-row"]').evaluateAll((rows) => rows.map((r) => r.getAttribute("data-thread-id")))).toHaveLength(3);
    await waitFor(page.locator('[data-slot="duty-timeline"]'));
    await waitFor(page.locator('[data-slot="duty-density"]'));
    expect(await page.locator('[data-slot="duty-timeline-item"]').count()).toBe(2);
    // Wakes tab shows past woken + failed checks (quiet omitted) with report badges and expandable trigger detail.
    await page.locator('[data-slot="duty-rail-tab"][data-tab="wakes"]').click();
    await waitFor(page.locator('[data-slot="duty-wake-item"]').first(), { timeout: 10_000 });
    expect(await page.locator('[data-slot="duty-wake-item"]').count()).toBe(2);
    expect(await page.locator('[data-slot="duty-wake-badge"]').allTextContents()).toEqual(["Failed", "Reported"]);
    await page.locator('[data-slot="duty-wake-item"]').first().click();
    await waitFor(page.locator('[data-slot="duty-wake-detail"]').getByText("sensor probe timed out"), { timeout: 5_000 });
    expect(await pageOverflow(page)).toEqual([]);
    await page.locator('[data-slot="duty-rail-tab"][data-tab="upcoming"]').click();
    await waitFor(page.locator('[data-slot="duty-timeline-item"]').first(), { timeout: 5_000 });
    // Live search narrows both cards and timeline (matching title + brief), and Escape restores them.
    const search = page.locator('[data-slot="duty-search"]');
    await search.fill("sensor");
    expect(await page.locator('[data-slot="duty-row"]').count()).toBe(1);
    expect(await page.locator('[data-slot="duty-timeline-item"]').count()).toBe(1);
    await search.press("Escape");
    expect(await page.locator('[data-slot="duty-row"]').count()).toBe(3);
    await waitFor(row(page, "Greenhouse sensor watch").getByText("Odd readings from the bed sensors."));
    await waitFor(row(page, "Compost bin").getByText("Mon 09:00"));
    await waitFor(row(page, "Nightly seed count").getByText("Every 3h, 09:05–21:05"));
    await waitFor(page.locator('[data-slot="duty-chip"]', { hasText: "All" }).getByText("3"));
    // The nav entry: no check is failing, so no count (nor a total on duty).
    expect(await page.locator('[data-slot="on-duty-nav"]').textContent()).toBe("On duty");
    // Run now: the check runs on the server and its outcome comes back over the stream.
    await row(page, "Greenhouse sensor watch").hover();
    await row(page, "Greenhouse sensor watch").getByRole("button", { name: "Run now" }).click();
    await waitFor(row(page, "Greenhouse sensor watch").getByText("Run now · nothing new"), { timeout: 20_000 });
    // Pause, then Resume.
    await row(page, "Greenhouse sensor watch").getByRole("button", { name: "Pause" }).click();
    await waitFor(row(page, "Greenhouse sensor watch").locator('[data-slot="duty-outcome"]', { hasText: "Paused" }), { timeout: 10_000 });
    expect(await page.locator('[data-slot="duty-chip"]', { hasText: "Paused" }).textContent()).toBe("Paused 2");
    await row(page, "Greenhouse sensor watch").getByRole("button", { name: "Resume" }).click();
    await waitFor(row(page, "Greenhouse sensor watch").getByRole("button", { name: "Pause" }), { timeout: 10_000 });
    // Into the sidebar from the row's menu, and out again.
    expect(await sidebarGroup(page).count()).toBe(0);
    await row(page, "Compost bin").hover();
    await row(page, "Compost bin").getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Show in sidebar" }).click();
    await waitFor(sidebarGroup(page).getByText("Compost bin"), { timeout: 10_000 });
    await row(page, "Compost bin").getByRole("button", { name: "More actions" }).click();
    await page.getByRole("menuitem", { name: "Remove from sidebar" }).click();
    await waitUntil(async () => (await sidebarGroup(page).count()) === 0 || null, { timeout: 10_000, label: "the group gone" });
    // Pressing the row (not its title) shows its checks.
    await row(page, "Greenhouse sensor watch").locator('[data-slot="duty-last"]').click();
    await waitFor(page.locator('[data-slot="duty-runs"]').getByText("Run now · nothing new"), { timeout: 10_000 });
    await look(page, "desktop");
    // An unread duty report stays idle on /duty and /threads (reports are read in the personal agent).
    expect(await row(page, "Nightly seed count").locator('[role="img"]').getAttribute("data-mark")).toBeNull();
    expect(await row(page, "Nightly seed count").locator('[role="img"]').getAttribute("aria-label")).toBe("state: idle");
    await page.goto(`${server.baseUrl}/threads`);
    await waitFor(page.locator('[data-slot="thread-row"]').first(), { timeout: 15_000 });
    const dutyRow = page.locator('[data-slot="thread-row"]', { hasText: "Nightly seed count" }).first();
    expect(await dutyRow.locator('[role="img"]').getAttribute("data-mark")).toBeNull();
    expect(await dutyRow.locator('[role="img"]').getAttribute("aria-label")).toBe("state: idle");
    await page.goto(`${server.baseUrl}/duty`);
    await waitFor(page.locator('[data-slot="duty-row"]').first(), { timeout: 15_000 });
    // The title opens the thread.
    await row(page, "Greenhouse sensor watch").locator('[data-slot="duty-title"]').click();
    await page.waitForURL(/\/threads\//, { timeout: 5_000 });
  } finally {
    await page.close();
  }

  const phone = await open({ width: 390, height: 844 });
  try {
    const card = row(phone, "Compost bin");
    expect(await card.locator('[data-slot="duty-schedule"]').textContent()).toContain("Mon 09:00");
    expect(await row(phone, "Nightly seed count").locator('[data-slot="duty-schedule"]').textContent()).toContain("Every 3h, 09:05–21:05");
    expect(await row(phone, "Greenhouse sensor watch").locator('[data-slot="duty-meta"] > span').allTextContents()).not.toContain("·");
    expect(await pageOverflow(phone)).toEqual([]);
    // On a phone: ⋯ is always there, with Resume in it.
    await card.getByRole("button", { name: "More actions" }).click();
    await waitFor(phone.getByRole("menuitem", { name: "Resume" }), { timeout: 5_000 });
    await phone.keyboard.press("Escape");
    await waitFor(phone.getByRole("menu"), { state: "detached", timeout: 5_000 });
    await card.locator('[data-slot="duty-outcome"]').click();
    await waitFor(phone.locator('[data-slot="duty-runs"]'), { timeout: 5_000 });
    // Stacked mobile tabs include Wakes without nested rail tabs.
    await phone.locator('[data-slot="duty-view-tab"][data-tab="wakes"]').click();
    await waitFor(phone.locator('[data-slot="duty-wake-item"]').first(), { timeout: 10_000 });
    expect(await phone.locator('[data-slot="duty-wake-item"]').count()).toBe(2);
    expect(await phone.locator('[data-slot="duty-rail-tab"]').count()).toBe(0);
    expect(await pageOverflow(phone)).toEqual([]);
    await phone.locator('[data-slot="duty-view-tab"][data-tab="duties"]').click();
    await look(phone, "phone");
    // The drawer carries the page's entry.
    await phone.getByRole("button", { name: "Open navigation" }).click();
    await waitFor(phone.locator('[data-slot="on-duty-nav"]'), { timeout: 5_000 });
  } finally {
    await phone.close();
  }

  // On a wide touch screen (tablet), desktop columns stay while single-schedule
  // Run now / Pause / Resume stay reachable inside ⋯.
  const tablet = await browser.newPage({ viewport: { width: 1280, height: 800 }, hasTouch: true, isMobile: true });
  attachPageDiagnostics(tablet);
  try {
    await tablet.goto(`${server.baseUrl}/duty`);
    await waitFor(tablet.locator('[data-slot="duty-timeline"]'), { timeout: 15_000 });
    await row(tablet, "Greenhouse sensor watch").getByRole("button", { name: "More actions" }).tap();
    expect(await tablet.getByRole("menuitem").allTextContents()).toEqual(["Checks", "Run now", "Pause", "Show in sidebar", "Open"]);
    await tablet.keyboard.press("Escape");
    expect(await pageOverflow(tablet)).toEqual([]);
  } finally {
    await tablet.close();
  }
}, 90_000);
