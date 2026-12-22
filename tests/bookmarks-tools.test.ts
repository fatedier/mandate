import { expect, test } from "bun:test";
import { BookmarksService } from "../src/server/modules/bookmarks/bookmarks-service.js";
import { buildBookmarksTools } from "../src/server/modules/bookmarks/tools/bookmarks-tools.js";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { SSE_EVENTS } from "../src/shared/api/sse.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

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
  const bookmarks = new BookmarksService({
    db: env.store.db,
    sse,
    agentStore: env.agentStore,
    canvasStore,
    taskBoard,
    workersStore: env.workers,
    personalAgentName: () => "Nova"
  });
  const [tool] = buildBookmarksTools({
    bookmarks,
    agentStore: env.agentStore,
    timeZone: () => "UTC"
  });
  const run = (args: Record<string, unknown>) => tool!.handler(args as never, {} as never);
  return { env, events, canvasStore, taskBoard, bookmarks, tool: tool!, run };
}

test("bookmarks tool lists, searches, reads full reply body, adds across kinds, and removes", async () => {
  const s = setup("md-bmk-tool-crud-");
  expect(await s.run({ action: "list" })).toBe("No bookmarks saved.");

  const thread = s.env.agentStore.createManagerThread("Release 4.2");
  const reply = s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    wakeId: "wake_1",
    content: { type: "assistant", text: "## Rollout Plan\n\nVerify WAL backup before restart." }
  });
  const canvas = s.canvasStore.create({ title: "Quota Comparison", scope: "manager", scopeId: null, threadId: thread.id });
  const task = s.taskBoard.create({ title: "Audit backups", description: "Check staging restore." }, "owner");
  s.events.length = 0;

  // Reply add infers threadId and text automatically from stored assistant message.
  const addedReply = await s.run({ action: "add", kind: "reply", targetId: reply.id });
  expect(typeof addedReply).toBe("string");
  expect(addedReply).toContain('(reply) "Rollout Plan"');
  expect(addedReply).toContain(`target: ${reply.id}`);
  expect(addedReply).toContain(`thread: ${thread.id}`);
  expect(s.events.some((e) => e.event === SSE_EVENTS.bookmarks)).toBe(true);

  // Canvas, thread, and task bookmarks hydrate live titles from their source records, while explicit title overrides display.
  const addedCanvas = await s.run({ action: "add", kind: "canvas", targetId: canvas.id, note: "Compare 5h vs 7d layouts" });
  const addedThread = await s.run({ action: "add", kind: "thread", targetId: thread.id, title: 'Release "4.2" notes' });
  const addedTask = await s.run({ action: "add", kind: "task", targetId: task.id });
  expect(addedCanvas).toContain('(canvas) "Quota Comparison"');
  expect(addedCanvas).toContain("Note: Compare 5h vs 7d layouts");
  expect(addedThread).toContain('(thread) "Release "4.2" notes"');
  expect(addedTask).toContain('(task) "Audit backups"');

  // List searches personal notes as well as titles/excerpts.
  const byNote = String(await s.run({ action: "list", query: "5h vs 7d" }));
  expect(byNote).toContain("Bookmarks (1):");
  expect(byNote).toContain("Quota Comparison");
  expect(byNote).toContain("Note: Compare 5h vs 7d layouts");

  // Update action renames, edits note, and restores automatic/live title with empty string.
  const threadBookmarkId = /^`(bmk_[A-Za-z0-9_-]+)`/.exec(String(addedThread))![1]!;
  const updated = String(await s.run({ action: "update", bookmarkId: threadBookmarkId, title: "Prod Release Checklist", note: "Pin for Friday" }));
  expect(updated).toContain('(thread) "Prod Release Checklist"');
  expect(updated).toContain("Note: Pin for Friday");
  const restored = String(await s.run({ action: "update", bookmarkId: threadBookmarkId, title: "", note: "" }));
  expect(restored).toContain('(thread) "Release 4.2"');
  expect(restored).not.toContain("Note:");

  // List all, filter by kind, filter by query, and respect limit.
  const all = String(await s.run({ action: "list" }));
  expect(all).toContain("Bookmarks (4):");
  expect(all).toContain("Rollout Plan");
  expect(all).toContain("Quota Comparison");

  const onlyTasks = String(await s.run({ action: "list", kind: "task" }));
  expect(onlyTasks).toContain("Bookmarks (1):");
  expect(onlyTasks).toContain("Audit backups");
  expect(onlyTasks).not.toContain("Rollout Plan");

  const searched = String(await s.run({ action: "list", query: "wal backup" }));
  expect(searched).toContain("Bookmarks (1):");
  expect(searched).toContain("Rollout Plan");

  const limited = String(await s.run({ action: "list", limit: 2 }));
  expect(limited).toContain("Bookmarks (showing 2 of 4):");

  expect(await s.run({ action: "list", query: "no-such-match" })).toBe("No matching bookmarks.");

  // Read reply bookmark includes full Markdown snapshot body.
  const replyBookmarkId = /^`(bmk_[A-Za-z0-9_-]+)`/.exec(String(addedReply))![1]!;
  const replyDetail = String(await s.run({ action: "read", bookmarkId: replyBookmarkId }));
  expect(replyDetail).toContain("## Rollout Plan");
  expect(replyDetail).toContain("Verify WAL backup before restart.");

  // Read canvas bookmark points to live canvas tool follow-up.
  const canvasBookmarkId = /^`(bmk_[A-Za-z0-9_-]+)`/.exec(String(addedCanvas))![1]!;
  const canvasDetail = String(await s.run({ action: "read", bookmarkId: canvasBookmarkId }));
  expect(canvasDetail).toContain(`Use canvas (read) with canvasId "${canvas.id}"`);

  // Remove bookmark returns its title and deletes it from store.
  const removed = await s.run({ action: "remove", bookmarkId: replyBookmarkId });
  expect(removed).toBe('Removed bookmark "Rollout Plan".');
  expect(await s.run({ action: "read", bookmarkId: replyBookmarkId })).toEqual({ error: "bookmark not found" });
});

test("bookmarks tool returns structured errors for missing or invalid arguments", async () => {
  const s = setup("md-bmk-tool-errors-");
  expect(await s.run({ action: "read" })).toEqual({ error: "Provide bookmarkId (bmk_...)." });
  expect(await s.run({ action: "remove", bookmarkId: "   " })).toEqual({ error: "Provide bookmarkId (bmk_...)." });
  expect(await s.run({ action: "add", kind: "task" })).toEqual({ error: "Provide both kind (reply, canvas, thread, or task) and targetId." });
  expect(await s.run({ action: "add", kind: "task", targetId: "tsk_missing" })).toEqual({ error: "task not found" });
  expect(await s.run({ action: "add", kind: "reply", targetId: "msg_missing" })).toEqual({ error: "threadId is required for reply bookmarks" });
});

test("bookmarks tool redacts credentials in list, read, query matching, add, and remove while preserving stored snapshot", async () => {
  const s = setup("md-bmk-tool-redact-");
  const thread = s.env.agentStore.createManagerThread("Credentials check");
  const secretToken = "sk-live-secret-token-9876543210abcdef";
  const secretKey = "supersecretapikey1234567890";
  const reply = s.env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    wakeId: "wake_sec",
    content: {
      type: "assistant",
      text: `## Token Notes\n\nAuthorization: Bearer ${secretToken}\napi_key=${secretKey}`
    }
  });

  const added = String(await s.run({ action: "add", kind: "reply", targetId: reply.id, note: `token=${secretKey}` }));
  expect(added).not.toContain(secretToken);
  expect(added).not.toContain(secretKey);

  const id = /^`(bmk_[A-Za-z0-9_-]+)`/.exec(added)![1]!;
  const listed = String(await s.run({ action: "list" }));
  expect(listed).not.toContain(secretToken);
  expect(listed).not.toContain(secretKey);

  // Querying by raw secret value must not leak presence via match oracle.
  expect(await s.run({ action: "list", query: secretKey })).toBe("No matching bookmarks.");

  const detailText = String(await s.run({ action: "read", bookmarkId: id }));
  expect(detailText).not.toContain(secretToken);
  expect(detailText).not.toContain(secretKey);
  expect(detailText.toLowerCase()).toContain("[redacted]");

  // Stored snapshot for the UI remains intact.
  const stored = s.bookmarks.getDetail(id);
  expect(stored.body).toContain(secretToken);
  expect(stored.body).toContain(secretKey);
});
