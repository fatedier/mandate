import { expect, test } from "bun:test";
import { Hono } from "hono";
import { mountAgentsRoutes } from "../src/server/modules/agent/agents-api.js";
import {
  runAgentCommand, type CommandHost
} from "../src/server/modules/agent/commands.js";
import { AgentUserMessageQueue } from "../src/server/modules/agent/user-message-queue.js";
import type { ScopeRuntime } from "../src/server/runtime/scope.js";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import { allMessages } from "./helpers/thread-messages.js";

/** A host whose every door is shut unless the test opens it: a command that
 *  reaches one it should not have fails the test. */
const host = (open: Partial<CommandHost> = {}): CommandHost => ({
  compact: () => { throw new Error("compact was not expected"); },
  compacting: () => false,
  stop: () => { throw new Error("stop was not expected"); },
  contextUsage: () => { throw new Error("contextUsage was not expected"); },
  ...open
});
const run = (text: string, open: Partial<CommandHost> = {}, attachments = 0) => runAgentCommand({ text, attachments }, host(open));

test("/compact: starts, or says why not; only a refusal leaves the draft", () => {
  expect(run("/compact", { compact: () => "started" })).toEqual({ taken: true, message: null });
  expect(run("/compact", { compact: () => "nothing" })).toEqual({ taken: true, message: "Nothing to compact yet." });
  expect(run("/compact", { compact: () => "running" })).toEqual({ taken: false, message: "A turn is running. Try again when it finishes." });
  expect(run("/compact", { compact: () => "compacting" })).toEqual({ taken: false, message: "Already compacting." });
});

test("/context: the measured size, or that nothing has measured it", () => {
  const usage = (inputTokens: number | null, sinceCompaction = false) => ({ contextUsage: () => ({ inputTokens, budgetTokens: 250_000, sinceCompaction }) });
  expect(run("/context", usage(34_200))).toEqual({ taken: true, message: "Context: 34.2k of 250.0k tokens" });
  expect(run("/context", usage(null, true))).toEqual({ taken: true, message: "Not measured since the compaction. The next reply measures it." });
  expect(run("/context", usage(null))).toEqual({ taken: true, message: "Not measured yet. The next reply measures it." });
  expect(run("/context", { contextUsage: () => null })).toEqual({ taken: true, message: "Not measured yet. The next reply measures it." });
});

function app(env: ReturnType<typeof freshAgentEnv>, opts: { running?: { id: string } | null; budget?: number; compacting?: () => boolean } = {}) {
  const seen = { wakes: 0, canceled: [] as string[], compacted: [] as string[] };
  const queue = new AgentUserMessageQueue({
    agentStore: env.agentStore,
    sse: { emit: () => {} },
    wakeScheduler: { wake: () => { seen.wakes += 1; return "wake-1"; }, isThreadBusy: () => false }
  });
  const hono = new Hono();
  mountAgentsRoutes(hono, {
    agentStore: env.agentStore,
    wakeScheduler: {
      wake: () => { seen.wakes += 1; return "wake-1"; },
      getRunningWakeForThread: () => opts.running ?? null,
      cancelWake: (wakeId) => { seen.canceled.push(wakeId); return { ok: true, wakeId, status: "canceled" }; }
    },
    userMessageQueue: queue,
    contextBudgetTokens: opts.budget,
    compaction: { start: (threadId) => { seen.compacted.push(threadId); return "started"; }, inFlight: () => opts.compacting?.() ?? false },
    scopes: { worker: stub<ScopeRuntime>({ verifyScopeId: (id: string | null) => (id === "f1" ? null : "worker not found") }) }
  });
  const post = (path: string, body: unknown) => hono.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { hono, seen, queue, post };
}

test("a thread's command routes: the list, a run, and nothing a message would leave", async () => {
  const env = freshAgentEnv("md-commands-thread-");
  const a = app(env, { running: { id: "wake_running" }, budget: 250_000 });
  const thread = env.agentStore.createManagerThread("Release");
  const base = `/api/agents/threads/${thread.id}/commands`;

  const list = await a.hono.request(base);
  expect(list.status).toBe(200);
  expect(((await list.json()) as { commands: Array<{ name: string }> }).commands.map((c) => c.name)).toEqual(["/compact", "/stop", "/context"]);

  const compact = await a.post(base, { text: "/compact", attachments: 0 });
  expect([compact.status, await compact.json()]).toEqual([200, { taken: true, message: null }]);
  expect(a.seen.compacted).toStrictEqual([thread.id]);

  const stop = await a.post(base, { text: "/stop", attachments: 0 });
  expect(await stop.json()).toEqual({ taken: true, message: null });
  expect(a.seen.canceled).toStrictEqual(["wake_running"]);

  const context = await a.post(base, { text: "/context", attachments: 0 });
  expect(await context.json()).toEqual({ taken: true, message: "Not measured yet. The next reply measures it." });

  // A refusal is an answer, not an error.
  const refused = await a.post(base, { text: "/compact now", attachments: 0 });
  expect([refused.status, await refused.json()]).toEqual([200, { taken: false, message: "/compact takes no text after it." }]);

  // Not a message: no row, no queued message, no wake.
  expect(allMessages(env.agentStore, thread.id)).toEqual([]);
  expect(a.queue.pendingCount(thread.id)).toBe(0);
  expect(a.seen.wakes).toBe(0);

  // An ordinary draft does not belong here, and an unknown thread is not found.
  expect((await a.post(base, { text: "/tmp/foo is broken", attachments: 0 })).status).toBe(400);
  expect((await a.post(base, {})).status).toBe(400);
  expect((await a.post("/api/agents/threads/thr_missing/commands", { text: "/stop", attachments: 0 })).status).toBe(404);
  expect((await a.hono.request("/api/agents/threads/thr_missing/commands")).status).toBe(404);

  // The personal agent's conversation is addressed the same way.
  const personal = env.agentStore.getOrCreateThread("personal", null);
  expect((await a.hono.request(`/api/agents/threads/${personal.id}/commands`)).status).toBe(200);
  expect(await (await a.post(`/api/agents/threads/${personal.id}/commands`, { text: "/context", attachments: 0 })).json())
    .toEqual({ taken: true, message: "Not measured yet. The next reply measures it." });
  // An archived thread is not open: it has no composer to run a command from.
  env.agentStore.archiveThread(thread.id);
  expect((await a.post(base, { text: "/stop", attachments: 0 })).status).toBe(404);
});

test("a worker's command routes, also before anyone has written to it", async () => {
  const env = freshAgentEnv("md-commands-worker-");
  const a = app(env, { budget: 250_000 });
  const base = "/api/agents/workers/f1/commands";
  expect((await a.hono.request(base)).status).toBe(200);
  // No conversation yet: nothing to compact, nothing running, nothing measured; and none is created.
  expect(await (await a.post(base, { text: "/compact", attachments: 0 })).json()).toEqual({ taken: true, message: "Nothing to compact yet." });
  expect(await (await a.post(base, { text: "/stop", attachments: 0 })).json()).toEqual({ taken: true, message: "Nothing is running." });
  expect(await (await a.post(base, { text: "/context", attachments: 0 })).json()).toEqual({ taken: true, message: "Not measured yet. The next reply measures it." });
  expect(a.seen.compacted).toStrictEqual([]);
  expect(env.agentStore.getThreadByScope("worker", "f1")).toBe(null);

  // Once it has one, the command reaches it.
  const thread = env.agentStore.getOrCreateThread("worker", "f1");
  await a.post(base, { text: "/compact", attachments: 0 });
  expect(a.seen.compacted).toStrictEqual([thread.id]);

  expect((await a.hono.request("/api/agents/workers/f_missing/commands")).status).toBe(404);
  expect((await a.post("/api/agents/workers/f_missing/commands", { text: "/stop", attachments: 0 })).status).toBe(404);
});
