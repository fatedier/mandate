import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { mountSseRoutes } from "../src/server/modules/sse/sse-routes.js";
import { workspaceSnapshot } from "./helpers/workspace-snapshot.js";
import { readSse, type SseFrame } from "./helpers/sse.js";

const streams: Array<ReturnType<typeof readSse>> = [];
afterEach(async () => { await Promise.all(streams.splice(0).map((stream) => stream.close())); });

function fixture(initial: unknown = workspaceSnapshot()) {
  let snapshot = initial;
  const sse = new AgentSseEmitter();
  const app = new Hono();
  mountSseRoutes(app, { sse, getSnapshot: () => snapshot, getProjectsState: async () => [], heartbeatMs: 60000 });
  return {
    sse,
    cache(value: unknown) { snapshot = value; },
    publish(value: unknown) { snapshot = value; sse.emit("snapshot", value); },
    async connect() {
      const response = await app.request("/api/events");
      expect(response.headers.get("content-encoding")).toBeNull();
      const stream = readSse(response);
      streams.push(stream);
      const next = (): Promise<SseFrame & { data: any }> => stream.next();
      const nextSnapshot = async (): Promise<SseFrame & { data: any }> =>
        (await stream.until((frame) => ["snapshot", "snapshotFull", "snapshotPatch"].includes(frame.event))).found;
      return { next, nextSnapshot, close: stream.close };
    }
  };
}

test("snapshots go out whole, then as patches, and queued bootstrap does not lose live updates", async () => {
  const h = fixture();
  const current = await h.connect();
  const next = workspaceSnapshot(2);
  next.sessions[0]!.windows[0]!.windowName = "changed";
  h.publish(next);
  expect((await current.nextSnapshot()).event).toBe("snapshotFull");
  const patch = await current.nextSnapshot();
  expect(patch.event).toBe("snapshotPatch");
  expect(patch.data.windows).toHaveLength(1);
  h.sse.emit("agentMessageDelta", { threadId: "t1", wakeId: "w1", totalText: "reply", deltaText: "reply" });
  expect((await current.next()).event).toBe("agentMessagePatch");
  await current.close();
  expect(h.sse.sinkCount).toBe(0);
});
