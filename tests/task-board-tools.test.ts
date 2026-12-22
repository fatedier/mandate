import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";
import { TaskBoardService } from "../src/server/modules/task-board/task-board-service.js";
import { buildTaskBoardTools } from "../src/server/modules/task-board/tools/task-board-tools.js";
let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

const NOW = Date.parse("2026-11-09T09:00:00.000Z");

function setup(prefix: string) {
  env = freshStoresEnv(prefix);
  const board = new TaskBoardService({ db: env.store.db, agentStore: env.agentStore, sse: { emit: () => {} } as never, threadDots: () => new Map(), now: () => NOW });
  const tool = buildTaskBoardTools({ taskBoard: board, agentStore: env.agentStore, agentName: () => "Juno", timeZone: () => "UTC", now: () => NOW })[0]!;
  const personal = env.agentStore.getOrCreatePersonalThread();
  const call = (args: Record<string, unknown>) => tool.handler(args as never, toolContext({ threadId: personal.id, wakeId: "w1" }));
  return { env, board, tool, call, personal };
}

test("create sets title, description and due, created by the agent, with optional initial status todo or in progress", async () => {
  const { board, call } = setup("md-tbt-create-");
  const out = await call({ action: "create", title: "Group the menu by season", description: "From your message today.", dueDate: "2026-11-13", taskId: "", status: "" });
  expect(typeof out).toBe("string");
  const [task] = board.list();
  expect(task).toMatchObject({ title: "Group the menu by season", description: "From your message today.", dueDate: "2026-11-13", createdBy: "agent", status: "todo" });
  expect(out).toBe(`Group the menu by season (${task!.id}) · todo · due Nov 13`);

  const activeOut = await call({ action: "create", title: "Investigate login timeout", description: "Started immediately.", status: "in progress" });
  const activeTask = board.list().find((t) => t.title === "Investigate login timeout");
  expect(activeTask).toMatchObject({ status: "progress", createdBy: "agent" });
  expect(activeOut).toBe(`Investigate login timeout (${activeTask!.id}) · in progress`);

  const todoOut = await call({ action: "create", title: "Follow up next week", status: "todo" });
  const todoTask = board.list().find((t) => t.title === "Follow up next week");
  expect(todoTask).toMatchObject({ status: "todo", createdBy: "agent" });
  expect(todoOut).toBe(`Follow up next week (${todoTask!.id}) · todo`);

  for (const invalid of ["backlog", "in review", "done", "cancelled"]) {
    expect(await call({ action: "create", title: "Nope", status: invalid })).toEqual({
      error: "create status must be todo or in progress"
    });
  }
});

// The agent reads and writes one set of words, lowercase: backlog, todo, in
// progress, in review, done, cancelled. Backlog, done and cancelled, and
// moving a task out of them, only on the user's word: the prompt and the
// tool's text say so. The board stores its own names.
test("set_status takes the six words, needs a note, and closes and reopens a task", async () => {
  const { board, call } = setup("md-tbt-status-");
  const task = board.create({ title: "x" }, "owner");
  expect(await call({ action: "set_status", taskId: task.id, status: "in progress" })).toEqual({ error: "Say in one line why it moves: the note is your comment on the task." });
  expect(await call({ action: "set_status", taskId: task.id, status: "in progress", note: "Started a thread" })).toBe(`x (${task.id}) · in progress`);
  expect(board.detail(task.id)?.status).toBe("progress");
  expect(await call({ action: "set_status", taskId: task.id, status: "in review", note: "The work came back" })).toBe(`x (${task.id}) · in review`);
  expect(board.detail(task.id)?.status).toBe("review");
  expect(await call({ action: "set_status", taskId: task.id })).toEqual({ error: "status is backlog, todo, in progress, in review, done or cancelled" });
  expect(await call({ action: "set_status", taskId: task.id, status: "backlog", note: "You want it kept for later" })).toBe(`x (${task.id}) · backlog`);
  expect(board.detail(task.id)?.status).toBe("backlog");
  expect(await call({ action: "set_status", taskId: task.id, status: "done", note: "You said it is finished" })).toBe(`x (${task.id}) · done`);
  expect(board.detail(task.id)?.status).toBe("done");
  expect(await call({ action: "set_status", taskId: task.id, status: "in progress", note: "You asked to open it again" })).toBe(`x (${task.id}) · in progress`);
  expect(await call({ action: "set_status", taskId: task.id, status: "cancelled", note: "You dropped it" })).toBe(`x (${task.id}) · cancelled`);
  expect(board.detail(task.id)?.status).toBe("cancelled");
  // Closing needs its note like any move.
  expect(await call({ action: "set_status", taskId: task.id, status: "done" })).toEqual({ error: "Say in one line why it moves: the note is your comment on the task." });
});

// Labels: the agent adds one only when it creates the task for the user or
// is asked; it reads them all, the automatic ones (where the task's threads'
// workers ran) marked, and cannot remove those.
test("add_label and remove_label; the line and the block show the labels, the automatic ones marked", async () => {
  env = freshStoresEnv("md-tbt-labels-");
  const ranIn = new Map<string, string[]>();
  const board = new TaskBoardService({ db: env.store.db, agentStore: env.agentStore, sse: { emit: () => {} } as never, threadDots: () => new Map(), now: () => NOW, workRanIn: (ids) => ids.flatMap((id) => ranIn.get(id) ?? []) });
  const tool = buildTaskBoardTools({ taskBoard: board, agentStore: env.agentStore, agentName: () => "Juno", timeZone: () => "UTC", now: () => NOW })[0]!;
  const personal = env.agentStore.getOrCreatePersonalThread();
  const call = (args: Record<string, unknown>) => tool.handler(args as never, toolContext({ threadId: personal.id, wakeId: "w1" }));
  expect(tool.description).toContain("- `add_label` / `remove_label`: manage `label` on `taskId` (reuse existing board labels).");
  const thread = env.agentStore.createManagerThread("Bakery receipts");
  ranIn.set(thread.id, ["acme-bakery"]);
  const task = board.create({ title: "Print a receipt per order" }, "owner");
  board.link(task.id, thread.id);
  expect(await call({ action: "add_label", taskId: task.id, label: "billing" })).toBe(`Print a receipt per order (${task.id}) · todo · threads: Bakery receipts · labels: acme-bakery (automatic), billing`);
  expect(board.detail(task.id)!.labels).toEqual([{ name: "acme-bakery", by: "auto" }, { name: "billing", by: "agent" }]);
  const read = await call({ action: "read", taskId: task.id }) as string;
  expect(read.split("\n")[2]).toBe("Labels: acme-bakery (automatic), billing");
  expect(await call({ action: "remove_label", taskId: task.id, label: "acme-bakery" })).toEqual({ error: "\"acme-bakery\" is automatic: it comes from where the task's threads ran, and cannot be removed." });
  expect(await call({ action: "remove_label", taskId: task.id, label: "3.21" })).toEqual({ error: "That task has no label \"3.21\"." });
  expect(await call({ action: "add_label", taskId: task.id, label: "x".repeat(41) })).toEqual({ error: "A label is a word or two: at most 40 characters." });
  expect(await call({ action: "remove_label", taskId: task.id, label: "billing" })).toBe(`Print a receipt per order (${task.id}) · todo · threads: Bakery receipts · labels: acme-bakery (automatic)`);
});

test("link_thread refuses a thread that is not a manager thread", async () => {
  const { board, call, personal } = setup("md-tbt-link-");
  const task = board.create({ title: "x" }, "owner");
  expect(await call({ action: "link_thread", taskId: task.id, threadId: "" })).toEqual({ error: "threadId is required." });
  expect(await call({ action: "unlink_thread", taskId: task.id, threadId: "" })).toEqual({ error: "threadId is required." });
  expect(await call({ action: "link_thread", taskId: task.id, threadId: personal.id })).toEqual({ error: "Only a manager thread can be linked to a task." });
  expect(await call({ action: "link_thread", taskId: task.id, threadId: "thr_nothere" })).toEqual({ error: "Only a manager thread can be linked to a task." });
  expect(await call({ action: "unlink_thread", taskId: task.id, threadId: personal.id })).toEqual({ error: "Only a manager thread can be unlinked from a task." });
  expect(await call({ action: "unlink_thread", taskId: task.id, threadId: "thr_nothere" })).toEqual({ error: "Only a manager thread can be unlinked from a task." });
});

test("list omits Done and Cancelled unless asked", async () => {
  const { board, call } = setup("md-tbt-list-");
  expect(await call({ action: "list" })).toBe("No open tasks.");
  expect(await call({ action: "list", includeClosed: true })).toBe("No tasks.");
  const open = board.create({ title: "Open one" }, "owner");
  const done = board.create({ title: "Done one" }, "owner");
  board.setStatus(done.id, "done", "owner");
  expect(await call({ action: "list" })).toBe(`Open one (${open.id}) · todo`);
  expect(await call({ action: "list", includeClosed: true })).toBe(`Open one (${open.id}) · todo\nDone one (${done.id}) · done`);
});

test("an unknown task id is refused", async () => {
  const { call } = setup("md-tbt-unknown-");
  expect(await call({ action: "read", taskId: "tsk_nothinghere" })).toEqual({ error: "No such task: tsk_nothinghere." });
  expect(await call({ action: "comment", taskId: "tsk_nothinghere", text: "hi" })).toEqual({ error: "No such task: tsk_nothinghere." });
});

// The user's fields, changed at their word: what they asked for, and nothing
// recorded for it, as their own edit records nothing.
test("edit changes title, description and due date; clearDue takes the due date off; with nothing to change it is refused", async () => {
  const { board, call } = setup("md-tbt-edit-");
  const task = board.create({ title: "Pack rye loaves", description: "Two loaves per bag.", dueDate: "2026-11-09", dueTime: "18:00" }, "owner");
  const out = await call({ action: "edit", taskId: task.id, title: "Pack rye loaves, tied", description: "Two loaves per bag, tied.", dueDate: "2026-11-12", dueTime: "" });
  expect(board.detail(task.id)).toMatchObject({ title: "Pack rye loaves, tied", description: "Two loaves per bag, tied.", dueDate: "2026-11-12", dueTime: "18:00" });
  expect(out).toBe(`Pack rye loaves, tied (${task.id}) · todo · due Nov 12 18:00`);
  await call({ action: "edit", taskId: task.id, clearDue: true });
  expect(board.detail(task.id)).toMatchObject({ dueDate: null, dueTime: null });
  expect(await call({ action: "edit", taskId: task.id, title: " ", clearDue: false })).toEqual({ error: "Give what to change: title, description, dueDate, dueTime or clearDue." });
  expect(board.detail(task.id)!.entries).toEqual([]);
});

// What the agent took back answered nothing: the user's comment before it
// waits for an answer again.
test("a comment taken back leaves the user's comment it answered unanswered again", async () => {
  const { board, call } = setup("md-tbt-take-back-unanswered-");
  const task = board.create({ title: "Pack rye loaves" }, "owner");
  board.comment(task.id, "Leave the due date off.", "owner");
  const reply = board.comment(task.id, "Done, it has none now.", "agent");
  expect(await call({ action: "read", taskId: task.id })).toEndWith("Comments not yet answered:\nnone");
  await call({ action: "delete_comment", taskId: task.id, commentId: reply.id });
  expect(await call({ action: "read", taskId: task.id })).toEndWith("Comments not yet answered:\n- The user, Nov 9 09:00: Leave the due date off.");
});
