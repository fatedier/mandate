import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { CanvasStore } from "../src/server/modules/canvas/canvas-store.js";
import { mountAgentsRoutes } from "../src/server/modules/agent/agents-api.js";
import { ManagerThreadService } from "../src/server/modules/agent/manager-threads.js";
import { ThreadDeletion } from "../src/server/modules/agent/thread-delete.js";
import { ThreadLabelRefusal, ThreadLabels } from "../src/server/modules/agent/thread-labels.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { deleteJson, postJson } from "./helpers/test-app.js";

// A manager thread carries free labels the owner or the personal agent put
// on it: each name once whatever its case, the first spelling in use (on a
// thread or on a task) kept, and gone with the thread.

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function setup(prefix: string, taskLabelSpelling?: (name: string) => string | null) {
  env = freshStoresEnv(prefix);
  const store = env.agentStore;
  const published: string[] = [];
  const labels = new ThreadLabels({
    agentStore: store,
    publish: (threadId) => { published.push(threadId); },
    ...(taskLabelSpelling ? { taskLabelSpelling } : {})
  });
  const thread = (title: string) => store.createManagerThread(title).id;
  return { env, store, labels, published, thread };
}

const refusal = (run: () => unknown): [string, number] | null => {
  try {
    run();
    return null;
  } catch (err) {
    if (!(err instanceof ThreadLabelRefusal)) throw err;
    return [err.message, err.status];
  }
};

test("the owner adding the agent's label makes it theirs; the agent adding the owner's changes nothing", () => {
  const t = setup("md-thl-by-");
  const id = t.thread("Billing research");
  t.labels.add(id, "billing", "agent");
  expect(t.labels.add(id, "Billing", "owner")).toEqual([{ name: "billing", by: "owner" }]);
  expect(t.labels.add(id, "billing", "agent")).toEqual([{ name: "billing", by: "owner" }]);
});

test("removing finds the label whatever its case; one the thread does not have is refused", () => {
  const t = setup("md-thl-remove-");
  const id = t.thread("Billing research");
  t.labels.add(id, "Billing", "owner");
  t.labels.add(id, "voice", "owner");
  expect(t.labels.remove(id, " billing ")).toEqual([{ name: "voice", by: "owner" }]);
  expect(refusal(() => t.labels.remove(id, "billing"))).toEqual(['That thread has no label "billing".', 400]);
});

test("a thread's DTO and the archived list carry its labels", () => {
  const t = setup("md-thl-dto-");
  const open = t.thread("Billing research");
  const old = t.thread("Old research");
  t.labels.add(open, "billing", "owner");
  t.labels.add(old, "voice", "agent");
  t.store.archiveThread(old);
  const threads = new ManagerThreadService({ agentStore: t.store });
  expect(threads.dto(open)?.labels).toEqual([{ name: "billing", by: "owner" }]);
  expect(threads.dto(t.thread("Unlabelled"))?.labels).toEqual([]);
  const deletion = new ThreadDeletion({ db: t.env.store.db, agentStore: t.store, canvases: new CanvasStore(t.env.store.db, t.env.dir) });
  expect(deletion.archivedThreads().map((a) => [a.id, a.labels])).toEqual([[old, [{ name: "voice", by: "agent" }]]]);
});

test("the routes add and remove a label, answering with the thread's labels", async () => {
  const t = setup("md-thl-routes-");
  const id = t.thread("Billing research");
  const hono = new Hono();
  mountAgentsRoutes(hono, { agentStore: t.store, threadLabels: t.labels } as never);
  const path = `/api/agents/manager/threads/${id}/labels`;
  const added = await postJson(hono, path, { name: "billing" });
  expect([added.status, added.body]).toEqual([200, { labels: [{ name: "billing", by: "owner" }] }]);
  const long = await postJson(hono, path, { name: "x".repeat(41) });
  expect([long.status, long.body]).toEqual([400, { error: "A label is a word or two: at most 40 characters." }]);
  expect((await postJson(hono, path, { name: 7 })).status).toBe(400);
  const missing = await postJson(hono, "/api/agents/manager/threads/thr_x/labels", { name: "billing" });
  expect([missing.status, missing.body]).toEqual([404, { error: "No such thread: thr_x." }]);
  const removed = await deleteJson(hono, `${path}/${encodeURIComponent("Billing")}`);
  expect([removed.status, removed.body]).toEqual([200, { labels: [] }]);
  expect((await deleteJson(hono, `${path}/billing`)).status).toBe(400);
});
