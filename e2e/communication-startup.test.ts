import { afterAll, beforeAll, expect, test } from "bun:test";
import { startWorkspaceFixture } from "./helpers/workspace-fixture";
import { browserForFile } from "./helpers/browser";
import { trackRequests } from "./helpers/settle";
import { waitFor } from "./helpers/wait.js";

let fixture: ReturnType<typeof startWorkspaceFixture>;
const browser = browserForFile();
beforeAll(() => {
  fixture = startWorkspaceFixture();
});
afterAll(() => { fixture?.stop(); });

test("A project's page renders from SSE with one request per initial collection", async () => {
  const page = await browser.newPage();
  const requests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname.startsWith("/api/")) requests.push(url.pathname + url.search);
  });
  // Counted once the page has loaded all it loads: a second read begun late is counted too.
  const loads = await trackRequests(page);
  try {
    await page.goto(fixture.baseUrl + "/projects/zoom-project");
    await waitFor(page.getByText("Worker pane zoom", { exact: true }).first());
    await loads.idle();
    expect(requests).not.toContain("/api/state");
    expect(requests.filter((url) => url.startsWith("/api/work-items?"))).toEqual(["/api/work-items?limit=200"]);
    // No chat is on this page, so no conversation's history is read.
    expect(requests.filter((url) => url.startsWith("/api/agents/threads/") || url.includes("/thread?"))).toEqual([]);
    for (const url of ["/api/agents/active-wakes", "/api/events"]) {
      expect(requests.filter((request) => request === url)).toHaveLength(1);
    }
    // The setup checklist lives on Home now; nothing here asks twice.
    for (const url of ["/api/setup/status", "/api/settings/config"]) {
      expect(requests.filter((request) => request === url).length).toBeLessThanOrEqual(1);
    }
  } finally { await page.close(); }
}, 15000);

test("activity ages advance locally without another snapshot or duplicate error toasts", async () => {
  const page = await browser.newPage();
  try {
    await page.clock.install({ time: new Date("2026-09-13T00:00:00Z") });
    await page.goto(fixture.baseUrl + "/projects/zoom-project");
    // The relative time sits beside the stretched link inside the worker row.
    const card = page.locator('[data-slot="worker-row"]').filter({ hasText: "Worker pane zoom" }).first();
    await waitFor(card.getByText("just now", { exact: true }));

    // The errors go first: the clock's jump below outlasts the stream's
    // heartbeat, so the page reconnects, and an event sent while it does is lost.
    fixture.emit("error", { message: "fixture polling failure" });
    const toasts = page.locator("[data-sonner-toast]").filter({ hasText: "fixture polling failure" });
    await waitFor(toasts.first());
    fixture.emit("error", { message: "fixture polling failure", at: "later" });
    // A browser task after the second SSE frame lets BannerToaster run.
    await page.waitForTimeout(100);
    expect(await toasts.count()).toBe(1);

    await page.clock.fastForward(120000);
    await waitFor(card.getByText("2m ago", { exact: true }));
  } finally { await page.close(); }
}, 15000);
