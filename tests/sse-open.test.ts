import { afterEach, expect, test } from "bun:test";
import { Hono } from "hono";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { mountSseRoutes } from "../src/server/modules/sse/sse-routes.js";
import { readSse, type SseFrame } from "./helpers/sse.js";

const streams: Array<ReturnType<typeof readSse>> = [];
afterEach(async () => { await Promise.all(streams.splice(0).map((stream) => stream.close())); });

test("the connect burst carries the personal agent after the threads", async () => {
  const app = new Hono();
  mountSseRoutes(app, {
    sse: new AgentSseEmitter(), heartbeatMs: 60000,
    getSnapshot: () => null,
    getManagerThreads: () => [],
    getPersonalAgent: () => ({ threadId: "thr_g", name: "Jarvis", named: true, unread: false, voiceConfigured: false, lastVisibleSeq: 0, seenSeq: 0, questions: [] }),
    getProjectsState: async () => []
  });
  const stream = readSse(await app.request("/api/events"));
  streams.push(stream);
  const seen: SseFrame[] = [];
  while (seen.at(-1)?.event !== "projectsState") seen.push(await stream.next());
  expect(seen.map((frame) => frame.event)).toStrictEqual(["managerThreads", "personalAgent", "projectsState"]);
  expect(seen[1]!.data).toMatchObject({ agent: { threadId: "thr_g", name: "Jarvis" } });
});
