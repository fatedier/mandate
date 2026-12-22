import { expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { mountCanvasRoutes } from "../src/server/modules/canvas/canvas-routes.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { getJson } from "./helpers/test-app.js";
import { stub } from "./helpers/typed.js";
import type { AppDeps } from "../src/server/app/deps.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";


/** Makes one fs call fail on one path as a permission denial does — whoever
 *  runs the tests: root ignores chmod. Returns the undo. */
function denied(name: "rmSync" | "realpathSync", target: string): () => void {
  const original = fs[name] as (...args: unknown[]) => unknown;
  const spy = spyOn(fs, name).mockImplementation(((p: unknown, ...rest: unknown[]) => {
    if (String(p) === target) throw Object.assign(new Error(`EACCES: permission denied, ${name} '${target}'`), { code: "EACCES" });
    return original(p, ...rest);
  }) as never);
  return () => spy.mockRestore();
}

test("GET /api/workers/:id/canvases lists only that Worker's canvases without html", async () => {
  const env = freshStoresEnv("md-canvas-routes-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const projectId = seedProject(env.projects);
  const workerId = seedWorker(env.workers, projectId);
  const thread = env.agentStore.getOrCreateThread("worker", workerId);
  const canvas = canvasStore.create({
    title: "Status board",
    scope: "worker",
    scopeId: workerId,
    threadId: thread.id
  });
  const manager = env.agentStore.getOrCreateThread("manager", null);
  canvasStore.create({ title: "Manager canvas", scope: "manager", scopeId: null, threadId: manager.id });

  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));

  const result = await getJson(app, `/api/workers/${workerId}/canvases`);
  expect(result.status).toBe(200);
  expect(result.body.canvases).toHaveLength(1);
  expect(result.body.canvases[0]).toMatchObject({
    id: canvas.id,
    title: "Status board",
    kind: "report",
    scope: "worker",
    scopeId: workerId,
    threadId: thread.id
  });
  expect("html" in result.body.canvases[0]).toBe(false);
  expect((await app.request("/api/canvas")).status).toBe(404);
});

test("GET /api/canvas/:id/assets/* rejects paths outside the canvas directory", async () => {
  const env = freshStoresEnv("md-canvas-routes-assets-escape-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const canvas = canvasStore.create({
    title: "Preview",
    scope: "manager",
    scopeId: null,
    threadId: thread.id
  });
  fs.writeFileSync(path.join(path.dirname(canvas.filePath!), "..", "secret.txt"), "secret");

  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));

  const response = await app.request(
    `/api/canvas/${encodeURIComponent(canvas.id)}/assets/..%2Fsecret.txt`
  );
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "canvas asset path is outside the canvas directory" });
});

test("a report's own files are served sandboxed, a revalidated one too, so an HTML file opened in its own tab cannot use Mandate's origin", async () => {
  const env = freshStoresEnv("md-canvas-routes-assets-sandbox-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const canvas = canvasStore.create({ title: "Preview", scope: "manager", scopeId: null, threadId: thread.id });
  fs.writeFileSync(path.join(path.dirname(canvas.filePath!), "details.html"), "<script>fetch('/api/state')</script>");
  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));
  const url = `/api/canvas/${encodeURIComponent(canvas.id)}/assets/details.html`;
  const response = await app.request(url);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Security-Policy")).toBe("sandbox");
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  const cached = await app.request(url, { headers: { "If-None-Match": response.headers.get("ETag")! } });
  expect(cached.status).toBe(304);
  expect(cached.headers.get("Content-Security-Policy")).toBe("sandbox");
  expect(cached.headers.get("X-Content-Type-Options")).toBe("nosniff");
});

test("a canvases folder that is a symlink elsewhere is never followed: nothing outside the resources tree is removed", () => {
  const env = freshStoresEnv("md-canvas-delete-symlink-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const manager = env.agentStore.getOrCreateThread("manager", null);
  const canvas = canvasStore.create({ title: "Linked", scope: "manager", scopeId: null, threadId: manager.id });
  fs.writeFileSync(canvas.filePath!, "<p>page</p>");
  // The bucket moves out of the tree and a symlink takes its place.
  const bucket = path.dirname(path.dirname(canvas.filePath!));
  const outside = path.join(env.dir, "outside-canvases");
  fs.renameSync(bucket, outside);
  fs.symlinkSync(outside, bucket);
  canvasStore.delete(canvas.id);
  expect(fs.readFileSync(path.join(outside, canvas.id, "index.html"), "utf8")).toBe("<p>page</p>");
});

test("DELETE answers 500 with the reason when the folder cannot be removed, and the canvas stays", async () => {
  const env = freshStoresEnv("md-canvas-routes-delete-500-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const manager = env.agentStore.getOrCreateThread("manager", null);
  const canvas = canvasStore.create({ title: "Stuck", scope: "manager", scopeId: null, threadId: manager.id });
  fs.writeFileSync(canvas.filePath!, "<p>page</p>");
  const undo = denied("rmSync", path.dirname(canvas.filePath!));
  try {
    const emitted: unknown[] = [];
    const app = new Hono();
    const sse = stub<AgentSseEmitter>({ emit: ((event: string) => { emitted.push(event); }) as AgentSseEmitter["emit"] });
    mountCanvasRoutes(app, stub<AppDeps>({ canvasStore, sse }));
    const res = await app.request(`/api/canvas/${canvas.id}`, { method: "DELETE" });
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: string }).error).toContain("could not remove");
    expect(canvasStore.getById(canvas.id)?.id).toBe(canvas.id);
    expect(emitted).toStrictEqual([]);
  } finally {
    undo();
  }
});

test("GET /api/canvases/titles answers the titles of the canvases asked for, and nothing of the rest", async () => {
  const env = freshStoresEnv("md-canvas-titles-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const report = canvasStore.create({ title: "Release notes", scope: "manager", scopeId: null, threadId: thread.id });
  const design = canvasStore.create({ title: "Seed catalogue layout", kind: "design", scope: "manager", scopeId: null, threadId: thread.id });
  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));
  const ask = (ids: string) => getJson(app, `/api/canvases/titles?ids=${encodeURIComponent(ids)}`);
  // Ones that are not there, or are not a canvas's id, are left out.
  const answer = await ask([report.id, design.id, "cnv_00000000000", "../etc", report.id].join(","));
  expect(answer.status).toBe(200);
  expect(answer.body.canvases.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id))).toEqual(
    [{ id: report.id, title: "Release notes", kind: "report" }, { id: design.id, title: "Seed catalogue layout", kind: "design" }].sort((a, b) => a.id.localeCompare(b.id))
  );
  expect((await ask("")).body).toEqual({ canvases: [] });
  // At most 50 at once.
  const many = Array.from({ length: 51 }, (_, i) => `cnv_${String(i).padStart(11, "0")}`).join(",");
  expect((await ask(many)).status).toBe(400);
  env.cleanup();
});

// The composer's @ finds canvases by their titles: the newest first, as many
// as asked, with how many there are in all and where each came from.
test("GET /api/canvases/mentions finds canvases by title, newest first, says how many match and where each came from", async () => {
  const env = freshStoresEnv("md-canvas-routes-mentions-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const projectId = seedProject(env.projects);
  const workerId = seedWorker(env.workers, projectId, { name: "thumb-fix" });
  const worker = env.agentStore.getOrCreateThread("worker", workerId);
  const manager = env.agentStore.createManagerThread("Release 3.21");
  const personal = env.agentStore.getOrCreateThread("personal", null);
  const made = [
    canvasStore.create({ title: "Thumbnail cache report", scope: "worker", scopeId: workerId, threadId: worker.id }),
    canvasStore.create({ title: "Release checklist", scope: "manager", scopeId: null, threadId: manager.id }),
    canvasStore.create({ title: "Settings page design", scope: "manager", scopeId: null, threadId: personal.id, kind: "design" }),
    canvasStore.create({ title: "100% done_list", scope: "manager", scopeId: null, threadId: manager.id })
  ];
  // Updated one minute apart, the last made newest.
  made.forEach((canvas, i) => env.store.db.prepare("update canvas_documents set updated_at = ? where id = ?").run(new Date(Date.UTC(2026, 10, 6, 10, i)).toISOString(), canvas.id));
  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));

  const all = await getJson(app, "/api/canvases/mentions?limit=2");
  expect(all.status).toBe(200);
  expect(all.body.total).toBe(4);
  expect(all.body.canvases.map((c: { title: string }) => c.title)).toEqual(["100% done_list", "Settings page design"]);

  const re = await getJson(app, `/api/canvases/mentions?q=${encodeURIComponent("RE")}&limit=8`);
  expect(re.body).toEqual({
    total: 2,
    canvases: [
      { id: made[1]!.id, title: "Release checklist", kind: "report", updatedAt: expect.any(String), origin: { kind: "thread", name: "Release 3.21" } },
      { id: made[0]!.id, title: "Thumbnail cache report", kind: "report", updatedAt: expect.any(String), origin: { kind: "worker", name: "thumb-fix" } }
    ]
  });
  const design = await getJson(app, `/api/canvases/mentions?q=${encodeURIComponent("design")}`);
  expect(design.body.canvases.map((c: { kind: string; origin: unknown }) => [c.kind, c.origin])).toEqual([["design", { kind: "agent" }]]);
  // A % or _ in what is typed is that character, not a wildcard.
  expect((await getJson(app, `/api/canvases/mentions?q=${encodeURIComponent("%")}`)).body.total).toBe(1);
  expect((await getJson(app, `/api/canvases/mentions?q=${encodeURIComponent("e_l")}`)).body.total).toBe(1);
});

// Typed as pinyin, a Chinese title answers too: after the titles that hold
// what was typed, each part newest first.
test("GET /api/canvases/mentions finds Chinese titles by their pinyin, after the titles holding the letters", async () => {
  const env = freshStoresEnv("md-canvas-routes-pinyin-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const manager = env.agentStore.createManagerThread("Release");
  const made = [
    canvasStore.create({ title: "发布前检查报告", scope: "manager", scopeId: null, threadId: manager.id }),
    canvasStore.create({ title: "打包脚本修复", scope: "manager", scopeId: null, threadId: manager.id }),
    canvasStore.create({ title: "DB migration notes", scope: "manager", scopeId: null, threadId: manager.id }),
    canvasStore.create({ title: "Opal 发布流程", scope: "manager", scopeId: null, threadId: manager.id })
  ];
  made.forEach((canvas, i) => env.store.db.prepare("update canvas_documents set updated_at = ? where id = ?").run(new Date(Date.UTC(2026, 10, 6, 10, i)).toISOString(), canvas.id));
  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));
  const titles = async (q: string) => {
    const res = await getJson(app, `/api/canvases/mentions?q=${encodeURIComponent(q)}&limit=8`);
    return [res.body.total, res.body.canvases.map((c: { title: string }) => c.title)];
  };
  expect(await titles("fb")).toEqual([2, ["Opal 发布流程", "发布前检查报告"]]);
  expect(await titles("fabuq")).toEqual([1, ["发布前检查报告"]]);
  // "db": the title holding the letters first, then the one whose pinyin answers (da bao).
  expect(await titles("db")).toEqual([2, ["DB migration notes", "打包脚本修复"]]);
  expect(await titles("fa'bu")).toEqual([2, ["Opal 发布流程", "发布前检查报告"]]);
  // ü typed as v.
  canvasStore.create({ title: "过滤器修复", scope: "manager", scopeId: null, threadId: manager.id });
  expect(await titles("guolv")).toEqual([1, ["过滤器修复"]]);
  // Multi-word non-contiguous queries match when every whitespace-separated token matches the title.
  canvasStore.create({ title: "Latency Deep Dive", scope: "manager", scopeId: null, threadId: manager.id });
  expect(await titles("Latency Dive")).toEqual([1, ["Latency Deep Dive"]]);
  expect(await titles("Dive Latency")).toEqual([1, ["Latency Deep Dive"]]);
});

test("GET /api/canvases browses, filters by kind/project, searches title+pinyin+origin, and paginates", async () => {
  const env = freshStoresEnv("md-canvas-routes-browse-");
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const alphaProject = seedProject(env.projects, { name: "Alpha API", tmuxSessionName: "alpha" });
  const betaProject = seedProject(env.projects, { name: "Beta Web", tmuxSessionName: "beta" });
  const manager = env.agentStore.createManagerThread("Gateway Rollout");
  const personal = env.agentStore.getOrCreateThread("personal", null);
  const workerId = seedWorker(env.workers, alphaProject, {
    name: "bench-runner",
    tmuxWindowName: "bench_runner",
    ownerThreadId: manager.id
  });
  const workerThread = env.agentStore.getOrCreateThread("worker", workerId);

  const c1 = canvasStore.create({
    title: "Gateway Latency Report",
    kind: "report",
    scope: "worker",
    scopeId: workerId,
    threadId: workerThread.id,
    projectId: alphaProject
  });
  const c2 = canvasStore.create({
    title: "首页改版视觉稿",
    kind: "design",
    scope: "manager",
    scopeId: null,
    threadId: manager.id,
    projectId: betaProject
  });
  const c3 = canvasStore.create({
    title: "Weekly Ops Digest",
    kind: "report",
    scope: "manager",
    scopeId: null,
    threadId: personal.id
  });
  const c4 = canvasStore.create({
    title: "Orphan Report",
    kind: "report",
    scope: "manager",
    scopeId: null,
    threadId: "thr_deleted_missing"
  });

  [c1, c2, c3, c4].forEach((canvas, i) => {
    env.store.db.prepare("update canvas_documents set updated_at = ? where id = ?")
      .run(new Date(Date.UTC(2026, 11, 10, 12, i)).toISOString(), canvas.id);
  });

  const app = new Hono();
  mountCanvasRoutes(app, stub<AppDeps>({ canvasStore }));

  // Default listing: newest first, no html, accurate counts, projects, and origins.
  const all = await getJson(app, "/api/canvases");
  expect(all.status).toBe(200);
  expect(all.body.total).toBe(4);
  expect(all.body.counts).toEqual({ all: 4, report: 3, design: 1 });
  expect(all.body.unscopedCount).toBe(2);
  expect(all.body.projects).toEqual([
    { id: alphaProject, name: "Alpha API", count: 1 },
    { id: betaProject, name: "Beta Web", count: 1 }
  ]);
  expect(all.body.canvases.map((c: { id: string }) => c.id)).toEqual([c4.id, c3.id, c2.id, c1.id]);
  expect("html" in all.body.canvases[0]).toBe(false);

  const byId = new Map<string, { origin: unknown; originPath: string | null }>(
    all.body.canvases.map((c: { id: string; origin: unknown; originPath: string | null }) => [c.id, c])
  );
  expect(byId.get(c1.id)).toMatchObject({
    origin: { kind: "worker", name: "bench-runner" },
    originPath: `/threads/${encodeURIComponent(manager.id)}?worker=${encodeURIComponent(workerId)}&tab=canvases`
  });
  expect(byId.get(c2.id)).toMatchObject({
    origin: { kind: "thread", name: "Gateway Rollout" },
    originPath: `/threads/${encodeURIComponent(manager.id)}`
  });
  expect(byId.get(c3.id)).toMatchObject({
    origin: { kind: "agent" },
    originPath: "/agent"
  });
  expect(byId.get(c4.id)).toMatchObject({
    origin: null,
    originPath: null
  });

  // Kind filter narrows results while preserving pre-kind counts.
  const designs = await getJson(app, "/api/canvases?kind=design");
  expect(designs.body.total).toBe(1);
  expect(designs.body.counts).toEqual({ all: 4, report: 3, design: 1 });
  expect(designs.body.canvases.map((c: { id: string }) => c.id)).toEqual([c2.id]);

  // Project filter (specific project and unscoped sentinel).
  const byProj = await getJson(app, `/api/canvases?projectId=${encodeURIComponent(alphaProject)}`);
  expect(byProj.body.total).toBe(1);
  expect(byProj.body.counts).toEqual({ all: 1, report: 1, design: 0 });
  expect(byProj.body.canvases[0].id).toBe(c1.id);

  const unscoped = await getJson(app, "/api/canvases?projectId=__none__");
  expect(unscoped.body.total).toBe(2);
  expect(unscoped.body.canvases.map((c: { id: string }) => c.id)).toEqual([c4.id, c3.id]);

  // Search matches Chinese pinyin, origin/project metadata, and ranks title matches first.
  const pinyin = await getJson(app, "/api/canvases?q=shouye");
  expect(pinyin.body.canvases.map((c: { id: string }) => c.id)).toEqual([c2.id]);

  const byWorker = await getJson(app, "/api/canvases?q=bench-runner");
  expect(byWorker.body.canvases.map((c: { id: string }) => c.id)).toEqual([c1.id]);

  const gateway = await getJson(app, "/api/canvases?q=gateway");
  // c1 has "Gateway" in its title; c2 has "Gateway Rollout" as its thread title.
  expect(gateway.body.canvases.map((c: { id: string }) => c.id)).toEqual([c1.id, c2.id]);

  // Pagination.
  const page1 = await getJson(app, "/api/canvases?limit=2&offset=0");
  const page2 = await getJson(app, "/api/canvases?limit=2&offset=2");
  expect(page1.body.total).toBe(4);
  expect(page1.body.canvases.map((c: { id: string }) => c.id)).toEqual([c4.id, c3.id]);
  expect(page2.body.canvases.map((c: { id: string }) => c.id)).toEqual([c2.id, c1.id]);

  // Side-chat canvases route to /agent/side-chats/:id while active, and omit originPath when archived.
  const activeSideChat = env.agentStore.createSideChatThread();
  env.agentStore.setThreadTitle(activeSideChat.id, "Design Critique");
  const archivedSideChat = env.agentStore.createSideChatThread();
  env.agentStore.setThreadTitle(archivedSideChat.id, "Old Critique");
  env.agentStore.archiveThread(archivedSideChat.id);
  const c5 = canvasStore.create({ title: "Side Chat Preview", kind: "design", scope: "manager", scopeId: null, threadId: activeSideChat.id });
  const c6 = canvasStore.create({ title: "Archived Side Chat Preview", kind: "design", scope: "manager", scopeId: null, threadId: archivedSideChat.id });
  const sideRes = await getJson(app, "/api/canvases?kind=design");
  const sideMap = new Map<string, { origin: unknown; originPath: string | null }>(
    sideRes.body.canvases.map((c: { id: string; origin: unknown; originPath: string | null }) => [c.id, c])
  );
  expect(sideMap.get(c5.id)).toMatchObject({
    origin: { kind: "thread", name: "Design Critique" },
    originPath: `/agent/side-chats/${encodeURIComponent(activeSideChat.id)}`
  });
  expect(sideMap.get(c6.id)).toMatchObject({
    origin: { kind: "thread", name: "Old Critique" },
    originPath: null
  });

  // Untitled manager & side-chat threads derive their display title from their first
  // user message (after the fork boundary for side chats) for both origin label and search.
  const untitledManager = env.agentStore.createManagerThread(null);
  env.agentStore.appendMessage({ threadId: untitledManager.id, role: "user", source: "user", content: { type: "text", text: "Investigate TLS handshake spike\nwith logs" } });
  const c7 = canvasStore.create({ title: "Packet Trace", kind: "report", scope: "manager", scopeId: null, threadId: untitledManager.id });

  const untitledSide = env.agentStore.createSideChatThread();
  env.agentStore.appendMessage({ threadId: untitledSide.id, role: "user", source: "user", content: { type: "text", text: "Copied personal history before fork" } });
  env.agentStore.appendMessage({ threadId: untitledSide.id, role: "system", source: "side-chat-boundary", content: { type: "text", text: "" } });
  env.agentStore.appendMessage({ threadId: untitledSide.id, role: "user", source: "user", content: { type: "text", text: "Compare mobile header spacing" } });
  const c8 = canvasStore.create({ title: "Header Notes", kind: "design", scope: "manager", scopeId: null, threadId: untitledSide.id });

  const mgrHit = await getJson(app, "/api/canvases?q=handshake");
  expect(mgrHit.body.canvases.map((c: { id: string; origin: unknown }) => [c.id, c.origin])).toEqual([
    [c7.id, { kind: "thread", name: "Investigate TLS handshake spike" }]
  ]);

  // Pre-fork side-chat history must NOT leak into the side-chat title or search results.
  const preForkHit = await getJson(app, "/api/canvases?q=Copied");
  expect(preForkHit.body.canvases).toEqual([]);
  const sideHit = await getJson(app, "/api/canvases?q=spacing");
  expect(sideHit.body.canvases.map((c: { id: string; origin: unknown; originPath: string | null }) => [c.id, c.origin, c.originPath])).toEqual([
    [c8.id, { kind: "thread", name: "Compare mobile header spacing" }, `/agent/side-chats/${encodeURIComponent(untitledSide.id)}`]
  ]);
});
