import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics } from "./helpers/page-diagnostics.js";
import { MandateStore } from "../src/server/app/store.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { settle } from "./helpers/settle.js";
import { waitFor } from "./helpers/wait.js";

// Layout needs a real browser; happy-dom does not measure visibility or overflow.

let server: RunningServer;
const browser = browserForFile();

/** Bun's default per-test budget is five seconds, and a browser test that runs
 *  past it is killed hard enough to take the shared browser down — one real
 *  failure then reports as four. A locator that never resolves has to fail
 *  inside its own test, with its own message, so both numbers are stated here
 *  and the wait is the shorter of the two. */
const TEST_TIMEOUT_MS = 20_000;
const WAIT_MS = 8_000;

/**
 * All six purposes the recorder emits — `grep -rhoE 'purpose: "[a-z_]+"'
 * src/server` — not a selection of them. The three memory extraction purposes
 * are 25 to 33 characters, against a column that is 167px at its widest, and
 * none of them clears it (see the measured table below); a fixture holding
 * only the short ones would let the truncation test pass by omission.
 *
 * `agent_wake_step` dominates, as wake steps do in any log, and the rare ones
 * are pinned to fixed early indices so every one of them is on the first page
 * the log renders.
 */
const DOMINANT_PURPOSE = "agent_wake_step";

const RARE_PURPOSE_AT = new Map<number, string>([
  [3, "agent_compression"],
  [5, "memory_dream"],
  [8, "memory_summary_extraction"],
  [11, "memory_new_chat_extraction"],
  [14, "memory_worker_archive_extraction"],
  [21, "agent_compression"],
  [26, "memory_dream"]
]);

/** Spread from under a second to over a minute, and no two alike: a fixture where
 *  every call takes the same time makes the percentile columns agree with each
 *  other for a reason that has nothing to do with the code. */
const LATENCIES_MS = [
  420, 780, 940, 1_600, 2_450, 3_900, 4_800, 6_200,
  7_450, 9_100, 11_300, 14_200, 16_800, 23_500, 38_900, 64_200
];

/** The shape wrapped provider failures arrive in: the provider's own
 *  error object returned down the streaming channel, wrapped by the SDK's
 *  schema check. */
const WRAPPED_PROVIDER_ERROR =
  'Type validation failed: Value: {"error":{"message":"litellm.APIError: ' +
  'Our servers are currently overloaded. Please try again later.","type":null,' +
  '"param":null,"code":"500"}}.\nError message: [\n  {\n    "code": "invalid_union"';

const SEEDED_CALLS = 40;

/** Row `index` counted back from newest. Rows are three hours apart so every
 *  `created_at` is distinct — `order by created_at desc` decides which twenty
 *  the first page shows, and equal timestamps would make that arbitrary. */
function seedActivityCalls(dataDir: string): void {
  const store = new MandateStore(dataDir);
  try {
    const insert = store.db.prepare(`
      insert into llm_calls (
        id, purpose, scope_type, scope_id, provider, provider_name, model,
        metadata_json,
        input_tokens, output_tokens, cache_read_tokens,
        status, error_json, started_at, finished_at, latency_ms,
        created_at, updated_at,
        -- Settled, not pending: the server's pricing pass turns a pending
        -- call's Spend from "—" into "Unpriced" in the background, and the
        -- layout checks below must not measure whichever came first.
        cost_source
      ) values (?, ?, ?, 'thread-e2e', ?, ?, ?,
                ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unpriced')
    `);
    const now = Date.now();
    for (let index = 0; index < SEEDED_CALLS; index += 1) {
      const createdAt = new Date(now - index * 3 * 3_600_000 - 25_000).toISOString();
      const latencyMs = LATENCIES_MS[index % LATENCIES_MS.length]! + index;
      const finishedAt = new Date(Date.parse(createdAt) + latencyMs).toISOString();
      // Include both failed and succeeded calls with long purposes.
      const failed = index === 7 || index === 3;
      // No `running` row, and none is possible here: `MandateStore`'s
      // constructor marks every running or pending call failed, so a live
      // status cannot survive the boot this tier goes through. `StatusWord`
      // renders for `running` too and "running" is the wider word — that the
      // column assertions below group on which word appeared rather than on
      // whether one did is what keeps them honest if that ever changes. The
      // word itself is covered where it is reachable, in
      // tests/client/activity-log-row.test.tsx.
      insert.run(
        `llm_e2e_${String(index).padStart(3, "0")}`,
        purposeFor(index),
        scopeTypeFor(index),
        // Two providers and two models, because a breakdown of a single-model
        // fixture is one row and every grouping of it looks correct. The
        // majority keeps index 0, which the detail-panel test reads. The model
        // name carrying its own slash is the case `logFilterFor` splits on the
        // FIRST " / " for: `openai-compatible / codex/gpt-5.6-sol` has to come
        // apart into two filters, not three.
        index % 5 === 4 ? "codex" : "openai-compatible",
        providerNameFor(index),
        index % 5 === 4 ? "gpt-5.5" : "codex/gpt-5.6-sol",
        JSON.stringify(metadataFor(index)),
        // The prompt, whole. `cache_read_tokens` below is the part of it that
        // was cached, so it has to be the smaller of the two — a seed with more
        // cached than prompt describes a call no provider can report, and would
        // let a hit rate over 100% pass unnoticed.
        50_000 + index * 371,
        // One call recorded no output, so tok/s has a "no reading" case.
        index === 12 ? null : 130 + index * 17,
        // One call read nothing from cache — a genuine 0%, not a missing value.
        index === 3 ? 0 : 40_000 + index * 913,
        failed ? "failed" : "succeeded",
        failed ? JSON.stringify({ name: "AI_TypeValidationError", message: WRAPPED_PROVIDER_ERROR }) : null,
        createdAt,
        finishedAt,
        latencyMs,
        createdAt,
        finishedAt
      );
    }
  } finally {
    store.db.close();
  }
}

/** Interleaved rather than blocked, so the twenty rows the first page shows
 *  carry more than one purpose — otherwise "filtered to that pattern" would be
 *  true of the unfiltered list too. */
function purposeFor(index: number): string {
  return RARE_PURPOSE_AT.get(index) ?? DOMINANT_PURPOSE;
}

/** Every third call uses the memory scope. */
function scopeTypeFor(index: number): string {
  return index % 3 === 0 ? "memory" : "agent_thread";
}

/** The connection a call was made through, stored with it as the app stores it. */
function providerNameFor(index: number): string {
  return index % 5 === 4 ? "direct-codex" : "team-proxy";
}

function metadataFor(index: number): Record<string, unknown> {
  const phase = index % 2 === 0 ? "delivering" : "planning";
  return { phase, providerName: providerNameFor(index) };
}

beforeAll(async () => {
  server = await startServer({ configured: true, seed: seedActivityCalls });
}, 60_000);

afterAll(async () => {
  server?.cleanup();
});

/** Use a fresh browser context so each case starts with the default layout. */
async function openActivity(search = "", viewport = { width: 1280, height: 900 }): Promise<Page> {
  const page = await browser.newPage({ viewport });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(WAIT_MS);
  await page.goto(`${server.baseUrl}/activity${search}`);
  return page;
}

test("the model filter finds a model by what is typed, and the log is that model's calls", async () => {
  const page = await openActivity("?tab=logs");
  try {
    await waitFor(page.locator("[data-log-row]").first());
    await page.getByRole("button", { name: "Model", exact: true }).click();
    await page.getByPlaceholder("Search models…").fill("5.5");
    // One match left, ready for Enter.
    expect(await page.locator("[cmdk-item]").allTextContents()).toEqual(["direct-codex / gpt-5.5"]);
    await page.keyboard.press("Enter");
    await page.waitForURL(/model=gpt-5\.5/);
    const params = new URL(page.url()).searchParams;
    expect([params.get("provider"), params.get("model")]).toEqual(["direct-codex", "gpt-5.5"]);
    // Every fifth seeded call: the whole answer fits one page.
    await page.waitForFunction(() => document.querySelectorAll("[data-log-row]").length === 8);
    expect(new Set(await page.locator("[data-log-model]").allTextContents())).toEqual(new Set(["gpt-5.5"]));
  } finally {
    await page.close();
  }
}, TEST_TIMEOUT_MS);

test("Logs pauses failed automatic pagination until a successful manual retry", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  attachPageDiagnostics(page);
  page.setDefaultTimeout(WAIT_MS);
  let failOlder = true;
  const olderRequests: string[] = [];
  await page.route("**/api/activity/calls?*", async (route) => {
    const url = new URL(route.request().url());
    if (!url.searchParams.has("before")) return route.continue();
    olderRequests.push(url.search);
    if (!failOlder) return route.continue();
    await route.fulfill({ status: 502, contentType: "text/html", body: "<html>Proxy failure</html>" });
  });
  try {
    await page.goto(`${server.baseUrl}/activity?tab=logs`);
    await waitFor(page.locator("[data-log-row]").nth(19));
    await page.getByRole("button", { name: "Load older", exact: true }).scrollIntoViewIfNeeded();
    // A failed page of older calls is the inline error where the next page
    // would be: its reason, and Retry.
    const retry = page.locator('[data-slot="inline-error"]').getByRole("button", { name: "Retry", exact: true });
    await waitFor(retry);
    // Leave the sentinel visible across many frames; reconnecting its observer
    // after each failed request used to produce a continuous retry loop.
    await page.waitForTimeout(1000);
    expect(olderRequests).toHaveLength(1);
    expect(await page.locator("[data-log-row]").count()).toBe(20);
    await waitFor(page.getByText("HTTP 502", { exact: true }));

    await retry.click();
    await waitFor(retry);
    await page.waitForTimeout(500);
    expect(olderRequests).toHaveLength(2);
    expect(olderRequests[1]).toBe(olderRequests[0]);

    failOlder = false;
    await retry.click();
    await waitFor(page.locator("[data-log-row]").nth(39));
    await waitFor(page.getByText("HTTP 502", { exact: true }), { state: "hidden" });
    expect(olderRequests).toHaveLength(3);
    expect(olderRequests[2]).toBe(olderRequests[0]);

    await page.getByRole("button", { name: "Load older", exact: true }).scrollIntoViewIfNeeded();
    await waitFor(page.getByText("No older calls.", { exact: true }));
    expect(olderRequests).toHaveLength(4);
    expect(olderRequests[3]).not.toBe(olderRequests[0]);
    expect(await page.locator("[data-log-row]").count()).toBe(SEEDED_CALLS);
  } finally {
    await page.close();
  }
}, TEST_TIMEOUT_MS);

describe("the activity log row", () => {
  // 375 and 1280 sit either side of the row's one container breakpoint;
  // wider viewports only make it roomier.
  for (const width of [375, 1280]) {
    test(`models and readings remain visible at a ${width}px viewport`, async () => {
      const page = await openActivity("?tab=logs", { width, height: 900 });
      try {
        await waitFor(page.locator("[data-log-model]").first(), { state: "visible", timeout: WAIT_MS });
        const rows = await page.locator("[data-log-row]").evaluateAll((nodes) =>
          nodes.map((row) => {
            const model = row.querySelector("[data-log-model]")!;
            const provider = row.querySelector("[data-log-provider]")!;
            const metrics = row.querySelector("[data-log-metrics]")!;
            const info = row.querySelector("[data-log-info]")!;
            const box = row.getBoundingClientRect();
            const infoBox = info.getBoundingClientRect();
            const metricsBox = metrics.getBoundingClientRect();
            const reason = row.querySelector("[data-log-reason]");
            return {
              reason: reason?.textContent ?? null,
              // A failed call's reason stays inside the info column.
              reasonInside: !reason || (reason.getBoundingClientRect().right <= infoBox.right + 0.5 && reason.clientWidth > 0),
              model: model.textContent,
              provider: provider.textContent,
              modelWidth: model.clientWidth,
              modelScroll: model.scrollWidth,
              metricsWidth: metrics.clientWidth,
              inside: metricsBox.right <= box.right && infoBox.right <= box.right,
              separate: metricsBox.left >= infoBox.right || metricsBox.top >= infoBox.bottom,
              visible: [model, metrics, row.querySelector("[data-log-purpose]")!, provider]
                .every((node) => node.getClientRects().length > 0 && node.clientWidth > 0)
            };
          })
        );
        expect(rows.length).toBeGreaterThanOrEqual(20);
        expect([...new Set(rows.map((row) => row.model))].sort()).toEqual([
          "codex/gpt-5.6-sol", "gpt-5.5"
        ]);
        expect([...new Set(rows.map((row) => row.provider))].sort()).toEqual([
          "direct-codex", "team-proxy"
        ]);
        expect(rows.every((row) => row.visible && row.inside && row.separate)).toBe(true);
        expect(rows.every((row) => row.modelScroll <= row.modelWidth)).toBe(true);
        // The seed's two failures, each with the provider's own reason.
        expect(rows.flatMap((row) => row.reason ? [row.reason] : [])).toEqual([
          "Our servers are currently overloaded. Please try again later. (500)",
          "Our servers are currently overloaded. Please try again later. (500)"
        ]);
        expect(rows.every((row) => row.reasonInside)).toBe(true);
        expect(await pageOverflow(page)).toEqual([]);
      } finally {
        await page.close();
      }
    }, TEST_TIMEOUT_MS);
  }

  // The detail panel's fields fill three columns, as written for it; the
  // grid asked itself, which a container query never does, so they stood in
  // one column with two thirds of the card empty. Its cards share
  // one left edge, and a short JSON section shows its chevron like a long one
  // (it could be folded with nothing saying so).
  test("on a wide card the readings line up row to row, and a plain row is two lines", async () => {
    const page = await openActivity("?tab=logs", { width: 1280, height: 900 });
    try {
      await waitFor(page.locator("[data-log-tokens]").first(), { state: "visible", timeout: WAIT_MS });
      const seen = await page.locator("[data-log-row]").evaluateAll((nodes) => {
        const right = (row: Element, sel: string) => {
          const el = row.querySelector(sel);
          return el ? Math.round(el.getBoundingClientRect().right) : null;
        };
        return nodes.map((row) => ({
          plain: !row.querySelector("[data-log-verdict], [data-log-reason], [data-log-not-used]"),
          height: row.getBoundingClientRect().height,
          tokens: right(row, "[data-log-tokens]"),
          duration: right(row, "[data-log-duration]"),
          cache: right(row, "[data-log-cache]")
        }));
      });
      const edges = (key: "tokens" | "duration" | "cache") => new Set(seen.map((row) => row[key]).filter((edge) => edge !== null));
      expect([edges("tokens").size, edges("duration").size, edges("cache").size]).toEqual([1, 1, 1]);
      const plain = seen.filter((row) => row.plain);
      expect(plain.length).toBeGreaterThan(0);
      for (const row of plain) expect(row.height).toBeLessThanOrEqual(70);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  test("a call's detail lays its fields in three columns, its cards on one left edge", async () => {
    const page = await openActivity("?tab=logs", { width: 1280, height: 900 });
    try {
      await page.locator("[data-log-row]").filter({ has: page.locator("[data-log-reason]") }).first().click();
      const panel = page.locator("[data-call-detail]");
      await waitFor(panel.locator("[data-call-fields]"), { timeout: WAIT_MS });
      const seen = await panel.evaluate((root) => {
        const fields = [...root.querySelectorAll("[data-call-fields] > div:not(.col-span-full)")];
        const left = (selector: string) => root.querySelector(selector)!.getBoundingClientRect().left;
        const chevron = root.querySelector("section details summary svg")!;
        return {
          fields: fields.length,
          columns: new Set(fields.map((field) => Math.round(field.getBoundingClientRect().left))).size,
          errorLabel: left("[data-call-error] .label-micro"),
          fieldLabel: left("[data-call-fields] .label-micro"),
          chevronLeft: chevron.getBoundingClientRect().left,
          chevronVisible: getComputedStyle(chevron).visibility === "visible"
        };
      });
      expect(seen.fields).toBeGreaterThanOrEqual(3);
      expect(seen.columns).toBe(3);
      expect(Math.abs(seen.errorLabel - seen.fieldLabel)).toBeLessThan(1);
      expect(Math.abs(seen.chevronLeft - seen.fieldLabel)).toBeLessThan(1);
      expect(seen.chevronVisible).toBe(true);
      // And it says which state the section is in: turned down while open,
      // right once folded, down again when unfolded.
      const summary = panel.locator("section details summary").first();
      // Tailwind 4's rotate-90 sets the `rotate` property, not `transform`.
      const turned = () => summary.locator("svg").first().evaluate((el) => getComputedStyle(el).rotate);
      // The chevron turns in a transition: read where it comes to rest.
      await settle(page);
      expect(await turned()).toBe("90deg");
      await summary.click();
      await settle(page);
      expect(await turned()).toBe("none");
      await summary.click();
      await settle(page);
      expect(await turned()).toBe("90deg");
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

  test("opening a call does not move the rows underneath it", async () => {
    // The inline expansion this replaces animated grid-template-rows from
    // 0fr to 1fr, which pushed every row below it down the page — including
    // whatever the reader had opened the row to compare against.
    const page = await openActivity("?tab=logs");
    try {
      const rows = page.locator("[data-log-row]");
      await waitFor(rows.first(), { state: "visible", timeout: WAIT_MS });
      const before = await rows.nth(6).boundingBox();
      expect(before).not.toBeNull();
      await rows.first().click();
      await waitFor(page.locator("[data-call-detail]"), { state: "visible", timeout: WAIT_MS });
      const after = await rows.nth(6).boundingBox();
      expect(after?.y).toBe(before!.y);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);

});

describe("the redesigned overview", () => {
  const LONGEST_SPEND = { micros: 12_400_000, reportedMicros: 8_100_000, estimated: true, pricedCalls: 40, unpricedCalls: 3, includedCalls: 120, pendingCalls: 1234 };

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 600, height: 900 },
    { width: 1280, height: 900 }
  ]) {
    test(`at ${viewport.width}px: KPIs and Models table stay inside their panels with no horizontal overflow`, async () => {
      const page = await browser.newPage({ viewport });
      attachPageDiagnostics(page);
      page.setDefaultTimeout(WAIT_MS);
      await page.route("**/api/activity/summary?*", async (route) => {
        const response = await route.fetch();
        const payload = await response.json();
        payload.spend = LONGEST_SPEND;
        await route.fulfill({ response, json: payload });
      });
      try {
        await page.goto(`${server.baseUrl}/activity`);
        await waitFor(page.locator('[data-slot="activity-total"]').first(), { timeout: WAIT_MS });
        await waitFor(page.locator('[data-slot="activity-models-table"] tbody tr').first(), { timeout: WAIT_MS });

        const totals = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-slot="activity-total"]')].map((el) => {
          const box = el.getBoundingClientRect();
          const panel = el.closest('[data-slot="section-panel"]')!.getBoundingClientRect();
          const inside = box.left >= panel.left - 0.5 && box.right <= panel.right + 0.5
            && [el, ...el.querySelectorAll("*")].every((node) => node.getBoundingClientRect().right <= panel.right + 0.5);
          return { label: el.children[1]!.textContent!, inside };
        }));
        expect(totals.map((t) => t.label)).toEqual(["input tokens", "output tokens", "cache hit", "spend", "calls"]);
        expect(totals.every((t) => t.inside)).toBe(true);
        expect(await pageOverflow(page)).toEqual([]);
      } finally {
        await page.close();
      }
    }, TEST_TIMEOUT_MS);
  }

  test("drilling into a model shows its Daily usage table, and clicking a day row opens server-filtered Logs", async () => {
    const page = await openActivity("", { width: 1280, height: 900 });
    try {
      const targetRow = page.locator('[data-model-row="direct-codex / gpt-5.5"]');
      await waitFor(targetRow, { timeout: WAIT_MS });
      await targetRow.click();

      await waitFor(page.locator('[data-slot="activity-model-daily-table"] tbody tr').first(), { timeout: WAIT_MS });
      const params = new URL(page.url()).searchParams;
      expect([params.get("provider"), params.get("model")]).toEqual(["direct-codex", "gpt-5.5"]);

      const firstDayRow = page.locator('[data-daily-row]').first();
      const date = await firstDayRow.getAttribute("data-daily-row");
      expect(date).toBeTruthy();
      await firstDayRow.click();

      await waitFor(page.locator("#activity-panel-logs"), { state: "visible", timeout: WAIT_MS });
      const logParams = new URL(page.url()).searchParams;
      expect([logParams.get("provider"), logParams.get("model"), logParams.get("day")]).toEqual(["direct-codex", "gpt-5.5", date]);
      await waitFor(page.locator("[data-log-row]").first(), { timeout: WAIT_MS });
      expect(new Set(await page.locator("[data-log-model]").allTextContents())).toEqual(new Set(["gpt-5.5"]));
      expect(new Set(await page.locator("[data-log-provider]").allTextContents())).toEqual(new Set(["direct-codex"]));
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);
});

describe("the log's model filter on a short phone screen", () => {
  test("with the keyboard up (400px tall), the searchable model list fits inside the viewport", async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 400 }, isMobile: true, hasTouch: true });
    attachPageDiagnostics(page);
    page.setDefaultTimeout(WAIT_MS);
    try {
      await page.goto(`${server.baseUrl}/activity?tab=logs`);
      await waitFor(page.locator("[data-log-row]").first());
      await page.getByRole("button", { name: "Model", exact: true }).tap();
      const input = page.getByPlaceholder("Search models…");
      await waitFor(input);
      const [inputBox, listBox] = await Promise.all([input.boundingBox(), page.locator("[cmdk-root]").boundingBox()]);
      expect(inputBox!.y).toBeGreaterThanOrEqual(0);
      expect(listBox!.y).toBeGreaterThanOrEqual(0);
      expect(listBox!.y + listBox!.height).toBeLessThanOrEqual(400);
      expect(listBox!.x).toBeGreaterThanOrEqual(8);
      expect(listBox!.x + listBox!.width).toBeLessThanOrEqual(390 - 8);
      expect(await pageOverflow(page)).toEqual([]);
    } finally {
      await page.close();
    }
  }, TEST_TIMEOUT_MS);
});
