import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { waitFor } from "./helpers/wait.js";

// The ledger's layouts and its path from the Overview to Logs, in a real
// browser against the built server. Invented threads and hosts; sample rates.

let server: RunningServer;
const browser = browserForFile();
const TEST_TIMEOUT_MS = 20_000;
const WAIT_MS = 8_000;

const MIN = 60_000;
const CLAUDE = "anthropic/claude-e2e";
const GPT = "openai/gpt-e2e";
const ref = (modelId: string, providerId: string) =>
  JSON.stringify({ origin: "litellm", providerId, providerName: providerId, modelId, dataDate: new Date().toISOString().slice(0, 10) });

interface Seeded {
  id: string;
  purpose?: string;
  scopeType?: string;
  thread?: string;
  model?: string;
  /** Minutes after the first call. */
  at: number;
  input?: number;
  read?: number;
  write?: number;
  micros?: number;
  wake?: string;
}

/** Three Cache expired calls, one Miss, one rebuild after a compaction, one
 *  GPT call not reused, a dream run: every verdict and section has a row. */
const CALLS: Seeded[] = [
  { id: "llm_led_m1_0", thread: "thr-release", at: 0, write: 100_000, micros: 520_000, wake: "wk-user" },
  { id: "llm_led_m1_1", thread: "thr-release", at: 10, input: 110_000, write: 110_000, micros: 580_000, wake: "wk-report" },
  { id: "llm_led_m1_2", thread: "thr-release", at: 12, input: 112_000, write: 112_000, micros: 590_000, wake: "wk-report" },
  { id: "llm_led_m1_c", purpose: "agent_compression", thread: "thr-release", at: 13, micros: 60_000 },
  { id: "llm_led_m1_3", thread: "thr-release", at: 14, write: 100_000, micros: 520_000, wake: "wk-report" },
  { id: "llm_led_m1_4", thread: "thr-release", at: 60, write: 100_000, micros: 520_000, wake: "wk-check" },
  { id: "llm_led_m2_0", thread: "thr-research", at: 0, write: 90_000, micros: 470_000, wake: "wk-alarm" },
  { id: "llm_led_m2_1", thread: "thr-research", at: 30, write: 95_000, micros: 495_000, wake: "wk-alarm" },
  { id: "llm_led_w_0", thread: "thr-worker", model: GPT, at: 0, read: 0, micros: 200_000, wake: "wk-watch" },
  { id: "llm_led_w_1", thread: "thr-worker", model: GPT, at: 120, read: 0, micros: 200_000, wake: "wk-watch" },
  { id: "llm_led_dream", purpose: "memory_dream", scopeType: "memory", thread: "global", model: GPT, at: 5, micros: 90_000 }
];

const EXPIRED_CALLS = 3;

function seed(dataDir: string): void {
  fs.mkdirSync(path.join(dataDir, "prices"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "prices", "litellm.json"), JSON.stringify({
    date: new Date().toISOString().slice(0, 10),
    entries: {
      "claude-e2e": { provider: "anthropic", rates: { base: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } } },
      "gpt-e2e": { provider: "openai", rates: { base: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } } }
    }
  }));
  const store = new MandateStore(dataDir);
  try {
    const base = Date.now() - 2 * 24 * 60 * MIN;
    const iso = (minutes: number) => new Date(base + minutes * MIN).toISOString();
    const thread = store.db.prepare("insert into agent_threads (id, scope, title, created_at, updated_at, archived_at) values (?, ?, ?, ?, ?, ?)");
    thread.run("thr-release", "manager", "Invented release", iso(0), iso(0), iso(200));
    thread.run("thr-research", "manager", "Invented research", iso(0), iso(0), iso(200));
    thread.run("thr-worker", "worker", "Invented worker", iso(0), iso(0), iso(200));
    const wake = store.db.prepare("insert into agent_wakes (id, thread_id, reason, status, started_at, finished_at) values (?, ?, ?, 'finished', ?, ?)");
    for (const [id, threadId, reason] of [
      ["wk-user", "thr-release", "user"], ["wk-report", "thr-release", "worker-report"], ["wk-check", "thr-release", "sweep"],
      ["wk-alarm", "thr-research", "alarm"], ["wk-monitor", "thr-worker", "pane-monitor"]
    ] as const) wake.run(id, threadId, reason, iso(0), iso(1));
    store.db.prepare("insert into memory_dream_runs (id, trigger, status, phase, started_at, finished_at) values ('dream-e2e', 'schedule', 'succeeded', 'user', ?, ?)").run(iso(5), iso(6));
    const insert = store.db.prepare(`
      insert into llm_calls (id, purpose, scope_type, scope_id, provider, provider_name, model, base_url, metadata_json,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, status, started_at, finished_at, latency_ms,
        created_at, updated_at, cost_source, cost_micros, cost_ref)
      values (?, ?, ?, ?, ?, 'gw', ?, 'https://gw.example.test/v1', ?, ?, 500, ?, ?, 'succeeded', ?, ?, 2000, ?, ?, 'list', ?, ?)
    `);
    for (const c of CALLS) {
      const model = c.model ?? CLAUDE;
      const input = c.input ?? 100_000;
      insert.run(
        // Claude through the Anthropic protocol, where Mandate marks its cache.
        c.id, c.purpose ?? "agent_wake_step", c.scopeType ?? "agent_thread", c.thread ?? "thr-release", model === CLAUDE ? "anthropic" : "openai-compatible", model,
        JSON.stringify(c.wake ? { providerName: "gw", wakeId: c.wake } : { providerName: "gw" }),
        input, c.read ?? 0, c.write ?? 0, iso(c.at), iso(c.at), iso(c.at), iso(c.at),
        c.micros ?? 100_000, model === CLAUDE ? ref("claude-e2e", "anthropic") : ref("gpt-e2e", "openai")
      );
    }
  } finally {
    store.db.close();
  }
}

beforeAll(async () => {
  server = await startServer({ configured: true, seed });
}, 60_000);

afterAll(async () => {
  server?.cleanup();
});

async function open(search: string, viewport: { width: number; height: number }): Promise<Page> {
  const page = await browser.newPage({ viewport });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(WAIT_MS);
  await page.goto(`${server.baseUrl}/activity${search}`);
  return page;
}

const titles = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll('[role="tabpanel"] [data-slot="section-title"]')].map((n) => n.textContent ?? ""));

test("a month names its peak alone, whole, above every bar", async () => {
  for (const viewport of [{ width: 390, height: 844 }, { width: 720, height: 900 }]) {
    const page = await browser.newPage({ viewport });
    attachPageDiagnostics(page);
    page.setDefaultTimeout(WAIT_MS);
    try {
      // A month of small, close days with one peak among them.
      await page.route("**/api/activity/summary?*", async (route) => {
        const response = await route.fetch();
        const payload = await response.json();
        const today = Date.parse(`${payload.dates.at(-1)}T00:00:00Z`);
        const dates = Array.from({ length: 30 }, (_, i) => new Date(today - (29 - i) * 86_400_000).toISOString().slice(0, 10));
        payload.dates = dates;
        payload.days = 30;
        payload.ledger.days = dates.map((date, i) => ({
          date,
          spendMicros: i === 22 ? 87_600 : 80_000 + (i % 5) * 1_000,
          expiredExtraMicros: 0,
          expiredCalls: 0,
          expiredRewrittenTokens: 0
        }));
        await route.fulfill({ response, json: payload });
      });
      await page.goto(`${server.baseUrl}/activity`);
      await waitFor(page.locator("[data-spend-day]").nth(29));
      await page.locator('[data-slot="activity-metric-toggle"]').getByRole("button", { name: "Spend", exact: true }).click();
      await waitFor(page.locator('[data-usage-chart="spend"]'));
      const seen = await page.evaluate(() => {
        const labels = [...document.querySelectorAll<HTMLElement>("[data-spend-label]")].filter((label) => label.getClientRects().length > 0 && label.textContent);
        const label = labels[0]!;
        const box = label.getBoundingClientRect();
        const under = [...document.querySelectorAll<HTMLElement>("[data-spend-bar]")]
          .map((bar) => bar.getBoundingClientRect())
          .filter((bar) => bar.right > box.left && bar.left < box.right && bar.height > 0);
        return {
          named: labels.map((l) => l.closest("[data-spend-day]")!.getAttribute("data-spend-day")),
          text: label.textContent,
          whole: label.scrollWidth <= label.clientWidth + 1,
          clear: under.every((bar) => bar.top >= box.bottom - 0.5)
        };
      });
      expect(seen.named.length).toBe(1);
      expect(seen.text).toBe("~$0.0876");
      expect([seen.whole, seen.clear]).toEqual([true, true]);
    } finally {
      await page.close();
    }
  }
}, TEST_TIMEOUT_MS);

describe("the Overview at every width", () => {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 720, height: 900 }, { width: 600, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 844 }]) {
    test(`at ${viewport.width}px: Usage and tabbed breakdown stay inside their panels with no sideways overflow`, async () => {
      const page = await open("", viewport);
      try {
        await waitFor(page.locator("#activity-breakdown-tab-agents"));
        expect(await titles(page)).toEqual(["Usage"]);
        const breakdownTabs = await page.evaluate(() =>
          [...document.querySelectorAll('[data-slot="activity-breakdown-tabs"] [role="tab"]')].map((n) => n.childNodes[0]?.textContent ?? "")
        );
        expect(breakdownTabs).toEqual(["Models", "By agent"]);

        const checkBounds = async () => {
          expect(await pageOverflow(page)).toEqual([]);
          const escaped = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-slot="section-panel"]')].flatMap((panel) => {
            const box = panel.getBoundingClientRect();
            return [...panel.querySelectorAll<HTMLElement>("*")]
              .filter((el) => el.getClientRects().length > 0 && el.getBoundingClientRect().right > box.right + 0.5)
              .map((el) => `${el.tagName} ${el.textContent?.slice(0, 30)}`);
          }));
          expect(escaped).toEqual([]);
          const overflowingCells = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("table th, table td")]
            .filter((cell) => cell.getClientRects().length > 0 && cell.scrollWidth > cell.clientWidth + 1)
            .map((cell) => `${cell.closest("table")?.getAttribute("data-slot")}: ${cell.textContent?.trim()} (${cell.scrollWidth} > ${cell.clientWidth})`));
          expect(overflowingCells).toEqual([]);
        };

        await waitFor(page.locator('[data-slot="activity-models-table"]'));
        await checkBounds();

        await page.locator("#activity-breakdown-tab-agents").click();
        await waitFor(page.locator('[data-slot="activity-agents-table"]'));
        await checkBounds();
      } finally {
        await page.close();
      }
    }, TEST_TIMEOUT_MS);
  }

  test("at 320px and 390px, long connection names stay beneath the model name so models remain readable without overflow", async () => {
    for (const viewport of [{ width: 320, height: 844 }, { width: 390, height: 844 }]) {
      const page = await browser.newPage({ viewport });
      attachPageDiagnostics(page);
      page.setDefaultTimeout(WAIT_MS);
      try {
        await page.route("**/api/activity/summary?*", async (route) => {
          const response = await route.fetch();
          const payload = await response.json();
          payload.groups = payload.groups.map((g: { provider?: string | null }) => ({
            ...g,
            provider: "openai-compatible-gateway"
          }));
          await route.fulfill({ response, json: payload });
        });
        await page.goto(`${server.baseUrl}/activity`);
        await waitFor(page.locator('[data-slot="activity-models-table"]'));
        expect(await pageOverflow(page)).toEqual([]);
        const check = await page.evaluate(() => {
          const names = [...document.querySelectorAll<HTMLElement>('[data-slot="activity-models-table"] [data-model-name]')];
          const overflowingCells = [...document.querySelectorAll<HTMLElement>("table th, table td")]
            .filter((cell) => cell.getClientRects().length > 0 && cell.scrollWidth > cell.clientWidth + 1)
            .map((cell) => `${cell.closest("table")?.getAttribute("data-slot")}: ${cell.textContent?.trim()} (${cell.scrollWidth} > ${cell.clientWidth})`);
          return {
            minModelWidth: Math.min(...names.map((n) => n.getBoundingClientRect().width)),
            count: names.length,
            overflowingCells
          };
        });
        expect(check.count).toBeGreaterThan(0);
        expect(check.minModelWidth).toBeGreaterThan(40);
        expect(check.overflowingCells).toEqual([]);
      } finally {
        await page.close();
      }
    }
  }, TEST_TIMEOUT_MS);

  test("at 320px filtered to a long model name, the Usage heading truncates and keeps Tokens/Spend inside the viewport", async () => {
    const page = await browser.newPage({ viewport: { width: 320, height: 844 } });
    attachPageDiagnostics(page);
    page.setDefaultTimeout(WAIT_MS);
    try {
      const longModel = "claude-sonnet-4-20250514-preview";
      await page.route("**/api/activity/summary?*", async (route) => {
        const url = new URL(route.request().url());
        url.searchParams.set("model", CLAUDE);
        const response = await route.fetch({ url: url.toString() });
        const payload = await response.json();
        payload.filter = { provider: "gw", model: longModel };
        await route.fulfill({ response, json: payload });
      });
      await page.goto(`${server.baseUrl}/activity?provider=gw&model=${encodeURIComponent(longModel)}`);
      await waitFor(page.locator('[data-slot="activity-metric-toggle"]'));
      expect(await pageOverflow(page)).toEqual([]);
      const layout = await page.evaluate(() => {
        const toggle = document.querySelector<HTMLElement>('[data-slot="activity-metric-toggle"]')!;
        const header = toggle.closest<HTMLElement>('[data-slot="section-header"]')!;
        const title = header.querySelector<HTMLElement>('[data-slot="section-title"] span')!;
        return {
          toggleRight: toggle.getBoundingClientRect().right,
          headerRight: header.getBoundingClientRect().right,
          viewportWidth: window.innerWidth,
          titleTruncated: title.scrollWidth > title.clientWidth
        };
      });
      expect(layout.toggleRight).toBeLessThanOrEqual(layout.viewportWidth + 0.5);
      expect(layout.toggleRight).toBeLessThanOrEqual(layout.headerRight + 0.5);
      expect(layout.titleTruncated).toBe(true);
      const overflowingCells = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("table th, table td")]
        .filter((cell) => cell.getClientRects().length > 0 && cell.scrollWidth > cell.clientWidth + 1)
        .map((cell) => `${cell.closest("table")?.getAttribute("data-slot")}: ${cell.textContent?.trim()} (${cell.scrollWidth} > ${cell.clientWidth})`));
      expect(overflowingCells).toEqual([]);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  test("spend bars stand in proportion to their days' spend", async () => {
    const page = await open("?days=7", { width: 1440, height: 900 });
    try {
      await waitFor(page.locator("[data-spend-bar]").first());
      await page.locator('[data-slot="activity-metric-toggle"]').getByRole("button", { name: "Spend", exact: true }).click();
      await waitFor(page.locator('[data-usage-chart="spend"]'));
      const bars = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-spend-day]")].map((day) => ({
        height: day.querySelector<HTMLElement>("[data-spend-bar]")!.getBoundingClientRect().height,
        plot: day.getBoundingClientRect().height,
        style: day.querySelector<HTMLElement>("[data-spend-bar]")!.style.height
      })).filter((b) => b.height > 0));
      expect(bars.length).toBeGreaterThan(0);
      for (const bar of bars) expect(Math.abs(bar.height - (parseFloat(bar.style) / 100) * bar.plot)).toBeLessThan(1.5);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);
});

describe("from the Overview to Logs", () => {
  test("the amber cache-expired link under cache hit opens Cache expired with the Overview's count", async () => {
    const page = await open("?days=7", { width: 1280, height: 900 });
    try {
      const link = page.locator('[data-slot="activity-expired-link"]');
      await waitFor(link);
      expect(await link.textContent()).toContain(`${EXPIRED_CALLS} calls`);
      await link.click();
      await waitFor(page.locator("#activity-panel-logs"), { state: "visible" });
      const params = new URL(page.url()).searchParams;
      expect([params.get("tab"), params.get("view"), params.get("days")]).toEqual(["logs", "expired", "7"]);
      await waitFor(page.getByText(`Cache expired · last 7 days · ${EXPIRED_CALLS} calls`));
      await waitFor(page.locator("[data-log-row]").first());
      expect(await page.locator("[data-log-row]").count()).toBe(EXPIRED_CALLS);
      expect(await page.locator("[data-log-verdict-chip]").allTextContents()).toEqual(Array(EXPIRED_CALLS).fill("Cache expired"));
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  test("a call opened from Cache expired explains its verdict and splits its cost; closing it moves no row", async () => {
    const page = await open("?tab=logs&view=expired&days=7", { width: 1280, height: 900 });
    try {
      await waitFor(page.locator("[data-log-row]").first());
      const before = await page.locator("[data-log-row]").evaluateAll((rows) => rows.map((r) => Math.round(r.getBoundingClientRect().top)));
      await page.locator("[data-log-row]").first().click();
      const verdict = page.locator("[data-call-verdict]");
      await waitFor(verdict);
      expect(await verdict.textContent()).toContain("Claude keeps a cache for 5 minutes");
      expect(await page.locator("[data-cost-split-row]").count()).toBeGreaterThan(0);
      await page.keyboard.press("Escape");
      await waitFor(verdict, { state: "detached" });
      const after = await page.locator("[data-log-row]").evaluateAll((rows) => rows.map((r) => Math.round(r.getBoundingClientRect().top)));
      expect(after).toEqual(before);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);
});
