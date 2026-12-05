import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { seedProject } from "../tests/helpers/fixtures.js";
import { waitUntil } from "../tests/helpers/wait.js";
import { seedFailedThread } from "./helpers/status-seeds";
import { seedThreadNotice } from "./helpers/personal-notice.js";
import { API_PATHS, API_ROUTES } from "../src/shared/api-contracts";
import type { ManagerThreadDto } from "../src/shared/api/agents";
import { assertStubProvider, respond, seedStubProvider } from "./helpers/responses-stub.js";
import { waitFor } from "./helpers/wait.js";

/**
 * Each thread speaks for itself, through real turns: the model a stub that
 * speaks the Responses stream, and Decisions that same model with the stop
 * check on. A finished worker under a working manager leaves the thread
 * working; a manager that stops on a reply leaving the user a choice turns
 * its thread blue and puts it on Home until the reply is read; a round the
 * user drove in a thread the personal agent sent a request is not told to the
 * personal agent round by round, and wakes nothing; with the manager stop
 * check off the same stop is asked nothing and stays as it is.
 */

let server: RunningServer;
const browser = browserForFile();
let stub: ReturnType<typeof Bun.serve>;
const seeded = { cacheWork: "", releaseDates: "", searchTimeout: "", rolloutNotes: "" };
const calls = { managerStopChecks: 0, agentWakes: 0 };
/** Lets the held manager turn answer: made before the turn starts, so a
 *  release that comes before its request is not lost. */
let releaseSlow: () => void = () => {};
const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });

beforeAll(async () => {
  let n = 0;
  stub = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/responses")) return new Response("not here", { status: 404 });
      const text = JSON.stringify(await request.json());
      n += 1;
      // The manager stop check first: its context quotes the thread's own messages.
      if (text.includes("A work thread has stopped")) {
        calls.managerStopChecks += 1;
        return respond(`s${n}`, "{\"status\": \"decision\"}");
      }
      // The personal agent woken by a notice.
      if (text.includes("[Thread notice]")) {
        calls.agentWakes += 1;
        return respond(`g${n}`, "Noted.");
      }
      if (text.includes("status-slow")) {
        await slowGate;
        return respond(`m${n}`, "The cache work is wrapped up.");
      }
      if (text.includes("status-decide")) return respond(`m${n}`, "Two options: ship Friday, or wait for the fix?");
      if (text.includes("status-direct")) return respond(`m${n}`, "Tightened to one page. Ship it Friday, or hold for review?");
      if (text.includes("status-off")) return respond(`m${n}`, "Raised the search timeout to 30 s.");
      return new Response(JSON.stringify({ error: { message: `unexpected request: ${text.slice(0, 200)}` } }), { status: 500, headers: { "content-type": "application/json" } });
    }
  });
  server = await startServer({
    configured: true,
    seed(dataDir) {
      seedStubProvider(dataDir, stub.port, (config) => {
        config.agent = {
          ...config.agent,
          decisionsEnabled: true,
          decisionsModel: { model: "openai/gpt-5.5", reasoningEffort: "provider-default" },
          managerStopCheckEnabled: true,
          // Named, so its page is its chat rather than the first-run intro.
          personalAgentName: "Atlas"
        };
      });
      const store = new MandateStore(dataDir);
      try {
        const agents = new AgentStore(store.db);
        const workers = new WorkersStore(store.db);
        const projectId = seedProject(new ProjectsStore(store.db), { name: "project-1", tmuxSessionName: "md-status" });
        seeded.cacheWork = agents.createManagerThread("Cache work").id;
        seeded.releaseDates = agents.createManagerThread("Release dates").id;
        seeded.searchTimeout = agents.createManagerThread("Search timeout").id;
        // The personal agent sent it a request earlier, and heard its answer.
        seeded.rolloutNotes = agents.createManagerThread("Rollout notes").id;
        seedThreadNotice(store.db, agents, { threadId: seeded.rolloutNotes, title: "Rollout notes", stop: "stopped", reply: "Notes drafted." });
        // Red from the start: once its state is drawn, the status has come.
        seedFailedThread(agents, "Broken build", "provider returned 500");
        const worker = (name: string, ownerThreadId: string) => workers.insert({
          projectId, name, mode: "shared-cwd", branch: null, worktreePath: null, tmuxWindowName: name, ownership: "app", ownerThreadId
        });
        // A worker whose plan is done, under "Cache work".
        const finished = worker("evicthook", seeded.cacheWork);
        new PlanStore(store.db).update(finished, { conclusion: "EvictHook wired", steps: [{ title: "Wire EvictHook", status: "done", note: "commit 5e1f0a2" }] });
      } finally {
        store.db.close();
      }
    }
  });
  await assertStubProvider(server.baseUrl, stub.port);
}, 60_000);

afterAll(() => {
  releaseSlow();
  server?.cleanup();
  stub?.stop(true);
});

async function send(threadId: string, content: string): Promise<void> {
  const response = await fetch(`${server.baseUrl}/api/agents/threads/${threadId}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content })
  });
  expect(response.status).toBe(202);
}

const mark = (page: Page, title: string) => page.locator(`[role="group"][aria-label="Threads"] [data-thread-title="${title}"] [role="img"]`);

async function open(url: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(20_000);
  attachPageDiagnostics(page);
  await page.goto(`${server.baseUrl}${url}`);
  return page;
}

test("a finished worker under a working manager: the thread reads working, never its worker's state", async () => {
  await send(seeded.cacheWork, "status-slow: wrap up the cache work");
  const page = await open("/agent");
  try {
    await waitFor(page.locator('[data-thread-title="Cache work"] [role="img"][aria-label="state: working"]'));
    // While the turn is held, it stays working.
    for (let i = 0; i < 5; i++) {
      expect(await mark(page, "Cache work").getAttribute("aria-label")).toBe("state: working");
      await page.waitForTimeout(200);
    }
    await look(page, "working");
  } finally {
    await page.close();
    // Let it answer and stop; its manager stop check is asked once.
    const before = calls.managerStopChecks;
    releaseSlow();
    await waitUntil(() => calls.managerStopChecks > before, { timeout: 20_000, label: "the held thread's manager stop check" });
  }
}, 60_000);

test("a manager that stops on a reply leaving a choice turns its thread blue in the sidebar; reading the reply clears it", async () => {
  await send(seeded.releaseDates, "status-decide: pick the release date");
  const page = await open("/agent");
  try {
    const decisionDot = page.locator('[data-thread-title="Release dates"] [role="img"][aria-label="state: decision needed"]');
    await waitFor(decisionDot);
    await look(page, "decision-sidebar");

    // Opened, the reply is read: the thread rests and clears back to idle.
    await page.locator('[data-thread-title="Release dates"]').click();
    await page.waitForURL(`${server.baseUrl}/threads/${seeded.releaseDates}`);
    await waitFor(page.getByText("Two options: ship Friday, or wait for the fix?"));
    await waitFor(page.locator('[data-thread-title="Release dates"] [role="img"][aria-label="state: idle"]'));
  } finally {
    await page.close();
  }
}, 60_000);

/** The turn running in a thread now, if any. A notice that woke the personal agent
 *  waits in its mailbox until that wake brings it in: seen in its chat, the
 *  notice either came in quietly or its wake is running now, or has ended
 *  having called the model. So no wake now and no new call means none was
 *  asked for, with no wait for one that never comes. */
const activeWakeOf = async (threadId: string) =>
  ((await (await fetch(`${server.baseUrl}${API_PATHS.agentThread(threadId)}`)).json()) as { activeWake: unknown }).activeWake ?? null;

// A decision is the user's to make: the personal agent is woken to tell them.
// The user's own round: they have its reply in front of them, so even a
// decision it leaves is not told round by round: their direct chat is told
// once it has been quiet for a while (unit-tested: direct-chats).
test("the user's own round in a thread the personal agent sent a request: a decision it left adds nothing to the personal agent's chat and wakes nothing", async () => {
  const before = calls.agentWakes;
  const agent = (await (await fetch(`${server.baseUrl}/api/agents/personal`)).json() as { agent: { threadId: string } }).agent;
  const notices = async () =>
    ((await (await fetch(`${server.baseUrl}${API_PATHS.agentThread(agent.threadId)}`)).json()) as { messages: Array<{ source: string }> }).messages
      .filter((m) => m.source === "thread-notice").length;
  const told = await notices();
  await send(seeded.rolloutNotes, "status-direct: tighten the rollout notes");
  const page = await open("/agent");
  try {
    // Judged: the thread shows the decision its reply left.
    await waitFor(page.locator('[data-thread-title="Rollout notes"] [role="img"][aria-label="state: decision needed"]'), { timeout: 20_000 });
    expect(await notices()).toBe(told);
    expect(await page.locator('[data-slot="provenance-label"]').filter({ hasText: "Rollout notes · decision needed" }).count()).toBe(0);
    expect(await activeWakeOf(agent.threadId)).toBeNull();
    expect(calls.agentWakes).toBe(before);
  } finally {
    await page.close();
  }
}, 60_000);

test("with the manager stop check off, the same stop asks it nothing and the thread does not turn blue", async () => {
  const saved = await fetch(`${server.baseUrl}/api/settings/config`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: { managerStopCheckEnabled: false } })
  });
  expect(saved.status).toBe(200);
  const before = calls.managerStopChecks;
  await send(seeded.searchTimeout, "status-off: raise the search timeout");
  const page = await open("/agent");
  try {
    await waitFor(page.locator('[data-thread-title="Broken build"] [role="img"][aria-label="state: failed or stopped"]'));
    // Its reply is in, and it has stopped: idle, not blue.
    await waitUntil(async () => {
      const { threads } = await (await fetch(`${server.baseUrl}${API_ROUTES.agentManagerThreads}`)).json() as { threads: ManagerThreadDto[] };
      const thread = threads.find((t) => t.id === seeded.searchTimeout);
      return Boolean(thread && !thread.running && thread.lastVisibleSeq > 0);
    }, { timeout: 20_000, label: "the search-timeout reply" });
    await waitFor(page.locator('[data-thread-title="Search timeout"] [role="img"][aria-label="state: idle"]'));
    await page.waitForTimeout(1500);
    expect(await mark(page, "Search timeout").getAttribute("aria-label")).toBe("state: idle");
    expect(calls.managerStopChecks).toBe(before);
  } finally {
    await page.close();
  }
}, 60_000);
