import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { look, trackPageErrors } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { trackRequests } from "./helpers/settle.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";
import { waitFor } from "./helpers/wait.js";

/**
 * Scrollbars never flash on mount, route switch, or programmatic scrollTop:
 * native vertical bars are hidden globally (`scrollbar-width: none`), the
 * sidebar stays quiet (`data-scrollbar="none"`), and desktop main vertical
 * scrollers reveal the zero-layout OverlayScrollbar at the pane's right edge
 * only on user scroll or edge hover. Horizontal drag regions keep
 * `.scrollbar-drag` (tested in `e2e/chat-table-scrollbar.test.ts`).
 */

const browser = browserForFile({ ignoreDefaultArgs: ["--hide-scrollbars"] });
let server: RunningServer;
let threadId = "";

beforeAll(async () => {
  server = await startServer({
    configured: true,
    seed(dataDir) {
      // The providers list checks the keyed provider: a closed local port
      // answers at once, inside the container, not the real OpenAI with the
      // placeholder key.
      const configFile = path.join(dataDir, "config.json");
      const config = (flatFromFile(JSON.parse(fs.readFileSync(configFile, "utf8"))) as unknown as Record<string, any>);
      config.models.providers.openai.baseURL = "http://127.0.0.1:9/v1";
      fs.writeFileSync(configFile, JSON.stringify(fileFromFlat(config), null, 2));
      const store = new MandateStore(dataDir);
      try {
        const agent = new AgentStore(store.db);
        threadId = agent.latestManagerThread("Release checklist").id;
        for (let i = 0; i < 16; i++) {
          const ask = agent.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text: `Question ${i + 1}: what does the nightly job keep?` } });
          const wake = agent.createWake({ threadId, reason: "user", triggerMessageId: ask.id });
          agent.appendMessage({ threadId, role: "assistant", source: "self", wakeId: wake.id, content: { type: "assistant", text: "It keeps the last seven days of build cache and removes the rest, at night, so it never competes with a build. ".repeat(3) } });
          agent.finishWake(wake.id, "finished");
        }
      } finally {
        store.db.close();
      }
    }
  });
}, 60_000);
afterAll(() => server?.cleanup());

/** A scroller's right edge against the pane's: main's box less its own gutter. */
function edgeOf(page: Page, scroller: string) {
  return page.evaluate((scroller) => {
    const main = document.querySelector("main")!;
    const el = (scroller === "transcript"
      ? document.querySelector('[data-slot="transcript-column"]')!.parentElement
      : [...main.querySelectorAll<HTMLElement>("*")].find((node) => {
          const style = getComputedStyle(node);
          return ["auto", "scroll"].includes(style.overflowY) && node.scrollHeight > node.clientHeight;
        }))!;
    const box = el.getBoundingClientRect();
    const track = document.querySelector<HTMLElement>('[data-slot="overlay-scrollbar"]');
    const thumb = document.querySelector<HTMLElement>('[data-slot="overlay-scrollbar-thumb"]');
    return {
      paneRight: Math.round(main.getBoundingClientRect().left + main.clientLeft + main.clientWidth),
      right: Math.round(box.right),
      bar: el.offsetWidth - el.clientWidth - el.clientLeft * 2,
      scrolls: el.scrollHeight > el.clientHeight,
      nativeWidth: getComputedStyle(el).scrollbarWidth,
      overlayVisible: thumb?.dataset.visible ?? null,
      overlayRight: track ? Math.round(track.getBoundingClientRect().right) : null,
      overlayColor: thumb ? getComputedStyle(thumb).backgroundColor : null
    };
  }, scroller);
}

for (const [scheme, thumb] of [["dark", "rgba(255, 255, 255, 0.06)"], ["light", "rgba(0, 0, 0, 0.07)"]] as const) {
  test(`a thread's chat stays quiet on load and shows the overlay thumb at the pane's edge on wheel scroll (${scheme})`, async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
    const errors = trackPageErrors(page);
    try {
      await page.goto(`${server.baseUrl}/threads/${threadId}`);
      await waitFor(page.locator('[data-slot="transcript-row"]').last());
      const initial = await edgeOf(page, "transcript");
      await look(page, `thread-${scheme}`);
      // Zero native gutter and no flash on initial programmatic scroll-to-bottom.
      expect([initial.scrolls, initial.bar, initial.nativeWidth, initial.overlayVisible]).toEqual([true, 0, "none", "false"]);
      expect(initial.right).toBe(initial.paneRight);
      // User wheel scroll reveals the overlay thumb aligned to the pane's right edge in the unified thumb colour.
      await page.mouse.move(720, 450);
      await page.mouse.wheel(0, -180);
      await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-slot="overlay-scrollbar-thumb"]')?.dataset.visible === "true");
      const active = await edgeOf(page, "transcript");
      expect(active.overlayVisible).toBe("true");
      expect(active.overlayRight).toBe(active.paneRight);
      expect(active.overlayColor).toBe(thumb);
      // Sidebar stays quiet with native scrollbar hidden.
      const sidebar = await page.evaluate(() => {
        const nav = document.querySelector<HTMLElement>("[data-slot='app-nav'] [class*='overflow-y-auto']")!;
        return { width: getComputedStyle(nav).scrollbarWidth, optOut: nav.dataset.scrollbar ?? null };
      });
      expect(sidebar).toEqual({ width: "none", optOut: "none" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);
}

test("Settings' scroller runs at the pane's edge with its search box aligned over its sections", async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "dark" });
  const errors = trackPageErrors(page);
  try {
    await page.goto(`${server.baseUrl}/settings`);
    await waitFor(page.locator('[data-slot="settings-section"]').first());
    const seen = await edgeOf(page, "settings");
    await look(page, "settings");
    expect([seen.scrolls, seen.bar, seen.nativeWidth]).toEqual([true, 0, "none"]);
    expect(seen.right).toBe(seen.paneRight);
    const columns = await page.evaluate(() => {
      const box = (el: Element) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; };
      return {
        search: box(document.querySelector('input[placeholder="Search settings…"]')!),
        section: box(document.querySelector('[data-slot="settings-section"]')!)
      };
    });
    // Still a reading column (1120px max-width), not the full 1440px pane.
    expect(columns.section[1]! - columns.section[0]!).toBeLessThanOrEqual(1120);
    expect(columns.search).toEqual(columns.section);
    expect(errors).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);

// Native scrollbars stay hidden everywhere except explicit horizontal drag regions.
const scrollers = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("body *")]
  .filter((el) => {
    const style = getComputedStyle(el);
    return ["auto", "scroll"].includes(style.overflowY) || ["auto", "scroll"].includes(style.overflowX);
  })
  .map((el) => ({ at: `${el.tagName.toLowerCase()}${el.dataset.slot ? `[data-slot=${el.dataset.slot}]` : ""}.${[...el.classList].slice(0, 3).join(".")}`, drag: el.classList.contains("scrollbar-drag") || el.classList.contains("scrollbar-drag-desktop"), width: getComputedStyle(el).scrollbarWidth })));

/** What each page draws once its own code (which can come after the load)
 *  is in. */
const READY: Record<string, string> = {
  "/": "text=What should I be called?",
  "/settings?tab=providers": '[data-slot="providers-pane"]',
  "/memory": 'nav[aria-label="Memory views"]'
};

test("every non-drag scroller on the main pages suppresses native scrollbars", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  const requests = await trackRequests(page);
  try {
    const unexpected: Array<{ at: string; drag: boolean; width: string }> = [];
    for (const path of Object.keys(READY)) {
      await page.goto(`${server.baseUrl}${path}`);
      await waitFor(page.locator(READY[path]!).first());
      await requests.idle();
      const found = await scrollers(page);
      expect(found.length).toBeGreaterThan(0);
      unexpected.push(...found.filter((s) => !s.drag && s.width !== "none"));
    }
    // The sidebar's nav list hides native scrollbars too.
    await page.goto(`${server.baseUrl}/`);
    await requests.idle();
    expect(await page.evaluate(() => getComputedStyle(document.querySelector("[data-slot='app-nav'] [class*='overflow-y-auto']")!).scrollbarWidth)).toBe("none");
    expect(unexpected).toEqual([]);
  } finally {
    await page.close();
  }
}, 30_000);
