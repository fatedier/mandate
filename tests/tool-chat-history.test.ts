import { expect, test } from "bun:test";
import { buildChatHistoryTools } from "../src/server/modules/agent/tools/chat-history.js";
import { ToolDispatcher, ToolRegistry, type ToolContext } from "../src/server/modules/agent/tool-registry.js";
import type { AgentMessage } from "../src/server/modules/agent/agent-store.js";
import { seedWorker, seedProject } from "./helpers/fixtures.js";
import { historyEnv } from "./helpers/history-env.js";
import { toolContext } from "./helpers/typed.js";
/** A worker caller's scope. The chat-history tools read only the caller's
 *  thread and wake ids; the roots are here for the type. */
const workerScope: ToolContext["scope"] = { kind: "worker", worker: { workingDir: null }, project: { workingDir: "/alpha" } };

function setup(scope: "manager" | "worker" = "manager") {
  const env = historyEnv();
  const tools = buildChatHistoryTools({ db: env.store.db, scope });
  const historyTool = tools.find((tool) => tool.name === "chat_history")!;
  const search = {
    ...historyTool,
    handler: (args: Record<string, unknown>, ctx: ToolContext) =>
      historyTool.handler({ action: "search", ...args } as never, ctx)
  };
  const read = {
    ...historyTool,
    handler: (args: Record<string, unknown>, ctx: ToolContext) =>
      historyTool.handler({ action: "read", ...args } as never, ctx)
  };
  return { ...env, tools, historyTool, search, read };
}

test("chat_history worker schema omits project/worker filters, rejects threadId on search, and allows threadId+seq on read", async () => {
  const env = setup("worker");
  expect(env.tools.map((t) => t.name)).toEqual(["chat_history"]);
  expect(env.historyTool.parameters.safeParse({
    action: "search",
    query: "meta version",
    includeOwnThread: true,
    threadId: null,
    seq: null
  }).success).toBe(true);
  expect(env.historyTool.parameters.safeParse({
    action: "search",
    projectId: env.projectId,
    query: "meta version"
  }).success).toBe(false);
  expect(env.historyTool.parameters.safeParse({
    action: "search",
    query: "meta version",
    workerId: env.workerId
  }).success).toBe(false);
  expect(env.historyTool.parameters.safeParse({
    action: "search",
    query: "meta version",
    threadId: env.thread.id
  }).success).toBe(false);
  expect(env.historyTool.parameters.safeParse({
    action: "read",
    threadId: env.thread.id,
    seq: 3,
    query: null
  }).success).toBe(true);

  // Action-specific required fields fail ToolDispatcher with isError: true.
  const registry = new ToolRegistry();
  registry.register(env.historyTool);
  const dispatcher = new ToolDispatcher(registry);
  const ctx = toolContext({ threadId: env.thread.id, wakeId: "wake-val", scope: workerScope });
  expect(await dispatcher.dispatch({ toolCallId: "c1", toolName: "chat_history", args: { action: "search", query: "a" } }, ctx))
    .toMatchObject({ isError: true });
  expect(await dispatcher.dispatch({ toolCallId: "c2", toolName: "chat_history", args: { action: "read", threadId: env.thread.id } }, ctx))
    .toMatchObject({ isError: true });
  expect(await dispatcher.dispatch({ toolCallId: "c3", toolName: "chat_history", args: { action: "read", seq: 1 } }, ctx))
    .toMatchObject({ isError: true });
});

test("chat_history_search backfills recent unindexed rows before old migration history", async () => {
  const env = setup();
  const oldMessages: AgentMessage[] = [];
  for (let i = 0; i < 12; i += 1) {
    oldMessages.push(env.agentStore.appendMessage({
      threadId: env.thread.id,
      role: "user",
      source: "user",
      content: { type: "text", text: `old migration filler ${i}` }
    }));
  }
  const recent = env.agentStore.appendMessage({
    threadId: env.thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "recent migration backfill needle" }
  });
  for (const [index, message] of oldMessages.entries()) {
    const at = `2020-01-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`;
    env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(at, message.id);
  }
  const recentAt = new Date().toISOString();
  env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(recentAt, recent.id);
  env.store.db.prepare("delete from agent_message_search_entries").run();
  env.store.db.prepare("delete from agent_message_search_skipped").run();

  const result = await env.search.handler({
    projectId: env.projectId,
    query: "recent migration backfill",
    limit: 1
  }, toolContext({ threadId: env.caller.id, wakeId: "wake-backfill" }));

  expect((result as any).threads).toHaveLength(1);
  expect((result as any).threads[0].hits[0].snippet).toContain("recent migration backfill needle");
});

// One message is from before the project was created, one from after; the
// explicit since reaches back before both.
const projectLifetimeRanges: { name: string; timeRange: { preset: "projectLifetime"; since?: string } }[] = [
  { name: "starts at project creation", timeRange: { preset: "projectLifetime" } },
  { name: "clamps explicit since to project creation", timeRange: { preset: "projectLifetime", since: "2026-01-01T00:00:00.000Z" } }
];

test.each(projectLifetimeRanges)("chat_history_search projectLifetime $name", async ({ timeRange }) => {
  const env = setup();
  const beforeProject = env.agentStore.appendMessage({
    threadId: env.thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "preproject checkpoint fossil" }
  });
  const afterProject = env.agentStore.appendMessage({
    threadId: env.thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "postproject checkpoint fossil" }
  });
  const projectCreatedAt = "2026-03-01T00:00:00.000Z";
  env.store.db.prepare("update projects set created_at = ? where id = ?")
    .run(projectCreatedAt, env.projectId);
  for (const [id, at] of [
    [beforeProject.id, "2026-02-01T00:00:00.000Z"],
    [afterProject.id, "2026-03-02T00:00:00.000Z"]
  ] as const) {
    env.store.db.prepare("update agent_messages set created_at = ? where id = ?").run(at, id);
    env.store.db.prepare("update agent_message_search_entries set message_created_at = ? where message_id = ?")
      .run(at, id);
  }

  const result = await env.search.handler({
    projectId: env.projectId,
    query: "checkpoint fossil",
    timeRange,
    snippetsPerThread: 5
  }, toolContext({ threadId: env.caller.id, wakeId: "wake-lifetime" }));
  const snippets = (result as any).threads.flatMap((r: any) => r.hits.map((h: any) => h.snippet)).join("\n");
  expect(snippets).toContain("postproject");
  expect(snippets).not.toContain("preproject");
  expect((result as any).timeRange.since).toBe(projectCreatedAt);
});

test("chat_history_read filters secrets and raw tool payloads, and a worker reads only its own project", async () => {
  const env = setup();
  env.agentStore.appendMessage({
    threadId: env.thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "Use api_key=sk-supersecret123456789 and OPENAI_API_KEY=sk-openaiStandalone123456 plus OPENAI_API_KEY=\"quotedStandaloneSecret123456\" plus sk-standaloneSecret123456 while debugging attachments", attachments: [{
      type: "image",
      id: "img-1",
      mediaType: "image/png",
      data: "base64-secret",
      sizeBytes: 12
    }] }
  });
  env.agentStore.appendMessage({
    threadId: env.thread.id,
    role: "assistant",
    source: "manager",
    content: {
      type: "assistant",
      text: "I will inspect the config.",
      toolCalls: [{ toolCallId: "tc-1", toolName: "read_file", args: { token: "sk-toolargsecret12345" } }]
    }
  });
  env.agentStore.appendMessage({
    threadId: env.thread.id,
    role: "tool",
    source: "self",
    content: {
      type: "tool_result",
      toolCallId: "tc-1",
      toolName: "read_file",
      result: { secret: "raw-tool-result-secret" }
    }
  });

  const result = await env.search.handler({
    projectId: env.projectId,
    query: "debugging attachments",
    includeOwnThread: true
  }, toolContext({ threadId: env.caller.id, wakeId: "wake-redact" }));
  const hit = (result as any).threads[0].hits[0];
  expect(hit.snippet).toContain("[REDACTED]");
  expect(hit.snippet).not.toContain("sk-supersecret");
  expect(hit.snippet).not.toContain("sk-openaiStandalone");
  expect(hit.snippet).not.toContain("quotedStandaloneSecret");
  expect(hit.snippet).not.toContain("sk-standaloneSecret");
  expect(hit.redactions).toContain("secret");
  expect(hit.redactions).toContain("attachments_filtered");

  const at = { threadId: (result as any).threads[0].id, seq: hit.seq };
  const readResult = await env.read.handler({
    ...at,
    includeTools: true,
    limitAfter: 5
  }, toolContext({ threadId: env.caller.id, wakeId: "wake-redact" }));
  const text = (readResult as any).messages.map((m: any) => m.content.text).join("\n");
  expect(text).toContain("[REDACTED]");
  expect(text).not.toContain("sk-supersecret");
  expect(text).not.toContain("sk-openaiStandalone");
  expect(text).not.toContain("quotedStandaloneSecret");
  expect(text).not.toContain("sk-standaloneSecret");
  expect(text).not.toContain("sk-toolargsecret");
  expect(text).not.toContain("raw-tool-result-secret");

  // Any manager reads it (a handle once bound a read to its caller); a
  // worker of another project does not.
  const otherManager = env.agentStore.createManagerThread("Another");
  expect(((await env.read.handler(at, toolContext({ threadId: otherManager.id, wakeId: "wake-other" }))) as any).thread.id).toBe(at.threadId);
  const beta = seedProject(env.projects, { name: "Beta", workingDir: "/beta", tmuxSessionName: "beta" });
  const elsewhere = env.agentStore.getOrCreateThread("worker", seedWorker(env.workers, beta, { name: "Billing", tmuxWindowName: "billing" }));
  await expect(env.read.handler(at, toolContext({ threadId: elsewhere.id, wakeId: "wake-elsewhere", scope: workerScope })))
    .rejects.toThrow(/thread_out_of_scope/);
});
