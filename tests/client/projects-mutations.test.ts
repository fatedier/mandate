import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { useProjectsStore, type ProjectWorker, type Project } from "@/store/projects";
import { mockFetch } from "../helpers/fetch.js";
import { clientWorker, clientProject } from "../helpers/client-builders.js";

const initialTime = "2026-09-01T00:00:00.000Z";
const savedTime = "2026-09-02T00:00:00.000Z";
const newerTime = "2026-09-03T00:00:00.000Z";

function worker(id = "worker", overrides: Partial<ProjectWorker> = {}): ProjectWorker {
  return clientWorker(id, { projectId: "a", createdAt: initialTime, updatedAt: initialTime, ownerThreadId: null, ...overrides });
}

function project(id: string, sortOrder: number, workers: ProjectWorker[] = []): Project {
  return clientProject(id, { name: id, workingDir: `/${id}`, tmuxSessionName: id, sortOrder, createdAt: initialTime, updatedAt: initialTime, workers });
}

function deferResponses() {
  const requests: Array<{
    body: unknown;
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
  }> = [];
  mockFetch(({ init }) => new Promise<Response>((resolve, reject) => {
    requests.push({ body: JSON.parse(init!.body as string), resolve, reject });
  }));
  return requests;
}

function pinResponse(pinnedAt: string | null, updatedAt = savedTime): Response {
  return Response.json({ worker: worker("worker", { pinnedAt, updatedAt }) });
}

const state = () => useProjectsStore.getState();
const pinnedAt = () => state().byId.a!.workers.find((f) => f.id === "worker")!.pinnedAt;
const projectIds = () => state().projects.map((p) => p.id);

describe("project mutations", () => {
  let errors: ReturnType<typeof spyOn>;
  beforeEach(() => {
    state().setProjects([project("a", 10, [worker()]), project("b", 20)]);
    errors = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errors.mockRestore();
  });

  test("reorder failure restores only ordering while preserving lifecycle updates", async () => {
    const requests = deferResponses();
    const save = state().reorderProjects(["b", "a"]);
    state().addProject(project("c", -10));
    state().removeWorker("a", "worker");
    const added = worker("new-worker", { pinnedAt: newerTime });
    state().addWorker("a", added);
    requests[0]!.resolve(new Response(null, { status: 400 }));
    await save;

    expect(projectIds()).toEqual(["c", "a", "b"]);
    expect(state().projects.map((p) => p.sortOrder)).toEqual([-10, 10, 20]);
    expect(state().byId.a!.workers).toEqual([added]);
    expect(state().bySlug.a).toBe(state().byId.a);
    expect(state().reordering).toBe(false);
  });

  for (const setter of ["setProjects", "setProjectsState"] as const) {
    test(`reorder failure preserves a newer authoritative ${setter} snapshot`, async () => {
      const requests = deferResponses();
      const save = state().reorderProjects(["b", "a"]);
      const latest = [project("b", 0), { ...project("a", 1000, [worker("new-worker")]), name: "Renamed" }];
      state()[setter](latest);
      requests[0]!.resolve(new Response(null, { status: 503 }));
      await save;
      expect(state().projects).toBe(latest);
      expect(state().reordering).toBe(false);
    });
  }

  for (const status of [200, 503]) {
    test(`reorder blocks overlapping writes and permits another after HTTP ${status}`, async () => {
      const requests = deferResponses();
      const first = state().reorderProjects(["b", "a"]);
      await state().reorderProjects(["a", "b"]);
      expect(requests).toHaveLength(1);
      expect(state().reordering).toBe(true);
      expect(projectIds()).toEqual(["b", "a"]);
      requests[0]!.resolve(new Response(null, { status }));
      await first;
      const nextIds = status === 200 ? ["a", "b"] : ["b", "a"];
      const second = state().reorderProjects(nextIds);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.body).toEqual({ projectIds: nextIds });
      requests[1]!.resolve(new Response(null, { status: 200 }));
      await second;
      expect(projectIds()).toEqual(nextIds);
      expect(state().reordering).toBe(false);
    });
  }

  test("invalid reorder requests do not lock the controls or send a request", async () => {
    const requests = deferResponses();
    await state().reorderProjects(["a"]);
    await state().reorderProjects(["a", "a"]);
    expect(requests).toHaveLength(0);
    expect(state().reordering).toBe(false);
  });

  for (const failure of ["http", "network", "json"] as const) {
    test(`failed unpin restores its original timestamp and releases the lock after ${failure} failure`, async () => {
      state().setProjects([project("a", 10, [worker("worker", { pinnedAt: initialTime })])]);
      const requests = deferResponses();
      const save = state().togglePin("worker");
      if (failure === "network") requests[0]!.reject(new Error("offline"));
      else if (failure === "http") requests[0]!.resolve(new Response(null, { status: 500 }));
      else requests[0]!.resolve(new Response("invalid json"));
      await save;
      expect(pinnedAt()).toBe(initialTime);
      expect(state().pinningWorkerIds.size).toBe(0);
      const retry = state().togglePin("worker");
      expect(requests[1]!.body).toEqual({ pinned: false });
      requests[1]!.resolve(pinResponse(null));
      await retry;
      expect(pinnedAt()).toBeNull();
    });
  }

  for (const status of [200, 404]) {
    test(`pin HTTP ${status} does not restore an archived Worker`, async () => {
      const requests = deferResponses();
      const save = state().togglePin("worker");
      state().removeWorker("a", "worker");
      requests[0]!.resolve(status === 200 ? pinResponse(savedTime) : new Response(null, { status }));
      await save;
      expect(state().byId.a!.workers).toEqual([]);
      expect(state().pinningWorkerIds.size).toBe(0);
    });
  }
});
