import { expect, test } from "bun:test";
import { buildNotifyTool } from "../src/server/modules/notifications/notify-tool.js";
import type { NotifyRequest } from "../src/server/modules/notifications/notification-service.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { stub, toolContext } from "./helpers/typed.js";

// The personal agent tells the user something outside its conversation with
// `notify`; nobody else has it.

type Thread = { id: string; archivedAt: string | null; scope: string };

function tool(options: { line?: string; notSent?: "channel"; threads?: Record<string, Thread>; workers?: Record<string, { id: string; ownerThreadId: string | null }> } = {}) {
  const seen: NotifyRequest[] = [];
  const notify = buildNotifyTool({
    service: { notify: async (request) => { seen.push(request); return { line: options.line ?? "Sent to: Phone.", ...(options.notSent ? { notSent: options.notSent } : {}) }; } },
    agentStore: { getThreadById: (id: string) => (options.threads?.[id] ?? null) as never },
    workersStore: { getById: (id: string) => (options.workers?.[id] ?? null) as never }
  });
  const call = (args: Record<string, unknown>) => notify.handler(args as never, toolContext());
  return { notify, call, seen };
}

const base = { title: "Login fix needs your call", text: "The manager asks whether the migration test may use staging." };

test("notify is in the personal agent's tools and in no other scope's, subagents included", () => {
  const env = freshStoresEnv("md-notify-scopes-");
  const runtime = testAgentRuntime(env, { notifications: stub({ notify: async () => ({ line: "Sent to: Phone." }), channelChoices: () => [] }) });
  try {
    const names = (scope: "personal" | "manager" | "worker" | "subagent") => runtime.scopes[scope].toolDefinitions.map((t) => t.name);
    expect(names("personal")).toContain("notify");
    expect(names("manager")).not.toContain("notify");
    expect(names("worker")).not.toContain("notify");
    expect(names("subagent")).not.toContain("notify");
  } finally {
    runtime.dispose();
  }
});

test("a channel it cannot name is an error, so the call shows as failed", async () => {
  const t = tool({ line: "No channel named \"Phon\". Channels: Browser, Phone.", notSent: "channel" });
  expect(await t.call({ ...base, channels: ["Phon"] })).toEqual({ error: "No channel named \"Phon\". Channels: Browser, Phone." });
});

test("a worker id links to its owner's page with ?worker; without an owner, Projects", async () => {
  const t = tool({ workers: { wkr_w: { id: "wkr_w", ownerThreadId: "thr_a" }, wkr_lone: { id: "wkr_lone", ownerThreadId: null } } });
  await t.call({ ...base, workerId: "wkr_w", level: "news" });
  await t.call(t.notify.parameters.parse({ ...base, workerId: "wkr_lone", level: null, threadId: null, channels: null }) as Record<string, unknown>);
  expect(t.seen.map((r) => [r.matter, r.level])).toEqual([
    [{ key: "worker:wkr_w", link: "/threads/thr_a?worker=wkr_w" }, "news"],
    [{ key: "worker:wkr_lone", link: "/projects" }, "needs_you"]
  ]);
});

test("an unknown or archived thread, or an unknown worker, is refused", async () => {
  const t = tool({ threads: { thr_old: { id: "thr_old", archivedAt: "2026-10-01T00:00:00.000Z", scope: "manager" } } });
  expect(await t.call({ ...base, threadId: "thr_none" })).toEqual({ error: "No open thread thr_none." });
  expect(await t.call({ ...base, threadId: "thr_old" })).toEqual({ error: "No open thread thr_old." });
  expect(await t.call({ ...base, workerId: "wkr_none" })).toEqual({ error: "No worker wkr_none." });
  expect(t.seen).toStrictEqual([]);
});
