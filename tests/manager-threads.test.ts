import { expect, test } from "bun:test";
import { freshAgentEnv } from "./helpers/fixtures.js";
import { toolContext } from "./helpers/typed.js";
import { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import {
  ManagerThreadService, startManagerThreadBroadcast
} from "../src/server/modules/agent/manager-threads.js";
import { buildNameThreadTool } from "../src/server/modules/agent/tools/thread-tools.js";

test("rename / nameByAgent / markSeen publish managerThreadUpdated; a name kept or refused does not", () => {
  const env = freshAgentEnv("md-mt-pub-");
  const sse = new AgentSseEmitter();
  const seen: unknown[] = [];
  sse.addSink((e) => { if (e.event === "managerThreadUpdated") seen.push(e.data); });
  const svc = new ManagerThreadService({ agentStore: env.agentStore, sse });
  const t = env.agentStore.createManagerThread();
  expect(svc.nameByAgent(t.id, "Release")).toEqual({ kind: "named", title: "Release" });
  expect(svc.nameByAgent(t.id, " Release ")).toEqual({ kind: "same", title: "Release" });
  expect(svc.nameByAgent(t.id, "Other")).toEqual({ kind: "renamed", title: "Other", previous: "Release" });
  expect(svc.nameByAgent(t.id, "")).toEqual({ error: "title must be 1-80 characters on one line" });
  expect(svc.rename(t.id, "Mine")).toMatchObject({ title: "Mine" });
  expect(svc.nameByAgent(t.id, "Theirs")).toEqual({ kind: "user", title: "Mine" });
  expect(svc.rename(t.id, "")).toEqual({ error: "title must be 1-80 characters on one line" });
  expect(svc.markSeen(t.id, 5)).toMatchObject({ seenSeq: 5 });
  expect(svc.rename("thr_missing", "x")).toEqual({ error: "thread not found" });
  expect(svc.nameByAgent("thr_missing", "x")).toEqual({ error: "thread not found" });
  expect(seen.length).toBe(4);
});

test("broadcast: a manager thread's message or wake re-publishes its DTO once, after the event", async () => {
  const env = freshAgentEnv("md-mt-bc-");
  // Opened before the service: its creation is not what this test counts.
  const t = env.agentStore.createManagerThread("T");
  const sse = new AgentSseEmitter();
  const order: string[] = [];
  sse.addSink((e) => order.push(e.event === "managerThreadUpdated" ? `updated:${(e.data as { thread: { id: string } }).thread.id}` : e.event));
  const svc = new ManagerThreadService({ agentStore: env.agentStore, sse });
  const stop = startManagerThreadBroadcast({ sse, service: svc, agentStore: env.agentStore });
  const w = env.agentStore.getOrCreateThread("worker", "wkr_x");
  const m = env.agentStore.appendMessage({ threadId: t.id, role: "user", source: "user", content: { type: "text", text: "hi" } });
  sse.emit("agentMessageAppended", { threadId: t.id, message: m });
  sse.emit("agentWakeStarted", { threadId: w.id, wakeId: "wk_1", reason: "user", startedAt: "2026-09-29T10:00:00.000Z", scope: "worker", scopeId: "wkr_x" });
  await Promise.resolve();
  expect(order).toStrictEqual(["agentMessageAppended", "agentWakeStarted", `updated:${t.id}`]);
  stop();
  sse.emit("agentMessageAppended", { threadId: t.id, message: m });
  await Promise.resolve();
  expect(order.filter((e) => e.startsWith("updated")).length).toBe(1);
});

// The manager names a thread in its first reply and renames it when the
// user moves it on to another task; a name the user set stays.
test("name_thread: names the thread, renames it when the task changes, and keeps a name the user set", async () => {
  const env = freshAgentEnv("md-mt-tool-");
  const sse = new AgentSseEmitter();
  const published: string[] = [];
  sse.addSink((e) => { if (e.event === "managerThreadUpdated") published.push((e.data as { thread: { title: string } }).thread.title); });
  const svc = new ManagerThreadService({ agentStore: env.agentStore, sse });
  const tool = buildNameThreadTool(svc);
  const t = env.agentStore.createManagerThread();
  const ctx = toolContext({ threadId: t.id, wakeId: "wk" });
  const title = () => env.agentStore.getThreadById(t.id)?.title;
  expect(await tool.handler({ title: "Research project-1 PR 48" }, ctx)).toBe('Named this thread "Research project-1 PR 48".');
  expect(await tool.handler({ title: "Research project-1 PR 48" }, ctx)).toBe('This thread is already named "Research project-1 PR 48".');
  expect(await tool.handler({ title: "Research project-1 Issue 72" }, ctx)).toBe('Renamed this thread "Research project-1 Issue 72" (was "Research project-1 PR 48").');
  expect(title()).toBe("Research project-1 Issue 72");
  // The user renames it: from then on the manager's names change nothing.
  svc.rename(t.id, "Issue 72 code reading");
  expect(await tool.handler({ title: "project-1 Export API v2" }, ctx)).toBe('The user named this thread "Issue 72 code reading"; it stays.');
  expect(title()).toBe("Issue 72 code reading");
  // Each change reached the sidebar once; a repeat or a refusal did not.
  expect(published).toStrictEqual(["Research project-1 PR 48", "Research project-1 Issue 72", "Issue 72 code reading"]);
});

test("broadcast: a thread opened outside the service is published once; one it creates, once too", () => {
  const env = freshAgentEnv("md-mt-pub-created-");
  const sse = new AgentSseEmitter();
  const seen: string[] = [];
  sse.addSink((e) => { if (e.event === "managerThreadUpdated") seen.push((e.data as { thread: { title: string } }).thread.title); });
  const svc = new ManagerThreadService({ agentStore: env.agentStore, sse });
  const stop = startManagerThreadBroadcast({ sse, service: svc, agentStore: env.agentStore });
  // A worker created with no thread gets one named after it.
  env.agentStore.createManagerThread("EvictHook");
  svc.create("Release project-1 3.21");
  stop();
  env.agentStore.createManagerThread("after");
  expect(seen).toStrictEqual(["EvictHook", "Release project-1 3.21"]);
});
