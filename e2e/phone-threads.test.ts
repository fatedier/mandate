import { expect, test } from "bun:test";
import { emptyPlan, type WorkerPlanDto } from "../src/shared/api/plans";
import { startWorkspaceFixture, THREAD_ID } from "./helpers/workspace-fixture";
import { pageOverflow } from "./helpers/page-overflow.js";
import { browserForFile } from "./helpers/browser.js";
import { trackPageErrors } from "./helpers/page-diagnostics.js";
import { waitFor } from "./helpers/wait.js";

const browser = browserForFile();

const at = "2026-09-27T10:00:00.000Z";
const question = "Accept the write-behind risk?";
const plan: WorkerPlanDto = {
  ...emptyPlan("zoom-worker"),
  openQuestions: [question],
  steps: [{ id: 1, title: "Measure write-behind", status: "in_progress", note: "", createdAt: at, startedAt: at, blockedAt: null, completedAt: null, updatedAt: at }],
  updatedAt: at
};

test("a phone opens a worker link into its thread with the worker in its sheet", async () => {
  const fixture = startWorkspaceFixture();
  fixture.setPlan(plan);
  fixture.setThreadStatus({
    threads: [{ threadId: THREAD_ID, state: "needs_you" }],
    waiting: [{
      key: "worker:zoom-worker:input", kind: "worker", waiting: "input", threadId: THREAD_ID, threadTitle: "project-1 3.21 release",
      workerId: "zoom-worker", workerName: "zoom-worker", text: question,
      place: { projectName: "Zoom project", projectSlug: "zoom-project", workerSlug: "zoom-worker" }
    }]
  });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`);

    // The thread, its chat full screen, and the worker in a full-height sheet
    // on its Chat tab (it waits for an answer).
    await page.waitForURL(`${fixture.baseUrl}/threads/${THREAD_ID}`);
    await waitFor(page.getByPlaceholder("Message the manager…"));
    const sheet = page.locator('[data-slot="worker-sheet"]');
    await waitFor(sheet.locator('[data-worker-tab="zoom-worker"][aria-selected="true"]'));
    expect(await sheet.getAttribute("data-expanded")).toBe("true");
    expect(await sheet.locator('[role="tab"][aria-selected="true"]', { hasText: "Chat" }).count()).toBe(1);
    expect(await pageOverflow(page)).toEqual([]);

    // Back: close the sheet, and the menu lists the thread.
    await page.keyboard.press("Escape");
    await waitFor(sheet, { state: "detached" });
    await page.getByRole("button", { name: "Open navigation" }).tap();
    await waitFor(page.locator('[role="group"][aria-label="Threads"] [data-thread-title="project-1 3.21 release"]'));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    fixture.stop();
  }
}, 20000);

test("on a narrow phone the worker's tabs scroll and its menu stays in view", async () => {
  const fixture = startWorkspaceFixture();
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`);
    const sheet = page.locator('[data-slot="worker-sheet"]');
    // A branch-backed worker: all five tabs.
    await waitFor(sheet.getByRole("tab", { name: "Changes", exact: true }));
    const menu = sheet.getByRole("button", { name: "Worker actions" });
    await waitFor(menu);
    const box = (await menu.boundingBox())!;
    expect(box.x >= 0 && box.x + box.width <= 320).toBe(true);
    expect(await pageOverflow(page)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    fixture.stop();
  }
}, 20000);
