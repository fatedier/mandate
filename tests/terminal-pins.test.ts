import { afterEach, expect, test } from "bun:test";
import os from "node:os";
import { Hono } from "hono";
import { MandateStore } from "../src/server/app/store.js";
import { onHttpError } from "../src/server/app/http-app.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { SessionService } from "../src/server/modules/sessions/session-service.js";
import { initializeSessionsSchema } from "../src/server/modules/sessions/schema.js";
import { TerminalPinStore } from "../src/server/modules/sessions/terminal-pins-store.js";
import { mountTerminalRoutes } from "../src/server/modules/sessions/terminal-routes.js";
import { tmuxNewSession } from "../src/server/platform/tmux/tmux.js";
import type { RawTmuxPane, RawTmuxState } from "../src/server/platform/tmux/tmux-types.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";
import type { CommandResult, CommandRunOptions } from "../src/server/platform/process/command-runner.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import { startFakeTmuxServer, type FakeTmuxServer } from "./helpers/fake-tmux.js";
import { deleteJson, getJson, postJson, putJson } from "./helpers/test-app.js";
import { tempDir } from "./helpers/temp.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function freshStore(): MandateStore {
  const store = new MandateStore(tempDir("md-terminal-pins-"));
  initializeSessionsSchema(store.db);
  cleanups.push(() => store.db.close());
  return store;
}

function pane(paneId: string, pid: number, over: Partial<RawTmuxPane> = {}): RawTmuxPane {
  return {
    sessionName: "work", windowId: "@1", paneId, windowIndex: 0, windowName: "main", paneIndex: 0,
    paneActive: true, windowActive: true, currentPath: "/home/dev/work", currentCommand: "zsh",
    paneTitle: "", panePid: pid, paneTty: "/dev/ttys001", paneWidth: 120, paneHeight: 40,
    captureHash: "h", changedAt: "2026-11-13T00:00:00.000Z", preview: "", processes: [], foregroundProcesses: [],
    ...over
  };
}

function raw(panes: RawTmuxPane[]): RawTmuxState {
  return {
    sessions: [],
    windows: [{ sessionName: "work", windowId: "@1", windowIndex: 0, windowName: "main", windowActive: true, windowPanes: panes.length, windowLayout: "", windowZoomed: false }],
    panes
  };
}

/** A tmux whose `list-panes -a` answers as `listPanes` says, else as the fake. */
function tmuxWith(tmux: FakeTmuxServer, listPanes?: () => CommandResult): TmuxClient {
  if (!listPanes) return tmux.client;
  return {
    socketArgs: [],
    runner: {
      run: async (binary: string, args: string[], opts?: CommandRunOptions) =>
        args.includes("list-panes") && args.includes("-a") ? listPanes() : tmux.client.runner!.run(binary, args, opts)
    }
  };
}

async function appWith(state: () => RawTmuxState | null, listPanes?: () => CommandResult) {
  const store = freshStore();
  const tmux: FakeTmuxServer = startFakeTmuxServer();
  cleanups.push(() => tmux.cleanup());
  const client = tmuxWith(tmux, listPanes);
  const events: string[] = [];
  const pins = new TerminalPinStore(store.db);
  const app = new Hono();
  app.onError(onHttpError);
  mountTerminalRoutes(app, {
    sessions: new SessionService({ projects: new ProjectsStore(store.db), tmuxClient: client, getRawState: state }),
    tmuxClient: client,
    pins,
    sse: { emit: (event: string) => { events.push(event); } },
    getRawState: state,
    openShell: async () => ({ paneId: "%70", pid: 7070 }),
    refreshState: async () => {}
  });
  return { app, pins, events, tmux };
}

test("GET /api/terminals lists sessions with title and pid and drops stale pins", async () => {
  const state = raw([
    pane("%1", 101, { currentCommand: "codex", paneTitle: "Catalogue import" }),
    pane("%2", 102, { paneIndex: 1, paneTitle: os.hostname() }),
    pane("%3", 103, { paneIndex: 2, paneTitle: os.hostname().split(".")[0] })
  ]);
  const { app, pins, tmux, events } = await appWith(() => state);
  await tmuxNewSession("work", "/home/dev/work", tmux.client);
  const [livePane, livePid] = tmux.answer(["list-panes", "-a", "-F", "#{pane_id} #{pane_pid}"]).stdout.trim().split(" ");
  pins.add(livePane!, Number(livePid));
  pins.add("%9", 909);

  const r = await getJson(app, "/api/terminals");
  expect(r.status).toBe(200);
  const panes = r.body.sessions[0].windows[0].panes;
  expect(panes.map((p: any) => [p.paneId, p.title, p.pid])).toEqual([["%1", "Catalogue import", 101], ["%2", null, 102], ["%3", null, 103]]);
  expect(r.body.pins.map((p: any) => p.paneId)).toEqual([livePane]);
  // The cleanup told the other devices, once; a read that drops nothing is silent.
  expect(events).toEqual([SSE_EVENTS.terminalPinsChanged]);
  await getJson(app, "/api/terminals");
  expect(events).toHaveLength(1);
});

test("tmux refusing the connection is not tmux having no panes: every pin stays", async () => {
  const { app, pins } = await appWith(() => raw([]), () => ({ status: 1, signal: null, stdout: "", stderr: "error connecting to /tmp/tmux-501/default (Permission denied)" }));
  pins.add("%1", 101);
  expect((await getJson(app, "/api/terminals")).body.pins.map((p: any) => p.paneId)).toEqual(["%1"]);
});

test("pin and unpin broadcast terminalPinsChanged; pinning a pane that is not live is a 404", async () => {
  const state = raw([pane("%1", 101)]);
  const { app, events } = await appWith(() => state);

  const pinned = await postJson(app, "/api/terminals/pins", { paneId: "%1", pid: 101 });
  expect(pinned.status).toBe(200);
  expect(pinned.body.pins.map((p: any) => p.paneId)).toEqual(["%1"]);
  expect(events).toEqual([SSE_EVENTS.terminalPinsChanged]);

  expect(await postJson(app, "/api/terminals/pins", { paneId: "%9", pid: 1 })).toEqual({ status: 404, body: { error: "pane not found" } });
  expect(await postJson(app, "/api/terminals/pins", { paneId: "%1", pid: 5 })).toEqual({ status: 404, body: { error: "pane not found" } });
  expect((await postJson(app, "/api/terminals/pins", { paneId: 1 })).status).toBe(400);
  expect(events).toHaveLength(1);

  const unpinned = await deleteJson(app, "/api/terminals/pins/%251");
  expect(unpinned).toEqual({ status: 200, body: { pins: [] } });
  expect(events).toHaveLength(2);
  expect(await deleteJson(app, "/api/terminals/pins/%251")).toEqual({ status: 404, body: { error: "pin not found" } });
});


test("PUT /api/terminals/pins/order sets the order, answers the list and broadcasts once it changed", async () => {
  const { app, pins, events } = await appWith(() => raw([pane("%1", 101), pane("%2", 102, { paneIndex: 1 })]));
  pins.add("%1", 101);
  pins.add("%2", 102);
  const order = { pins: [{ paneId: "%2", pid: 102 }, { paneId: "%1", pid: 101 }] };
  const moved = await putJson(app, "/api/terminals/pins/order", order);
  expect(moved.status).toBe(200);
  expect(moved.body.pins.map((p: any) => [p.paneId, p.pid])).toEqual([["%2", 102], ["%1", 101]]);
  expect(events).toEqual([SSE_EVENTS.terminalPinsChanged]);
  expect((await putJson(app, "/api/terminals/pins/order", order)).status).toBe(200);
  expect(events).toHaveLength(1);
  expect(await putJson(app, "/api/terminals/pins/order", { pins: "x" })).toEqual({ status: 400, body: { error: "pins must be a list of { paneId, pid }" } });
  expect(await putJson(app, "/api/terminals/pins/order", { pins: [{ paneId: "%1" }] })).toEqual({ status: 400, body: { error: "pins must be a list of { paneId, pid }" } });
  expect(await putJson(app, "/api/terminals/pins/order", "{")).toEqual({ status: 400, body: { error: "invalid JSON" } });
  expect(events).toHaveLength(1);
});
