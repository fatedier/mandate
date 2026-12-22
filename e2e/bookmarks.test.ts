import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { waitFor } from "./helpers/wait.js";

let server: RunningServer;
const browser = browserForFile();
const ids = { thread: "", reply: "", task: "", canvas: "" };
const REPLY_TEXT = "## Backup Checklist\n\nAlways run `sqlite3 \".backup ...\"` before swapping binaries.";

beforeAll(async () => {
  server = await startServer({
    configured: true,
    label: "bookmarks",
    seed(dataDir) {
      const configFile = path.join(dataDir, "config.json");
      const config = flatFromFile(JSON.parse(fs.readFileSync(configFile, "utf8"))) as Record<string, unknown>;
      config.agent = { ...(config.agent as Record<string, unknown>), personalAgentName: "Nova" };
      fs.writeFileSync(configFile, JSON.stringify(fileFromFlat(config), null, 2));
      const store = new MandateStore(dataDir);
      try {
        const agents = new AgentStore(store.db);
        const board = new TaskBoardService({
          db: store.db,
          agentStore: agents,
          sse: { emit: () => {} } as never,
          threadDots: () => new Map()
        });
        const thread = agents.createManagerThread("Release Checklist");
        ids.thread = thread.id;
        ids.task = board.create({ title: "Verify staging backups", description: "Confirm online backup succeeds." }, "owner").id;
        ids.canvas = new CanvasStore(store.db, dataDir).create({
          title: "Q4 Runtime Report",
          scope: "manager",
          scopeId: null,
          threadId: thread.id
        }).id;
        const asked = agents.appendMessage({
          threadId: thread.id,
          role: "user",
          source: "user",
          content: { type: "text", text: "What are the key backup steps?" }
        });
        store.db.prepare(
          `insert into agent_wakes (id, thread_id, reason, trigger_message_id, status, step_count, started_at, finished_at)
           values (?, ?, 'user_message', ?, 'finished', 1, '2026-12-12T10:00:05.000Z', '2026-12-12T10:02:10.000Z')`
        ).run("wake_bm_1", thread.id, asked.id);
        ids.reply = agents.appendMessage({
          threadId: thread.id,
          role: "assistant",
          source: "self",
          wakeId: "wake_bm_1",
          content: { type: "assistant", text: REPLY_TEXT }
        }).id;
        store.db.prepare(`update agent_messages set created_at = ? where id = ?`).run("2026-12-12T10:00:00.000Z", asked.id);
        store.db.prepare(`update agent_messages set created_at = ? where id = ?`).run("2026-12-12T10:02:10.000Z", ids.reply);
      } finally {
        store.db.close();
      }
    }
  });
}, 60_000);

afterAll(() => { server?.cleanup(); });

test("desktop: bookmark a reply and thread from overflow menus, inspect in split /bookmarks view, persist across reload, and remove", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, colorScheme: "dark" });
  const page = await context.newPage();
  const diag = attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    const replyRow = page.locator('[data-slot="transcript-row"]', { hasText: "Backup Checklist" }).first();
    await waitFor(replyRow);
    expect(await replyRow.locator('[data-slot="row-worked"]').textContent()).toContain("Worked for 2m 05s");

    // Bookmark the model reply from its ··· overflow menu.
    await replyRow.locator('button[data-slot="reply-more-actions"]').click();
    await page.getByRole("menuitem", { name: "Bookmark reply" }).click();
    await waitFor(replyRow.locator('[data-slot="reply-bookmarked"]'));

    // Bookmark the thread from the thread header's ··· menu.
    await page.getByRole("button", { name: "Thread actions" }).click();
    await page.getByRole("menuitem", { name: "Bookmark" }).click();
    await waitFor(page.locator('[data-slot="bookmarked-mark"]').first());

    // Open Bookmarks via the unified Desk nav row and Desk header tab.
    const deskRow = page.locator('[data-slot="desk-nav"]');
    await waitFor(deskRow);
    await deskRow.click();
    const bookmarksTab = page.locator('[data-slot="desk-tab-bookmarks"]');
    await waitFor(bookmarksTab);
    await bookmarksTab.click();
    await waitFor(page.locator('[data-slot="bookmarks-page"][data-layout="split"]'));
    expect(await page.locator('[data-slot="bookmark-row"]').count()).toBe(2);

    // Filter to Replies and verify the full Markdown snapshot renders in the split reader.
    await page.getByRole("tab", { name: /Replies/ }).click();
    expect(await page.locator('[data-slot="bookmark-row"]').count()).toBe(1);
    await waitFor(page.locator('[data-slot="bookmark-reader"]', { hasText: "Always run" }));
    await look(page, "bookmarks-desktop-split");

    // Reload persists bookmarks from SQLite.
    await page.reload();
    await waitFor(page.locator('[data-slot="bookmarks-page"][data-layout="split"]'));
    expect(await page.locator('[data-slot="bookmark-row"]').count()).toBe(2);

    // Remove the thread bookmark from the list (leaving the reply bookmark for the mobile test).
    const threadBookmark = page.locator('[data-slot="bookmark-row"][data-bookmark-kind="thread"]');
    await threadBookmark.hover();
    await threadBookmark.locator('button[title="Remove bookmark"]').click();
    await page.waitForFunction(() => document.querySelectorAll('[data-slot="bookmark-row"]').length === 1);
    expect(diag.errorCount()).toBe(0);
  } finally {
    await context.close();
  }
}, 60_000);

test("mobile 320px: bookmarked long-turn reply action row stays within viewport and /bookmarks opens compact reply reader", async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true, colorScheme: "light" });
  const page = await context.newPage();
  const diag = attachPageDiagnostics(page);
  page.setDefaultTimeout(8000);
  try {
    // Check touch targets and viewport fit on a 320px phone for a bookmarked long-turn reply ("Worked for 2m 05s").
    await page.goto(`${server.baseUrl}/threads/${ids.thread}`);
    const replyRow = page.locator('[data-slot="transcript-row"]', { hasText: "Backup Checklist" }).first();
    await waitFor(replyRow);
    expect(await replyRow.locator('[data-slot="row-worked"]').textContent()).toContain("Worked for 2m 05s");
    const boxes = await replyRow.locator('[data-slot="row-actions"] button').evaluateAll((buttons) =>
      buttons.map((b) => {
        const r = b.getBoundingClientRect();
        return { label: b.getAttribute("aria-label"), left: r.left, right: r.right, width: r.width };
      })
    );
    expect(boxes.map((b) => b.label)).toEqual(["Copy message", "Open in panel", "More actions", "Remove bookmark"]);
    for (const box of boxes) {
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(320);
    }
    for (let i = 1; i < boxes.length; i += 1) {
      // Centers must be at least 44px apart on coarse pointers so 44px hit areas never overlap.
      const prevCenter = (boxes[i - 1]!.left + boxes[i - 1]!.right) / 2;
      const curCenter = (boxes[i]!.left + boxes[i]!.right) / 2;
      expect(curCenter - prevCenter).toBeGreaterThanOrEqual(43.5);
    }

    // Ensure the reply is bookmarked, then open /bookmarks on mobile.
    await page.goto(`${server.baseUrl}/bookmarks`);
    await waitFor(page.locator('[data-slot="bookmarks-page"][data-layout="compact"]'));
    expect(await page.locator('[data-slot="bookmark-reader"]').count()).toBe(0);

    // Tap the reply bookmark → full-pane reader opens with Back button.
    const replyBookmark = page.locator('[data-slot="bookmark-row"][data-bookmark-kind="reply"]').first();
    await waitFor(replyBookmark);
    await replyBookmark.locator("button").first().tap();
    await waitFor(page.locator('[data-slot="bookmark-reader"]', { hasText: "Always run" }));
    await look(page, "bookmarks-mobile-reader");

    // Tap Back → returns to the compact list.
    await page.getByRole("button", { name: "Back" }).tap();
    await waitFor(page.locator('[data-slot="bookmarks-list"]'));
    expect(await page.locator('[data-slot="bookmark-reader"]').count()).toBe(0);
    expect(diag.errorCount()).toBe(0);
  } finally {
    await context.close();
  }
}, 60_000);
