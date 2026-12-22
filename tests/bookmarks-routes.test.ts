import { expect, test } from "bun:test";
import { Hono } from "hono";
import { BookmarksService } from "../src/server/modules/bookmarks/bookmarks-service.js";
import { mountBookmarksRoutes } from "../src/server/modules/bookmarks/bookmarks-routes.js";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { API_PATHS } from "../src/shared/api/routes.js";
import { MAX_BOOKMARK_NOTE_CHARS, MAX_BOOKMARK_REPLY_CHARS } from "../src/shared/api/bookmarks.js";
import { SSE_EVENTS } from "../src/shared/api/sse.js";
import { freshStoresEnv, seedProject, seedWorker } from "./helpers/fixtures.js";
import { deleteJson, getJson, patchJson, postJson } from "./helpers/test-app.js";

function setup(prefix: string) {
  const env = freshStoresEnv(prefix);
  const events: Array<{ event: string; data: unknown }> = [];
  const sse = { emit: (event: string, data: unknown) => { events.push({ event, data }); } };
  const canvasStore = new CanvasStore(env.store.db, env.dir);
  const taskBoard = new TaskBoardService({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: sse as never,
    threadDots: () => new Map()
  });
  const service = new BookmarksService({
    db: env.store.db,
    sse,
    agentStore: env.agentStore,
    canvasStore,
    taskBoard,
    workersStore: env.workers,
    personalAgentName: () => "Nova"
  });
  const app = new Hono();
  mountBookmarksRoutes(app, service);
  return { env, events, canvasStore, taskBoard, service, app };
}

test("save, list, detail, and delete bookmarks across reply, canvas, thread, and task with SSE broadcast", async () => {
  const s = setup("md-bookmarks-all-");
  const thread = s.env.agentStore.createManagerThread("Release 4.1");
  s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "Summarize the deployment risks." }
  });
  const reply = s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    wakeId: "wake_1",
    content: { type: "assistant", text: "## Deployment Checklist\n\nBack up the database before swapping binaries." }
  });
  const canvas = s.canvasStore.create({ title: "Latency Report", scope: "manager", scopeId: null, threadId: thread.id });
  const task = s.taskBoard.create({ title: "Verify WAL backups", description: "Run an online `.backup` check on staging." }, "owner");
  s.events.length = 0;

  const savedReply = await postJson(s.app, API_PATHS.bookmarks(), {
    kind: "reply",
    targetId: reply.id,
    threadId: thread.id,
    text: "## Deployment Checklist\n\nBack up the database before swapping binaries."
  });
  expect(savedReply.status).toBe(200);
  expect(savedReply.body.bookmark).toMatchObject({
    kind: "reply",
    targetId: reply.id,
    threadId: thread.id,
    title: "Deployment Checklist",
    excerpt: "Back up the database before swapping binaries.",
    sourceLabel: "Release 4.1",
    targetExists: true,
    hasBody: true,
    href: `/threads/${thread.id}`,
    body: "## Deployment Checklist\n\nBack up the database before swapping binaries."
  });

  const savedCanvas = await postJson(s.app, API_PATHS.bookmarks(), { kind: "canvas", targetId: canvas.id });
  const savedThread = await postJson(s.app, API_PATHS.bookmarks(), { kind: "thread", targetId: thread.id });
  const savedTask = await postJson(s.app, API_PATHS.bookmarks(), { kind: "task", targetId: task.id });
  expect([savedCanvas.status, savedThread.status, savedTask.status]).toEqual([200, 200, 200]);

  const listed = await getJson(s.app, API_PATHS.bookmarks());
  expect(listed.status).toBe(200);
  expect(listed.body.bookmarks).toHaveLength(4);
  expect(listed.body.bookmarks.map((b: { kind: string }) => b.kind)).toEqual(["task", "thread", "canvas", "reply"]);
  // List response omits full reply bodies.
  expect("body" in listed.body.bookmarks[3]).toBe(false);

  const detail = await getJson(s.app, API_PATHS.bookmarkById(savedReply.body.bookmark.id));
  expect(detail.status).toBe(200);
  expect(detail.body.bookmark.body).toBe("## Deployment Checklist\n\nBack up the database before swapping binaries.");

  // Idempotent re-save does not duplicate or emit another SSE event.
  const eventsBeforeDup = s.events.length;
  const dup = await postJson(s.app, API_PATHS.bookmarks(), { kind: "canvas", targetId: canvas.id });
  expect(dup.status).toBe(200);
  expect(dup.body.bookmark.id).toBe(savedCanvas.body.bookmark.id);
  expect(s.events.length).toBe(eventsBeforeDup);

  // Removing cascades reply body and emits SSE.
  const removed = await deleteJson(s.app, API_PATHS.bookmarkById(savedReply.body.bookmark.id));
  expect(removed).toEqual({ status: 200, body: { ok: true } });
  expect(s.env.store.db.prepare("select count(*) as n from bookmark_bodies").get()).toEqual({ n: 0 });
  expect((await getJson(s.app, API_PATHS.bookmarkById(savedReply.body.bookmark.id))).status).toBe(404);
  expect(s.events.at(-1)?.event).toBe(SSE_EVENTS.bookmarks);
});

test("reply snapshots survive thread archive and deletion, and non-reply bookmarks fall back gracefully", async () => {
  const s = setup("md-bookmarks-survivor-");
  const thread = s.env.agentStore.createManagerThread("Incident Review");
  const reply = s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    wakeId: "wake_2",
    content: { type: "assistant", text: "Root cause: connection pool exhausted at 03:12 UTC." }
  });
  const canvas = s.canvasStore.create({ title: "Postmortem v1", kind: "design", scope: "manager", scopeId: null, threadId: thread.id });

  const bReply = (await postJson(s.app, API_PATHS.bookmarks(), {
    kind: "reply",
    targetId: reply.id,
    threadId: thread.id,
    text: "Root cause: connection pool exhausted at 03:12 UTC."
  })).body.bookmark;
  const bCanvas = (await postJson(s.app, API_PATHS.bookmarks(), { kind: "canvas", targetId: canvas.id })).body.bookmark;

  // Live title updates reflect on list.
  s.canvasStore.update({ id: canvas.id, title: "Postmortem Final" });
  const afterRename = (await getJson(s.app, API_PATHS.bookmarks())).body.bookmarks;
  expect(afterRename.find((b: { id: string }) => b.id === bCanvas.id).title).toBe("Postmortem Final");

  // Delete canvas and thread completely.
  s.canvasStore.delete(canvas.id);
  s.env.store.db.prepare("delete from agent_threads where id = ?").run(thread.id);

  const afterDelete = (await getJson(s.app, API_PATHS.bookmarks())).body.bookmarks;
  const replyAfter = afterDelete.find((b: { id: string }) => b.id === bReply.id);
  const canvasAfter = afterDelete.find((b: { id: string }) => b.id === bCanvas.id);

  expect(replyAfter).toMatchObject({
    targetExists: false,
    href: null,
    hasBody: true,
    sourceLabel: "Incident Review"
  });
  expect(canvasAfter).toMatchObject({
    targetExists: false,
    href: null,
    meta: "design",
    sourceLabel: "Design",
    title: "Postmortem v1"
  });

  // Saved reply snapshot remains completely readable via GET /api/bookmarks/:id.
  const detail = await getJson(s.app, API_PATHS.bookmarkById(bReply.id));
  expect(detail.status).toBe(200);
  expect(detail.body.bookmark.body).toBe("Root cause: connection pool exhausted at 03:12 UTC.");
});

test("soft-deleted tasks are reported unavailable until restored and cannot be newly bookmarked", async () => {
  const s = setup("md-bookmarks-soft-deleted-task-");
  const task = s.taskBoard.create({ title: "Rotate staging keys", description: "Update secret values." }, "owner");
  const saved = (await postJson(s.app, API_PATHS.bookmarks(), { kind: "task", targetId: task.id })).body.bookmark;
  expect(saved).toMatchObject({ targetExists: true, href: `/tasks/${task.id}` });

  // Soft-deleting moves the task to Recently deleted; bookmark must not advertise a dead /tasks/:id route.
  s.taskBoard.remove(task.id);
  const afterSoftDelete = (await getJson(s.app, API_PATHS.bookmarks())).body.bookmarks[0];
  expect(afterSoftDelete).toMatchObject({
    id: saved.id,
    targetExists: false,
    href: null,
    meta: null,
    title: "Rotate staging keys"
  });

  // Bookmarking another soft-deleted task is refused with 404.
  const deletedOther = s.taskBoard.create({ title: "Old cleanup" }, "owner");
  s.taskBoard.remove(deletedOther.id);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "task", targetId: deletedOther.id })).status).toBe(404);

  // Restoring the task makes the saved bookmark actionable again, and clearing its description clears its live excerpt.
  s.taskBoard.restore(task.id);
  s.taskBoard.edit(task.id, { description: "" });
  const afterRestore = (await getJson(s.app, API_PATHS.bookmarks())).body.bookmarks[0];
  expect(afterRestore).toMatchObject({
    id: saved.id,
    targetExists: true,
    excerpt: "",
    href: `/tasks/${task.id}`
  });
});

test("worker reply bookmarks resolve worker name and owner-thread chat href", async () => {
  const s = setup("md-bookmarks-worker-reply-");
  const owner = s.env.agentStore.createManagerThread("Release 5.0");
  const projectId = seedProject(s.env.projects);
  const workerId = seedWorker(s.env.workers, projectId, { name: "Migration runner", ownerThreadId: owner.id });
  const workerThread = s.env.agentStore.getOrCreateThread("worker", workerId);
  const workerReply = s.env.agentStore.appendMessage({
    threadId: workerThread.id,
    role: "assistant",
    source: "self",
    wakeId: "wake_wkr_1",
    content: { type: "assistant", text: "All schema checks passed." }
  });

  const saved = (await postJson(s.app, API_PATHS.bookmarks(), {
    kind: "reply",
    targetId: workerReply.id,
    threadId: workerThread.id,
    text: "All schema checks passed."
  })).body.bookmark;
  expect(saved).toMatchObject({
    kind: "reply",
    targetExists: true,
    sourceLabel: "Migration runner",
    meta: "worker",
    href: `/threads/${owner.id}?worker=${workerId}&tab=chat`
  });
});

test("rejects invalid payloads, oversized reply text, and missing targets", async () => {
  const s = setup("md-bookmarks-invalid-");
  const thread = s.env.agentStore.createManagerThread("Validation");
  const asked = s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "Hello" }
  });
  const reply = s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    wakeId: "wake_3",
    content: { type: "assistant", text: "Hi there" }
  });

  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "other", targetId: "x" })).status).toBe(400);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "reply", targetId: reply.id, text: "Hi" })).status).toBe(400);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "reply", targetId: reply.id, threadId: thread.id, text: "   " })).status).toBe(400);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "reply", targetId: asked.id, threadId: thread.id, text: "Hello" })).status).toBe(404);
  expect((await postJson(s.app, API_PATHS.bookmarks(), {
    kind: "reply",
    targetId: reply.id,
    threadId: thread.id,
    text: "x".repeat(MAX_BOOKMARK_REPLY_CHARS + 1)
  })).status).toBe(400);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "canvas", targetId: "cnv_missing" })).status).toBe(404);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "thread", targetId: "thr_missing" })).status).toBe(404);
  expect((await postJson(s.app, API_PATHS.bookmarks(), { kind: "task", targetId: "tsk_missing" })).status).toBe(404);
  expect((await deleteJson(s.app, API_PATHS.bookmarkById("bmk_missing"))).status).toBe(404);
  expect(s.events).toStrictEqual([]);
});

test("PATCH /api/bookmarks/:id updates custom title and personal note, restores live title on clear, and validates input", async () => {
  const s = setup("md-bookmarks-patch-");
  const thread = s.env.agentStore.createManagerThread("Original Thread Title");
  const created = await postJson(s.app, API_PATHS.bookmarks(), {
    kind: "thread",
    targetId: thread.id,
    note: "Initial note"
  });
  expect(created.status).toBe(200);
  const id = created.body.bookmark.id as string;
  expect(created.body.bookmark).toMatchObject({
    title: "Original Thread Title",
    customTitle: false,
    note: "Initial note"
  });
  s.events.length = 0;

  // Rename overrides live title and updates note with SSE broadcast.
  const renamed = await patchJson(s.app, API_PATHS.bookmarkById(id), {
    title: "My Production Runbook",
    note: "Check before Friday deploy"
  });
  expect(renamed.status).toBe(200);
  expect(renamed.body.bookmark).toMatchObject({
    title: "My Production Runbook",
    customTitle: true,
    note: "Check before Friday deploy"
  });
  expect(s.events.some((e) => e.event === SSE_EVENTS.bookmarks)).toBe(true);

  // Clearing title restores the live thread title; clearing note empties it.
  const restored = await patchJson(s.app, API_PATHS.bookmarkById(id), { title: null, note: "" });
  expect(restored.status).toBe(200);
  expect(restored.body.bookmark).toMatchObject({
    title: "Original Thread Title",
    customTitle: false,
    note: ""
  });

  // Validation: empty patch, oversized note, unknown id.
  expect((await patchJson(s.app, API_PATHS.bookmarkById(id), {})).status).toBe(400);
  expect((await patchJson(s.app, API_PATHS.bookmarkById(id), { note: "x".repeat(MAX_BOOKMARK_NOTE_CHARS + 1) })).status).toBe(400);
  expect((await patchJson(s.app, API_PATHS.bookmarkById("bmk_missing"), { note: "hi" })).status).toBe(404);
});
