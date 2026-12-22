import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { mountSseRoutes } from "../src/server/modules/sse/sse-routes.js";
import type { AgentClientMessageDto } from "../src/shared/api-contracts.js";
import { readSse, type SseFrame } from "./helpers/sse.js";

const streams: ReturnType<typeof readSse>[] = [];
afterEach(async () => { await Promise.all(streams.splice(0).map((events) => events.close())); });

function fixture() {
  const sse = new AgentSseEmitter();
  const app = new Hono();
  mountSseRoutes(app, { sse, getSnapshot: () => null, getProjectsState: async () => [], heartbeatMs: 60000 });
  const delta = (totalText: string, wakeId = "w1", threadId = "t1") => {
    // This is deliberately only the last provider fragment: the wire encoder
    // must derive ALL coalesced text from the published cumulative value.
    sse.emit("agentMessageDelta", { threadId, wakeId, deltaText: totalText.slice(-1), totalText });
  };
  const connect = async () => {
    const response = await app.request("/api/events");
    expect(response.headers.get("content-encoding")).toBeNull();
    const events = readSse(response);
    streams.push(events);
    const next = async () => (await events.next()) as SseFrame & { data: any };
    expect((await next()).event).toBe("projectsState");
    const snapshot = await next();
    expect(snapshot.event).toBe("agentMessageStreams");
    expect(await next()).toMatchObject({ event: "_hb", data: { intervalMs: 60000 } });
    return { next, snapshot };
  };
  return { sse, delta, connect };
}

function assistant(wakeId = "w1", text = "done"): AgentClientMessageDto {
  return { id: `message-${text}`, threadId: "t1", wakeId, seq: 1, role: "assistant", source: "self", sourceThreadId: null, content: { type: "assistant", text }, createdAt: "2026-09-13" };
}

test("mid-stream connections and reconnects start from the published baseline, including a paused stream", async () => {
  const h = fixture();
  h.delta("hel");
  h.delta("hello");
  const first = await h.connect();
  expect(first.snapshot?.data.streams).toEqual([{ threadId: "t1", wakeId: "w1", totalText: "hel" }]);
  h.sse.flushMessageDelta("t1", "w1");
  expect((await first.next()).data).toMatchObject({ offset: 3, deltaText: "lo" });
  const second = await h.connect();
  expect(second.snapshot?.data.streams[0].totalText).toBe("hello");
  h.delta("hello world");
  h.sse.flushMessageDelta("t1", "w1");
  for (const client of [first, second]) expect((await client.next()).data).toMatchObject({ offset: 5, deltaText: " world" });
  h.sse.emit("agentMessageAppended", { threadId: "t1", message: assistant() });
  expect(h.sse.getMessageStreams()).toEqual([]);
  expect((await h.connect()).snapshot?.data.streams).toEqual([]);
});
