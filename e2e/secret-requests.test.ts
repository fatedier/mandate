import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Page } from "playwright";
import { browserForFile } from "./helpers/browser.js";
import { attachPageDiagnostics, look } from "./helpers/page-diagnostics.js";
import { startServer, type RunningServer } from "./helpers/server.js";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { trackRequests } from "./helpers/settle.js";
import { assertStubProvider, respond, seedStubProvider, shown, toolOutputs } from "./helpers/responses-stub.js";
import { waitFor } from "./helpers/wait.js";
import { waitUntil } from "../tests/helpers/wait.js";

/**
 * An agent's requests for a secret, through real turns: the model a stub that
 * speaks the Responses stream and calls `secrets`. Three requests wait over
 * the composer on a short phone screen, every card's buttons in reach; a
 * value saved there goes to its file, never through the conversation, and a
 * command reads it from there.
 */

let server: RunningServer;
const browser = browserForFile();
let stub: ReturnType<typeof Bun.serve>;
let threadId = "";
let withdrawThreadId = "";
/** Every request the model got, oldest first. */
const bodies: Array<Record<string, any>> = [];

const VALUE = "dpl-7f3a9c2e5b8d1046XYZ";
const ASKS = [
  { name: "deploy-token", for: "Preview deploy token", why: "The preview deploy needs it to push the build. I will read it from its file when I run the deploy, and nothing else uses it." },
  { name: "registry-token", for: "Container registry token", why: "The build pulls a private base image. Without it the image step fails before the tests run." },
  { name: "signing-key", for: "Release signing key", why: "The preview's artifacts are signed so the installer accepts them on the test devices." }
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
      if (text.includes("withdraw-case")) {
        bodies.push(body);
        const id = `withdraw${bodies.length}`;
        if (outputs.length === 0) {
          return respond(id, { call: { name: "secrets", args: { action: "ask", name: "temp-token", for: "Temporary token", why: "Thought we needed it." } } });
        }
        if (text.includes("actually skip it") && outputs.length === 1) {
          return respond(id, { call: { name: "secrets", args: { action: "withdraw", name: "temp-token" } } });
        }
        if (outputs.length >= 2) return respond(id, { text: "Withdrew the temporary token request." });
        return respond(id, { text: "Waiting on temp-token." });
      }
      if (!text.includes("secret-case")) {
        return new Response(JSON.stringify({ error: { message: `unexpected request: ${text.slice(0, 200)}` } }), { status: 500, headers: { "content-type": "application/json" } });
      }
      bodies.push(body);
      const id = `secret${bodies.length}`;
      if (outputs.length < ASKS.length) return respond(id, { call: { name: "secrets", args: { action: "ask", ...ASKS[outputs.length]! } } });
      if (text.includes("[Secret saved]") && outputs.length === ASKS.length) {
        const dir = (JSON.parse(outputs[0]!) as { dir: string }).dir;
        return respond(id, { call: { name: "bash", args: { command: `wc -c < '${dir}/signing-key'`, description: "Check the signing key" } } });
      }
      if (outputs.length > ASKS.length) return respond(id, { text: "The preview is deployed." });
      return respond(id, { text: "Waiting on the three keys." });
    }
  });
  server = await startServer({
    configured: true,
    seed(dataDir) {
      seedStubProvider(dataDir, stub.port);
      const store = new MandateStore(dataDir);
      try {
        const agentStore = new AgentStore(store.db);
        threadId = agentStore.createManagerThread("Preview deploy").id;
        withdrawThreadId = agentStore.createManagerThread("Withdraw test").id;
      } finally {
        store.db.close();
      }
    }
  });
  await assertStubProvider(server.baseUrl, stub.port);
}, 60_000);

afterAll(() => {
  server?.cleanup();
  stub?.stop(true);
});

const slot = (page: Page, name: string) => page.locator(`[data-slot="${name}"]`);

async function phonePage(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 390, height: 600 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(20_000);
  attachPageDiagnostics(page);
  return page;
}

/** True when a point of the element is the element on screen: drawn, in the viewport, not clipped or covered. */
const reachable = (page: Page, name: string, index: number) => slot(page, name).nth(index).evaluate((el) => {
  const box = el.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  if (y < 0 || y > window.innerHeight) return false;
  const top = document.elementFromPoint(x, y);
  return top === el || el.contains(top);
});

test("three requests on a short phone screen keep every card's buttons in reach; a saved value is read back as its mark", async () => {
  const sent = await fetch(`${server.baseUrl}/api/agents/threads/${threadId}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "secret-case: deploy the preview" })
  });
  expect(sent.status).toBe(202);
  const page = await phonePage();
  try {
    const requests = await trackRequests(page);
    await page.goto(`${server.baseUrl}/threads/${threadId}`);
    await waitFor(page.getByText("Waiting on the three keys."));
    await requests.idle();
    await waitUntil(async () => (await slot(page, "secret-request").count()) === 3, { timeout: 10_000 });
    expect(await slot(page, "secret-request-name").allTextContents()).toEqual(ASKS.map((a) => a.name));
    // More than the screen holds: the cards scroll, and the last one's buttons come into reach.
    const list = slot(page, "secret-requests");
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await slot(page, "secret-request-decline").nth(2).scrollIntoViewIfNeeded();
    await slot(page, "secret-request-value").nth(2).fill(VALUE);
    expect([await slot(page, "secret-request-save").nth(2).getAttribute("aria-disabled"), await slot(page, "secret-request-save").nth(1).getAttribute("aria-disabled")]).toEqual([null, "true"]);
    expect([await reachable(page, "secret-request-save", 2), await reachable(page, "secret-request-decline", 2)]).toEqual([true, true]);
    await look(page, "secret-requests-phone");
    await slot(page, "secret-request-save").nth(2).click();
    await waitUntil(async () => (await slot(page, "secret-request").count()) === 2, { timeout: 10_000 });
    await waitFor(page.getByText("The preview is deployed."));
    // The command read the value from its file; it never passed through the conversation.
    const read = bodies.find((body) => toolOutputs(body).length > ASKS.length)!;
    expect(toolOutputs(read).at(-1)).toContain(String(VALUE.length));
    expect(bodies.some((body) => JSON.stringify(body).includes(VALUE))).toBe(false);
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(VALUE);
  } finally {
    await page.close();
  }
}, 60_000);

test("withdrawing an open secret request removes its card and marks the ask line withdrawn", async () => {
  const first = await fetch(`${server.baseUrl}/api/agents/threads/${withdrawThreadId}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "withdraw-case: ask for temp-token" })
  });
  expect(first.status).toBe(202);
  const page = await phonePage();
  try {
    const requests = await trackRequests(page);
    await page.goto(`${server.baseUrl}/threads/${withdrawThreadId}`);
    await waitFor(page.getByText("Waiting on temp-token."));
    await requests.idle();
    await waitUntil(async () => (await slot(page, "secret-request").count()) === 1, { timeout: 10_000 });
    expect(await slot(page, "secret-ask-line").getAttribute("data-state")).toBe("open");

    const second = await fetch(`${server.baseUrl}/api/agents/threads/${withdrawThreadId}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "withdraw-case: actually skip it" })
    });
    expect(second.status).toBe(202);
    await waitFor(page.getByText("Withdrew the temporary token request."));
    await waitUntil(async () => (await slot(page, "secret-request").count()) === 0, { timeout: 10_000 });
    await waitUntil(async () => (await slot(page, "secret-ask-line").getAttribute("data-state")) === "withdrawn", { timeout: 10_000 });
    expect(await slot(page, "secret-ask-state").textContent()).toContain("Withdrawn");
  } finally {
    await page.close();
  }
}, 60_000);
