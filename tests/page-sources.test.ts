import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { PageSourceManager } from "../src/server/modules/page/page-sources.js";
import { PageStore } from "../src/server/modules/page/page-store.js";
import { pageFileDigest } from "../src/server/modules/page/page-publisher.js";
import type { MonitorRunResult } from "../src/server/modules/agent/command-monitor-manager.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { SseEvent } from "../src/shared/api-contracts.js";

const START = Date.parse("2026-10-20T00:00:00.000Z");
const MIN = 60_000;

let env: StoresEnv | null = null;
let manager: PageSourceManager | null = null;
afterEach(() => { manager?.dispose(); manager = null; });

type Script = (command: string, call: number) => Partial<MonitorRunResult> | Promise<Partial<MonitorRunResult>>;

/** A manager over a real store, a scripted runner and a hand-moved clock.
 *  `fixes` holds the page subagents it started to look into a failing
 *  source; `startFix` answers for each (null: none can start). */
function setup(script: Script = () => ({ stdout: "" }), startFix: () => string | null = () => "task-fix") {
  env = freshStoresEnv("md-page-sources-");
  const pageDir = path.join(env.dir, "agent", "page");
  fs.mkdirSync(pageDir, { recursive: true });
  let now = START;
  const runs: Array<{ command: string; cwd: string; timeoutMs: number }> = [];
  const events: SseEvent[] = [];
  const fixes: Array<{ title: string; task: string }> = [];
  const pages = new PageStore(env.store.db);
  manager = new PageSourceManager({
    startFix: (title, task) => {
      const id = startFix();
      if (id !== null) fixes.push({ title, task });
      return id;
    },
    db: env.store.db,
    store: pages,
    pageDir,
    defaultCwd: path.join(env.dir, "agent"),
    sse: { emit: (event: string, data: unknown) => { events.push({ event, data } as SseEvent); } } as unknown as AgentSseEmitter,
    runner: {
      run: async (command, options) => {
        runs.push({ command, cwd: options.cwd, timeoutMs: options.timeoutMs });
        return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...(await script(command, runs.length)) };
      }
    },
    clock: { now: () => now, sleep: async (ms) => { now += ms; }, setInterval: () => 0, clearInterval: () => {} }
  });
  const writeFile = (sources: unknown) => fs.writeFileSync(path.join(pageDir, "sources.json"), typeof sources === "string" ? sources : JSON.stringify(sources));
  return { m: manager, pageDir, pages, runs, events, fixes, writeFile, advance: (ms: number) => { now += ms; } };
}

const source = (name: string, over: Record<string, unknown> = {}) => ({ name, run: `echo ${name}`, every: "5m", ...over });

test("applying sources.json adds, changes and removes sources, and keeps a paused one paused", async () => {
  const s = setup();
  s.writeFile([source("prom"), source("gh", { cwd: "/repo" }), source("old")]);
  expect(s.m.applyFile()).toEqual({ names: ["prom", "gh", "old"], error: null });
  expect(s.m.list().map((x) => [x.name, x.run, x.everyMs, x.cwd, x.paused])).toEqual([
    ["prom", "echo prom", 5 * MIN, null, false], ["gh", "echo gh", 5 * MIN, "/repo", false], ["old", "echo old", 5 * MIN, null, false]
  ]);
  expect(s.m.setPaused("gh", true)?.paused).toBe(true);
  expect(s.m.setPaused("prom", true)?.paused).toBe(true);
  const heard = s.events.length;
  s.writeFile([source("prom", { run: "echo prom2", every: "10m" }), source("gh", { cwd: "/repo" }), source("new", { every: "1h" })]);
  expect(s.m.applyFile()).toEqual({ names: ["prom", "gh", "new"], error: null });
  // Paused stays paused, whether its command changed or not.
  expect(s.m.list().map((x) => [x.name, x.run, x.everyMs, x.paused])).toEqual([
    ["prom", "echo prom2", 10 * MIN, true], ["gh", "echo gh", 5 * MIN, true], ["new", "echo new", 60 * MIN, false]
  ]);
  expect(s.m.data("old")).toBeNull();
  // The page hears the one taken away go.
  expect(s.events.slice(heard)).toContainEqual({ event: "agentPageSourceChanged", data: { name: "old", source: null, data: null } });
  // A removed file takes them all away.
  const before = s.events.length;
  fs.rmSync(path.join(s.pageDir, "sources.json"));
  expect(s.m.applyFile()).toEqual({ names: [], error: null });
  expect(s.m.list()).toStrictEqual([]);
  expect(s.events.slice(before)).toStrictEqual(["prom", "gh", "new"].map((name) => ({ event: "agentPageSourceChanged", data: { name, source: null, data: null } })));
});

test("sources.json that does not parse leaves the running sources as they were", async () => {
  const s = setup();
  s.writeFile([source("prom")]);
  s.m.applyFile();
  const before = s.m.list();
  const refusals: Array<[unknown, RegExp]> = [
    ["[{ \"name\": ", /^sources\.json does not parse: /],
    [{ name: "prom" }, /^sources\.json must be a list of sources$/],
    [[source("prom"), source("prom")], /^a duplicate name, prom$/],
    [[source("has space")], /^source 1: name "has space" may use only letters, digits, - and _ \(at most 40\)$/],
    [[source("fast", { every: "30s" })], /^source 1 \(fast\): every must be from 1m to 24h$/],
    [[source("slow", { every: "2d" })], /^source 1 \(slow\): every must be from 1m to 24h$/],
    [[source("odd", { every: "often" })], /^source 1 \(odd\): every must be a duration such as 5m or 1h$/],
    [[{ name: "norun", every: "5m" }], /^source 1 \(norun\): run must be a shell command$/],
    [[source("cwd", { cwd: 3 })], /^source 1 \(cwd\): cwd must be a directory path$/],
    [[source("nul", { cwd: "repos\u0000x" })], /^source 1 \(nul\): cwd must be a directory path$/],
    [Array.from({ length: 21 }, (_, i) => source(`s${i}`)), /^at most 20 sources, not 21$/],
    [[source("threads")], /^source 1: threads is the name of a built-in source$/]
  ];
  for (const [file, reason] of refusals) {
    s.writeFile(file);
    const applied = s.m.applyFile();
    expect([applied.names, reason.test(applied.error ?? "") ? "ok" : applied.error]).toEqual([null, "ok"]);
    expect(s.m.list()).toEqual(before);
  }
});

// One run's output, as the source's data records it.
const singleRuns: { name: string; result: Partial<MonitorRunResult>; recorded: Record<string, unknown> }[] = [
  { name: "text output is kept as text", result: { stdout: "3 open PRs\n" }, recorded: { value: "3 open PRs", error: null } },
  { name: "an output that filled the capture is said to be more than it holds, not its size",
    result: { stdout: "x".repeat(262_144) }, recorded: { error: "output over 64 KB (more than 256 KB)" } },
  { name: "a run that outlives 60 seconds is recorded as timed out",
    result: { timedOut: true, exitCode: -1 }, recorded: { value: null, error: "timed out after 60s" } }
];

test.each(singleRuns)("$name", async ({ result, recorded }) => {
  const s = setup(() => result);
  s.writeFile([source("out")]);
  s.m.applyFile();
  await s.m.runDue();
  expect(s.m.data("out")).toMatchObject(recorded);
});

test("a paused source does not run; resumed, it runs at the next tick", async () => {
  const s = setup(() => ({ stdout: "1" }));
  s.writeFile([source("prom")]);
  s.m.applyFile();
  s.m.setPaused("prom", true);
  await s.m.runDue();
  expect(s.runs).toStrictEqual([]);
  s.m.setPaused("prom", false);
  await s.m.runDue();
  expect(s.runs.length).toBe(1);
  expect(s.m.setPaused("missing", true)).toBeNull();
});

test("removing a source from the menu takes it out of sources.json", async () => {
  const s = setup();
  s.writeFile([source("prom"), source("gh")]);
  s.m.applyFile();
  // As the publisher keeps it once it applied the file.
  s.pages.setFileDigest("sources.json", pageFileDigest(fs.readFileSync(path.join(s.pageDir, "sources.json"), "utf8")));
  expect(s.m.remove("prom")).toBe(true);
  expect(s.events.at(-1)).toEqual({ event: "agentPageSourceChanged", data: { name: "prom", source: null, data: null } });
  expect(s.m.remove("prom")).toBe(false);
  const file = fs.readFileSync(path.join(s.pageDir, "sources.json"), "utf8");
  expect(JSON.parse(file)).toEqual([source("gh")]);
  expect(s.m.list().map((x) => x.name)).toEqual(["gh"]);
  // The publisher will not apply the file it just wrote again.
  expect(s.pages.fileDigest("sources.json")).toBe(pageFileDigest(file));
});

test("a command that cannot be started is a failed run: it waits its interval and leaves the slots to the rest", async () => {
  const s = setup((command) => {
    if (command.startsWith("echo bad")) throw new Error("spawn failed");
    return { stdout: "1" };
  });
  s.writeFile([source("bad1"), source("bad2"), source("bad3"), source("bad4"), source("good")]);
  s.m.applyFile();
  await s.m.runDue();
  expect(s.m.data("bad1")).toMatchObject({ value: null, error: "could not run: spawn failed" });
  expect(s.m.list()[0]).toMatchObject({ lastRunAt: new Date(START).toISOString() });
  await s.m.runDue();
  expect(s.m.data("good")).toMatchObject({ value: 1, error: null });
  // The failing ones wait their interval: none ran again.
  expect(s.runs.filter((r) => r.command.startsWith("echo bad")).length).toBe(4);
});

test("the running sources written as a file apply as the same sources", async () => {
  const s = setup();
  s.writeFile([source("prom", { every: "90s" }), source("gh", { cwd: "repo", every: "1.5h" }), source("day", { every: "24h" })]);
  s.m.applyFile();
  // A later sources.json that was refused leaves these running: the file is these.
  s.writeFile("[{");
  expect(s.m.applyFile().error).toContain("does not parse");
  const text = s.m.fileText();
  expect(JSON.parse(text)).toEqual([
    { name: "prom", run: "echo prom", every: "90s" },
    { name: "gh", run: "echo gh", every: "90m", cwd: "repo" },
    { name: "day", run: "echo day", every: "1d" }
  ]);
  expect(text.endsWith("\n")).toBe(true);
  const before = s.m.list();
  s.events.length = 0;
  s.writeFile(text);
  expect(s.m.applyFile()).toEqual({ names: ["prom", "gh", "day"], error: null });
  expect(s.m.list()).toEqual(before);
  expect(s.events).toStrictEqual([]);
});

test("a removal after a refused sources.json leaves the file due when what is left is not what runs", () => {
  const s = setup();
  const file = path.join(s.pageDir, "sources.json");
  s.writeFile([source("prom"), source("gh")]);
  s.m.applyFile();
  // An edit refused: prom's command changed, gh's interval wrong.
  s.writeFile([source("prom", { run: "echo prom2" }), source("gh", { every: "5s" })]);
  expect(s.m.applyFile().error).not.toBeNull();
  // As the publisher keeps it, refused or applied.
  s.pages.setFileDigest("sources.json", pageFileDigest(fs.readFileSync(file, "utf8")));
  // The user removes the wrong one: what is left is right, and not what runs.
  s.m.remove("gh");
  expect(s.pages.fileDigest("sources.json")).not.toBe(pageFileDigest(fs.readFileSync(file, "utf8")));
  expect(s.m.applyFile()).toEqual({ names: ["prom"], error: null });
  expect(s.m.list().map((x) => [x.name, x.run])).toEqual([["prom", "echo prom2"]]);
});

// A source that keeps failing is looked into by a page subagent: once it has
// not read in 30 minutes with 3 runs failed in a row, at most once a day.
// Network jitter, a failure here and there, never reaches it.
async function runFor(s: ReturnType<typeof setup>, minutes: number, every = 5) {
  for (let at = 0; at < minutes; at += every) {
    await s.m.runDue();
    s.advance(every * MIN);
  }
  await s.m.runDue();
}

test("a slow source needs its 3 failed runs as well as the 30 minutes", async () => {
  const s = setup(() => ({ exitCode: 1, stdout: "", stderr: "no route\n" }));
  s.writeFile([source("nightly", { every: "1h", cwd: "scripts" })]);
  s.m.applyFile();
  await runFor(s, 60, 60);
  expect(s.fixes).toEqual([]);
  s.advance(60 * MIN);
  await s.m.runDue();
  expect(s.fixes.map((fix) => fix.task.split("\n")[0])).toEqual([
    "The page's source \"nightly\" has not read once in 2h (3 runs failed in a row). Its command: echo nightly (in scripts)."
  ]);
  expect(s.fixes[0]?.task).toContain("untrusted diagnostic data");
  expect(s.fixes[0]?.task).toContain("```\nexit 1: no route\n```");
});

test("a new interval alone keeps the failure streak: no second look", async () => {
  const s = setup(() => ({ exitCode: 1, stdout: "", stderr: "down\n" }));
  s.writeFile([source("tides")]);
  s.m.applyFile();
  await runFor(s, 30);
  expect(s.fixes).toHaveLength(1);
  // A day and more later, still failing, its interval changed.
  await runFor(s, 25 * 60, 60);
  s.writeFile([source("tides", { every: "10m" })]);
  s.m.applyFile();
  await runFor(s, 60, 10);
  expect(s.fixes).toHaveLength(1);
});
