import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { pageOverflow } from "./helpers/page-overflow.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { PlanStore } from "../src/server/modules/plans/plan-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { seedProject } from "../tests/helpers/fixtures.js";
import { trackRequests } from "./helpers/settle.js";
import { assertStubProvider, respond, seedStubProvider, shown, toolOutputs } from "./helpers/responses-stub.js";
import { waitFor } from "./helpers/wait.js";

/**
 * A question put to the user, through real turns: the model a stub that
 * speaks the Responses stream and calls `questions`. The question stands
 * above its thread's composer and marks the thread as needing the user; a
 * suggested answer, or a typed one, answers it; a question taken back says
 * so. A worker's question nobody took up comes to its thread once the thread
 * rests, and a canvas it links to opens over the conversation. The stub tells the cases apart by a word in the user's message, and
 * a turn's steps apart by the tool results already in the request.
 */

let server: RunningServer;
const browser = browserForFile();
let stub: ReturnType<typeof Bun.serve>;
const seeded = { ask: "", typed: "", two: "", skip: "", withdraw: "", worker: "", phone: "", keyboard: "", workerWorker: "" };
/** Every request the model got, by case. */
const requests = new Map<string, Array<Record<string, any>>>();
/** Lets go of the model step that waits, when the test is done with it. */
let releaseHeldStep: () => void = () => {};

const PUSH = "Push fix/evict-order and open a pull request?";
const PUSH_OPTIONS = [
  { label: "Push and open the PR", description: "The tests pass and the branch is rebased on main." },
  { label: "Push, no PR yet", description: "You open the pull request yourself." },
  { label: "Hold it", description: "Nothing leaves this machine until you say so." }
];
const BUCKET = "Which bucket should the probe upload to?";
const REDIRECTS = "Keep the old URLs working with redirects?";
const SELECTOR = "Which version selector should the new pages use?";
const BUILD_LOOP = "May I run the full build in a loop to catch the flaky test?";
/** The same question as the worker wrote it: Markdown, a canvas linked in it. */
const FLAKY_CANVAS = "/canvas/cnv_qwertyAsdf1";
const BUILD_LOOP_ASKED = `May I run the full build in a loop to catch [the flaky test](${FLAKY_CANVAS})?`;
const SUMMARY = "Send the weekly summary to the team now?";
const RELEASE_DAY = "Which day should the release go out?";
/** As long as a question may be, with a word no line can break inside. */
const LONG = `${"Should the importer keep every legacy field, or only the ones the new schema names? ".repeat(22)}${"x".repeat(160)}`.slice(0, 2000);
const LONG_OPTIONS = [
  { label: "Keep every legacy field and map the unknown ones into a catch-all column", description: "Nothing is lost, and the importer stays slower until the old exporters are retired, which may be a long while yet for the two largest sites." },
  { label: "Only the fields the new schema names" },
  { label: "Keep them for one release, then drop them", description: "A note in the changelog says when." },
  { label: "Ask each site" }
];

beforeAll(async () => {
  stub = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/responses")) return new Response("not here", { status: 404 });
      const body = await request.json() as Record<string, any>;
      const text = shown(body);
      const outputs = toolOutputs(body);
      const seen = (name: string) => {
        const list = requests.get(name) ?? [];
        list.push(body);
        requests.set(name, list);
        return `${name}${list.length}`;
      };
      const ask = (question: string, options?: Array<{ label: string; description?: string }>) =>
        ({ call: { name: "questions", args: options ? { action: "ask", question, options } : { action: "ask", question } } });
      // A pick reaches the model under a line that names its question. (The
      // answers' own words are in the request from the call that offered them.)
      const answered = (question: string) => text.includes(`[Answer to your question "${question}"]`);

      // The agent above the threads asks the user itself. Told apart first:
      // what it is shown of the threads can hold the other cases' words.
      if (text.includes("agent-case")) {
        const id = seen("agent");
        if (answered(SUMMARY)) return respond(id, { text: "Sent to the team." });
        if (outputs.length === 0) return respond(id, ask(SUMMARY, [{ label: "Send it" }, { label: "Wait until Monday" }]));
        return respond(id, { text: "The summary is written." });
      }
      if (text.includes("ask-case")) {
        const id = seen("ask");
        if (answered(PUSH)) return respond(id, { text: "Pushed. The pull request is yours to open." });
        if (outputs.length === 0) return respond(id, ask(PUSH, PUSH_OPTIONS));
        return respond(id, { text: "The fix is in and the cache tests pass. One thing is yours to decide." });
      }
      if (text.includes("typed-case")) {
        const id = seen("typed");
        if (answered(BUCKET)) return respond(id, { text: "Uploading to probe/ in staging." });
        if (text.includes("Use the staging bucket")) return respond(id, { text: "Noted; I still need the bucket named as the answer." });
        if (outputs.length === 0) return respond(id, ask(BUCKET));
        return respond(id, { text: "The probe is ready to run." });
      }
      if (text.includes("two-case")) {
        const id = seen("two");
        if (answered(SELECTOR)) return respond(id, { text: "Both settled." });
        if (answered(REDIRECTS)) return respond(id, { text: "Redirects it is." });
        if (outputs.length === 0) return respond(id, ask(REDIRECTS, [{ label: "Yes, redirect them" }, { label: "No, let them break" }]));
        if (outputs.length === 1) return respond(id, ask(SELECTOR, [{ label: "The layout's own" }, { label: "Tag it too" }]));
        return respond(id, { text: "Half of the pages are moved. Two things before I go on." });
      }
      if (text.includes("skip-case")) {
        const id = seen("skip");
        if (answered(SELECTOR)) return respond(id, { text: "The layout's own selector it is." });
        if (outputs.length === 0) return respond(id, ask(REDIRECTS, [{ label: "Yes, redirect them" }, { label: "No, let them break" }]));
        if (outputs.length === 1) return respond(id, ask(SELECTOR, [{ label: "The layout's own" }, { label: "Tag it too" }]));
        return respond(id, { text: "The guides are moved. Two things before I go on." });
      }
      if (text.includes("withdraw-case")) {
        const id = seen("withdraw");
        if (outputs.length === 0) return respond(id, ask(SELECTOR, [{ label: "The layout's own" }, { label: "Ours" }]));
        if (outputs.length === 1) {
          const questionId = (JSON.parse(outputs[0]!) as { questionId: string }).questionId;
          return respond(id, { call: { name: "questions", args: { action: "withdraw", questionId } } });
        }
        return respond(id, { text: "No need to choose: the new layout ships its own version selector, so I used that." });
      }
      if (text.includes("phone-case")) {
        const id = seen("phone");
        if (text.includes("[Answer to your question")) return respond(id, { text: "Asking each site." });
        if (outputs.length === 0) return respond(id, ask(LONG, LONG_OPTIONS));
        return respond(id, { text: "The importer runs on the sample set." });
      }
      if (text.includes("keyboard-case")) {
        const id = seen("keyboard");
        if (text.includes("[Answer to your question")) return respond(id, { text: "The release goes out then." });
        if (outputs.length === 0) return respond(id, ask(RELEASE_DAY, [{ label: "Friday" }, { label: "Monday" }]));
        return respond(id, { text: "Waiting on the release day." });
      }
      // A manager that works on until it is let go: its thread is not at rest.
      if (text.includes("hold-case")) {
        const id = seen("hold");
        await new Promise<void>((resolve) => {
          releaseHeldStep = resolve;
          request.signal.addEventListener("abort", () => resolve());
        });
        return respond(id, { text: "Looked at the build logs." });
      }
      return new Response(JSON.stringify({ error: { message: `unexpected request: ${text.slice(0, 200)}` } }), { status: 500, headers: { "content-type": "application/json" } });
    }
  });
  server = await startServer({
    configured: true,
    seed(dataDir) {
      seedStubProvider(dataDir, stub.port, (config) => {
        // Named: until it is, its page is the guide that names it, not its conversation.
        config.agent = { ...config.agent, personalAgentName: "Juno" };
      });
      const store = new MandateStore(dataDir);
      try {
        const agents = new AgentStore(store.db);
        const workers = new WorkersStore(store.db);
        seeded.ask = agents.createManagerThread("Eviction order").id;
        seeded.typed = agents.createManagerThread("Upload probe").id;
        seeded.two = agents.createManagerThread("API reference").id;
        seeded.skip = agents.createManagerThread("Guides move").id;
        seeded.withdraw = agents.createManagerThread("Version selector").id;
        seeded.worker = agents.createManagerThread("Flaky build").id;
        seeded.phone = agents.createManagerThread("Importer fields").id;
        seeded.keyboard = agents.createManagerThread("Release day").id;
        const projectId = seedProject(new ProjectsStore(store.db), { name: "project-1", tmuxSessionName: "md-questions" });
        seeded.workerWorker = workers.insert({
          projectId, name: "build-probe", mode: "shared-cwd", branch: null, worktreePath: null,
          tmuxWindowName: "build-probe", ownership: "app", ownerThreadId: seeded.worker
        });
        agents.getOrCreateThread("worker", seeded.workerWorker);
        // The worker asked and stopped; its manager never took the question up.
        new PlanStore(store.db).update(seeded.workerWorker, { goal: "Find the flaky test", openQuestions: [BUILD_LOOP_ASKED] });
      } finally {
        store.db.close();
      }
    }
  });
  await assertStubProvider(server.baseUrl, stub.port);
}, 60_000);

afterAll(() => {
  releaseHeldStep();
  server?.cleanup();
  stub?.stop(true);
});

/** A message of the user's to a thread, as the page posts it. */
async function post(threadId: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${server.baseUrl}/api/agents/threads/${threadId}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
}
async function say(threadId: string, content: string): Promise<void> {
  expect((await post(threadId, { content })).status).toBe(202);
}

async function newPage(phone = false): Promise<Page> {
  const page = await browser.newPage(phone
    ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(20_000);
  attachPageDiagnostics(page);
  return page;
}

const threadUrl = (threadId: string) => `${server.baseUrl}/threads/${threadId}`;

async function loadThread(page: Page, threadId: string): Promise<void> {
  const requests = await trackRequests(page);
  await page.goto(threadUrl(threadId));
  await waitFor(slot(page, "composer"));
  await requests.idle();
}

/** Lets independent page checks finish before the test resumes and names each failing check. */
async function checkTogether(checks: Record<string, () => Promise<void>>): Promise<void> {
  const results = await Promise.allSettled(Object.entries(checks).map(async ([label, check]) => {
    try {
      await check();
    } catch (cause) {
      throw new Error(`${label}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  }));
  const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, failures.map((error) => error.message).join("\n"));
}

const dock = (page: Page) => page.locator('[data-slot="question-dock"]');
const slot = (page: Page, name: string) => page.locator(`[data-slot="${name}"]`);
const options = (page: Page) => page.locator('[data-slot="question-option"]');
const optionLabels = (page: Page) => page.locator('[data-slot="question-option-label"]').allTextContents();
const askLines = (page: Page) => page.locator('[data-slot="ask-line"]').evaluateAll((lines) =>
  lines.map((line) => [line.getAttribute("data-state"), line.querySelector('[data-slot="ask-line-label"]')!.textContent, line.querySelector('[data-slot="ask-line-question"]')!.textContent]));
/** Waits for the thread's mark in the sidebar to read `state`. */
const marked = (page: Page, title: string, state: string) =>
  waitFor(page.locator(`button[data-thread-title="${title}"] [role="img"][aria-label="state: ${state}"]`));
const composer = (page: Page) => page.locator('[data-slot="composer"] textarea');

test("a manager asks: the question stands above the composer, the thread needs you, and a suggested answer answers it", async () => {
  await say(seeded.ask, "ask-case: fix the eviction order bug and get it ready to ship");
  const page = await newPage();

  async function checkManagerQuestion() {
    await loadThread(page, seeded.ask);
    await waitFor(page.getByText("One thing is yours to decide."));
    await waitFor(dock(page));
    expect(await slot(page, "question-heading").textContent()).toBe("Needs your answer");
    expect(await slot(page, "question-text").textContent()).toBe(PUSH);
    expect(await optionLabels(page)).toEqual(PUSH_OPTIONS.map((o) => o.label));
    // The first suggested answer is the recommended one, and only it says so.
    expect(await options(page).evaluateAll((all) => all.map((o) => o.textContent!.includes("Recommended")))).toEqual([true, false, false]);
    expect(await slot(page, "question-option-description").allTextContents()).toEqual(PUSH_OPTIONS.map((o) => o.description));
    // Anything else is typed in the question's own field, not the composer.
    expect(await slot(page, "question-input").getAttribute("placeholder")).toBe("Type your own answer");
    expect(await slot(page, "question-pager").count()).toBe(0);
    // Above the composer, on its column.
    const [block, input] = [await dock(page).boundingBox(), await slot(page, "composer").boundingBox()];
    expect(block!.y + block!.height).toBeLessThanOrEqual(input!.y + 1);
    expect(Math.abs(block!.x - input!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(block!.width - input!.width)).toBeLessThanOrEqual(1);
    // Where it was asked: one line, open; the call is not among the turn's tool calls.
    expect(await askLines(page)).toEqual([["open", "Asked you", PUSH]]);
    expect(await page.locator('[data-slot="tool-run"]').count()).toBe(0);
    await marked(page, "Eviction order", "needs you");
    await look(page, "asked-desktop");
  }

  try {
    await checkManagerQuestion();

    // The second suggested answer: sent as the user's own message.
    await options(page).nth(1).click();
    await waitFor(page.getByText("Pushed. The pull request is yours to open."));
    expect(await slot(page, "user-bubble").last().textContent()).toContain("Push, no PR yet");
    // The answer quotes the question it answers, and the quote leads to where it was asked.
    const quote = slot(page, "user-bubble").last().locator('[data-slot="answer-quote"]');
    expect([await quote.textContent(), await quote.evaluate((el) => el.tagName)]).toEqual([PUSH, "BUTTON"]);
    // Its grey bar stays a straight line: no rounding on its left corners.
    expect(await quote.evaluate((el) => [getComputedStyle(el).borderTopLeftRadius, getComputedStyle(el).borderBottomLeftRadius])).toEqual(["0px", "0px"]);
    await quote.click();
    await waitFor(page.locator('[data-slot="ask-line"][data-question-flash]'));
    await waitFor(dock(page), { state: "detached" });
    expect(await askLines(page)).toEqual([["answered", "Asked you · answered", PUSH]]);
    await marked(page, "Eviction order", "idle");
    // The model was told which question the message answers.
    const last = shown(requests.get("ask")!.at(-1)!);
    expect(last).toContain(`[Answer to your question "${PUSH}"]\nPush, no PR yet`);
    // The quote opened its line: the whole question and its suggested answers,
    // the one picked marked as the user's.
    const line = page.locator('[data-slot="ask-line"]');
    const toggle = line.locator("button[aria-expanded]");
    expect(await toggle.getAttribute("aria-expanded")).toBe("true");
    await waitFor(line.locator('[data-slot="ask-line-full"]'));
    expect(await line.locator('[data-slot="ask-line-full"]').textContent()).toBe(PUSH);
    expect(await line.locator('[data-slot="ask-line-option"]').count()).toBe(PUSH_OPTIONS.length);
    expect(await line.locator('[data-slot="ask-line-option"][data-picked="true"]').textContent()).toContain("Push, no PR yet · Your answer");
    await look(page, "answered-desktop");
    // Its line closes it again.
    await toggle.click();
    await waitFor(line.locator('[data-slot="ask-line-body"]'), { state: "detached" });
    expect(await toggle.getAttribute("aria-expanded")).toBe("false");
  } finally {
    await page.close();
  }
}, 120_000);

test("words in the composer leave a question open; an answer typed in the question answers it, and the model is told which", async () => {
  await say(seeded.typed, "typed-case: run the upload probe");
  const page = await newPage();
  try {
    await page.goto(threadUrl(seeded.typed));
    await waitFor(page.getByText("The probe is ready to run."));
    await waitFor(dock(page));
    expect(await slot(page, "question-text").textContent()).toBe(BUCKET);
    expect(await options(page).count()).toBe(0);
    expect(await slot(page, "question-input").getAttribute("placeholder")).toBe("Type your answer");
    await marked(page, "Upload probe", "needs you");
    // In the composer: a message of its own, which names no question.
    await composer(page).fill("Use the staging bucket.");
    await composer(page).press("Enter");
    await waitFor(page.getByText("Noted; I still need the bucket named as the answer."));
    expect(shown(requests.get("typed")!.at(-1)!)).not.toContain("[Answer to your question");
    // Still open: folded to its line while that turn ran, open again once it
    // ended.
    await waitFor(dock(page));
    await marked(page, "Upload probe", "needs you");
    // In the question: its answer, which can take more than a line. The field
    // grows with it, Send kept beside its last line, up to six lines, then
    // scrolls.
    const field = slot(page, "question-input");
    const box = () => page.evaluate(() => {
      const input = document.querySelector<HTMLTextAreaElement>('[data-slot="question-input"]')!;
      const r = input.getBoundingClientRect();
      const send = document.querySelector('[data-slot="question-send"]')!.getBoundingClientRect();
      return { height: Math.round(r.height), sendAtBottom: Math.abs(send.bottom - r.bottom) <= 1, scrolls: input.scrollHeight > input.clientHeight };
    });
    const one = await box();
    await field.fill("Staging,\nunder probe/.");
    const two = await box();
    await field.fill(Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n"));
    const many = await box();
    expect({ grows: two.height > one.height + 10, sendAtBottom: two.sendAtBottom, capped: many.height < one.height * 7, scrolls: many.scrolls })
      .toEqual({ grows: true, sendAtBottom: true, capped: true, scrolls: true });
    await field.fill("Staging,\nunder probe/.");
    await field.press("Enter");
    await waitFor(page.getByText("Uploading to probe/ in staging."));
    await waitFor(dock(page), { state: "detached" });
    expect(await askLines(page)).toEqual([["answered", "Asked you · answered", BUCKET]]);
    await marked(page, "Upload probe", "idle");
    expect(shown(requests.get("typed")!.at(-1)!)).toContain(`[Answer to your question "${BUCKET}"]\nStaging,\nunder probe/.`);
  } finally {
    await page.close();
  }
}, 120_000);

test("two questions are answered one at a time; a pick answers its own, and a second pick for it is refused", async () => {
  await say(seeded.two, "two-case: move the API reference to the new layout");
  const page = await newPage();
  try {
    await page.goto(threadUrl(seeded.two));
    await waitFor(page.getByText("Two things before I go on."));
    await waitFor(slot(page, "question-pager"));
    expect(await slot(page, "question-position").textContent()).toBe("1 of 2");
    expect(await slot(page, "question-text").textContent()).toBe(REDIRECTS);
    expect(await askLines(page)).toEqual([["open", "Asked you", REDIRECTS], ["open", "Asked you", SELECTOR]]);
    await page.getByRole("button", { name: "Next question" }).click();
    expect(await slot(page, "question-position").textContent()).toBe("2 of 2");
    expect(await slot(page, "question-text").textContent()).toBe(SELECTOR);
    await page.getByRole("button", { name: "Previous question" }).click();
    // Folded, it is one line that still says how many wait.
    await page.getByRole("button", { name: "Hide the question" }).click();
    expect(await slot(page, "question-reminder").textContent()).toBe(`2 questions${REDIRECTS}`);
    await look(page, "two-folded");
    await slot(page, "question-reminder").click();
    await look(page, "two-open");

    await options(page).first().click();
    await waitFor(page.getByText("Redirects it is."));
    // The first is answered; the second stands alone, and the thread still needs the user.
    await page.waitForFunction((want) => document.querySelector('[data-slot="question-text"]')?.textContent === want, SELECTOR);
    expect(await slot(page, "question-pager").count()).toBe(0);
    expect(await askLines(page)).toEqual([["answered", "Asked you · answered", REDIRECTS], ["open", "Asked you", SELECTOR]]);
    await marked(page, "API reference", "needs you");

    // Another pick for the question already answered (a page that had not caught up) is refused, and closes nothing.
    const stale = (await askedIds(seeded.two))[0]!;
    const refused = await post(seeded.two, { content: "No, let them break", answers: [stale] });
    expect(refused.status).toBe(409);
    expect((await refused.json() as { error: string }).error).toBe("That question is no longer open.");
    expect(await slot(page, "question-text").textContent()).toBe(SELECTOR);

    await options(page).nth(1).click();
    await waitFor(page.getByText("Both settled."));
    await waitFor(dock(page), { state: "detached" });
    await marked(page, "API reference", "idle");
  } finally {
    await page.close();
  }
}, 120_000);

test("Skip closes a question without an answer and wakes nobody; the manager reads that it was skipped when it next looks", async () => {
  await say(seeded.skip, "skip-case: move the guides to the new layout");
  const page = await newPage();
  try {
    await loadThread(page, seeded.skip);
    await waitFor(page.getByText("Two things before I go on."));
    expect(await slot(page, "question-text").textContent()).toBe(REDIRECTS);
    const asked = requests.get("skip")!.length;
    await slot(page, "question-skip").click();
    await page.waitForFunction((want) => document.querySelector('[data-slot="question-text"]')?.textContent === want, SELECTOR);
    expect(await askLines(page)).toEqual([["skipped", "Asked you · skipped", REDIRECTS], ["open", "Asked you", SELECTOR]]);
    // Read again from the server: still skipped, and the manager was never woken for it.
    await page.reload();
    await waitFor(page.locator('[data-slot="ask-line"][data-state="skipped"]'));
    expect(await slot(page, "question-text").textContent()).toBe(SELECTOR);
    expect(await askLines(page)).toEqual([["skipped", "Asked you · skipped", REDIRECTS], ["open", "Asked you", SELECTOR]]);
    expect(requests.get("skip")!.length).toBe(asked);
    // Its next turn, for the other answer, reads that the first was skipped.
    await options(page).first().click();
    await waitFor(page.getByText("The layout's own selector it is."));
    expect(shown(requests.get("skip")!.at(-1)!)).toContain(`The user skipped your question "${REDIRECTS}".`);
    await waitFor(dock(page), { state: "detached" });
  } finally {
    await page.close();
  }
}, 120_000);

/** The ids of the questions a thread's manager asked, oldest first, from its transcript. */
async function askedIds(threadId: string): Promise<string[]> {
  const data = await (await fetch(`${server.baseUrl}/api/agents/threads/${threadId}`)).json() as { messages: Array<{ content: Record<string, any> }> };
  return data.messages
    .filter((m) => m.content.type === "tool_result" && m.content.toolName === "questions" && (m.content.result as { asked?: unknown } | null)?.asked === true)
    .map((m) => (m.content.result as { questionId: string }).questionId);
}

test("a question its asker took back says so where it was asked, and nothing waits", async () => {
  await say(seeded.withdraw, "withdraw-case: move the pages to the new layout");
  const page = await newPage();
  try {
    await loadThread(page, seeded.withdraw);
    await waitFor(page.getByText("No need to choose"));
    expect(await askLines(page)).toEqual([["withdrawn", "Asked you · withdrawn", SELECTOR]]);
    expect(await dock(page).count()).toBe(0);
    // Asked and taken back in one stretch of work: the line says both, and no call is drawn for it.
    expect(await page.locator('[data-slot="tool-run"]').count()).toBe(0);
    await marked(page, "Version selector", "idle");
    await look(page, "withdrawn-desktop");
  } finally {
    await page.close();
  }
}, 120_000);

// A question stands where it was asked: a worker's stays in its own view and
// on Home's list, never over its manager's composer.
test("a worker's question nobody took up stays where it was asked: its own view and Home, not over its manager's composer", async () => {
  const page = await newPage();
  try {
    await loadThread(page, seeded.worker);
    await marked(page, "Flaky build", "needs you");
    expect(await dock(page).count()).toBe(0);
    // The manager works: the question is its to take up, not the user's.
    await say(seeded.worker, "hold-case: look at the build logs first");
    await marked(page, "Flaky build", "working");
    // It stops without taking the question up: the question is the user's
    // again; its manager's composer still has nothing over it.
    releaseHeldStep();
    await waitFor(page.getByText("Looked at the build logs."));
    await marked(page, "Flaky build", "needs you");
    expect(await dock(page).count()).toBe(0);
    // Open the worker from the thread already on screen. Its question and
    // canvas belong to the worker's panel.
    await page.locator('button[data-worker="build-probe"]').click();
    const asked = page.locator('[data-slot="worker-panel"] [data-slot="question-callout"]');
    await waitFor(asked);
    expect(await asked.textContent()).toContain(BUILD_LOOP);
    const threadPath = new URL(page.url()).pathname;
    await asked.getByRole("link", { name: "the flaky test" }).click();
    await waitFor(page.locator(`[data-slot="worker-panel"] [data-canvas-tab="${FLAKY_CANVAS.slice("/canvas/".length)}"][aria-selected="true"]`));
    expect(new URL(page.url()).pathname).toBe(threadPath);
    expect(await page.getByRole("dialog", { name: "Canvas", exact: true }).count()).toBe(0);
    expect(await dock(page).count()).toBe(0);
  } finally {
    await page.close();
  }
}, 120_000);

// The keyboard of a phone (a tall input method, the browser's bar) can leave
// 240 px, where the composer would draw over the answer field. While a field
// above the composer has the focus, the composer steps aside; it comes back
// with the focus.
test("on a phone with the keyboard up, the composer steps aside for the answer field and comes back with the focus", async () => {
  await say(seeded.keyboard, "keyboard-case: pick the release day");
  const page = await newPage(true);
  try {
    await page.goto(threadUrl(seeded.keyboard));
    await waitFor(page.getByText("Waiting on the release day."));
    await waitFor(dock(page));
    // A textarea tap can focus it without a click. Advance the page's 600 ms
    // pointer-up fallback (useAnsweringAbove) while keeping the real taps,
    // focus changes, viewport resizes and layout checks.
    await page.clock.install();
    const noClickMs = 600;
    const field = slot(page, "question-input");
    await field.tap();
    await field.fill("Friday after the freeze");
    await page.setViewportSize({ width: 390, height: 240 });
    await page.clock.runFor(noClickMs);
    const room = () => page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('[data-slot="question-input"]');
      const area = document.querySelector('[data-slot="composer-area"]')!.getBoundingClientRect();
      if (!input) return { areaHeight: Math.round(area.height) };
      const r = input.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { inView: r.top >= 0 && r.bottom <= window.innerHeight, uncovered: hit === input, areaHeight: Math.round(area.height) };
    });
    await page.waitForFunction(() => document.querySelector('[data-slot="composer-area"]')!.getBoundingClientRect().height === 0);
    expect(await room()).toEqual({ inView: true, uncovered: true, areaHeight: 0 });
    await look(page, "keyboard-phone-answering");
    // A tap outside the field, on nothing that takes the focus: the keyboard
    // goes down, and the composer comes back rather than stay folded.
    await page.locator("header").getByText("Release day").tap();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector('[data-slot="composer-area"]')!.getBoundingClientRect().height > 40);
    // Back in the field with the keyboard up, folded again; Send tapped: the
    // focus moves to the button as the finger lands, and the composer stays
    // folded until the tap is done, so the tap is Send's (back mid-tap, it
    // would make the tap miss).
    await field.tap();
    await page.setViewportSize({ width: 390, height: 240 });
    await page.clock.runFor(noClickMs);
    await page.waitForFunction(() => document.querySelector('[data-slot="composer-area"]')!.getBoundingClientRect().height === 0);
    await slot(page, "question-send").tap();
    await waitFor(dock(page), { state: "detached" });
    await page.waitForFunction(() => document.activeElement === document.querySelector('[data-slot="composer"] textarea'));
    await page.waitForFunction(() => document.querySelector('[data-slot="composer-area"]')!.getBoundingClientRect().height > 40);
    await waitFor(page.getByText("The release goes out then."));
    await look(page, "keyboard-phone-answered");
  } finally {
    await page.close();
  }
}, 60_000);

test("on a phone a question as long as one may be fits: nothing scrolls sideways, and the composer keeps its place", async () => {
  await say(seeded.phone, "phone-case: import the sample set");
  const page = await newPage(true);

  async function checkPhoneLayout() {
    await loadThread(page, seeded.phone);
    await waitFor(page.getByText("The importer runs on the sample set."));
    await waitFor(dock(page));
    expect(await slot(page, "question-text").textContent()).toBe(LONG);
    expect(await optionLabels(page)).toEqual(LONG_OPTIONS.map((o) => o.label));
    expect(await pageOverflow(page)).toEqual([]);
    const measured = await page.evaluate(() => {
      const rect = (name: string) => document.querySelector(`[data-slot="${name}"]`)!.getBoundingClientRect();
      const body = document.querySelector<HTMLElement>('[data-slot="question-body"]')!;
      const asked = document.querySelector<HTMLElement>('[data-slot="question-text"]')!;
      const block = rect("question-dock");
      const input = document.querySelector('[data-slot="composer"] textarea')!.getBoundingClientRect();
      const first = document.querySelector('[data-slot="question-option"]')!.getBoundingClientRect();
      return {
        left: block.left, right: block.right, top: block.top, height: block.height, inputBottom: input.bottom,
        scrolls: asked.scrollHeight > asked.clientHeight, sideways: Math.max(body.scrollWidth - body.clientWidth, asked.scrollWidth - asked.clientWidth),
        firstAnswerInView: first.top >= body.getBoundingClientRect().top && first.bottom <= body.getBoundingClientRect().bottom,
        optionHeights: [...document.querySelectorAll('[data-slot="question-option"]')].map((o) => o.getBoundingClientRect().height),
        // The head's controls (fold, Skip): each a 44px touch area at least,
        // grown about its own middle, and no two of them overlapping.
        headOverlaps: (() => {
          const head = document.querySelector('[data-slot="question-head"]')!;
          const areas = [...head.querySelectorAll("button")].map((button) => {
            const r = button.getBoundingClientRect();
            const w = Math.max(44, r.width), h = Math.max(44, r.height);
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            return { name: button.getAttribute("aria-label") ?? button.textContent, l: cx - w / 2, r: cx + w / 2, t: cy - h / 2, b: cy + h / 2 };
          });
          return areas.flatMap((a, i) => areas.slice(i + 1).filter((b) => a.l < b.r - 0.5 && b.l < a.r - 0.5 && a.t < b.b - 0.5 && b.t < a.b - 0.5).map((b) => `${a.name} / ${b.name}`));
        })(),
        headControls: [...document.querySelector('[data-slot="question-head"]')!.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent),
        viewport: [window.innerWidth, window.innerHeight]
      };
    });
    // Inside the screen, with its gutters; the long question scrolls in a few
    // lines of its own, so the answers are in view; the block leaves the
    // conversation and the composer their room.
    expect(measured.firstAnswerInView).toBe(true);
    expect(measured.height).toBeLessThanOrEqual(measured.viewport[1]! * 0.62);
    expect(measured.left).toBeGreaterThanOrEqual(0);
    expect(measured.right).toBeLessThanOrEqual(measured.viewport[0]!);
    expect(measured.top).toBeGreaterThanOrEqual(0);
    expect(measured.inputBottom).toBeLessThanOrEqual(measured.viewport[1]!);
    expect(measured.scrolls).toBe(true);
    expect(measured.sideways).toBeLessThanOrEqual(0);
    // Each suggested answer is a touch target.
    expect(Math.min(...measured.optionHeights)).toBeGreaterThanOrEqual(44);
    expect(measured.headControls).toEqual(["Show all", "Hide the question", "Skip"]);
    expect(measured.headOverlaps).toEqual([]);
    await look(page, "long-phone");

    // Show all: the block grows upward and the question stands whole, its
    // answers and the composer still on the screen; Show less puts it back.
    const grown = async () => page.evaluate(() => {
      const block = document.querySelector('[data-slot="question-dock"]')!.getBoundingClientRect();
      const asked = document.querySelector<HTMLElement>('[data-slot="question-text"]')!;
      const input = document.querySelector('[data-slot="composer"] textarea')!.getBoundingClientRect();
      return { height: block.height, top: block.top, textScrolls: asked.scrollHeight > asked.clientHeight + 1, inputBottom: input.bottom, vh: window.innerHeight };
    });
    await page.getByRole("button", { name: "Show all" }).tap();
    const all = await grown();
    expect(all.height).toBeGreaterThan(measured.height + 100);
    expect(all.textScrolls).toBe(false);
    expect(all.top).toBeGreaterThanOrEqual(0);
    expect(all.inputBottom).toBeLessThanOrEqual(all.vh);
    // The whole box, head and answer field with it, leaves the conversation a quarter of the screen.
    expect(all.height).toBeLessThanOrEqual(all.vh * 0.75 + 1);
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, "long-phone-all");
    await page.getByRole("button", { name: "Show less" }).tap();
    expect(Math.round((await grown()).height)).toBe(Math.round(measured.height));
    // A short screen and a draft of many lines: the block gives up its height,
    // not the composer. Send stays on the screen, and so does the block's head.
    await page.setViewportSize({ width: 390, height: 560 });
    await composer(page).fill(Array.from({ length: 8 }, (_, line) => `line ${line + 1}`).join("\n"));
    await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-slot="composer"] textarea')!.value.includes("line 8"));
    const squeezed = await page.evaluate(() => {
      const rect = (el: Element) => el.getBoundingClientRect();
      const send = rect(document.querySelector('button[aria-label="Send message"]')!);
      const head = rect(document.querySelector('[data-slot="question-heading"]')!);
      const block = rect(document.querySelector('[data-slot="question-dock"]')!);
      const input = rect(document.querySelector('[data-slot="composer"]')!);
      const banner = rect(document.querySelector("header")!);
      return { sendBottom: send.bottom, headTop: head.top, blockBottom: block.bottom, inputTop: input.top, bannerBottom: banner.bottom, height: window.innerHeight };
    });
    expect(squeezed.sendBottom).toBeLessThanOrEqual(squeezed.height);
    expect(squeezed.headTop).toBeGreaterThanOrEqual(squeezed.bannerBottom);
    expect(squeezed.blockBottom).toBeLessThanOrEqual(squeezed.inputTop + 1);
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, "long-phone-short-screen");
    await composer(page).fill("");
    await page.setViewportSize({ width: 390, height: 844 });
    // Folded, the conversation has its room back.
    await page.getByRole("button", { name: "Hide the question" }).tap();
    await waitFor(slot(page, "question-reminder"));
    expect(await pageOverflow(page)).toEqual([]);
    await look(page, "long-phone-folded");
    await slot(page, "question-reminder").tap();
  }

  async function checkDesktopLayout() {
    const wide = await newPage();
    try {
      await loadThread(wide, seeded.phone);
      await waitFor(dock(wide));
      await wide.getByRole("button", { name: "Show all" }).click();
      const desk = await wide.evaluate(() => {
        const block = document.querySelector('[data-slot="question-dock"]')!.getBoundingClientRect();
        const asked = document.querySelector<HTMLElement>('[data-slot="question-text"]')!;
        return { height: block.height, top: block.top, textScrolls: asked.scrollHeight > asked.clientHeight + 1 };
      });
      expect(desk.textScrolls).toBe(false);
      expect(desk.top).toBeGreaterThanOrEqual(0);
      expect(desk.height).toBeGreaterThan(400);
      expect(desk.height).toBeLessThanOrEqual(900 * 0.75 + 1);
      await look(wide, "long-desktop-all");
    } finally {
      await wide.close();
    }
  }

  try {
    await checkTogether({
      "Long question on the phone": checkPhoneLayout,
      "Expanded long question on the desktop": checkDesktopLayout
    });
    await options(page).nth(3).tap();
    await waitFor(page.getByText("Asking each site."));
    await waitFor(dock(page), { state: "detached" });
    expect(await slot(page, "user-bubble").last().textContent()).toContain("Ask each site");
    // Its bubble quotes the long question in two lines, the rest cut, and nothing scrolls sideways.
    const quoted = await slot(page, "user-bubble").last().locator('[data-slot="answer-quote-text"]').evaluate((el) => ({
      lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)),
      cut: el.scrollHeight > el.clientHeight + 1
    }));
    expect(quoted).toEqual({ lines: 2, cut: true });
    expect(await pageOverflow(page)).toEqual([]);
    // Its quote opens the question where it was asked, whole: a touch-sized
    // line, the picked answer marked, and nothing scrolls sideways.
    await slot(page, "user-bubble").last().locator('[data-slot="answer-quote"]').tap();
    const asked = page.locator('[data-slot="ask-line"]');
    await waitFor(asked.locator('[data-slot="ask-line-full"]'));
    expect(await asked.locator("button[aria-expanded]").evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
    expect(await asked.locator('[data-slot="ask-line-option"][data-picked="true"]').textContent()).toContain("Ask each site · Your answer");
    expect(await pageOverflow(page)).toEqual([]);
    // Once it has grown in, its head is still in view: following the end did
    // not push it off the top as it grew.
    await asked.locator('[data-slot="fold"]').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    expect(await asked.locator('[data-slot="ask-line-head"]').evaluate((el) => {
      const head = el.getBoundingClientRect();
      return head.top >= 0 && head.bottom <= window.innerHeight;
    })).toBe(true);
    await look(page, "answered-phone-open");
    // Taken there again, already open and taller than the screen: its head is
    // in view, not the middle of the question.
    const again = slot(page, "user-bubble").last().locator('[data-slot="answer-quote"]');
    await again.scrollIntoViewIfNeeded();
    await again.tap();
    await page.waitForFunction(() => {
      const head = document.querySelector('[data-slot="ask-line-head"]')!.getBoundingClientRect();
      return head.top >= 0 && head.bottom <= window.innerHeight;
    });
  } finally {
    await page.close();
  }
}, 120_000);

test("the agent's own question stands on its page, marks its row, and is on Home and in the phone's count until it is answered", async () => {
  const agent = (await (await fetch(`${server.baseUrl}/api/agents/personal`)).json() as { agent: { threadId: string } }).agent;
  await say(agent.threadId, "agent-case: write the weekly summary");
  const page = await newPage();
  try {
    const phone = await newPage(true);
    try {
      await checkTogether({
        "Personal agent conversation": async () => {
          await page.goto(`${server.baseUrl}/agent`);
          await waitFor(page.getByText("The summary is written."));
          await waitFor(dock(page));
          expect(await slot(page, "question-heading").textContent()).toBe("Needs your answer");
          expect(await slot(page, "question-text").textContent()).toBe(SUMMARY);
          expect(await optionLabels(page)).toEqual(["Send it", "Wait until Monday"]);
          // Its row in the sidebar takes the mark a thread takes when its manager asked.
          await waitFor(page.locator('[data-slot="personal-agent-question"]'));
        },
        "Personal agent question on phone menu button": async () => {
          // On a phone away from /agent, the closed menu button surfaces the personal agent's question dot inside its box.
          await phone.goto(`${server.baseUrl}/projects`);
          const menu = phone.getByRole("button", { name: "Open navigation" });
          const menuDot = menu.locator('[data-slot="personal-agent-question"][aria-label="Needs your answer"]');
          await waitFor(menuDot);
          const [menuBox, dotBox] = [(await menu.boundingBox())!, (await menuDot.boundingBox())!];
          expect(dotBox.width).toBeLessThanOrEqual(8.5);
          expect(dotBox.x >= menuBox.x && dotBox.x + dotBox.width <= menuBox.x + menuBox.width).toBe(true);
          expect(dotBox.y >= menuBox.y && dotBox.y + dotBox.height <= menuBox.y + menuBox.height).toBe(true);
          expect(await pageOverflow(phone)).toEqual([]);
          await look(phone, "agent-phone-menu-dot");
        }
      });

      // Answered on the agent's page: the row and the phone menu button dot go.
      await options(page).first().click();
      await waitFor(page.getByText("Sent to the team."));
      await waitFor(dock(page), { state: "detached" });
      await waitFor(page.locator('[data-slot="personal-agent-question"]'), { state: "detached" });
      await waitFor(phone.locator('[aria-label="Open navigation"] [data-slot="personal-agent-question"]'), { state: "detached" });
      expect(shown(requests.get("agent")!.at(-1)!)).toContain(`[Answer to your question "${SUMMARY}"]\nSend it`);
    } finally {
      await phone.close();
    }
  } finally {
    await page.close();
  }
}, 120_000);
