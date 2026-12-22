import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { settle } from "./helpers/settle.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { waitUntil } from "../tests/helpers/wait.js";
import { waitFor, waitForSelector } from "./helpers/wait.js";

/**
 * An opened run of tool calls, measured and dragged in real Chromium: happy-dom
 * does no layout and has no pointer handling.
 *
 * The thin line that joins one call's mark to the next is placed by absolute
 * offsets against the row, so whether it starts under one mark and stops above
 * the next is only checked here: on a desktop with a call's details open
 * between two marks, and in the phone sheet.
 *
 * The phone's bottom sheet, dragged by a real pointer, is vaul's pointer
 * handling plus the release rule on top of it. Drags are slow on purpose: vaul
 * closes on a fast flick by itself; the slow pull down is the case that used to
 * spring back to half instead of closing.
 */

let server: RunningServer;
const browser = browserForFile();
let threadId = "";
let failedThreadId = "";
let watchThreadId = "";
let narrowChipThreadId = "";

const CALLS = [
  { toolCallId: "call-read", toolName: "read", args: { path: "/repo/package.json" }, result: "{\n  \"name\": \"demo\"\n}" },
  { toolCallId: "call-bash", toolName: "bash", args: { command: "bun test", description: "Run the unit tests" }, result: "stdout:\nok\nexitCode: 0" },
  {
    toolCallId: "call-edit",
    toolName: "edit",
    args: { path: "/repo/build.ts", oldString: "old 0", newString: "new 0\nnew 1" },
    result: "Updated /repo/build.ts (1 replacement, +2 -1 lines)."
  }
];

/** A run like the one that showed the cut on a phone: two kinds
 *  of work to name, lines changed, calls the tally does not name, and a call
 *  that failed. */
const FAILED_RUN: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown>; result?: string; error?: string }> = [
  {
    toolCallId: "f-edit",
    toolName: "edit",
    args: { path: "/repo/limit.go", oldString: "old 0", newString: Array.from({ length: 42 }, (_, i) => `new ${i}`).join("\n") },
    result: "Updated /repo/limit.go (1 replacement, +42 -0 lines)."
  },
  { toolCallId: "f-vet", toolName: "bash", args: { command: "go vet ./..." }, result: "stdout:\nok\nexitCode: 0" },
  { toolCallId: "f-test", toolName: "bash", args: { command: "go test ./..." }, error: "exit 1" },
  ...Array.from({ length: 2 }, (_, i) => ({ toolCallId: `f-keys-${i}`, toolName: "send_keys", args: { paneId: "%1", keys: "y" }, result: "sent" })),
  ...Array.from({ length: 9 }, (_, i) => ({ toolCallId: `f-read-${i}`, toolName: "read", args: { path: `/repo/file-${i}.go` }, result: "package main" })),
  ...Array.from({ length: 4 }, (_, i) => ({ toolCallId: `f-pane-${i}`, toolName: "read_pane", args: { paneId: "%1" }, result: "$ " })),
  ...Array.from({ length: 3 }, (_, i) => ({ toolCallId: `f-plan-${i}`, toolName: "update_plan", args: { steps: [] }, result: "ok" }))
];

/** The personal agent's and a manager's calls that once read as their raw
 *  names: schedules, a notice, background tasks. */
const WATCH_RUN: Array<{ toolCallId: string; toolName: string; args: Record<string, unknown>; result?: unknown; error?: string }> = [
  {
    toolCallId: "w-create",
    toolName: "manage_schedule",
    args: { action: "create", name: "Oven alerts", cron: "*/30 * * * *", check: "python3 check.py", brief: "New kinds of oven faults only.", thread: { newTitle: "Oven watch" } },
    result: { status: "created", schedule: { id: "sch_1", name: "Oven alerts", cron: "*/30 * * * *" } }
  },
  { toolCallId: "w-pause", toolName: "manage_schedule", args: { action: "pause", id: "sch_1", reason: "Supplier maintenance" }, result: { schedules: [{ id: "sch_1", name: "Oven alerts" }] } },
  { toolCallId: "w-list", toolName: "list_schedules", args: {}, result: { schedules: [{ id: "sch_1", name: "Oven alerts" }] } },
  { toolCallId: "w-notify", toolName: "notify", args: { title: "Watch set up", text: "It runs every 30 minutes.", level: "news" }, result: { sent: true } },
  { toolCallId: "w-tasks", toolName: "list_tasks", args: {}, result: { tasks: [] } },
  { toolCallId: "w-stop", toolName: "stop_task", args: { taskId: "task_elsewhere" }, result: { stopped: true, message: "Stopped." } },
  { toolCallId: "w-sub", toolName: "subagent", args: { title: "Find the retry call sites", task: "Look." }, error: "20 subagents of this conversation are running." }
];

function seed(dataDir: string): void {
  const store = new MandateStore(dataDir);
  try {
    const agent = new AgentStore(store.db);
    const thread = agent.latestManagerThread("Build it");
    threadId = thread.id;
    agent.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Build it" }, wakeId: null });
    agent.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-connector",
      content: {
        type: "assistant",
        text: "Building.",
        toolCalls: CALLS.map(({ toolCallId, toolName, args }) => ({ toolCallId, toolName, args }))
      }
    });
    for (const call of CALLS) {
      agent.appendMessage({
        threadId: thread.id,
        role: "tool",
        source: "self",
        wakeId: "wake-connector",
        content: { type: "tool_result", toolCallId: call.toolCallId, toolName: call.toolName, result: call.result }
      });
    }

    const failed = agent.createManagerThread("Limit the close");
    failedThreadId = failed.id;
    agent.appendMessage({ threadId: failed.id, role: "user", source: "user", content: { type: "text", text: "Limit the close" }, wakeId: null });
    agent.appendMessage({
      threadId: failed.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-failed",
      content: {
        type: "assistant",
        text: "Limiting.",
        toolCalls: FAILED_RUN.map(({ toolCallId, toolName, args }) => ({ toolCallId, toolName, args }))
      }
    });
    for (const call of FAILED_RUN) {
      agent.appendMessage({
        threadId: failed.id,
        role: "tool",
        source: "self",
        wakeId: "wake-failed",
        content: call.error
          ? { type: "tool_result", toolCallId: call.toolCallId, toolName: call.toolName, error: call.error, isError: true }
          : { type: "tool_result", toolCallId: call.toolCallId, toolName: call.toolName, result: call.result }
      });
    }

    const watch = agent.createManagerThread("Set up the watch");
    watchThreadId = watch.id;
    agent.appendMessage({ threadId: watch.id, role: "user", source: "user", content: { type: "text", text: "Set up the watch" }, wakeId: null });
    agent.appendMessage({
      threadId: watch.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-watch",
      content: { type: "assistant", text: "Setting it up.", toolCalls: WATCH_RUN.map(({ toolCallId, toolName, args }) => ({ toolCallId, toolName, args })) }
    });
    for (const call of WATCH_RUN) {
      agent.appendMessage({
        threadId: watch.id,
        role: "tool",
        source: "self",
        wakeId: "wake-watch",
        content: call.error
          ? { type: "tool_result", toolCallId: call.toolCallId, toolName: call.toolName, error: call.error, isError: true }
          : { type: "tool_result", toolCallId: call.toolCallId, toolName: call.toolName, result: call.result }
      });
    }

    // Narrow-row layout seed: a task carrying both Overdue and Needs you badges,
    // plus a long-titled thread labelled with `ops`, tested in a 320px phone sheet.
    const board = new TaskBoardService({ db: store.db, agentStore: agent, sse: { emit: () => {} } as never, threadDots: () => new Map() });
    const longThread = agent.createManagerThread("Investigate intermittent regional gateway timeout and retry backoff config");
    agent.appendMessage({
      threadId: longThread.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-ask",
      content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "ask-1", toolName: "questions", args: { action: "ask", question: "Proceed?" } }] }
    });
    agent.appendMessage({
      threadId: longThread.id,
      role: "tool",
      source: "self",
      wakeId: "wake-ask",
      content: { type: "tool_result", toolCallId: "ask-1", toolName: "questions", result: { asked: true, questionId: "q_narrow", question: "Proceed?", options: [] } }
    });
    const urgentTask = board.create({
      title: "Fix cross-region billing reconciliation duplicate retry bug",
      dueDate: "2020-01-01"
    }, "owner");
    board.link(urgentTask.id, longThread.id, { newThread: false });

    const narrow = agent.createManagerThread("Narrow chip check");
    narrowChipThreadId = narrow.id;
    agent.appendMessage({ threadId: narrow.id, role: "user", source: "user", content: { type: "text", text: "Label both" }, wakeId: null });
    agent.appendMessage({
      threadId: narrow.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-narrow",
      content: {
        type: "assistant",
        text: "Done.",
        toolCalls: [
          { toolCallId: "n-task", toolName: "task_board", args: { action: "add_label", taskId: urgentTask.id, label: "urgent" } },
          { toolCallId: "n-thread", toolName: "threads", args: { action: "label", threadId: longThread.id, label: "ops" } }
        ]
      }
    });
    agent.appendMessage({
      threadId: narrow.id,
      role: "tool",
      source: "self",
      wakeId: "wake-narrow",
      content: { type: "tool_result", toolCallId: "n-task", toolName: "task_board", result: `${urgentTask.title} (${urgentTask.id}) · Todo` }
    });
    agent.appendMessage({
      threadId: narrow.id,
      role: "tool",
      source: "self",
      wakeId: "wake-narrow",
      content: { type: "tool_result", toolCallId: "n-thread", toolName: "threads", result: { labels: ["ops"] } }
    });
    agent.appendMessage({ threadId: narrow.id, role: "user", source: "user", content: { type: "text", text: "Label one" }, wakeId: null });
    agent.appendMessage({
      threadId: narrow.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-narrow-single",
      content: {
        type: "assistant",
        text: "Updated.",
        toolCalls: [
          { toolCallId: "n-single", toolName: "task_board", args: { action: "add_label", taskId: urgentTask.id, label: "urgent" } }
        ]
      }
    });
    agent.appendMessage({
      threadId: narrow.id,
      role: "tool",
      source: "self",
      wakeId: "wake-narrow-single",
      content: { type: "tool_result", toolCallId: "n-single", toolName: "task_board", result: `${urgentTask.title} (${urgentTask.id}) · Todo` }
    });
    agent.appendMessage({ threadId: narrow.id, role: "user", source: "user", content: { type: "text", text: "Remove label" }, wakeId: null });
    const failedCall = agent.appendMessage({
      threadId: narrow.id,
      role: "assistant",
      source: "self",
      wakeId: "wake-narrow-failed",
      content: {
        type: "assistant",
        text: "Failed.",
        toolCalls: [
          { toolCallId: "n-failed", toolName: "task_board", args: { action: "remove_label", taskId: urgentTask.id, label: "investigation-required" } }
        ]
      }
    });
    const failedRes = agent.appendMessage({
      threadId: narrow.id,
      role: "tool",
      source: "self",
      wakeId: "wake-narrow-failed",
      content: { type: "tool_result", toolCallId: "n-failed", toolName: "task_board", error: "label not found", isError: true }
    });
    store.db.prepare("update agent_messages set created_at = ? where id = ?").run("2026-11-28T10:00:00.000Z", failedCall.id);
    store.db.prepare("update agent_messages set created_at = ? where id = ?").run("2026-11-28T10:00:02.000Z", failedRes.id);
  } finally {
    store.db.close();
  }
}

beforeAll(async () => {
  server = await startServer({ configured: true, seed });
}, 60_000);

afterAll(() => {
  server?.cleanup();
});

interface Box { top: number; bottom: number; centre: number }

/** Each call's mark, and the connector under it (null under the last). */
async function measure(page: Page, root: string): Promise<{ marks: Box[]; lines: (Box | null)[] }> {
  return page.evaluate((rootSelector) => {
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, centre: r.left + r.width / 2 };
    };
    const calls = [...document.querySelectorAll(`${rootSelector} [data-slot="tool-call"]`)];
    return {
      marks: calls.map((call) => box(call.querySelector('[data-slot="call-status"]')!)),
      lines: calls.map((call) => {
        const line = call.querySelector('[data-slot="call-connector"]');
        return line ? box(line) : null;
      })
    };
  }, root);
}

function expectJoined({ marks, lines }: { marks: Box[]; lines: (Box | null)[] }) {
  expect(marks.length).toBe(CALLS.length);
  expect(lines.map((line) => line !== null)).toEqual([true, true, false]);
  for (let i = 0; i < marks.length - 1; i += 1) {
    const line = lines[i]!;
    // Centred under both 20px node badges, starting 2px below this one and
    // stopping 2px above the next.
    expect(Math.abs(line.centre - marks[i]!.centre)).toBeLessThan(0.75);
    expect(Math.abs(line.centre - marks[i + 1]!.centre)).toBeLessThan(0.75);
    expect(line.top - marks[i]!.bottom).toBeCloseTo(2, 0);
    expect(marks[i + 1]!.top - line.bottom).toBeCloseTo(2, 0);
  }
}

test("on a desktop the line runs from each mark to the next, past a call's open details", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  attachPageDiagnostics(page);
  try {
    await openChat(page, threadId, 30000);
    await page.locator('[data-slot="tool-run-line"]').first().click();
    await waitForSelector(page, '[data-slot="tool-run-calls"]');
    expectJoined(await measure(page, '[data-slot="tool-run-calls"]'));

    // The first call's details open between its mark and the next one's.
    await page.locator('[data-slot="tool-run-calls"] [data-slot="tool-call"]').first().click();
    await waitForSelector(page, '[data-slot="tool-run-calls"] [data-slot="tool-details"]');
    // The details grow open: measure once they have.
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-slot="fold"]')).every((el) => el.getAnimations().length === 0));
    const opened = await measure(page, '[data-slot="tool-run-calls"]');
    expect(opened.marks[1]!.top - opened.marks[0]!.bottom).toBeGreaterThan(40);
    expectJoined(opened);
    await look(page.locator('[data-slot="tool-run"]').first(), "connector-desktop");
  } finally {
    await context.close();
  }
}, 60000);

test("in the phone sheet the line runs from each mark to the next", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  attachPageDiagnostics(page);
  try {
    await openChat(page, threadId, 30000);
    await page.locator('[data-slot="tool-run-line"]').first().click();
    await waitForSelector(page, '[data-slot="tool-sheet"] [data-slot="tool-call"]');
    await settle(page);
    expectJoined(await measure(page, '[data-slot="tool-sheet"]'));
    await look(page, "connector-phone");
  } finally {
    await context.close();
  }
}, 60000);

async function openChat(page: Page, id = threadId, timeout = 15000) {
  await page.goto(`${server.baseUrl}/threads/${id}`);
  const selector = '[data-slot="tool-run-line"]';
  const deadline = performance.now() + timeout;
  // Check each frame for the first transcript render, before Playwright's
  // selector polling backs off. Keep its visibility check on the same deadline.
  await page.waitForFunction((selector) => document.querySelector(selector) !== null, selector, { timeout });
  await waitForSelector(page, selector, { timeout: Math.max(1, deadline - performance.now()) });
}

/** What the run's line draws: the clauses on screen, the count, the lines
 *  changed and the failures if they are, and whether what is left of the
 *  tally is still cut. */
async function lineDraws(page: Page) {
  return page.evaluate(() => {
    const line = document.querySelector('[data-slot="tool-run-line"]')!;
    // With failures to pick out, the red count is a control beside the line.
    const head = line.closest('[data-slot="tool-run-head"]') ?? line;
    const drawn = (el: Element | null) => el !== null && el.getClientRects().length > 0;
    const tally = line.querySelector<HTMLElement>('[data-slot="tool-run-tally"]')!;
    const shown = (slot: string) => {
      const el = head.querySelector(`[data-slot="${slot}"]`);
      return drawn(el) ? el!.textContent : null;
    };
    return {
      clauses: [...line.querySelectorAll('[data-slot="tool-run-clause"]')].filter(drawn).map((clause) => clause.textContent),
      count: shown("tool-run-count"),
      lines: shown("line-counts"),
      failed: shown("tool-run-failed"),
      cut: tally.scrollWidth > tally.clientWidth
    };
  });
}

// The narrow rules are container queries, which happy-dom does not apply.
test("a run's line names all three of its kinds of work in a wide pane, and two and a count in a narrow one", async () => {
  const widths = [
    { width: 1280, height: 900, draws: { clauses: ["Edited 1 file", ", ran 1 command", ", read 1 file"], count: null, lines: "+2 −1", failed: null, cut: false } },
    { width: 390, height: 844, draws: { clauses: ["Edited 1 file", ", ran 1 command"], count: "· 3 calls", lines: "+2 −1", failed: null, cut: false } }
  ];
  for (const { width, height, draws } of widths) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    attachPageDiagnostics(page);
    try {
      await openChat(page);
      expect(await lineDraws(page)).toEqual(draws);
    } finally {
      await context.close();
    }
  }
}, 60000);

// With "· 1 failed" on the line a phone has no room for the line counts too:
// the second clause was cut mid-word ("ran 2 comm…"). The counts leave the
// line there; a wide pane keeps everything.
test("on a phone a run that reports a failure keeps its two clauses whole and leaves out the line counts", async () => {
  const widths = [
    {
      width: 1280,
      height: 900,
      draws: { clauses: ["Edited 1 file", ", ran 2 commands", ", sent keys 2 times", ", read 9 files"], count: "· 21 calls", lines: "+42 −0", failed: "· 1 failed", cut: false }
    },
    { width: 390, height: 844, draws: { clauses: ["Edited 1 file", ", ran 2 commands"], count: "· 21 calls", lines: null, failed: "· 1 failed", cut: false } }
  ];
  for (const { width, height, draws } of widths) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    attachPageDiagnostics(page);
    try {
      await openChat(page, failedThreadId);
      expect(await lineDraws(page)).toEqual(draws);
    } finally {
      await context.close();
    }
  }
}, 60000);

/** A real handle drag paced 20% below vaul's VELOCITY_THRESHOLD (0.4 px/ms).
 *  vaul measures from pointerdown to pointerup, so schedule each move from
 *  the completed press and count browser round trips toward that time. */
async function slowDrag(page: Page, dy: number) {
  const handle = page.locator("[data-vaul-handle]");
  const box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + 2;
  const vaulFlickThreshold = 0.4;
  const steps = 12;
  const stepMs = Math.abs(dy) / (vaulFlickThreshold * 0.8) / steps;
  await page.mouse.move(x, y);
  await page.mouse.down();
  const start = performance.now();
  for (let i = 1; i <= steps; i += 1) {
    await Bun.sleep(Math.max(0, Math.ceil(start + stepMs * i - performance.now())));
    await page.mouse.move(x, y + (dy * i) / steps);
  }
  // Especially for the short pull, a sheet that ignores the drag would also
  // be at half after release. First prove the handle followed the pointer.
  expect(Math.abs((await handle.boundingBox())!.y - box.y - dy)).toBeLessThan(2);
  await page.mouse.up();
  await settle(page);
}

test("a phone sheet rests at half, pulls up to full, and closes on a slow pull down", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  attachPageDiagnostics(page);
  const sheet = page.locator('[data-slot="tool-sheet"]');
  const openSheet = async () => {
    await page.locator('[data-slot="tool-run-line"]').first().click();
    await waitFor(sheet);
    await settle(page);
  };
  const handleTop = async () => (await page.locator("[data-vaul-handle]").boundingBox())!.y;
  try {
    await openChat(page);
    await openSheet();
    expect(await sheet.getAttribute("data-expanded")).toBe("false");
    const half = await handleTop();
    // Half: the handle near the middle of the 844px screen.
    expect(half).toBeGreaterThan(844 * 0.4);
    expect(half).toBeLessThan(844 * 0.6);
    expect(await page.evaluate(() => document.activeElement === document.querySelector('[data-slot="tool-sheet"]'))).toBe(true);

    // Tapping a call opens its details and leaves the sheet at half: a tap
    // focuses the row, and only keyboard focus pulls the sheet up.
    await page.locator('[data-slot="tool-sheet"] [data-slot="tool-call"]').first().click();
    await settle(page);
    expect(await sheet.getAttribute("data-expanded")).toBe("false");
    expect(await page.locator('[data-slot="tool-sheet"] [data-slot="tool-details"]').count()).toBe(1);

    // A short pull springs back to half. A close flips data-state at the
    // release, before its slide out, so "open" here is not just "not yet gone".
    await slowDrag(page, 80);
    expect(await sheet.getAttribute("data-state")).toBe("open");
    expect(Math.round(await handleTop())).toBe(Math.round(half));

    // A long one closes: under 35% of the screen would be showing.
    await slowDrag(page, 220);
    await waitFor(sheet, { state: "detached" });

    // Up to full, then down again to half, not closed.
    await openSheet();
    await slowDrag(page, -420);
    expect(await sheet.getAttribute("data-expanded")).toBe("true");
    expect(await handleTop()).toBeLessThan(844 * 0.1);
    await slowDrag(page, 250);
    expect(await sheet.getAttribute("data-state")).toBe("open");
    expect(await sheet.getAttribute("data-expanded")).toBe("false");
  } finally {
    await context.close();
  }
}, 90000);

// A run of 21 calls renders all calls in a bounded scroller anchored to the
// latest calls at the bottom, and its red count lists only the failed call.
// The two controls share one line at both widths, and nothing makes the page
// scroll sideways.
test("a long run opens on its latest calls, and its red count on its failures, on a desktop and a phone", async () => {
  for (const { width, height, phone } of [
    { width: 1280, height: 900, phone: false },
    { width: 1280, height: 420, phone: false },
    { width: 390, height: 844, phone: true }
  ]) {
    const context = await browser.newContext({ viewport: { width, height }, ...(phone ? { isMobile: true, hasTouch: true } : {}) });
    const page = await context.newPage();
    attachPageDiagnostics(page);
    const shot = (name: string) => look(page, `${phone ? "phone" : `desktop-${height}`}-${name}`);
    try {
      await openChat(page, failedThreadId);
      const list = phone ? page.locator('[data-slot="tool-sheet"]') : page.locator('[data-slot="tool-run"]').first();
      // The line and its red count stand on one line.
      const boxes = await page.evaluate(() => {
        const box = (slot: string) => document.querySelector(`[data-slot="${slot}"]`)!.getBoundingClientRect();
        return { line: box("tool-run-line"), failed: box("tool-run-failed") };
      });
      expect(Math.abs((boxes.line.top + boxes.line.bottom) / 2 - (boxes.failed.top + boxes.failed.bottom) / 2)).toBeLessThan(2);
      expect(boxes.failed.left).toBeGreaterThanOrEqual(boxes.line.right - 0.5);

      await page.locator('[data-slot="tool-run-line"]').first().click();
      await waitForCount(list, 21);
      if (!phone) {
        await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-slot="fold"]')).every((el) => el.getAnimations().length === 0));
      }
      await settle(page);
      expect(await list.locator('[data-slot="tool-run-earlier"]').count()).toBe(0);
      if (phone) {
        expect(await list.getAttribute("data-expanded")).toBe("true");
        const phoneScroll = await list.locator('[data-slot="bottom-sheet-body"]').evaluate((el) => ({
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight
        }));
        expect(phoneScroll.scrollHeight).toBeGreaterThan(phoneScroll.clientHeight);
        expect(phoneScroll.scrollTop).toBeGreaterThan(0);
      } else {
        const scrollState = await page.evaluate(() => {
          const inner = document.querySelector<HTMLElement>('[data-slot="tool-run-scroll"]')!;
          const outer = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!.parentElement!;
          const calls = document.querySelectorAll<HTMLElement>('[data-slot="tool-run-scroll"] [data-slot="tool-call"]');
          const last = calls[calls.length - 1]!;
          return {
            scrollTop: inner.scrollTop,
            scrollHeight: inner.scrollHeight,
            clientHeight: inner.clientHeight,
            outerBottom: outer.getBoundingClientRect().bottom,
            lastBottom: last.getBoundingClientRect().bottom
          };
        });
        expect(scrollState.scrollHeight).toBeGreaterThan(scrollState.clientHeight);
        expect(scrollState.scrollTop).toBeGreaterThan(0);
        // Even in a short desktop window (1280×420), the bounded scroller fits
        // inside the transcript viewport so the latest call is visible above
        // the composer without being clipped.
        expect(scrollState.lastBottom).toBeLessThanOrEqual(scrollState.outerBottom + 2);
        if (height <= 420) {
          expect(scrollState.clientHeight).toBeLessThan(340);
        }
      }
      expect(await pageOverflow(page)).toEqual([]);
      await shot("1-all-scrolled-bottom");

      if (phone) {
        await page.locator('[data-slot="tool-sheet"] [aria-label="Close"]').click();
        await waitFor(page.locator('[data-slot="tool-sheet"]'), { state: "detached" });
      }
      await page.locator('[data-slot="tool-run-failed"]').first().click();
      if (phone) await waitFor(page.locator('[data-slot="tool-sheet"] [data-slot="tool-call"]').first());
      await waitForCount(list, 1);
      expect(await list.locator('[data-slot="tool-call"]').first().innerText()).toContain("go test ./...");
      await settle(page);
      await shot("3-failed");
    } finally {
      await context.close();
    }
  }
}, 90000);

function waitForCount(list: ReturnType<Page["locator"]>, count: number) {
  return waitUntil(async () => (await list.locator('[data-slot="tool-call"]').count()) === count, { timeout: 5000, interval: 50, label: `${count} calls` });
}

/** A picture in the light theme and in the dark one. */
async function lookBoth(page: Page, name: string): Promise<void> {
  const drawn = () => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await drawn();
    await look(page, `${name}-${scheme}`, { animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
}

// These calls read as their raw names until each had words and a kind.
test("schedule, notice and background task calls read in words, each with its kind's icon, on a desktop and a phone", async () => {
  const rowsSay = (page: Page, root: string) => page.locator(`${root} [data-slot="tool-call"]`).evaluateAll((rows) => rows.map((row) => [
    row.querySelector('[data-slot="call-status"]')?.getAttribute("data-kind") ?? null,
    row.querySelector('[data-slot="tool-lead"]')?.textContent ?? "",
    row.querySelector('[data-slot="tool-detail"]')?.textContent ?? ""
  ]));
  const expected = [
    ["schedule", "Created schedule", "Oven alerts"],
    ["schedule", "Paused schedule", "Oven alerts"],
    ["schedule", "Listed schedules", ""],
    ["notify", "Notified you", "Watch set up"],
    ["task", "Listed background tasks", ""],
    ["task", "Stopped a background task", ""],
    // Refused: its mark is the failure's.
    [null, "Started subagent", "Find the retry call sites"]
  ];
  for (const { width, height, root, name } of [
    { width: 1280, height: 900, root: '[data-slot="tool-run-calls"]', name: "words-desktop" },
    { width: 390, height: 844, root: '[data-slot="tool-sheet"]', name: "words-phone" }
  ]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    attachPageDiagnostics(page);
    try {
      await openChat(page, watchThreadId);
      await page.locator('[data-slot="tool-run-line"]').first().click();
      await waitForSelector(page, `${root} [data-slot="tool-call"]`);
      await settle(page);
      const said = await rowsSay(page, root);
      expect(said.map(([kind, lead, detail]) => [lead === "Started subagent" ? null : kind, lead, detail])).toEqual(expected);
      expect(await pageOverflow(page)).toEqual([]);
      await lookBoth(page, name);
    } finally {
      await context.close();
    }
  }
}, 60000);

test("on narrow phone and desktop widths, task_board chips keep action text legible without overflowing single-call headers or call lists", async () => {
  for (const { width, phone } of [{ width: 320, phone: true }, { width: 390, phone: true }, { width: 900, phone: false }]) {
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    attachPageDiagnostics(page);
    try {
      await openChat(page, narrowChipThreadId);

      // Single-call header (second run): lead, detail, chip (with title + Overdue + Needs you), and chevron all fit inside the row.
      const head = await page.locator('[data-slot="tool-run-head"]').nth(1).evaluate((el) => {
        const er = el.getBoundingClientRect();
        const lead = el.querySelector('[data-slot="tool-lead"]')?.getBoundingClientRect();
        const detail = el.querySelector('[data-slot="tool-detail"]')?.getBoundingClientRect();
        const chip = el.querySelector('[data-slot="task-chip"]');
        const chipRect = chip?.getBoundingClientRect();
        const titleRect = chip?.querySelector('[data-slot="task-chip-title"]')?.getBoundingClientRect();
        const marks = [...(chip?.querySelectorAll('[data-slot="task-chip-mark"]') ?? [])].map((m) => ({
          text: m.textContent ?? "",
          right: m.getBoundingClientRect().right
        }));
        const chevron = el.lastElementChild?.getBoundingClientRect();
        return {
          scrollOverflow: el.scrollWidth - el.clientWidth,
          headRight: er.right,
          leadWidth: lead?.width ?? 0,
          detailWidth: detail?.width ?? 0,
          chipRight: chipRect?.right ?? 0,
          titleWidth: titleRect?.width ?? 0,
          marks,
          chevronLeft: chevron?.left ?? 0,
          chevronRight: chevron?.right ?? 0
        };
      });
      expect(head.scrollOverflow).toBeLessThanOrEqual(1);
      expect(head.leadWidth).toBeGreaterThan(50);
      expect(head.detailWidth).toBeGreaterThan(20);
      expect(head.marks.map((m) => m.text)).toEqual(["Overdue", "Needs you"]);
      expect(head.chipRight).toBeLessThanOrEqual(head.chevronLeft + 0.5);
      expect(head.chevronRight).toBeLessThanOrEqual(head.headRight + 0.5);
      if (width >= 390) {
        expect(head.titleWidth).toBeGreaterThan(0);
        for (const mark of head.marks) expect(mark.right).toBeLessThanOrEqual(head.chipRight + 0.5);
      }

      // Failed + slow single-call header (third run): long label + `· 1 failed` + `· 2.0s` still keeps chevron inside the row with zero overflow.
      const failedHead = await page.locator('[data-slot="tool-run-head"]').nth(2).evaluate((el) => {
        const er = el.getBoundingClientRect();
        const lead = el.querySelector('[data-slot="tool-lead"]')?.getBoundingClientRect();
        const detail = el.querySelector('[data-slot="tool-detail"]')?.getBoundingClientRect();
        const chip = el.querySelector('[data-slot="task-chip"]')?.getBoundingClientRect();
        const chevron = el.lastElementChild?.getBoundingClientRect();
        return {
          scrollOverflow: el.scrollWidth - el.clientWidth,
          headRight: er.right,
          leadWidth: lead?.width ?? 0,
          detailWidth: detail?.width ?? 0,
          failedText: el.querySelector('[data-slot="tool-run-failed"]')?.textContent ?? null,
          durationText: el.querySelector('[data-slot="tool-run-duration"]')?.textContent ?? null,
          chipRight: chip?.right ?? 0,
          chevronLeft: chevron?.left ?? 0,
          chevronRight: chevron?.right ?? 0
        };
      });
      expect(failedHead.failedText).toBe("· 1 failed");
      expect(failedHead.durationText).toBe("· 2.0s");
      expect(failedHead.scrollOverflow).toBeLessThanOrEqual(1);
      expect(failedHead.leadWidth).toBeGreaterThan(50);
      expect(failedHead.detailWidth).toBeGreaterThan(20);
      expect(failedHead.chipRight).toBeLessThanOrEqual(failedHead.chevronLeft + 0.5);
      expect(failedHead.chevronRight).toBeLessThanOrEqual(failedHead.headRight + 0.5);

      // Multi-call list (first run): phone opens sheet, desktop opens inline list.
      await page.locator('[data-slot="tool-run-line"]').first().click();
      const root = phone ? '[data-slot="tool-sheet"]' : '[data-slot="tool-run-calls"]';
      await waitForSelector(page, `${root} [data-slot="tool-call"]`);
      await settle(page);

      const metrics = await page.locator(`${root} [data-slot="tool-call"]`).evaluateAll((rows) =>
        rows.map((row) => {
          const rowRect = row.getBoundingClientRect();
          const chevron = row.lastElementChild?.getBoundingClientRect();
          const lead = row.querySelector('[data-slot="tool-lead"]')?.getBoundingClientRect();
          const detail = row.querySelector('[data-slot="tool-detail"]')?.getBoundingClientRect();
          const chip = row.querySelector('[data-slot="task-chip"]');
          const chipRect = chip?.getBoundingClientRect() ?? null;
          const titleRect = chip?.querySelector('[data-slot="task-chip-title"]')?.getBoundingClientRect() ?? null;
          const marks = [...row.querySelectorAll('[data-slot="task-chip-mark"]')].map((m) => ({
            text: m.textContent ?? "",
            right: m.getBoundingClientRect().right
          }));
          const note = row.querySelector('[data-slot="tool-call-note"]');
          const noteRect = note?.getBoundingClientRect() ?? null;
          return {
            scrollOverflow: row.scrollWidth - row.clientWidth,
            rowRight: rowRect.right,
            chevronLeft: chevron?.left ?? rowRect.right,
            chevronRight: chevron?.right ?? rowRect.right,
            leadWidth: lead?.width ?? 0,
            detailWidth: detail?.width ?? 0,
            chipRight: chipRect?.right ?? null,
            titleWidth: titleRect?.width ?? 0,
            marks,
            noteText: note?.textContent ?? null,
            noteRight: noteRect?.right ?? null
          };
        })
      );

      expect(metrics).toHaveLength(2);
      // Row 0: task_board add_label — zero overflow, action + label stay legible, chip never crosses chevron.
      const taskRow = metrics[0]!;
      expect(taskRow.scrollOverflow).toBeLessThanOrEqual(1);
      expect(taskRow.leadWidth).toBeGreaterThan(50);
      expect(taskRow.detailWidth).toBeGreaterThan(20);
      expect(taskRow.marks.map((m) => m.text)).toEqual(["Overdue", "Needs you"]);
      expect(taskRow.chipRight!).toBeLessThanOrEqual(taskRow.chevronLeft + 0.5);
      expect(taskRow.chevronRight).toBeLessThanOrEqual(taskRow.rowRight + 0.5);
      if (width >= 390) {
        expect(taskRow.titleWidth).toBeGreaterThan(0);
        for (const mark of taskRow.marks) expect(mark.right).toBeLessThanOrEqual(taskRow.chipRight! + 0.5);
      }

      // Row 1: threads (label) with long thread title — tail note "· ops" stays visible and left of chevron.
      const labelRow = metrics[1]!;
      expect(labelRow.scrollOverflow).toBeLessThanOrEqual(1);
      expect(labelRow.leadWidth).toBeGreaterThan(40);
      expect(labelRow.noteText).toBe("· ops");
      expect(labelRow.noteRight!).toBeLessThanOrEqual(labelRow.chevronLeft + 0.5);
      expect(await pageOverflow(page)).toEqual([]);
    } finally {
      await context.close();
    }
  }
}, 60000);

test("expanding the bottom tool run reveals it inside a bordered container without popping latest-jump, and collapsing never jumps downward", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 420 } });
  const page = await context.newPage();
  attachPageDiagnostics(page);
  try {
    await openChat(page, threadId, 30000);
    // Pad above the run so the transcript is genuinely scrollable on a short desktop pane.
    await page.evaluate(() => {
      const col = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!;
      const spacer = document.createElement("div");
      spacer.style.height = "900px";
      spacer.style.flexShrink = "0";
      col.prepend(spacer);
      const scroller = col.parentElement!;
      scroller.scrollTop = scroller.scrollHeight;
    });
    await settle(page);

    const line = page.locator('[data-slot="tool-run-line"]').first();
    await line.click();
    await waitForSelector(page, '[data-slot="tool-run-calls"]');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-slot="fold"]')).every((el) => el.getAnimations().length === 0));
    await settle(page);

    const expandedMetrics = await page.evaluate(() => {
      const run = document.querySelector<HTMLElement>('[data-slot="tool-run"]')!;
      const box = run.querySelector<HTMLElement>('[data-slot="tool-run-box"]')!;
      const head = run.querySelector<HTMLElement>('[data-slot="tool-run-head"]')!;
      const lineBtn = run.querySelector<HTMLElement>('[data-slot="tool-run-line"]')!;
      const scroller = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!.parentElement!;
      const headChev = head.lastElementChild!.querySelector("svg")!.getBoundingClientRect();
      const firstCallChev = run.querySelector('[data-slot="tool-call"] > span:last-of-type svg')!.getBoundingClientRect();
      const latestBtn = document.querySelector('[aria-label="Scroll to latest message"]');
      const outline = getComputedStyle(lineBtn);
      return {
        expandedAttr: run.getAttribute("data-expanded"),
        borderTopWidth: parseFloat(getComputedStyle(box).borderTopWidth),
        headChevRight: headChev.right,
        firstCallChevRight: firstCallChev.right,
        outlineStyle: outline.outlineStyle,
        outlineWidth: parseFloat(outline.outlineWidth),
        runBottom: run.getBoundingClientRect().bottom,
        scrollerBottom: scroller.getBoundingClientRect().bottom,
        runTop: run.getBoundingClientRect().top,
        scrollerTop: scroller.getBoundingClientRect().top,
        latestShown: latestBtn !== null
      };
    });

    expect(expandedMetrics.expandedAttr).toBe("true");
    expect(expandedMetrics.borderTopWidth).toBeGreaterThan(0);
    expect(Math.abs(expandedMetrics.headChevRight - expandedMetrics.firstCallChevRight)).toBeLessThanOrEqual(2);
    expect(expandedMetrics.outlineStyle === "none" || expandedMetrics.outlineWidth === 0).toBe(true);
    expect(expandedMetrics.runTop).toBeGreaterThanOrEqual(expandedMetrics.scrollerTop - 1);
    expect(expandedMetrics.runBottom).toBeLessThanOrEqual(expandedMetrics.scrollerBottom + 2);
    expect(expandedMetrics.latestShown).toBe(false);

    // Scroll slightly up so collapsing does not hit the end-clamp, then record every scrollTop sample during collapse.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!.parentElement!;
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 80);
      const samples: number[] = [scroller.scrollTop];
      (window as unknown as { __collapseSamples: number[]; __collapseRecording: boolean }).__collapseSamples = samples;
      (window as unknown as { __collapseRecording: boolean }).__collapseRecording = true;
      const tick = () => {
        samples.push(scroller.scrollTop);
        if ((window as unknown as { __collapseRecording: boolean }).__collapseRecording) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    await line.click();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="tool-run"] [data-slot="fold"]');
      return el !== null && el.hidden && el.childElementCount === 0;
    });
    await settle(page);

    const collapseSamples = await page.evaluate(() => {
      (window as unknown as { __collapseRecording: boolean }).__collapseRecording = false;
      return (window as unknown as { __collapseSamples: number[] }).__collapseSamples;
    });
    const beforeCollapse = collapseSamples[0]!;
    const maxDuringCollapse = Math.max(...collapseSamples);
    // Collapsing must never jump scrollTop downward before shrinking upward.
    expect(maxDuringCollapse).toBeLessThanOrEqual(beforeCollapse + 1);

    // Subsequent growth after collapsing at the bottom must continue auto-following.
    await page.evaluate(() => {
      const col = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!;
      const scroller = col.parentElement!;
      scroller.scrollTop = scroller.scrollHeight;
    });
    await settle(page);
    await line.click();
    await waitForSelector(page, '[data-slot="tool-run-calls"]');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-slot="fold"]')).every((el) => el.getAnimations().length === 0));
    await line.click();
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>('[data-slot="tool-run"] [data-slot="fold"]');
      return el !== null && el.hidden && el.childElementCount === 0;
    });
    await settle(page);
    await page.evaluate(() => {
      const col = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!;
      const growth = document.createElement("div");
      growth.style.height = "360px";
      growth.style.flexShrink = "0";
      col.appendChild(growth);
    });
    await settle(page);
    const afterGrowth = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!.parentElement!;
      return {
        distanceFromEnd: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
        latestShown: document.querySelector('[aria-label="Scroll to latest message"]') !== null
      };
    });
    expect(afterGrowth.distanceFromEnd).toBeLessThanOrEqual(2);
    expect(afterGrowth.latestShown).toBe(false);

    // Expanding on desktop, shrinking to phone, scrolling up, and returning to desktop must not jump back down.
    await line.click();
    await waitForSelector(page, '[data-slot="tool-run-calls"]');
    await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-slot="fold"]')).every((el) => el.getAnimations().length === 0));
    await page.setViewportSize({ width: 390, height: 420 });
    await settle(page);
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!.parentElement!;
      scroller.scrollTop = 100;
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -200, bubbles: true }));
      scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await settle(page);
    await page.setViewportSize({ width: 1280, height: 420 });
    await settle(page);
    const scrollAfterResize = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('[data-slot="transcript-column"]')!.parentElement!;
      return scroller.scrollTop;
    });
    expect(scrollAfterResize).toBeLessThan(200);
  } finally {
    await context.close();
  }
}, 60000);
