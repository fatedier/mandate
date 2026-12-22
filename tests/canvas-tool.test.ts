import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { buildCanvasToolPacks } from "../src/server/modules/canvas/tool-packs.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import type { AgentStore } from "../src/server/modules/agent/agent-store.js";
import type { ToolContext, ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { CLEAN_REPORT } from "./helpers/canvas-pages.js";
import { stub, toolContext } from "./helpers/typed.js";

class CapturingSse {
  events: Array<{ name: string; data: any }> = [];
  emit(name: string, data: any) {
    this.events.push({ name, data });
  }
}

/** The one canvas tool as the scope's agent gets it. */
function canvasTool(input: { scope: "manager" | "worker"; canvasStore: CanvasStore; sse?: CapturingSse; agentStore?: AgentStore }): ToolDefinition<any, any> {
  const packs = buildCanvasToolPacks({ scope: input.scope, canvasStore: input.canvasStore, sse: stub<AgentSseEmitter>(input.sse ?? new CapturingSse()), ...(input.agentStore ? { agentStore: input.agentStore } : {}) });
  const tools = packs.flatMap((pack) => pack.tools);
  expect(tools.map((tool) => tool.name)).toEqual(["canvas"]);
  return tools[0]!;
}

const managerCtx = (threadId: string): ToolContext =>
  toolContext({ threadId, wakeId: "wake", scope: { kind: "manager", managerDir: "/tmp", projectWorkingDirs: [] } });

test("each action refuses a field another action takes, by name; a blank one is no field", async () => {
  const { dir, store, agentStore } = freshStoresEnv("md-canvas-misplaced-");
  const thread = agentStore.getOrCreateThread("manager", null);
  const canvasStore = new CanvasStore(store.db, dir);
  const canvas = canvasStore.create({ title: "Plan", scope: "manager", scopeId: null, threadId: thread.id });
  fs.writeFileSync(canvas.filePath!, CLEAN_REPORT, "utf8");
  const tool = canvasTool({ scope: "manager", canvasStore, agentStore });
  const call = (args: Record<string, unknown>) => tool.handler(tool.parameters.parse(args), managerCtx(thread.id));

  for (const [args, error] of [
    [{ action: "publish", canvasId: canvas.id, title: "Renamed" }, "`title` goes only with create"],
    [{ action: "read", canvasId: canvas.id, kind: "design" }, "`kind` goes only with create"],
    [{ action: "outline", canvasId: canvas.id, projectId: "proj_1" }, "`projectId` goes only with create"],
    [{ action: "publish", canvasId: canvas.id, index: 2 }, "`index` goes only with remove_section"],
    [{ action: "create", title: "New", expectLabel: "Intro" }, "`expectLabel` goes only with remove_section"],
    [{ action: "create", title: "New", canvasId: canvas.id }, "create makes a new canvas and takes no canvasId"],
    [{ action: "create" }, "create needs a title"],
    [{ action: "create", title: "  " }, "create needs a title"],
    [{ action: "publish" }, "give the canvas's id"],
    [{ action: "read", canvasId: " " }, "give the canvas's id"],
    [{ action: "remove_section", canvasId: canvas.id }, "remove_section needs index and expectLabel"],
    [{ action: "remove_section", canvasId: canvas.id, index: 0, expectLabel: "Intro" }, "remove_section index is 1-based (run outline for valid indices)"]
  ] as const) {
    expect([args, await call(args)]).toEqual([args, { error }]);
  }
  expect(canvasStore.getById(canvas.id)!.title).toBe("Plan");

  // What a model sends for a field it has nothing for is not refused (empty or null).
  expect(await call({ action: "publish", canvasId: canvas.id, title: "", kind: "", projectId: "", index: 0, expectLabel: "" }))
    .toMatchObject({ ok: true, canvasId: canvas.id });
  expect(await call({ action: "publish", canvasId: canvas.id, title: null, kind: null, projectId: null, index: null, expectLabel: null }))
    .toMatchObject({ ok: true, canvasId: canvas.id });
  // A blank kind is a report, the default.
  expect(await call({ action: "create", title: "Fresh", kind: "", canvasId: "", index: 0, expectLabel: "" })).toMatchObject({ ok: true, title: "Fresh", kind: "report" });
  for (const scope of ["worker", "manager"] as const) {
    expect(canvasTool({ scope, canvasStore }).parameters.safeParse({ action: "read", canvasId: canvas.id, kind: "" }).success).toBe(true);
  }
});

test("publish refreshes html from the editable source file", async () => {
  const { dir, store, agentStore } = freshStoresEnv("md-canvas-publish-");
  const thread = agentStore.getOrCreateThread("manager", null);
  const canvasStore = new CanvasStore(store.db, dir);
  const canvas = canvasStore.create({ title: "Plan [draft] | v2", scope: "manager", scopeId: null, threadId: thread.id });
  fs.writeFileSync(canvas.filePath!, "<h1>Edited</h1>", "utf8");
  const sse = new CapturingSse();
  const tool = canvasTool({ scope: "manager", canvasStore, sse });

  const result = await tool.handler({ action: "publish", canvasId: canvas.id }, managerCtx(thread.id));

  expect(result).toMatchObject({
    ok: true,
    canvasId: canvas.id,
    path: `/canvas/${canvas.id}`,
    // The title's brackets and pipes are escaped, so the link stays one link,
    // in a table too.
    link: `[Plan \\[draft\\] \\| v2](/canvas/${canvas.id})`
  });
  expect((result as any).sourcePath).toBeUndefined();
  expect(canvasStore.getById(canvas.id)?.html).toBe("<h1>Edited</h1>");
  expect(sse.events).toStrictEqual([{ name: "canvasUpdated", data: { canvasId: canvas.id, workerId: null } }]);
});

test("publish reports the size refusal as an error", async () => {
  const { dir, store, agentStore } = freshStoresEnv("md-canvas-publish-cap-");
  const thread = agentStore.getOrCreateThread("manager", null);
  const canvasStore = new CanvasStore(store.db, dir);
  const canvas = canvasStore.create({ title: "Plan", scope: "manager", scopeId: null, threadId: thread.id });
  const tool = canvasTool({ scope: "manager", canvasStore });
  fs.writeFileSync(canvas.filePath!, "a".repeat(16 * 1024 * 1024 + 1), "utf8");
  expect(await tool.handler({ action: "publish", canvasId: canvas.id }, managerCtx(thread.id))).toEqual({ error: expect.stringMatching(/over the 16 MB limit/) });
});

test("a design canvas: created with canvas.json as its source, published with index and artboard warnings, refused by outline and remove_section", async () => {
  const { dir, store, agentStore } = freshStoresEnv("md-canvas-design-tool-");
  const thread = agentStore.getOrCreateThread("manager", null);
  const canvasStore = new CanvasStore(store.db, dir);
  const tool = canvasTool({ scope: "manager", canvasStore, agentStore });
  const ctx = managerCtx(thread.id);

  const created = await tool.handler({ action: "create", title: "Checkout", kind: "design" }, ctx) as any;
  expect(created).toMatchObject({ ok: true, kind: "design" });
  expect(path.basename(created.sourcePath)).toBe("canvas.json");

  const folder = path.dirname(created.sourcePath);
  fs.writeFileSync(created.sourcePath, JSON.stringify({ title: "Checkout redesign", boards: {
    "Main.html": { x: 0, y: 0, w: 390, h: 844 },
    "Pay.html": { x: 100, y: 0, w: 390, h: 844 }
  } }));
  fs.writeFileSync(path.join(folder, "Main.html"), "<style>body{background:#fff}</style><main>Cart</main>");
  fs.writeFileSync(path.join(folder, "Pay.html"), '<style>body{background:#fff}</style><img src="https://images.example.com/a.png">');
  const published = await tool.handler({ action: "publish", canvasId: created.canvasId }, ctx) as any;
  expect(published).toMatchObject({ ok: true, title: "Checkout redesign", artboards: 2 });
  expect(published.warnings).toEqual([
    '"Main.html" and "Pay.html" overlap on the canvas: keep frames 80 px apart within a row and rows 120 px apart.',
    expect.stringMatching(/^Pay\.html: These resources are outside the allowlist and will be blocked: images\.example\.com \(img\)/)
  ]);
  expect(published.chars).toBeUndefined();
  // read counts a design's artboards; a design has no published HTML of its own.
  const read = await tool.handler({ action: "read", canvasId: created.canvasId }, ctx) as any;
  expect(read).toMatchObject({ kind: "design", publishedArtboards: 2 });
  expect("publishedHtmlLength" in read).toBe(false);

  for (const args of [{ action: "outline", canvasId: created.canvasId }, { action: "remove_section", canvasId: created.canvasId, index: 1, expectLabel: "x" }]) {
    expect(await tool.handler(args, ctx)).toEqual({
      error: "outline and remove_section work on reports. A design's artboards are listed in its canvas.json: edit that file (or delete an artboard's file and its entry), then publish."
    });
  }
});

// A manager reads every canvas, and edits every one too: a worker's report
// it is asked to correct need not go back to the worker.
test("a manager outlines, cuts and publishes a worker's report it did not create", async () => {
  const { dir, store, projects, workers, agentStore } = freshStoresEnv("md-canvas-manager-edit-");
  const projectId = seedProject(projects, { name: "P", tmuxSessionName: "md-p" });
  const workerId = seedWorker(workers, projectId, { name: "F", tmuxWindowName: "f" });
  const workerThread = agentStore.getOrCreateThread("worker", workerId);
  const managerThread = agentStore.createManagerThread("Release");
  const canvasStore = new CanvasStore(store.db, dir);
  const canvas = canvasStore.create({ title: "Worker report", scope: "worker", scopeId: workerId, threadId: workerThread.id, projectId });
  fs.writeFileSync(canvas.filePath!, CLEAN_REPORT, "utf8");
  const sse = new CapturingSse();
  const tool = canvasTool({ scope: "manager", canvasStore, sse, agentStore });
  const ctx = managerCtx(managerThread.id);

  const outline = await tool.handler({ action: "outline", canvasId: canvas.id }, ctx) as { blocks: Array<{ index: number; label: string }> };
  expect(outline.blocks.length).toBeGreaterThan(0);
  const first = outline.blocks[0]!;
  expect(await tool.handler({ action: "remove_section", canvasId: canvas.id, index: first.index, expectLabel: `${first.label} (moved)` }, ctx))
    .toEqual({ error: expect.stringContaining("run outline again; indices move when anything is removed") });
  expect(await tool.handler({ action: "remove_section", canvasId: canvas.id, index: first.index, expectLabel: first.label }, ctx))
    .toMatchObject({ note: "source updated; publish to render it" });
  expect(await tool.handler({ action: "publish", canvasId: canvas.id }, ctx)).toMatchObject({ ok: true, canvasId: canvas.id });
  expect(canvasStore.getById(canvas.id)!.html).toBe(fs.readFileSync(canvas.filePath!, "utf8"));
  // Its worker's list hears of it.
  expect(sse.events.at(-1)).toEqual({ name: "canvasUpdated", data: { canvasId: canvas.id, workerId } });
});

// The personal agent makes canvases of its own (a report, a design of its page) with
// the manager's tools, as a global canvas of its conversation. It reads every
// canvas; a thread's it does not change: that goes back to the thread.
test("The personal agent makes a global canvas of its own and changes it; a thread's it reads but cannot change", async () => {
  const { dir, store, projects, workers, agentStore } = freshStoresEnv("md-canvas-your-agent-");
  const projectId = seedProject(projects, { name: "P", tmuxSessionName: "md-p" });
  const workerId = seedWorker(workers, projectId, { name: "F", tmuxWindowName: "f" });
  const workerThread = agentStore.getOrCreateThread("worker", workerId);
  const personal = agentStore.getOrCreatePersonalThread();
  const canvasStore = new CanvasStore(store.db, dir);
  const theirs = canvasStore.create({ title: "Worker report", scope: "worker", scopeId: workerId, threadId: workerThread.id, projectId });
  fs.writeFileSync(theirs.filePath!, CLEAN_REPORT, "utf8");
  const tool = canvasTool({ scope: "manager", canvasStore, agentStore });
  // Its tool scope is the manager's kind, in the personal agent's thread.
  const ctx = managerCtx(personal.id);

  const made = await tool.handler({ action: "create", title: "Page, two directions" }, ctx) as { ok: true; canvasId: string; sourcePath: string };
  expect(made).toMatchObject({ ok: true, kind: "report" });
  expect(canvasStore.getById(made.canvasId)).toMatchObject({ scope: "manager", scopeId: null, projectId: null, threadId: personal.id });
  fs.writeFileSync(made.sourcePath, CLEAN_REPORT, "utf8");
  expect(await tool.handler({ action: "publish", canvasId: made.canvasId }, ctx)).toMatchObject({ ok: true, canvasId: made.canvasId });
  expect(await tool.handler({ action: "outline", canvasId: made.canvasId }, ctx)).toMatchObject({ blocks: expect.any(Array) });

  expect(await tool.handler({ action: "read", canvasId: theirs.id }, ctx)).toMatchObject({ canvasId: theirs.id, title: "Worker report" });
  expect(await tool.handler({ action: "outline", canvasId: theirs.id }, ctx)).toMatchObject({ blocks: expect.any(Array) });
  for (const args of [
    { action: "publish", canvasId: theirs.id },
    { action: "remove_section", canvasId: theirs.id, index: 1, expectLabel: "x" }
  ]) {
    expect([args.action, await tool.handler(args, ctx)]).toEqual([args.action, { error: "canvas is not editable from this agent scope" }]);
  }
  // A worker cannot outline another worker's canvas.
  const otherWorkerId = seedWorker(workers, projectId, { name: "G", tmuxWindowName: "g" });
  const otherWorkerThread = agentStore.getOrCreateThread("worker", otherWorkerId);
  const workerTool = canvasTool({ scope: "worker", canvasStore, agentStore });
  const otherWorkerCtx = toolContext({
    threadId: otherWorkerThread.id,
    wakeId: "wake",
    worker: workers.getById(otherWorkerId)!,
    project: projects.getById(projectId)!,
    scope: { kind: "worker", worker: { workingDir: "/tmp" }, project: { workingDir: "/tmp" } }
  });
  expect(await workerTool.handler({ action: "outline", canvasId: theirs.id }, otherWorkerCtx)).toEqual({ error: "canvas is not visible from this agent scope" });
  expect(canvasStore.getById(theirs.id)!.html).toBe("");
});

test("an unknown canvas is named as such for every action that takes one", async () => {
  const { dir, store, agentStore } = freshStoresEnv("md-canvas-unknown-");
  const thread = agentStore.getOrCreateThread("manager", null);
  const tool = canvasTool({ scope: "manager", canvasStore: new CanvasStore(store.db, dir), agentStore });
  for (const args of [
    { action: "publish", canvasId: "cnv_missing" },
    { action: "read", canvasId: "cnv_missing" },
    { action: "outline", canvasId: "cnv_missing" },
    { action: "remove_section", canvasId: "cnv_missing", index: 1, expectLabel: "x" }
  ]) {
    expect([args.action, await tool.handler(args, managerCtx(thread.id))]).toEqual([args.action, { error: "canvas not found" }]);
  }
});
