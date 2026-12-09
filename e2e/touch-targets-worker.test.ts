import { afterAll, beforeAll, test } from "bun:test";
import { type Page } from "playwright";
import { startWorkspaceFixture, THREAD_ID, WORKER_PANE_PATH, workerPath } from "./helpers/workspace-fixture";
import { startTouchHarness, stopTouchHarness, onPhone, expectFit, phoneFit, deviceFit, runTouchVariants, NARROW, emptyPlanFor, changes } from "./helpers/touch-targets";
import { settle } from "./helpers/settle";
import { waitFor } from "./helpers/wait.js";

// Touch targets: a worker in its thread's sheet, and its terminal page.
// The rule and the measurement are in helpers/touch-targets.ts.
beforeAll(async () => {
  await startTouchHarness({ server: false });
}, 60_000);
afterAll(stopTouchHarness);

/** The worker's sheet on a thread's page: where a phone shows a worker. */
const SHEET = '[data-slot="worker-sheet"]';
const LONG_NAME = "Research project-1 Issue #39: the project-2 cache is not cleared after a config reload and the page keeps its old value";


test("a worker: in its thread's sheet, on each of its tabs", async () => {
  const fixture = startWorkspaceFixture();
  fixture.setTerminalPane(true);
  // The thread's archived workers: one.
  const routeArchived = async (page: Page) => {
    await page.route("**/workers?archived=1", (route) => route.fulfill({ json: { workers: [
      { workerId: "other-worker", name: "other-worker", projectId: "zoom-project", projectName: "Zoom project", workerThreadId: null, archivedAt: new Date().toISOString() }
    ] } }));
  };
  const routeChanges = (answer: (isFile: boolean) => Response | object) => async (page: Page) => {
    await page.route("**/api/workers/zoom-worker/changes**", async (route) => {
      const isFile = new URL(route.request().url()).pathname.endsWith("/file");
      const body = answer(isFile);
      await (body instanceof Response ? route.fulfill({ status: body.status, json: await body.json() }) : route.fulfill({ json: body }));
    });
  };
  // The terminal page's top bar is the breadcrumb, its project and worker
  // linking back (at rest it is measured with the keys shown, below).
  const terminal = async (page: Page) => { await page.routeWebSocket("**/api/terminal?*", (socket) => { socket.send("user@mac zoom % "); }); };
  const showKeys = async (page: Page) => {
    const actions = page.getByRole("button", { name: "Terminal actions" });
    await waitFor(actions, { state: "visible", timeout: 8000 });
    await actions.tap();
    await page.getByRole("menuitem", { name: "Show keys" }).tap();
    await waitFor(page.getByRole("button", { name: "Escape" }));
  };
  try {
    // These contexts read the same fixture snapshot. Change it only after
    // all contexts using that snapshot have closed.
    await runTouchVariants([
      phoneFit("worker sheet", `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[data-slot="worker-sheet"] [role="tab"]'),
      // A worker named "x": its tab still has 44px to select beside Close.
      phoneFit("worker sheet, a one-letter worker", `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[aria-label="Close x"]', undefined,
        async (page) => {
          await page.addInitScript((threadId) => {
            const x = { workerId: "x", name: "x", projectId: "zoom-project", projectName: "Zoom project", workerThreadId: null, archivedAt: new Date().toISOString() };
            const panel = { open: true, tabs: ["zoom-worker", "archived:x"], active: "zoom-worker", workerTab: {}, archived: { "archived:x": x } };
            localStorage.setItem("mandate.worker-panel.v3", JSON.stringify({ state: { byThread: { [threadId]: panel } }, version: 0 }));
          }, THREAD_ID);
        }),
      // Two workers open: a tab's Close sits beside the next tab.
      phoneFit("worker sheet, two tabs", `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[aria-label="Close other-worker"]', undefined,
        async (page) => {
          await page.addInitScript((threadId) => {
            const panel = { open: true, tabs: ["zoom-worker", "other-worker"], active: "zoom-worker", workerTab: {} };
            localStorage.setItem("mandate.worker-panel.v3", JSON.stringify({ state: { byThread: { [threadId]: panel } }, version: 0 }));
          }, THREAD_ID);
        }),
      // Plan's tabs are measured below, on a plan with steps.
      ...(["chat", "terminal"] as const).map((tab) =>
        phoneFit(`worker ${tab}`, `${fixture.baseUrl}${workerPath(tab)}`, `${SHEET} [role="tablist"] [role="tab"]`)),
      // The list is fetched after the tab shows: wait for a row and its menu.
      // (This state asked for ?tab=canvases, which is no tab: it measured Plan.)
      phoneFit("worker canvases", `${fixture.baseUrl}${workerPath("canvases")}`, `${SHEET} [data-slot="canvas-row"] button[aria-label^="Canvas actions"]`),
      phoneFit("worker's terminal, switching panes", `${fixture.baseUrl}${WORKER_PANE_PATH}`, 'nav[aria-label="Breadcrumb"] button[data-nav-to]', async (page) => {
        const switcher = page.getByRole("button", { name: "Switch window or pane" });
        await waitFor(switcher, { state: "visible", timeout: 8000 });
        await switcher.tap();
        await waitFor(page.locator('[data-slot="switcher-clear"]'));
      }, async (page) => {
        await terminal(page);
        // The session's two windows, the other one's pane opened before.
        const pane = (paneId: string, currentCommand: string) => ({ paneId, index: 0, active: true, currentCommand, currentPath: "/tmp/zoom-fixture" });
        await page.route("**/api/tmux/sessions", (route) => route.fulfill({ json: { sessions: [{
          name: "zoom-project", ownership: "managed", projectId: "zoom-project", projectName: "Zoom project", windows: [
            { name: "zoom-worker", windowId: "@0", index: 0, active: true, panes: [pane("%0", "zsh")] },
            { name: "other-worker", windowId: "@1", index: 1, active: false, panes: [pane("%1", "vim")] }
          ]
        }] } }));
        await page.addInitScript(() => {
          localStorage.setItem("mandate.ui", JSON.stringify({ state: { recentPanes: [{ sessionName: "zoom-project", windowName: "other-worker", paneId: "%1", at: new Date().toISOString() }] }, version: 0 }));
        });
      }),
      phoneFit("worker's terminal, keys shown", `${fixture.baseUrl}${WORKER_PANE_PATH}`, 'nav[aria-label="Breadcrumb"] button[data-nav-to]', showKeys, terminal),
      deviceFit("worker's terminal at 320, keys shown", NARROW, `${fixture.baseUrl}${WORKER_PANE_PATH}`, 'nav[aria-label="Breadcrumb"] button[data-nav-to]', showKeys, terminal),
      // The tabs are visible before the sheet stops moving.
      phoneFit("worker sheet, its workers", `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[data-slot="worker-sheet"] [role="tab"]', async (page) => {
        await settle(page);
        await page.locator('[data-slot="worker-sheet"] [role="tab"]').first().tap();
        await page.getByRole("button", { name: "Archived" }).tap();
        await waitFor(page.getByRole("button", { name: /other-worker/ }));
      }, routeArchived),
      phoneFit("worker sheet, an archived worker", `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[data-slot="worker-sheet"] [role="tab"]', async (page) => {
        await settle(page);
        await page.locator('[data-slot="worker-sheet"] [role="tab"]').first().tap();
        await page.getByRole("button", { name: "Archived" }).tap();
        await page.getByRole("button", { name: /other-worker/ }).tap();
        await waitFor(page.getByRole("tab", { name: "Plan" }).last());
      }, routeArchived),
      // A report canvas's menu: a zoom stepper of two icon-only items.
      phoneFit("canvas, its menu open", `${fixture.baseUrl}/canvas/zoom-canvas`, 'button[aria-label="Canvas menu"]', async (page) => {
        await page.getByRole("button", { name: "Canvas menu" }).tap();
        await waitFor(page.getByRole("menuitem", { name: "Zoom in" }));
      }),
      deviceFit("worker sheet at 320", NARROW, `${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[data-slot="worker-sheet"] [role="tab"]'),
    ]);
    // A long worker name: its tab cuts it, and the sheet's Close and the
    // worker's menu stay on screen.
    fixture.setWorker("zoom-worker", { name: LONG_NAME });
    expectFit("worker sheet, a long worker name", await onPhone(`${fixture.baseUrl}${workerPath()}`, `${SHEET} [data-worker-tab="zoom-worker"] span[title="${LONG_NAME}"]`, async (page) => {
      const row = await page.locator(SHEET).evaluate((sheet) => {
        const name = sheet.querySelector('[data-worker-tab="zoom-worker"] span[title]')!;
        const right = (label: string) => sheet.querySelector(`[aria-label="${label}"]`)!.getBoundingClientRect().right;
        return { cut: name.scrollWidth > name.clientWidth, close: right("Close") <= window.innerWidth, menu: right("Worker actions") <= window.innerWidth };
      });
      if (!row.cut || !row.close || !row.menu) throw new Error(`a long name: ${JSON.stringify(row)}`);
    }));
    fixture.setWorker("zoom-worker", { name: "zoom-worker" });
    // A plan with steps: rows, the earlier ones folded, a note that is a link,
    // and the changes line.
    const step = (id: number, status: "done" | "in_progress" | "pending", note: string | null = null) => ({
      id, title: `Step ${id}: ${status === "done" ? "measured" : "measure"} the evict path`, status, note,
      createdAt: new Date().toISOString(), startedAt: null, blockedAt: null,
      completedAt: status === "done" ? new Date().toISOString() : null, updatedAt: new Date().toISOString()
    });
    fixture.setPlan({ ...emptyPlanFor("zoom-worker"), goal: "Fix the cache expiry leak", steps: [
      ...Array.from({ length: 7 }, (_, i) => step(i + 1, "done")), step(8, "in_progress", "https://github.com/acmecorp/project-1/issues/1"), step(9, "pending")
    ] });
    // Its task record's row is measured with the rest of the Plan tab.
    fixture.setRecord("zoom-worker", { id: "mem_rec1", content: "Fix the cache expiry leak\nDone: measured", updatedAt: new Date().toISOString() });
    expectFit("worker plan, with steps", await onPhone(`${fixture.baseUrl}${workerPath("plan")}`, `${SHEET} [data-slot="plan-step"]`, async (page) => {
      await waitFor(page.locator(`${SHEET} [data-slot="changes-summary"]`));
      await waitFor(page.locator(`${SHEET} [data-slot="plan-work-record"]`));
    }, routeChanges(() => changes)));
    fixture.setRecord("zoom-worker", null);
    fixture.setPlan({ ...emptyPlanFor("zoom-worker"), openQuestions: ["Keep the old flag, or drop it in this release?"] });
    expectFit("worker chat, a question", await onPhone(`${fixture.baseUrl}${workerPath("chat")}`, `${SHEET} button:has-text("Reply")`));
    // The screens after this one are of a worker that asks nothing.
    fixture.setPlan(emptyPlanFor("zoom-worker"));
    await runTouchVariants([
      phoneFit("worker changes", `${fixture.baseUrl}${workerPath("changes")}`, `${SHEET} [data-slot="changes-tab"] button[title="README.md"]`, undefined,
        routeChanges(() => changes)),
      phoneFit("worker changes, failed", `${fixture.baseUrl}${workerPath("changes")}`, `${SHEET} [data-slot="changes-tab"] button:has-text("Retry")`, undefined,
        routeChanges(() => Response.json({ error: "worktree missing" }, { status: 500 }))),
    ]);
    // A worker with a worktree and branch of its own: Archive offers to
    // clean both up, each a checkbox tapped through its label.
    fixture.setWorker("zoom-worker", { mode: "new-branch-new-worktree", branch: "zoom-worker", worktreePath: "/tmp/zoom-fixture/.worktrees/zoom-worker" });
    const openArchive = async (page: Page) => {
      await settle(page);
      await page.locator(SHEET).getByRole("button", { name: "Worker actions", exact: true }).tap();
      await page.getByRole("menuitem", { name: "Archive worker" }).tap();
      await waitFor(page.getByText("Remove worktree", { exact: true }));
      await waitFor(page.getByText("Delete branch", { exact: true }));
    };
    const cleanCheck = async (page: Page) => {
      await page.route("**/archive-check", (route) => route.fulfill({ json: { dirtyFiles: 0, unmergedCommits: 0, branch: "zoom-worker", baseRef: "main", findings: [] } }));
    };
    await runTouchVariants([
      phoneFit("worker archive, its cleanup boxes", `${fixture.baseUrl}${workerPath()}`, `${SHEET} [role="tablist"] [role="tab"]`, openArchive, cleanCheck),
      // Wider (still a phone's sheet), each box's description fits one line and its label is shorter.
      deviceFit("worker archive, its cleanup boxes at 600", { viewport: { width: 600, height: 900 }, isMobile: true, hasTouch: true },
        `${fixture.baseUrl}${workerPath()}`, `${SHEET} [role="tablist"] [role="tab"]`, openArchive, cleanCheck),
      // The thread's own archive takes its workers with it: a row for each,
      // the same two boxes, and Archive.
      phoneFit("thread archive, its worker and cleanup boxes", `${fixture.baseUrl}/threads/${THREAD_ID}`, 'button[aria-label="Thread actions"]', async (page) => {
        await page.getByRole("button", { name: "Thread actions" }).tap();
        await page.getByRole("menuitem", { name: "Archive thread" }).tap();
        await waitFor(page.locator('[data-slot="archive-worker"]'));
        await waitFor(page.getByText("Remove worktree", { exact: true }));
        await waitFor(page.getByRole("dialog").locator("button:not([disabled])", { hasText: /^Archive$/ }));
      }, cleanCheck),
    ]);
    fixture.setWorker("zoom-worker", { mode: "shared-cwd", branch: "main", worktreePath: null });
  } finally {
    fixture.stop();
  }
}, 120_000);

test("a thread's Workers tab on a phone: a card, done lines, reports, and what folds past three", async () => {
  const fixture = startWorkspaceFixture();
  const at = new Date().toISOString();
  const step = (id: number, status: "done" | "in_progress" | "pending") => ({
    id, title: `Step ${id}: check the cache path`, status, note: null,
    createdAt: at, startedAt: null, blockedAt: null, completedAt: status === "done" ? at : null, updatedAt: at
  });
  // A worker at work with a goal and a step on; four done, so one folds.
  fixture.setPlan({ ...emptyPlanFor("zoom-worker"), goal: "Fix the cache expiry leak", steps: [step(1, "done"), step(2, "in_progress"), step(3, "pending")] });
  for (const id of ["done-one", "done-two", "done-three", "done-four"]) {
    fixture.addWorker(id);
    fixture.setPlan({ ...emptyPlanFor(id), conclusion: `Finished ${id}. Nothing left.`, steps: [step(1, "done")] });
  }
  // Four reports, so one folds.
  const reports = async (page: Page) => {
    await page.route("**/api/agents/manager/threads/*/canvases", (route) => route.fulfill({ json: { canvases: ["one", "two", "three", "four"].map((n) => ({
      id: `cnv_Report${n}`, title: `Report ${n}`, kind: "report", scope: "worker", scopeId: "zoom-worker", threadId: "zoom-thread",
      createdAt: at, updatedAt: at, projectId: "zoom-project", projectName: "Zoom project", projectSlug: "zoom-project",
      workerId: "zoom-worker", workerName: "zoom-worker", workerSlug: "zoom-worker"
    })) } }));
  };
  try {
    // The sheet at full height (opened on a worker, then its Workers tab), so
    // everything measured is on screen: what lies past the screen is not.
    const inSight = async (page: Page, selector: string) => {
      const box = (await page.locator(selector).first().boundingBox())!;
      if (box.y < 0 || box.y + box.height > 844) throw new Error(`${selector} is not on screen: ${JSON.stringify(box)}`);
    };
    expectFit("thread sheet, the Workers tab", await onPhone(`${fixture.baseUrl}/threads/${THREAD_ID}?worker=zoom-worker`, '[data-slot="worker-sheet"] [role="tab"]', async (page) => {
      const sheet = page.locator('[data-slot="worker-sheet"]');
      await settle(page);
      await sheet.getByRole("tab", { name: /^Workers/ }).tap();
      await waitFor(sheet.locator('[data-worker="zoom-worker"] [data-slot="worker-goal"]'));
      await waitFor(sheet.getByRole("button", { name: "1 more", exact: true }));
      // Come to rest at full height.
      await settle(page);
      for (const selector of ['[data-worker="zoom-worker"]', '[data-slot="done-worker"]', 'button:has-text("1 more done")', '[data-slot="thread-canvas"]', 'section[aria-label="Reports and canvases"] button:has-text("1 more")']) {
        await inSight(page, `[data-slot="worker-sheet"] ${selector}`);
      }
    }, reports));
  } finally {
    fixture.stop();
  }
}, 60_000);
