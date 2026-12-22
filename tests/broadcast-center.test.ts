import { expect, test } from "bun:test";
import { BroadcastCenter } from "../src/server/runtime/broadcast-center.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { Analyzer } from "../src/server/modules/analysis/analyzer.js";
import { buildTmuxSnapshot } from "../src/server/platform/tmux/tmux-snapshot.js";
import type { RawTmuxState } from "../src/server/platform/tmux/tmux-types.js";
import type { SseEvent } from "../src/shared/api-contracts.js";
import { TmuxPoller } from "../src/server/runtime/tmux-poller.js";
import { FIELD_SEP } from "../src/server/platform/text/text.js";
import { emptyPlan } from "../src/shared/api/plans.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";
import type { WorkerDto } from "../src/shared/api/workers.js";
import { stub } from "./helpers/typed.js";

test("idle polls suppress duplicate snapshots but still broadcast state changes", async () => {
  const raw: RawTmuxState = {
    sessions: [{ sessionName: "fixture", sessionWindows: 1, sessionAttached: 0, created: "2026-01-01" }],
    windows: [{ sessionName: "fixture", windowId: "@1", windowIndex: 0, windowName: "worker", windowActive: true, windowPanes: 1, windowLayout: "fixture", windowZoomed: false }],
    panes: [{ sessionName: "fixture", windowId: "@1", paneId: "%1", windowIndex: 0, windowName: "worker", paneIndex: 0, paneActive: true, windowActive: true, currentPath: "/tmp", currentCommand: "zsh", paneTitle: "worker", panePid: 123, paneTty: "fixture", paneWidth: 120, paneHeight: 40, captureHash: "static", changedAt: "2026-01-01T00:00:00Z", preview: "prompt", processes: [], foregroundProcesses: [] }]
  };
  const analyzer = new Analyzer();
  const sse = new AgentSseEmitter();
  const seen: SseEvent[] = [];
  sse.addSink((event) => seen.push(event));
  const broadcaster = new BroadcastCenter({ sse } as ConstructorParameters<typeof BroadcastCenter>[0]);
  const first = buildTmuxSnapshot(raw, analyzer);
  broadcaster.snapshot(first);
  await Bun.sleep(3);
  const idle = buildTmuxSnapshot(raw, analyzer);
  expect(idle.generatedAt).not.toBe(first.generatedAt);
  broadcaster.snapshot(idle);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.data).toEqual(first);

  raw.panes[0]!.paneWidth = 90;
  const resized = buildTmuxSnapshot(raw, analyzer);
  broadcaster.snapshot(resized);
  expect(seen).toHaveLength(2);
  expect(seen[1]!.data).toEqual(resized);
  broadcaster.snapshot(resized, { force: true });
  expect(seen).toHaveLength(3);
});

test("persistent polling errors emit once and an idle recovery still reaches clients", async () => {
  const sse = new AgentSseEmitter();
  const seen: SseEvent[] = [];
  sse.addSink((event) => seen.push(event));
  // An empty in-memory tmux inventory; no commands leave the process.
  const tmuxClient: TmuxClient = { socketArgs: [], runner: {
    run: async () => ({ status: 0, signal: null, stdout: "", stderr: "" })
  } };
  const broadcaster = new BroadcastCenter({
    sse, tmuxClient, projectsStore: { listActive: () => [] }, workersStore: {}
  } as unknown as ConstructorParameters<typeof BroadcastCenter>[0]);
  let failure: string | null = null;
  const poller = new TmuxPoller({
    sse, broadcaster, tmuxClient, analyzer: new Analyzer(), captureLines: 0,
    store: { listWorkerWindowKeys: () => {
      if (failure) throw new Error(failure);
      return new Set();
    } }
  } as unknown as ConstructorParameters<typeof TmuxPoller>[0]);
  await poller.poll();
  const firstVersion = poller.getSnapshot()!.snapshotVersion!;
  await poller.poll();
  expect(poller.getSnapshot()!.snapshotVersion).toEqual({ epoch: firstVersion.epoch, revision: firstVersion.revision + 1 });
  expect(seen.filter((event) => event.event === "snapshot")).toHaveLength(1);
  failure = "tmux unavailable";
  await poller.poll();
  await poller.poll();
  expect(seen.filter((event) => event.event === "error")).toHaveLength(1);
  failure = null;
  await poller.poll();
  expect(poller.getLastError()).toBeNull();
  expect(seen.filter((event) => event.event === "snapshot")).toHaveLength(2);
  failure = "tmux unavailable";
  await poller.poll();
  expect(seen.filter((event) => event.event === "error")).toHaveLength(2);
});

test("a restored worker's plan is pushed with it; a worker that never had one pushes nothing", () => {
  const sse = new AgentSseEmitter();
  const seen: SseEvent[] = [];
  sse.addSink((event) => seen.push(event));
  const plans = new Map([["wkr_1", { ...emptyPlan("wkr_1"), conclusion: "Picked up again", updatedAt: "2026-09-27T00:00:00.000Z" }]]);
  const broadcaster = new BroadcastCenter({
    sse, getWorkerPlan: (workerId: string) => plans.get(workerId) ?? emptyPlan(workerId)
  } as unknown as ConstructorParameters<typeof BroadcastCenter>[0]);
  broadcaster.lifecycle({ type: "workerRestored", data: stub<WorkerDto>({ id: "wkr_1" }) });
  expect(seen.map((e) => e.event)).toStrictEqual(["workerRestored", "workerPlanUpdated"]);
  expect((seen[1]!.data as { plan: { conclusion: string } }).plan.conclusion).toBe("Picked up again");
  // The page's plan, as every push of one.
  expect((seen[1]!.data as { plan: { earlierWork?: unknown } }).plan.earlierWork).toBeNull();
  seen.length = 0;
  broadcaster.lifecycle({ type: "workerRestored", data: stub<WorkerDto>({ id: "wkr_2" }) });
  expect(seen.map((e) => e.event)).toStrictEqual(["workerRestored"]);
});

test("TmuxPoller reuses polled tmux windows for projectsState without spawning a second list-windows command", async () => {
  const sse = new AgentSseEmitter();
  const seen: SseEvent[] = [];
  sse.addSink((event) => seen.push(event));
  const commands: string[][] = [];
  const tmuxClient: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_cmd, args) => {
        commands.push(args);
        if (args[0] === "list-windows") {
          return {
            status: 0,
            signal: null,
            stdout: ["proj", "@1", "0", "w-1", "1", "1", "layout", "0", "1700000000"].join(FIELD_SEP) + "\n",
            stderr: ""
          };
        }
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };
  let listAllCalls = 0;
  let listByProjectCalls = 0;
  const broadcaster = new BroadcastCenter({
    sse,
    tmuxClient,
    projectsStore: {
      listActive: () => [{ id: "prj_1", name: "Proj", workingDir: "/tmp", tmuxSessionName: "proj", sortOrder: 0, createdAt: "", updatedAt: "", archivedAt: null }]
    },
    workersStore: {
      listAllActive: () => { listAllCalls += 1; return []; },
      listActiveByProject: () => { listByProjectCalls += 1; return []; }
    }
  } as unknown as ConstructorParameters<typeof BroadcastCenter>[0]);
  const poller = new TmuxPoller({
    broadcaster,
    tmuxClient,
    analyzer: new Analyzer(),
    captureLines: 0,
    store: { listWorkerWindowKeys: () => new Set() }
  } as unknown as ConstructorParameters<typeof TmuxPoller>[0]);

  await poller.poll();
  expect(commands.filter((args) => args[0] === "list-windows")).toHaveLength(1);
  expect(listAllCalls).toBe(1);
  expect(listByProjectCalls).toBe(0);
  const projectsEvent = seen.find((e) => e.event === "projectsState");
  expect(projectsEvent).toBeDefined();
  const projects = projectsEvent!.data as Array<{ id: string; tmuxStatus: string }>;
  expect(projects).toHaveLength(1);
  expect(projects[0]!.tmuxStatus).toBe("alive");
});
