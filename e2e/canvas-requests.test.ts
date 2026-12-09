import { expect, test } from "bun:test";
import { SSE_EVENTS } from "../src/shared/api-contracts";
import { startWorkspaceFixture, workerPath } from "./helpers/workspace-fixture";
import { browserForFile } from "./helpers/browser";
import { trackPageErrors } from "./helpers/page-diagnostics";
import { waitFor } from "./helpers/wait.js";

const browser = browserForFile();

const html = (text: string) => `<h1>${text}</h1><label>Draft <input id="draft" /></label>
  <script>document.body.dataset.instance = String(Math.random());</script>`;
const documentPath = "/api/canvas/zoom-canvas";

async function open() {
  const fixture = startWorkspaceFixture();
  fixture.setCanvasHtml(html("Original content"));
  // The reconnect below comes at once rather than after the browser's default wait.
  fixture.setReconnectDelay(50);
  // A narrow window: the thread page's phone layout, where the worker is a
  // sheet with no panel to open a canvas in, so it opens over the page as the
  // Canvas modal (inset, as on a wide window's pages without a panel).
  const page = await browser.newPage({ viewport: { width: 700, height: 960 } });
  page.setDefaultTimeout(5000);
  let requests = 0;
  let failures = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === documentPath) requests++; });
  page.on("requestfailed", (request) => { if (new URL(request.url()).pathname === documentPath) failures++; });
  const errors = trackPageErrors(page);
  const modal = page.getByRole("dialog", { name: "Canvas", exact: true });
  try {
    // The worker's Canvases tab. The Plan tab holds no canvas of its own, so
    // the modal is the document's only reader here.
    await page.goto(fixture.baseUrl + workerPath("canvases"));
    await waitFor(page.getByRole("button", { name: "Open report: Workspace canvas", exact: true }));
    return {
      fixture, page, modal, errors,
      requests: () => requests, failures: () => failures,
      updated: () => fixture.emit(SSE_EVENTS.canvasUpdated, { canvasId: "zoom-canvas", workerId: "zoom-worker" }),
      openModal: async () => {
        await page.getByRole("button", { name: /^Open report: / }).click();
        await waitFor(modal);
      },
      closeModal: async () => {
        await modal.getByRole("button", { name: "Close canvas", exact: true }).click();
        await waitFor(modal, { state: "detached" });
      },
      close: async () => { await page.close(); fixture.stop(); }
    };
  } catch (error) { await page.close(); fixture.stop(); throw error; }
}

test("reconnect refreshes the modal once and a publication revision refreshes its assets", async () => {
  const env = await open();
  try {
    let asset = "Initial asset";
    await env.page.route("**/api/canvas/zoom-canvas/assets/label.js", (route) => route.fulfill({
      contentType: "text/javascript", body: `document.getElementById("asset").textContent = ${JSON.stringify(asset)};`
    }));
    env.fixture.setCanvasHtml(`${html("With assets")}<p id="asset"></p><script src="label.js"></script>`);
    await env.openModal();
    await waitFor(env.modal.locator("iframe").contentFrame().getByText("Initial asset", { exact: true }));
    const before = env.requests();
    asset = "Updated asset";
    env.fixture.publishCanvasRevision();
    env.fixture.disconnectEvents();
    await waitFor(env.modal.locator("iframe").contentFrame().getByText("Updated asset", { exact: true }), { timeout: 10000 });
    expect(env.requests()).toBe(before + 1);
    expect(env.errors).toEqual([]);
  } finally { await env.close(); }
}, 15000);
