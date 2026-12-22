import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { PageStore } from "../src/server/modules/page/page-store.js";
import { PagePublisher } from "../src/server/modules/page/page-publisher.js";
import { readSiteChecked } from "../src/server/modules/page/page-site.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { SseEvent } from "../src/shared/api-contracts.js";
import { CANVAS_PAGE_MAX_BYTES } from "../src/shared/canvas-page.js";

let env: StoresEnv | null = null;

interface Applied { names: string[] | null; error: string | null }

interface UpdatesOver {
  /** What applying updates.json comes to. */
  updates?: Applied;
  updatesFile?: () => string;
  /** The page subagents a scheduled update started, and how each ended. */
  scheduled?: Map<string, { status: string; error: string | null } | null>;
}

function publisherEnv(applied: Applied = { names: [], error: null }, sourcesFile = () => "[]\n", over: UpdatesOver = {}) {
  env = freshStoresEnv("md-page-publisher-");
  const store = new PageStore(env.store.db);
  const pageDir = path.join(env.dir, "agent", "page");
  fs.mkdirSync(pageDir, { recursive: true });
  const sse = new AgentSseEmitter();
  const events: SseEvent[] = [];
  sse.addSink((e) => events.push(e));
  const thread = env.agentStore.getOrCreatePersonalThread();
  let applies = 0;
  let updateApplies = 0;
  const publisher = new PagePublisher({
    store,
    agentStore: env.agentStore,
    pageDir,
    personalThreadId: () => thread.id,
    applySources: () => { applies += 1; return applied; },
    sourcesFile,
    applyUpdates: () => { updateApplies += 1; return over.updates ?? { names: [], error: null }; },
    updatesFile: over.updatesFile ?? (() => "[]\n"),
    scheduledEnded: (taskId, end) => {
      if (!over.scheduled?.has(taskId)) return false;
      over.scheduled.set(taskId, end);
      return true;
    },
    sse
  });
  const notes = () => env!.store.db
    .prepare("select source, content, trigger_turn from agent_mailbox where thread_id = ? order by created_at")
    .all(thread.id) as Array<{ source: string; content: string; trigger_turn: number }>;
  const texts = () => notes().map((n) => (JSON.parse(n.content) as { text: string }).text);
  /** A file of page/, by its path there (site/… for the page's own). */
  const write = (name: string, body: string | Uint8Array) => {
    fs.mkdirSync(path.dirname(path.join(pageDir, name)), { recursive: true });
    fs.writeFileSync(path.join(pageDir, name), body);
  };
  return { store, pageDir, events, publisher, notes, texts, write, applies: () => applies, updateApplies: () => updateApplies, sse };
}

test("a page over 16 MiB is not published, and the personal agent hears so", () => {
  const t = publisherEnv();
  t.write("site/index.html", "<h1>Small</h1>");
  t.publisher.afterAgentTurn();
  t.write("site/index.html", Buffer.alloc(CANVAS_PAGE_MAX_BYTES + 1, "a"));
  t.publisher.afterAgentTurn();
  expect(t.store.latest()?.revision).toBe(1);
  expect(t.notes()).toHaveLength(1);
  expect(t.notes()[0]).toMatchObject({ source: "page-result", trigger_turn: 0 });
  expect(t.texts()[0]).toBe("[Page] Your edit was not published: site/ is 16.0 MB, over the 16 MB limit. The last page stays.");
  // Told once: a later turn that left the file as it was says nothing more.
  t.publisher.afterAgentTurn();
  expect(t.notes()).toHaveLength(1);
});

test("a sources.json that cannot be read is not a missing one: taking it away later is still applied", () => {
  const t = publisherEnv({ names: null, error: "sources.json could not be read" });
  t.write("sources.json", "[]");
  t.publisher.afterAgentTurn();
  expect(t.applies()).toBe(1);
  fs.rmSync(path.join(t.pageDir, "sources.json"));
  fs.mkdirSync(path.join(t.pageDir, "sources.json"));
  t.publisher.afterAgentTurn();
  expect(t.applies()).toBe(2);
  fs.rmSync(path.join(t.pageDir, "sources.json"), { recursive: true });
  t.publisher.afterAgentTurn();
  expect(t.applies()).toBe(3);
});

test("a failed page subagent's site/ is put back whole: files it changed, added or took away", () => {
  const t = publisherEnv();
  const read = (name: string) => fs.readFileSync(path.join(t.pageDir, name), "utf8");
  t.write("site/index.html", "<h1>One</h1>");
  t.write("site/css/style.css", "h1{color:red}");
  t.write("site/.DS_Store", "finder");
  t.publisher.afterAgentTurn();
  t.store.startWrite("task_a", "Add the MR page");
  t.write("site/css/style.css", "h1{color:");
  t.write("site/mr.html", "<h1>Half</h1>");
  fs.rmSync(path.join(t.pageDir, "site", "index.html"));
  t.publisher.afterSubagent({ taskId: "task_a", title: "Add the MR page", reply: null, failed: "it reached its step limit" });
  expect(read("site/index.html")).toBe("<h1>One</h1>");
  expect(read("site/css/style.css")).toBe("h1{color:red}");
  expect(fs.existsSync(path.join(t.pageDir, "site", "mr.html"))).toBe(false);
  expect(read("site/.DS_Store")).toBe("finder");
  // Put back is not a change.
  t.publisher.afterAgentTurn();
  expect(t.store.latest()?.revision).toBe(1);
});

test("a first page subagent that failed leaves no half page behind", () => {
  const t = publisherEnv();
  t.store.startWrite("task_a", "First page");
  t.write("site/index.html", "<h1>Half</h1>");
  t.write("sources.json", "[]");
  t.publisher.afterSubagent({ taskId: "task_a", title: "First page", reply: null, failed: "it reached its step limit" });
  expect(fs.readdirSync(path.join(t.pageDir, "site"))).toEqual([]);
  expect(fs.existsSync(path.join(t.pageDir, "sources.json"))).toBe(false);
  t.publisher.afterAgentTurn();
  expect(t.store.latest()).toBeNull();
  expect(t.applies()).toBe(0);
});

test("a page/ that cannot be put back is left as it is, and a later turn publishes none of it", () => {
  const t = publisherEnv();
  t.write("site/index.html", "<h1>One</h1>");
  t.publisher.afterAgentTurn();
  t.store.startWrite("task_a", "Rework");
  // A file in site/'s place: no folder to put the page back in.
  fs.rmSync(path.join(t.pageDir, "site"), { recursive: true });
  fs.writeFileSync(path.join(t.pageDir, "site"), "not a folder");
  t.write("sources.json", "[]");
  t.publisher.afterSubagent({ taskId: "task_a", title: "Rework", reply: null, failed: "the user stopped it" });
  expect(t.store.state().write).toMatchObject({ taskId: "task_a", status: "failed" });
  expect(t.texts()).toHaveLength(1);
  t.publisher.afterAgentTurn();
  expect(t.store.latest()?.revision).toBe(1);
  expect(t.applies()).toBe(0);
});

test("a page subagent whose sources.json is refused failed in part: its note wakes the personal agent though nobody waited", () => {
  const t = publisherEnv({ names: null, error: "sources.json does not parse: Unexpected end of JSON input" });
  t.store.startWrite("task_a", "Add a source");
  t.write("site/index.html", "<h1>One</h1>");
  t.write("sources.json", "[{");
  expect(t.publisher.afterSubagent({ taskId: "task_a", title: "Add a source", reply: "Added it.", failed: null })).toBe(true);
  expect(t.notes().map((n) => n.trigger_turn)).toEqual([1]);
  expect(t.texts()[0]).toBe("[Page] Version 1, from the page subagent “Add a source”: Added it.\nsources.json was not applied: sources.json does not parse: Unexpected end of JSON input. The sources before it keep running.");
  // Only sources.json changed, and refused: the same.
  t.store.startWrite("task_b", "Fix the source");
  t.write("sources.json", "[{]");
  expect(t.publisher.afterSubagent({ taskId: "task_b", title: "Fix the source", reply: "Fixed it.", failed: null })).toBe(true);
  expect(t.notes().map((n) => n.trigger_turn)).toEqual([1, 1]);
});

test("a changed updates.json is applied, as sources.json is; a refused one says so, after a page subagent too", () => {
  const t = publisherEnv({ names: [], error: null }, () => "[]\n", { updates: { names: null, error: "update 1: may be due at most once an hour" } });
  t.write("updates.json", '[{"name":"m","when":"*/30 * * * *","task":"x"}]');
  t.publisher.afterAgentTurn();
  expect(t.updateApplies()).toBe(1);
  expect(t.texts()).toEqual(["[Page] updates.json was not applied: update 1: may be due at most once an hour. The updates before it keep running."]);
  // The same file again: nothing applied, nothing said.
  t.publisher.afterAgentTurn();
  expect(t.updateApplies()).toBe(1);
  expect(t.texts()).toHaveLength(1);
  // A page subagent's: its note says so, and wakes the personal agent.
  t.store.startWrite("task_a", "Plan the mornings");
  t.write("updates.json", '[{"name":"m","when":"*/20 * * * *","task":"x"}]');
  expect(t.publisher.afterSubagent({ taskId: "task_a", title: "Plan the mornings", reply: "Listed it.", failed: null })).toBe(true);
  expect(t.texts()[1]).toBe("[Page] The page subagent “Plan the mornings” changed nothing: Listed it.\nupdates.json was not applied: update 1: may be due at most once an hour. The updates before it keep running.");
});

test("a failed page subagent's updates.json is put back as the updates run", () => {
  const running = '[\n  {\n    "name": "m",\n    "when": "0 9 * * *",\n    "task": "x"\n  }\n]\n';
  const t = publisherEnv({ names: [], error: null }, () => "[]\n", { updatesFile: () => running });
  const read = (name: string) => fs.readFileSync(path.join(t.pageDir, name), "utf8");
  t.write("site/index.html", "<h1>One</h1>");
  t.write("updates.json", '[{"name":"m","when":"0 9 * * *","task":"x"}]');
  t.publisher.afterAgentTurn();
  expect(t.updateApplies()).toBe(1);
  t.store.startWrite("task_a", "Change the times");
  t.write("updates.json", '[{"name":');
  t.publisher.afterSubagent({ taskId: "task_a", title: "Change the times", reply: null, failed: "the user stopped it" });
  expect(read("updates.json")).toBe(running);
  t.publisher.afterAgentTurn();
  expect(t.updateApplies()).toBe(1);
});

test("readSiteChecked skips reading file contents when stat snapshot is stable and older than the racy window", () => {
  const t = publisherEnv({ names: [], error: null });
  t.write("site/index.html", "<h1>Stable</h1>");
  const siteDir = path.join(t.pageDir, "site");
  const later = Date.now() + 5_000;

  // First verified scan after the racy window (both mtime and ctime > 1s old) marks the cache stable.
  const first = readSiteChecked(siteDir, null, null, later);
  expect(first.unchanged).toBe(false);
  expect(first.read && "files" in first.read).toBe(true);
  expect(first.cache?.stable).toBe(true);

  // Second scan with matching knownDigest and unchanged stats skips file reads.
  const knownDigest = first.read!.digest;
  const second = readSiteChecked(siteDir, knownDigest, first.cache, later + 1_000);
  expect(second.unchanged).toBe(true);
  expect(second.read).toBeNull();

  // Overwriting the file invalidates the stat signature and re-reads.
  t.write("site/index.html", "<h1>Changed!</h1>");
  const third = readSiteChecked(siteDir, knownDigest, second.cache, later + 2_000);
  expect(third.unchanged).toBe(false);
  expect(third.read && "files" in third.read).toBe(true);
  expect(third.read!.digest).not.toBe(knownDigest);

  // Same-millisecond racy write (within 1s of now) is NOT marked stable, so a same-size overwrite is caught.
  const freshNow = Date.now();
  const racyFirst = readSiteChecked(siteDir, null, null, freshNow);
  expect(racyFirst.cache?.stable).toBe(false);
  t.write("site/index.html", "<h1>Updated!</h1>");
  const racySecond = readSiteChecked(siteDir, racyFirst.read!.digest, racyFirst.cache, freshNow);
  expect(racySecond.unchanged).toBe(false);
  expect(racySecond.read!.digest).not.toBe(racyFirst.read!.digest);
});
