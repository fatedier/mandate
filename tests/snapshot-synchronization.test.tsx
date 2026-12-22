import { afterEach, beforeEach, expect, test } from "bun:test";
import { useSnapshotStore, type Snapshot } from "../src/client/store/snapshot.js";
import { attachSnapshotSseListeners } from "../src/client/lib/snapshot-sse-listeners.js";
import { SnapshotStreamEncoder } from "../src/server/modules/sse/snapshot-stream-encoder.js";
import { workspaceSnapshot } from "./helpers/workspace-snapshot.js";
import { runCleanups } from "./helpers/cleanup.js";
const original = useSnapshotStore.getState();
beforeEach(() => useSnapshotStore.setState({ ...original, snapshot: null, snapshotGeneration: 0, banner: "", connection: "idle" }, true));
afterEach(() => {
  // Unmount before the snapshot store the probe reads is reset under it.
  runCleanups();
  useSnapshotStore.setState(original, true);
});

function context() {
  const state = useSnapshotStore.getState();
  return { generation: state.snapshotGeneration, snapshot: state.snapshot };
}

function stream() {
  const source = new EventTarget() as EventSource;
  let cancelled = false;
  let desyncs = 0;
  let encoder = new SnapshotStreamEncoder();
  attachSnapshotSseListeners(source, {
    cancelled: () => cancelled, setConnection() {}, onReconnect() {}, onStreamDesync: () => { desyncs++; }
  });
  const open = () => { encoder = new SnapshotStreamEncoder(); source.dispatchEvent(new Event("open")); };
  open();
  return {
    source, open, cancel: () => { cancelled = true; }, desyncs: () => desyncs,
    send(snapshot: unknown) {
      const event = encoder.encode(snapshot);
      source.dispatchEvent(new MessageEvent(event.event, { data: event.data }));
    }
  };
}

test("stale HTTP snapshots cannot overwrite SSE or contaminate later window patches", () => {
  const s = stream();
  const initial = workspaceSnapshot(1);
  s.send(initial);
  const request = context();
  const next = workspaceSnapshot(2);
  next.sessions[0]!.windows[0]!.windowName = "first update";
  s.send(next);
  useSnapshotStore.getState().applyHttpSnapshot(initial as Snapshot, request);
  expect(useSnapshotStore.getState().snapshot).toEqual(next);
  const later = structuredClone(next);
  later.snapshotVersion = { epoch: "fixture-server", revision: 3 };
  later.sessions[1]!.windows[0]!.windowName = "second update";
  s.send(later);
  expect(useSnapshotStore.getState().snapshot).toEqual(later);
  expect(s.desyncs()).toBe(0);
});

test("a recovery patch clears the polling error even when HTTP already displayed newer state", () => {
  const s = stream();
  s.send(workspaceSnapshot());
  useSnapshotStore.getState().applyHttpSnapshot(workspaceSnapshot(2) as Snapshot, context());
  const error = () => s.source.dispatchEvent(new MessageEvent("error", { data: '{"message":"poll failed"}' }));
  error();
  expect(useSnapshotStore.getState().banner).toBe("poll failed");
  s.send(workspaceSnapshot());
  expect(useSnapshotStore.getState().banner).toBe("");
  expect(useSnapshotStore.getState().snapshot).toEqual(workspaceSnapshot(2));
  error();
  expect(useSnapshotStore.getState().banner).toBe("poll failed");
});
