import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { waitUntil } from "../tests/helpers/wait.js";
import { waitFor } from "./helpers/wait.js";

// A task or a canvas named in a reply is mentioned in the composer from its
// own menu: a right-click on a desktop, a long press on a touch screen. The
// menu opens where it was asked for, on the screen, and Mention leaves the
// cursor in the composer after what it wrote.

let server: RunningServer;
const browser = browserForFile();
const ids = { thread: "", otherThread: "", task: "", canvas: "" };
const OTHER_THREAD = "Oven schedule";
const TASK = "Order rye flour for the weekend bake";
const CANVAS = "Weekend bake plan";

beforeAll(async () => {
  server = await startServer({
    configured: true,
    label: "chip-mention",
    seed(dataDir) {
      const configFile = path.join(dataDir, "config.json");
      const config = flatFromFile(JSON.parse(fs.readFileSync(configFile, "utf8"))) as Record<string, any>;
      config.agent = { ...config.agent, personalAgentName: "Juno" };
      fs.writeFileSync(configFile, JSON.stringify(fileFromFlat(config), null, 2));
      const store = new MandateStore(dataDir);
      try {
        const agents = new AgentStore(store.db);
        const board = new TaskBoardService({ db: store.db, agentStore: agents, sse: { emit: () => {} } as never, threadDots: () => new Map() });
        const thread = agents.createManagerThread("Weekend bake");
        ids.thread = thread.id;
        ids.otherThread = agents.createManagerThread(OTHER_THREAD).id;
        ids.task = board.create({ title: TASK }, "owner").id;
        ids.canvas = new CanvasStore(store.db, dataDir).create({ title: CANVAS, scope: "manager", scopeId: null, threadId: thread.id }).id;
        agents.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "What is left for the weekend?" } });
        agents.appendMessage({
          threadId: thread.id, role: "assistant", source: "self",
          content: { type: "assistant", text: `First [the flour](/tasks/${ids.task}). The rest is in [the plan](/canvas/${ids.canvas}).` }
        });
      } finally {
        store.db.close();
      }
    }
  });
}, 60_000);

afterAll(() => { server?.cleanup(); });

const chip = (page: Page) => page.locator(`[data-slot="task-chip"][data-task-id="${ids.task}"]`).first();
const menu = (page: Page) => page.locator('[data-slot="chip-menu"]');
const statusSubmenu = (page: Page) => page.locator('[data-slot="task-status-submenu"]');
const composer = (page: Page) => page.locator("textarea").first();

test("on a desktop a right-click on a task opens its menu at the pointer, and Mention writes it where the cursor was", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    await waitFor(chip(page));
    await composer(page).fill("Ask about  first");
    await composer(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(10, 10));
    const box = (await chip(page).boundingBox())!;
    const point = { x: box.x + 8, y: box.y + box.height / 2 };
    await page.mouse.click(point.x, point.y, { button: "right" });
    await waitFor(menu(page));
    expect(await menu(page).locator('[role="menuitem"]').allTextContents()).toEqual(["Mention", "Open", "Bookmark", "Status"]);
    expect(await statusSubmenu(page).count()).toBe(0);
    // Where it was asked for, and all of it on the screen.
    const at = (await menu(page).boundingBox())!;
    expect(Math.abs(at.x - point.x)).toBeLessThan(12);
    expect(at.x + at.width <= 1280 && at.y + at.height <= 800).toBe(true);
    await menu(page).locator('[data-slot="task-status-trigger"]').hover();
    await waitFor(statusSubmenu(page));
    expect(await statusSubmenu(page).locator('[role="menuitemradio"]').allTextContents()).toEqual([
      "Backlog", "Todo", "In progress", "In review", "Done", "Cancelled"
    ]);
    expect(await statusSubmenu(page).locator('[data-slot="task-status-item"][data-status="todo"]').getAttribute("aria-checked")).toBe("true");
    await look(page, "chip-menu-desktop");
    await menu(page).locator('[role="menuitem"]', { hasText: "Mention" }).click();
    await waitUntil(async () => (await composer(page).inputValue()) === `Ask about @${TASK} first`, { label: "the task was written at the cursor" });
    // The cursor stays in the composer, past what was written; the task did not open.
    const caret = await composer(page).evaluate((el: HTMLTextAreaElement) => ({ focused: document.activeElement === el, at: el.selectionStart }));
    expect(caret).toEqual({ focused: true, at: `Ask about @${TASK} `.length });
    expect(new URL(page.url()).pathname).toBe(`/threads/${ids.thread}`);
    await page.keyboard.type("today ");
    expect(await composer(page).inputValue()).toBe(`Ask about @${TASK} today first`);
  } finally {
    await page.close();
  }
});

test("a canvas link in a reply is mentioned by its title", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    const link = page.locator(`a[href="/canvas/${ids.canvas}"]`).first();
    await waitFor(link);
    await link.click({ button: "right" });
    await waitFor(menu(page));
    await menu(page).locator('[role="menuitem"]', { hasText: "Mention" }).click();
    await waitUntil(async () => (await composer(page).inputValue()) === `@${CANVAS} `, { label: "the canvas was written by its title" });
  } finally {
    await page.close();
  }
});

test("on a phone a long press opens the same menu with rows a finger can take, and the task does not open", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    await waitFor(chip(page));
    const box = (await chip(page).boundingBox())!;
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    // A finger held down, as a touch screen sends it.
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await waitFor(menu(page));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    // Its layout height: the menu opens from 95% scale, which a bounding box would measure.
    const rows = await menu(page).locator('[role="menuitem"]').evaluateAll((items) => items.map((item) => [item.textContent, (item as HTMLElement).offsetHeight]));
    expect(rows.map(([words]) => words)).toEqual(["Mention", "Open", "Bookmark", "Status"]);
    expect(rows.every(([, height]) => Number(height) >= 44)).toBe(true);
    expect(await statusSubmenu(page).count()).toBe(0);
    const at = (await menu(page).boundingBox())!;
    expect(at.x >= 0 && at.x + at.width <= 390 && at.y + at.height <= 844).toBe(true);
    expect(new URL(page.url()).pathname).toBe(`/threads/${ids.thread}`);
    await look(page, "chip-menu-phone");
    await menu(page).locator('[role="menuitem"]', { hasText: "Mention" }).tap();
    await waitUntil(async () => (await composer(page).inputValue()) === `@${TASK} `, { label: "the task was written in the composer" });
    await waitFor(menu(page), { state: "detached" });
    expect(new URL(page.url()).pathname).toBe(`/threads/${ids.thread}`);

    // Re-open on phone with an off-center press (where neither left nor right
    // of the parent menu alone fits a 142px submenu), tap Status, and verify
    // the submenu stays completely inside the viewport before tapping a status.
    const box2 = (await chip(page).boundingBox())!;
    const point2 = { x: Math.min(115, box2.x + box2.width - 8), y: box2.y + box2.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point2] });
    await waitFor(menu(page).and(page.locator('[data-state="open"]')));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await menu(page).locator('[data-slot="task-status-trigger"]').tap();
    await waitFor(statusSubmenu(page));
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    const statusRows = await statusSubmenu(page).locator('[role="menuitemradio"]').evaluateAll((items) => items.map((item) => [item.textContent, (item as HTMLElement).offsetHeight]));
    expect(statusRows.map(([words]) => words)).toEqual(["Backlog", "Todo", "In progress", "In review", "Done", "Cancelled"]);
    expect(statusRows.every(([, height]) => Number(height) >= 44)).toBe(true);
    const subBox = (await statusSubmenu(page).boundingBox())!;
    expect(subBox.x >= 0 && subBox.x + subBox.width <= 390 && subBox.y + subBox.height <= 844).toBe(true);
    await statusSubmenu(page).locator('[role="menuitemradio"]', { hasText: "In progress" }).tap();
    await waitUntil(async () => (await chip(page).locator('[data-slot="task-status-icon"]').getAttribute("data-status")) === "progress", {
      label: "the task chip updated its status to progress"
    });
    expect(new URL(page.url()).pathname).toBe(`/threads/${ids.thread}`);

    // Narrow 320px phone viewport with an off-center press near x=80 keeps the submenu onscreen too.
    await page.setViewportSize({ width: 320, height: 844 });
    const box3 = (await chip(page).boundingBox())!;
    const point3 = { x: Math.min(80, box3.x + box3.width - 8), y: box3.y + box3.height / 2 };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point3] });
    await waitFor(menu(page).and(page.locator('[data-state="open"]')));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await menu(page).locator('[data-slot="task-status-trigger"]').tap();
    await waitFor(statusSubmenu(page));
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    const subBox320 = (await statusSubmenu(page).boundingBox())!;
    expect(subBox320.x >= 0 && subBox320.x + subBox320.width <= 320 && subBox320.y + subBox320.height <= 844).toBe(true);
    await statusSubmenu(page).locator('[role="menuitemradio"]', { hasText: "Done" }).tap();
    await waitUntil(async () => (await chip(page).locator('[data-slot="task-status-icon"]').getAttribute("data-status")) === "done", {
      label: "the task chip updated its status to done on a 320px viewport"
    });
  } finally {
    await fetch(`${server.baseUrl}/api/task-board/tasks/${ids.task}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "todo" })
    }).catch(() => {});
    await context.close();
  }
}, 20_000);

test("a canvas in the thread panel offers Mention after Refresh and writes into the thread's composer", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    const link = page.locator(`a[href="/canvas/${ids.canvas}"]`).first();
    await waitFor(link);
    await link.click();
    const bar = page.locator('[data-slot="canvas-tab-bar"]');
    await waitFor(bar);
    const trigger = bar.getByRole("button", { name: "Canvas menu" });
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    const items = page.locator('[role="menu"][data-state="open"] [role="menuitem"]');
    expect((await items.allTextContents()).slice(-4)).toEqual(["Refresh", "Mention", "Close tab", "Delete canvas…"]);
    // Keyboard selection must leave focus in the composer even after the
    // dropdown's exit animation and its own close-auto-focus restoration.
    await items.filter({ hasText: "Mention" }).focus();
    await page.keyboard.press("Enter");
    await waitUntil(async () => (await composer(page).inputValue()) === `@${CANVAS} `, { label: "the panel canvas was mentioned" });
    await waitUntil(async () => composer(page).evaluate((el: HTMLTextAreaElement, label) => document.activeElement === el && el.selectionStart === `@${label} `.length, CANVAS), { label: "focus in the composer after the menu closed" });
    expect(new URL(page.url()).pathname).toBe(`/threads/${ids.thread}`);
  } finally {
    await page.close();
  }
});

test("on a phone a standalone canvas Mention returns to the conversation it came from", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    await waitFor(composer(page));
    await page.goto(`${server.baseUrl}/canvas/${ids.canvas}`);
    const trigger = page.getByRole("button", { name: "Canvas menu" });
    await waitFor(trigger);
    await trigger.tap();
    const items = page.locator('[role="menu"][data-state="open"] [role="menuitem"]');
    await items.filter({ hasText: "Mention" }).tap();
    await waitUntil(async () => new URL(page.url()).pathname === `/threads/${ids.thread}`, { label: "back at the thread" });
    await waitUntil(async () => (await composer(page).inputValue()) === `@${CANVAS} `, { label: "the canvas waited for the returning composer" });
    await waitUntil(async () => composer(page).evaluate((el: HTMLTextAreaElement) => document.activeElement === el), { label: "focus after returning to the conversation" });
  } finally {
    await context.close();
  }
}, 20_000);

test("sidebar thread row menu offers Mention instead of Compact now on conversation pages, hides self-mention, and keeps Compact now in the thread header", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    await waitFor(composer(page));

    // Another thread's sidebar row offers Mention (and no Compact now) and keeps focus in the composer.
    const otherTrigger = page.getByRole("button", { name: `Actions for ${OTHER_THREAD}` });
    await waitFor(otherTrigger);
    await otherTrigger.focus();
    await page.keyboard.press("ArrowDown");
    const items = page.locator('[role="menu"][data-state="open"] [role="menuitem"]');
    expect(await items.allTextContents()).toEqual(["Bookmark", "Open beside Juno", "Rename", "Mark as long-lived", "Mention", "Archive thread"]);
    await items.filter({ hasText: "Mention" }).focus();
    await page.keyboard.press("Enter");
    await waitUntil(async () => (await composer(page).inputValue()) === `@${OTHER_THREAD} `, { label: "the sidebar thread was mentioned" });
    await waitUntil(
      async () => composer(page).evaluate((el: HTMLTextAreaElement, label) => document.activeElement === el && el.selectionStart === `@${label} `.length, OTHER_THREAD),
      { label: "focus stays in the composer after sidebar menu closes" }
    );

    // Current thread's own sidebar row hides Mention (and has no Compact now).
    const selfTrigger = page.getByRole("button", { name: "Actions for Weekend bake" });
    await selfTrigger.focus();
    await page.keyboard.press("ArrowDown");
    expect(await items.allTextContents()).toEqual(["Bookmark", "Open beside Juno", "Rename", "Mark as long-lived", "Archive thread"]);
    await page.keyboard.press("Escape");

    // Thread page header ⋯ still keeps Compact now.
    await page.getByRole("button", { name: "Thread actions" }).click();
    expect(await items.allTextContents()).toContain("Compact now");
    await page.keyboard.press("Escape");

    // On a non-conversation page (/tasks), sidebar thread rows omit Mention too.
    await page.goto(`${server.baseUrl}/tasks`);
    await waitFor(otherTrigger);
    await otherTrigger.focus();
    await page.keyboard.press("ArrowDown");
    expect(await items.allTextContents()).toEqual(["Bookmark", "Open beside Juno", "Rename", "Mark as long-lived", "Archive thread"]);
  } finally {
    await page.close();
  }
}, 20_000);

test("on a phone, Mention from the mobile nav drawer closes the drawer, inserts the thread, and focuses the composer", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    await waitFor(composer(page));
    await page.getByRole("button", { name: "Open navigation" }).tap();
    const drawer = page.locator('[data-slot="sheet-content"]');
    await waitFor(drawer);
    const rowLink = drawer.locator(`[data-thread-title="${OTHER_THREAD}"]`);
    await waitFor(rowLink);
    expect(await drawer.locator('[data-slot="nav-row-menu"]').first().evaluate((el) => getComputedStyle(el).display)).toBe("none");
    const box = (await rowLink.boundingBox())!;
    const cx = Math.round(box.x + box.width / 2);
    const cy = Math.round(box.y + box.height / 2);
    await rowLink.evaluate((el, pt) => {
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 13, pointerType: "touch", clientX: pt.cx, clientY: pt.cy }));
    }, { cx, cy });
    const items = page.locator('[role="menu"][data-state="open"] [role="menuitem"]');
    await waitFor(items.first(), { timeout: 2_000 });
    await rowLink.evaluate((el, pt) => {
      el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 13, pointerType: "touch", clientX: pt.cx, clientY: pt.cy }));
      (el as HTMLElement).click();
    }, { cx, cy });
    expect(await items.allTextContents()).toEqual(["Bookmark", "Open beside Juno", "Rename", "Mark as long-lived", "Mention", "Archive thread"]);
    await items.filter({ hasText: "Mention" }).tap();
    await waitUntil(async () => (await drawer.count()) === 0, { label: "mobile nav drawer closed" });
    await waitUntil(async () => (await composer(page).inputValue()) === `@${OTHER_THREAD} `, { label: "thread mentioned from phone drawer" });
    await waitUntil(
      async () => composer(page).evaluate((el: HTMLTextAreaElement) => document.activeElement === el),
      { label: "focus in composer after mobile drawer closed" }
    );
  } finally {
    await context.close();
  }
}, 20_000);
