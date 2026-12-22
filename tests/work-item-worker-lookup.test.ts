import { expect, test, beforeEach, afterEach } from "bun:test";
import { Hono } from "hono";
import { Database } from "bun:sqlite";
import { initializeProjectsSchema } from "../src/server/modules/projects/schema.js";
import { initializeWorkersSchema } from "../src/server/modules/workers/schema.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { WorkersStore } from "../src/server/modules/workers/workers-store.js";
import { WorkItemStore, type WorkItem } from "../src/server/modules/agent/work-item-store.js";
import { WorkItemChangeEmitter } from "../src/server/modules/agent/work-item-events.js";
import { registerWorkItemsRoutes } from "../src/server/modules/agent/work-items-routes.js";
import { broadcastWorkItemCreated } from "../src/server/modules/agent/work-item-created-broadcast.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { toWorkItemDto } from "../src/server/modules/agent/work-item-dto.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { attachSnapshotSseListeners } from "../src/client/lib/snapshot-sse-listeners.js";
import { useWorkItemsStore } from "../src/client/store/work-items.js";
import type { WorkItemDto } from "../src/shared/api/work-items.js";
import { mockFetch } from "./helpers/fetch.js";
import { seedProject } from "./helpers/fixtures.js";

/** A real server — real schema, real stores, real routes, real SSE emitter —
 *  with the client's fetch pointed at it. Nothing here hand-writes a payload:
 *  what the client store receives is what the route actually serialises. */
function setup() {
  const db = new Database(":memory:");
  initializeProjectsSchema(db);
  initializeWorkersSchema(db);
  initializeAgentSchema(db);
  const changes = new WorkItemChangeEmitter();
  const projects = new ProjectsStore(db);
  const workers = new WorkersStore(db, changes);
  const workStore = new WorkItemStore(db, changes);
  const sse = new AgentSseEmitter({ workItemUpdateThrottleMs: 1 });

  const app = new Hono();
  registerWorkItemsRoutes(app, { workStore, sse });
  const unsubscribe = broadcastWorkItemCreated({ workStore, workersStore: workers, sse });

  // The client's own EventSource plumbing, fed by the server's own emitter.
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, {
    cancelled: () => false,
    setConnection: () => {},
    onReconnect: () => {}
  });
  sse.addSink((e) => {
    source.dispatchEvent(new MessageEvent(e.event, { data: JSON.stringify(e.data) }));
  });

  mockFetch(({ url, init }) => app.request(url, init));

  const projectId = seedProject(projects, { name: "p", workingDir: "/tmp/p", tmuxSessionName: "p" });
  const newWorker = (name: string) =>
    workers.insert({
      projectId, name, mode: "shared-cwd", branch: null, baseRef: null,
      worktreePath: null, tmuxWindowName: name, ownership: "app"
    });

  return { db, workStore, projectId, newWorker, unsubscribe, sse };
}

function resetClientStore() {
  useWorkItemsStore.setState({
    ...useWorkItemsStore.getInitialState(),
    items: new Map()
  }, true);
}

function itemsFor(workerId: string): WorkItemDto[] {
  return [...useWorkItemsStore.getState().items.values()].filter((i) => i.workerId === workerId);
}

beforeEach(resetClientStore);
afterEach(() => {
  resetClientStore();
});

// ── the fetch fallback ───────────────────────────────────────────────────

// ── the route itself ─────────────────────────────────────────────────────

test("GET /api/work-items?workerId returns its one item, whatever list limit travels with it", async () => {
  const { newWorker, unsubscribe } = setup();
  try {
    // A lookup that lost its workerId would find a worker made before or after it.
    newWorker("before");
    const workerId = newWorker("filtered");
    newWorker("after");
    const res = await fetch(`/api/work-items?workerId=${workerId}&limit=1`);
    expect(res.status).toBe(200);
    const body = await res.json() as { items: WorkItemDto[] };
    expect(body.items.length).toBe(1);
    expect(body.items[0]!.workerId).toBe(workerId);
  } finally {
    unsubscribe();
  }
});

// ── created / updated over SSE ───────────────────────────────────────────

test("created then updated then re-fetched is still exactly one item", async () => {
  const { db, newWorker, workStore, unsubscribe, sse } = setup();
  try {
    const workerId = newWorker("dedupe");

    writeItem(db, workStore, sse, workerId, "Updated.");
    await useWorkItemsStore.getState().fetchByWorker(workerId);

    const held = itemsFor(workerId);
    expect(held.length).toBe(1);
    expect(held[0]!.title).toBe("Updated.");
  } finally {
    unsubscribe();
  }
});

// ── HTTP against SSE ─────────────────────────────────────────────────────

/** What a server-side writer does to an item: change the row, then push it.
 *  The title stands in for whatever changed: no production writer renames an
 *  item now, but the client keeps the later copy whatever the field. */
function retitle(db: Database, workStore: WorkItemStore, workerId: string, title: string): WorkItem {
  db.prepare("update work_items set title = ? where worker_id = ?").run(title, workerId);
  return workStore.touch(workStore.getByWorker(workerId)!.id)!;
}

function writeItem(db: Database, workStore: WorkItemStore, sse: AgentSseEmitter, workerId: string, title: string): void {
  sse.emit(SSE_EVENTS.workItemUpdated, { item: toWorkItemDto(retitle(db, workStore, workerId, title)) });
}
