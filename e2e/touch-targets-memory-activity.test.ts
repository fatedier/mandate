import { afterAll, beforeAll, test } from "bun:test";
import type { Page } from "playwright";
import type { RunningServer } from "./helpers/server.js";
import { startTouchHarness, stopTouchHarness, phoneFit, deviceFit, runTouchVariants, PHONE, NARROW } from "./helpers/touch-targets";
import { waitFor } from "./helpers/wait.js";

// Touch targets: Memory and Activity. The rule and the measurement
// are in helpers/touch-targets.ts.
let server: RunningServer;
beforeAll(async () => {
  const harness = await startTouchHarness({ server: true });
  server = harness.server!;
}, 60_000);
afterAll(stopTouchHarness);

const at = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
// A finished dream: Overview's Last dream row then carries its link.
const memoryAt = (content: string) => ({ content, type: "knowledge", scope: "project" });
const dreamAction = (id: string, actionType: string, before: string, after: string | null) => ({
  id, runId: "run1", actionType, status: "applied", memoryId: `mem_${id}`, targetMemoryId: null,
  reason: "Release notes now say the race detector gates every tag from main, which the old memory left out. ".repeat(3),
  source: null, error: null, before: memoryAt(before), after: after === null ? null : memoryAt(after),
  createdAt: new Date().toISOString()
});
// One rewrite (a previous version, clamped reasons) and two archived.
const dreamActions = [
  dreamAction("a1", "update", "project-1 releases are tagged from main.", "project-1 releases are tagged from main after the full test suite passes on every platform."),
  dreamAction("a2", "archive", "The fork ships its own release notes.", null),
  dreamAction("a3", "archive", "Importer.Close must be idempotent.", null)
];
const dreamRun = {
  id: "run1", trigger: "manual", status: "succeeded", provider: "stub", model: "stub", phase: "user",
  projectId: null, projectName: null, appliedCount: 1, actionCount: 1,
  actionCounts: { update: 0, merge: 0, archive: 1, move: 0, split: 0 }, rejectedCount: 0,
  finishReason: null, error: null, metadata: null, startedAt: at(30), finishedAt: at(29),
  availableCountBefore: 9, availableCountAfter: 8
};

// The briefs: the user's open with a body of rules, a project's closed.
const briefs = [
  { scope: "user", projectId: null, projectName: null, builtAt: at(60), stale: false, bytes: 4120, byteLimit: 9000,
    content: "Writes the billing service; project-1 releases are tagged from main.\n### Working rules\n- Run the linter before every commit.\n- Keep functions short." },
  { scope: "project", projectId: "proj_project1", projectName: "project-1", builtAt: at(60), stale: true, bytes: 1200, byteLimit: 6000,
    content: "project-1: a small admin panel.\n- Releases are cut from main." }
];

const briefReady = '[data-slot="brief"] button';
const routeBriefs = async (page: Page) => {
  await page.route("**/api/memory/briefs", (route) => route.fulfill({ json: { briefs } }));
};
const openFirstBrief = async (page: Page) => {
  await page.locator(briefReady).first().tap();
  await waitFor(page.locator('[data-slot="brief-body"]'));
};

const sampleSkills = {
  skills: [
    {
      id: "skl_release", name: "release-steps", description: "How this workspace builds and signs a release.",
      scope: "user", projectId: null, projectName: null, status: "available", archivedReason: null,
      revision: 2, uses30: 5, lastUsedAt: at(120), referenceCount: 1,
      lastChange: { at: at(60), by: "review", threadId: "thr_1", threadTitle: "Cut 1.0", threadKind: "task", reason: "Signed tag step" }
    },
    {
      id: "skl_cold", name: "alpha-cold-check", description: "Verify fixtures before releasing.",
      scope: "project", projectId: "proj_project1", projectName: "project-1", status: "available", archivedReason: null,
      revision: 1, uses30: 0, lastUsedAt: null, referenceCount: 0,
      lastChange: { at: at(180), by: "agent", threadId: "thr_2", threadTitle: "Release checks", threadKind: "task", reason: "First draft" }
    }
  ],
  projects: [{ id: "proj_project1", name: "project-1" }]
};
const routeSkills = async (page: Page) => {
  await page.route("**/api/skills/learned", (route) => route.fulfill({ json: sampleSkills }));
};

test("Memory: overview, activity, browse, a last dream, and a 320px phone", async () => {
  await runTouchVariants([
    ...["?view=activity", "?view=browse"].map((view) =>
      phoneFit(`memory${view}`, `${server.baseUrl}/memory${view}`, "text=project-1 releases are tagged")),
    // The overview with a last dream: the overview with nothing run draws the
    // same controls, and a line of text where this draws the dream's row.
    phoneFit("memory, a last dream", `${server.baseUrl}/memory`, "text=project-1 releases are tagged", undefined, async (page) => {
      await page.route("**/api/memory/dream/runs?**", (route) => route.fulfill({ json: { runs: [dreamRun] } }));
    }),
    // The briefs: none starts open. Tapping the user's brief reveals its
    // body and link to its memories.
    ...([["phone", PHONE], ["320", NARROW]] as const).map(([name, device]) =>
      deviceFit(`memory, briefs (${name})`, device, `${server.baseUrl}/memory`, briefReady, openFirstBrief, routeBriefs)),
    // Two projects that share a name: Overview names the collision, a link to each.
    // A dream in Memory's activity: its run card.
    phoneFit("memory activity, a dream", `${server.baseUrl}/memory?view=activity`, 'button:has-text("1 archived")', undefined, async (page) => {
      await page.route("**/api/memory/dream/runs?**", (route) => route.fulfill({ json: { runs: [dreamRun] } }));
    }),
    // A dream's run opened: what it changed, a previous version.
    phoneFit("memory, a dream run open", `${server.baseUrl}/memory?view=activity`, "text=project-1 releases are tagged", async (page) => {
      // The run's card, by its tally.
      await page.locator('button:has-text("1 archived")').first().tap();
      await waitFor(page.getByRole("dialog"));
    }, async (page) => {
      await page.route("**/api/memory/dream/runs?**", (route) => route.fulfill({ json: { runs: [dreamRun] } }));
      await page.route("**/api/memory/dream/runs/run1", (route) => route.fulfill({ json: { run: dreamRun, actions: dreamActions } }));
    }),
    // Browse with a filter and a search: chips, Clear all, the field's clear.
    phoneFit("memory browse, filtered and searched", `${server.baseUrl}/memory?view=browse&scope=project`, '[aria-label="Search memories"]', async (page) => {
      await page.locator('[aria-label="Search memories"]').fill("project-1");
      await page.locator('[aria-label="Search memories"]').press("Enter");
      await waitFor(page.getByRole("button", { name: "Clear search" }));
      await waitFor(page.getByRole("button", { name: "Clear all" }));
    }),
    // Three filters and a search at 320px: the chips wrap.
    deviceFit("memory browse, many filters at 320", NARROW, `${server.baseUrl}/memory?view=browse&scope=project&type=knowledge&status=all&q=project-1`, '[aria-label="Search memories"]', async (page) => {
      await waitFor(page.getByRole("button", { name: "Clear all" }));
    }),
    // A project filter with a long name and a search at 320px: Clear all lands
    // under the search field's clear.
    deviceFit("memory browse, a long project at 320", NARROW, `${server.baseUrl}/memory?view=browse`, '[aria-label="Search memories"]', async (page) => {
      const projectId = await page.evaluate(async () => (await (await fetch("/api/memory/stats")).json() as { byProject: Array<{ projectId: string }> }).byProject[0]!.projectId);
      await page.goto(`${server.baseUrl}/memory?view=browse&project=${encodeURIComponent(projectId)}&q=project-1`);
      await waitFor(page.getByRole("button", { name: "Clear all" }), { state: "visible", timeout: 8000 });
    }, async (page) => {
      await page.route("**/api/memory/stats", async (route) => {
        const response = await route.fetch();
        // A name whose chip leaves Clear all room on the first row, at its end.
        const name = "project-1-release-automation-tools-stable";
        const body = await response.json() as { byProject: Array<{ projectId: string; name: string }>; projectNames?: Record<string, string> };
        const projectNames = Object.fromEntries(body.byProject.map((p) => [p.projectId, name]));
        await route.fulfill({ response, json: { ...body, byProject: body.byProject.map((p) => ({ ...p, name })), projectNames } });
      });
    }),
    phoneFit("memory, two projects share a name", `${server.baseUrl}/memory`, "text=projects share the name", undefined, async (page) => {
      await page.route("**/api/memory/stats", async (route) => {
        const response = await route.fetch();
        const body = await response.json() as { byProject: Array<{ projectId: string; name: string; count: number }> };
        // Six of them, so the links wrap.
        const twins = Array.from({ length: 5 }, (_, i) => ({ projectId: `proj-twin-${i}`, name: body.byProject[0]!.name, count: 10 + i }));
        await route.fulfill({ response, json: { ...body, byProject: [...body.byProject, ...twins] } });
      });
    }),
    ...["", "?view=activity"].map((view) =>
      deviceFit(`memory${view} at 320`, NARROW, `${server.baseUrl}/memory${view}`, "text=project-1 releases are tagged")),
    ...([["phone", PHONE], ["320", NARROW]] as const).map(([name, device]) =>
      deviceFit(`memory skills, searched (${name})`, device, `${server.baseUrl}/memory?view=skills`, '[data-slot="skill-row"]', async (page) => {
        await page.locator('[aria-label="Search skills"]').fill("release");
        await waitFor(page.getByRole("button", { name: "Clear search" }));
      }, routeSkills)),
  ]);
}, 120_000);


test("Activity: overview, single model, logs", async () => {
  await runTouchVariants([
    phoneFit("activity", `${server.baseUrl}/activity`, '[data-slot="activity-window"]'),
    deviceFit("activity at 320", NARROW, `${server.baseUrl}/activity`, '[data-slot="activity-window"]'),
    phoneFit("activity, single model", `${server.baseUrl}/activity`, '[data-model-row]', async (page) => {
      await page.locator("[data-model-row]").first().tap();
      await waitFor(page.locator('[data-slot="activity-all-models-btn"]'));
    }),
    phoneFit("activity logs, filtered", `${server.baseUrl}/activity?tab=logs&status=succeeded`, 'button:has-text("Clear")'),
    deviceFit("activity logs, long call id pill at 320", NARROW, `${server.baseUrl}/activity?tab=logs&q=llm_very_long_synthetic_call_identifier_01K9A8F2Q1XYZ`, 'button[aria-label="Clear call ID"]'),
    phoneFit("activity logs, filter menu open", `${server.baseUrl}/activity?tab=logs`, '[data-slot="log-filter-trigger"]', async (page) => {
      await page.locator('[data-slot="log-filter-trigger"]').tap();
      await waitFor(page.locator('[data-slot="log-filter-sheet"]'));
    }),
    phoneFit("activity logs, model filter sheet open", `${server.baseUrl}/activity?tab=logs`, '[data-slot="log-filter-trigger"]', async (page) => {
      await page.locator('[data-slot="log-filter-trigger"]').tap();
      await waitFor(page.locator('[data-filter-field="model"]'));
      await page.locator('[data-filter-field="model"]').tap();
      const input = page.getByPlaceholder("Search models…");
      await waitFor(input);
      await input.fill("5.5");
      await waitFor(page.getByRole("button", { name: "Clear model search" }));
    }),
    // Older calls fail, so the log's foot is the failure and its Retry rather than loading.
    phoneFit("activity logs, a call open", `${server.baseUrl}/activity?tab=logs`, "[data-log-row]", async (page) => {
      await page.locator("[data-log-row]").first().tap();
      await waitFor(page.getByTitle("Copy JSON").first());
    }),
    deviceFit("activity logs, a call open at 320", NARROW, `${server.baseUrl}/activity?tab=logs`, "[data-log-row]", async (page) => {
      await page.locator("[data-log-row]").first().tap();
      await waitFor(page.getByTitle("Copy JSON").first());
    }),
    phoneFit("activity logs, older calls", `${server.baseUrl}/activity?tab=logs`, '[data-slot="activity-window"]', async (page) => {
      const retry = page.locator('[data-slot="inline-error"]').getByRole("button", { name: "Retry", exact: true });
      await page.getByRole("button", { name: /older/ }).scrollIntoViewIfNeeded();
      await waitFor(retry);
      await retry.scrollIntoViewIfNeeded();
    }, async (page) => {
      await page.route("**/api/activity/calls?*", (route) => new URL(route.request().url()).searchParams.has("before")
        ? route.fulfill({ status: 500, json: { error: "older failed" } })
        : route.fallback());
    }),
    ...([["phone", PHONE], ["320", NARROW]] as const).map(([name, device]) =>
      deviceFit(`activity quotas (${name})`, device, `${server.baseUrl}/activity?tab=quotas`, '[data-slot="quota-pool-card"]', async (page) => {
        await page.locator('[data-slot="quota-pool-toggle"]').first().tap();
        await waitFor(page.locator('[data-slot="quota-pool-accounts"]'));
      }, async (page) => {
        const fetchedAt = at(2);
        const reset5h = new Date(Date.now() + 2 * 3_600_000).toISOString();
        const reset7d = new Date(Date.now() + 4 * 86_400_000).toISOString();
        await page.route("**/api/settings/acp/quotas*", (route) => route.fulfill({
          json: {
            ok: true,
            providers: [
              {
                providerName: "codex-work",
                status: "ok",
                groupName: "Codex",
                buckets: [
                  { id: "c1-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.74, remainingPercent: 74, resetAt: reset5h },
                  { id: "c1-7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.8, remainingPercent: 80, resetAt: reset7d }
                ],
                fetchedAt,
                cached: true
              },
              {
                providerName: "codex-side",
                status: "ok",
                groupName: "Codex",
                buckets: [
                  { id: "c2-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.12, remainingPercent: 12, resetAt: reset5h },
                  { id: "c2-7d", name: "Weekly limit", window: "weekly", remainingFraction: 0.56, remainingPercent: 56, resetAt: reset7d }
                ],
                fetchedAt,
                cached: true
              },
              {
                providerName: "codex-backup",
                status: "error",
                error: "CLI token expired",
                fetchedAt
              },
              {
                providerName: "agy-main",
                status: "ok",
                groupName: "Gemini Models",
                buckets: [
                  { id: "g1-5h", name: "5-hour limit", window: "5h", remainingFraction: 0.88, remainingPercent: 88, resetAt: reset5h }
                ],
                fetchedAt,
                cached: true
              }
            ]
          }
        }));
      })),
  ]);
}, 90_000);

// A read that failed leaves its Retry where the content would be, right under
// the page's own controls.
test("Memory and Activity: what a failed read leaves to tap", async () => {
  const fail = (pattern: string) => async (page: Page) => {
    await page.route(pattern, (route) => route.fulfill({ status: 500, json: { error: "database is locked" } }));
  };
  const retry = '[data-slot="inline-error"] button';
  const TOUCH_600 = { viewport: { width: 600, height: 900 }, isMobile: true, hasTouch: true };
  await runTouchVariants([
    phoneFit("memory browse, searched, failed", `${server.baseUrl}/memory?view=browse&q=project-1`, retry, undefined, fail("**/api/memory/entries?*")),
    deviceFit("memory browse, searched, failed at 320", NARROW, `${server.baseUrl}/memory?view=browse&q=project-1`, retry, undefined, fail("**/api/memory/entries?*")),
    deviceFit("memory activity, failed at 600", TOUCH_600, `${server.baseUrl}/memory?view=activity`, retry, undefined, fail("**/api/memory/entries?*")),
    phoneFit("memory activity, failed", `${server.baseUrl}/memory?view=activity`, retry, undefined, fail("**/api/memory/entries?*")),
    phoneFit("memory overview, failed", `${server.baseUrl}/memory`, retry, undefined, fail("**/api/memory/stats")),
    phoneFit("activity, failed", `${server.baseUrl}/activity`, retry, undefined, fail("**/api/activity/summary?*")),
    phoneFit("activity logs, failed", `${server.baseUrl}/activity?tab=logs`, retry, undefined, fail("**/api/activity/calls?*")),
  ]);
}, 90_000);
