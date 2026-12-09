import { expect, test } from "bun:test";
import { startWorkspaceFixture, workerPath } from "./helpers/workspace-fixture";
import { browserForFile } from "./helpers/browser";
import { trackPageErrors } from "./helpers/page-diagnostics";
import { waitFor } from "./helpers/wait.js";

const browser = browserForFile();

const html = `<style>body{font:16px system-ui;padding:16px}</style>
  <label>Draft <input id="draft" /></label>`;

/** The worker's Canvases, in its thread's panel on a wide window, or in its
 *  sheet on a narrow one: the thread page's phone layout, with no panel to
 *  open a canvas in, so a report opens over the page as the Canvas modal
 *  (inset, as on a wide window's pages without a panel). */
async function open(width: 1440 | 700) {
  const fixture = startWorkspaceFixture();
  fixture.setCanvasHtml(html);
  const page = await browser.newPage({ viewport: { width, height: 960 } });
  page.setDefaultTimeout(5000);
  const errors = trackPageErrors(page);
  try {
    await page.goto(fixture.baseUrl + workerPath("canvases"));
    await waitFor(page.locator(width === 1440 ? '[data-slot="worker-panel"]' : '[data-slot="worker-sheet"]').getByRole("tab", { name: "Plan", exact: true }));
  } catch (error) {
    await page.close();
    fixture.stop();
    throw error;
  }
  return { fixture, page, errors, close: async () => { await page.close(); fixture.stop(); } };
}

// Opening a report and rendering /canvas/:id are canvas-requests' and
// canvas-report's. What is left here is the gallery's absence, on the pages
// that once linked to it.
test("there is no global Canvas gallery: no link to one, and its old route lands on Home", async () => {
  const env = await open(1440);
  try {
    await waitFor(env.page.getByRole("button", { name: /^Open report: / }));
    expect(await env.page.locator('a[href="/canvas"]').count()).toBe(0);
    await env.page.goto(`${env.fixture.baseUrl}/canvas/zoom-canvas`);
    await waitFor(env.page.locator("main iframe").contentFrame().locator("#draft"));
    expect(await env.page.locator('a[href="/canvas"]').count()).toBe(0);
    await env.page.goto(`${env.fixture.baseUrl}/canvas`);
    await env.page.waitForURL(`${env.fixture.baseUrl}/agent`);
    expect(env.errors).toEqual([]);
  } finally { await env.close(); }
}, 15000);

async function openModal(env: Awaited<ReturnType<typeof open>>) {
  await env.page.getByRole("button", { name: /^Open report: / }).click();
  const modal = env.page.getByRole("dialog", { name: "Canvas", exact: true });
  const frame = modal.locator("iframe").contentFrame();
  await waitFor(frame.locator("#draft"));
  return { modal, frame };
}

test("inside the Canvas modal, a closed dialog lets Escape close the modal and an open one keeps it", async () => {
  const env = await open(700);
  try {
    for (const kind of ["hidden", "display:none", "data-state=closed", "hidden ancestor", "visibility:hidden", "native closed"]) {
      const { modal, frame } = await openModal(env);
      await frame.locator("body").evaluate((body, kind) => {
        const wrapper = document.createElement("div");
        const dialog = document.createElement(kind === "native closed" ? "dialog" : "div");
        dialog.setAttribute("role", "dialog");
        dialog.textContent = "Closed dialog";
        if (kind === "hidden") dialog.hidden = true;
        if (kind === "display:none") dialog.style.display = "none";
        if (kind === "data-state=closed") dialog.dataset.state = "closed";
        if (kind === "hidden ancestor") wrapper.hidden = true;
        if (kind === "visibility:hidden") dialog.style.visibility = "hidden";
        wrapper.appendChild(dialog);
        body.appendChild(wrapper);
      }, kind);
      await frame.locator("#draft").focus();
      await env.page.keyboard.press("Escape");
      await waitFor(modal, { state: "detached", timeout: 2000 });
    }

    const { modal, frame } = await openModal(env);
    await frame.locator("body").evaluate((body) => {
      const dialog = document.createElement("dialog");
      dialog.textContent = "Open dialog";
      body.appendChild(dialog);
      dialog.showModal();
    });
    await frame.getByText("Open dialog", { exact: true }).click();
    await env.page.keyboard.press("Escape");
    await waitFor(frame.locator("dialog"), { state: "hidden" });
    // Let a wrongly forwarded Escape arrive before asserting the modal stayed.
    await env.page.waitForTimeout(100);
    expect(await modal.isVisible()).toBe(true);
    await frame.locator("#draft").focus();
    await env.page.keyboard.press("Escape");
    await waitFor(modal, { state: "detached" });
    expect(env.errors).toEqual([]);
  } finally { await env.close(); }
}, 30000);

test("a Canvas handler can consume Escape before it closes the modal", async () => {
  const env = await open(700);
  try {
    for (const target of ["document", "window"]) {
      const { modal, frame } = await openModal(env);
      await frame.locator("#draft").focus();
      await frame.locator("body").evaluate((body, target) => {
        delete body.dataset.escapeHandled;
        (target === "window" ? window : document).addEventListener("keydown", (event) => {
          event.preventDefault();
          body.dataset.escapeHandled = String(event.defaultPrevented);
        }, { once: true });
      }, target);
      await env.page.keyboard.press("Escape");
      await waitFor(frame.locator('body[data-escape-handled="true"]'));
      // Let a wrongly forwarded Escape arrive before asserting the modal stayed.
      await env.page.waitForTimeout(100);
      expect(await modal.isVisible()).toBe(true);
      await frame.locator("#draft").focus();
      await env.page.keyboard.press("Escape");
      await waitFor(modal, { state: "detached" });
    }
    expect(env.errors).toEqual([]);
  } finally { await env.close(); }
}, 20000);
