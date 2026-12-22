import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { freshStoresEnv, withTempDataDir } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";
import { onCleanup } from "./helpers/cleanup.js";
import { SIDE_CHAT_BOUNDARY, SIDE_CHAT_REFUSED } from "../src/server/modules/side-chat/side-chat-texts.js";
import { CALL_TOOL_NAME } from "../src/shared/deferred-tools.js";
import type { McpService } from "../src/server/modules/mcp/mcp-service.js";
import { personalAgentDir } from "../src/server/platform/fs/resources.js";
import { BackgroundTaskStore } from "../src/server/modules/agent/background-task-store.js";
import { agentRoleOf, agentRoleWhere } from "../src/server/modules/activity/ledger-roles.js";
import { seedCall } from "./helpers/ledger-seed.js";

// A side chat is offered the personal agent's tools exactly (the prompt
// cache of the main conversation keys on them too) and refuses at the call
// what it may not do. Its background commands are its own; nothing addressed
// to the personal agent reaches it.

function setup(overrides: { mcp?: McpService } = {}) {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-side-scope-");
  const runtime = testAgentRuntime(env, {
    commandRunner: testShellRunner(tempDir("shell-home-")),
    ...(overrides.mcp ? { mcp: overrides.mcp } : {})
  });
  onCleanup(() => { runtime.dispose(); data.restore(); });
  // The agent's folder, as the server makes it at its start.
  fs.mkdirSync(personalAgentDir(), { recursive: true });
  const personal = env.agentStore.getOrCreatePersonalThread();
  env.agentStore.ensureSystemMessage(personal.id, "You are the user's personal agent.");
  const open = () => {
    const side = env.agentStore.createSideChatThread();
    env.agentStore.copyConversation(personal.id, side.id);
    return side;
  };
  let n = 0;
  const call = (threadId: string, toolName: string, args: unknown) => {
    const scope = runtime.scopes[env.agentStore.getThreadById(threadId)!.scope];
    return scope.wrappedDispatcher.dispatch(
      { toolCallId: `call_${++n}`, toolName, args },
      { threadId, wakeId: "wake_test", scope: scope.buildToolScope(threadId) }
    );
  };
  const queued = (threadId: string) => env.agentStore.queuedMailboxSources(threadId);
  return { env, runtime, personal, open, call, queued };
}

test("a side chat is offered the personal agent's tools and refuses what it may not run", async () => {
  const s = setup();
  const side = s.open();
  const sideScope = s.runtime.scopes.side_chat;
  expect(Object.keys(sideScope.wrappedDispatcher.registry.tools)).toEqual(Object.keys(s.runtime.scopes.personal.wrappedDispatcher.registry.tools));
  expect(sideScope.toolDefinitions.map((t) => t.name)).toEqual(s.runtime.scopes.personal.toolDefinitions.map((t) => t.name));

  for (const name of ["message_worker", "await_stop", "schedule_wake", "manage_schedule",
    "subagent", "notify", "questions"]) {
    expect({ name, outcome: await s.call(side.id, name, {}) }).toEqual({ name, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  // `threads` is allowed only for read-only actions (`list` and `read`); mutations are refused.
  for (const action of ["send", "rename", "label", "archive"]) {
    expect({ action, outcome: await s.call(side.id, "threads", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const listed = await s.call(side.id, "threads", { action: "list" });
  expect(listed.isError).toBeFalsy();
  const thread = s.env.agentStore.createManagerThread("Side-chat lookup");
  const readThread = await s.call(side.id, "threads", { action: "read", threadId: thread.id });
  expect(readThread.isError).toBeFalsy();
  // `projects` is allowed only for `list`; mutations are refused.
  for (const action of ["create", "archive"]) {
    expect({ action, outcome: await s.call(side.id, "projects", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const listedProjects = await s.call(side.id, "projects", { action: "list" });
  expect(listedProjects.isError).toBeFalsy();
  // `memory` is allowed only for `search` and `read`; writes are refused.
  for (const action of ["remember", "update", "forget"]) {
    expect({ action, outcome: await s.call(side.id, "memory", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const readMemory = await s.call(side.id, "memory", { action: "read", target: "user" });
  expect(readMemory.isError).toBeFalsy();
  // `workers` is allowed only for read actions (`list`, `status`, `read`); mutations are refused.
  for (const action of ["create", "archive", "restore"]) {
    expect({ action, outcome: await s.call(side.id, "workers", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const listedWorkers = await s.call(side.id, "workers", { action: "list" });
  expect(listedWorkers.isError).toBeFalsy();
  // `alarms` is allowed only for `list`; schedule/cancel are refused.
  for (const action of ["schedule", "cancel"]) {
    expect({ action, outcome: await s.call(side.id, "alarms", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const listedAlarms = await s.call(side.id, "alarms", { action: "list" });
  expect(listedAlarms.isError).toBeFalsy();
  // `schedules` is allowed only for `list`; mutations and run_now are refused.
  for (const action of ["create", "update", "pause", "resume", "run_now", "delete"]) {
    expect({ action, outcome: await s.call(side.id, "schedules", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const listedSchedules = await s.call(side.id, "schedules", { action: "list" });
  expect(listedSchedules.isError).toBeFalsy();
  // `skill` is allowed only for `read`; mutations and review requests are refused.
  for (const action of ["patch", "rewrite", "revert", "archive", "restore", "move", "review"]) {
    expect({ action, outcome: await s.call(side.id, "skill", { action }) }).toEqual({ action, outcome: { isError: true, error: SIDE_CHAT_REFUSED } });
  }
  const readSkill = await s.call(side.id, "skill", { action: "read", name: "no-such-skill" });
  expect(readSkill).not.toEqual({ isError: true, error: SIDE_CHAT_REFUSED });

  const file = path.join(tempDir("md-side-read-"), "notes.md");
  fs.writeFileSync(file, "two items left\n");
  const read = await s.call(side.id, "read", { path: file });
  expect(read.isError).toBeFalsy();
  expect(JSON.stringify(read.result)).toContain("two items left");
  const bash = await s.call(side.id, "bash", { command: "echo side-hello", description: "Say hello" });
  expect(bash.isError).toBeFalsy();
  expect(JSON.stringify(bash.result)).toContain("side-hello");
  const canvas = await s.call(side.id, "canvas", { action: "create", title: "Pricing sketch", kind: "report" });
  expect(canvas.isError).toBeFalsy();
});

test("writes into the agent's notes or page folder are refused", async () => {
  const s = setup();
  const side = s.open();
  const dir = personalAgentDir();
  for (const target of [path.join(dir, "notes", "index.md"), path.join(dir, "page", "index.html")]) {
    expect(await s.call(side.id, "write", { path: target, content: "from a side chat" })).toEqual({ isError: true, error: SIDE_CHAT_REFUSED });
    expect(fs.existsSync(target)).toBe(false);
  }
  const elsewhere = path.join(tempDir("md-side-write-"), "draft.md");
  const wrote = await s.call(side.id, "write", { path: elsewhere, content: "a draft" });
  expect(wrote.isError).toBeFalsy();
  expect(fs.readFileSync(elsewhere, "utf8")).toBe("a draft");
});

test("a side chat is recovered after a restart and its command result comes back to it", () => {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-side-restart-");
  const personal = env.agentStore.getOrCreatePersonalThread();
  const side = env.agentStore.createSideChatThread();
  env.agentStore.copyConversation(personal.id, side.id);
  env.agentStore.createWake({ threadId: side.id, reason: "user", triggerMessageId: null });
  const output = path.join(tempDir("md-side-restart-out-"), "out.log");
  fs.writeFileSync(output, "half done\n");
  new BackgroundTaskStore(env.store.db).createCommand({ parentThreadId: side.id, title: "Long build", command: "make", outputPath: output, pid: null, startedAt: new Date().toISOString() });

  const runtime = testAgentRuntime(env, { commandRunner: testShellRunner(tempDir("shell-home-")) });
  onCleanup(() => { runtime.dispose(); data.restore(); });

  expect(env.agentStore.queuedMailboxSources(side.id).sort()).toEqual(["command-result", "restart-recovery"]);
  expect(env.agentStore.queuedMailboxSources(personal.id)).toEqual([]);
});

test("its steps show under the side chat role, with the calls of its summaries", () => {
  expect(agentRoleOf("side_chat", null)).toBe("side_chat");
  const env = freshStoresEnv("md-side-roles-");
  seedCall(env.store.db, { id: "c_step", t: 0, metadata: { threadScope: "side_chat" } });
  seedCall(env.store.db, { id: "c_summary", purpose: "side_chat", t: 1 });
  seedCall(env.store.db, { id: "c_personal", t: 2, metadata: { threadScope: "personal" } });
  const where = agentRoleWhere("side_chat");
  const ids = (env.store.db.prepare(`select id from llm_calls where ${where.sql} order by id`).all(...where.params) as Array<{ id: string }>).map((r) => r.id);
  expect(ids).toEqual(["c_step", "c_summary"]);
  // Nor are its steps among the unnamed ones.
  const unnamed = agentRoleWhere("purpose:agent_wake_step");
  expect((env.store.db.prepare(`select id from llm_calls where ${unnamed.sql}`).all(...unnamed.params) as Array<{ id: string }>)).toEqual([]);
});

test("after its own compaction drops the first row, the side chat is told again what it is", async () => {
  const s = setup();
  const side = s.open();
  const scope = s.runtime.scopes.side_chat;
  s.env.agentStore.appendMessage({ threadId: side.id, role: "user", source: "side-chat-boundary", content: { type: "text", text: SIDE_CHAT_BOUNDARY } });
  // While the first row is in its window, the context does not repeat it.
  expect(await scope.buildInitialContext?.(side.id) ?? "").not.toContain(SIDE_CHAT_BOUNDARY);
  s.env.agentStore.appendMessage({
    threadId: side.id, role: "user", source: "compression",
    content: { type: "summary", summary: "talked pricing over", replacedRange: [1, 5], replacedCount: 5, compactedCount: 5, retained: [] }
  });
  expect(await scope.buildInitialContext?.(side.id)).toContain(SIDE_CHAT_BOUNDARY);
  // Its system prompt is the personal agent's, and it gets no digest of the
  // agent's state after the fork.
  expect(await scope.buildSystemPrompt(side.id)).toBe(await s.runtime.scopes.personal.buildSystemPrompt(s.personal.id));
  expect(scope.buildRuntimeContext).toBeUndefined();
});

// A side chat is archived only while it is being ended; a restart in that
// wait (its Send waiting on a running call) leaves it open again, not hidden.
test("a side chat a restart caught being ended is open again", () => {
  const data = withTempDataDir();
  const env = freshStoresEnv("md-side-ending-restart-");
  const personal = env.agentStore.getOrCreatePersonalThread();
  const side = env.agentStore.createSideChatThread();
  env.agentStore.copyConversation(personal.id, side.id);
  env.agentStore.archiveThread(side.id);
  const runtime = testAgentRuntime(env, { commandRunner: testShellRunner(tempDir("shell-home-")) });
  onCleanup(() => { runtime.dispose(); data.restore(); });
  expect(env.agentStore.getThreadById(side.id)?.archivedAt).toBeNull();
  expect(runtime.sideChats.list().map((c) => c.id)).toEqual([side.id]);
});

test("a side chat allows personal-scoped external mcp actions directly and via deferred call_tool", async () => {
  const called: Array<{ op: string; scope: string; server?: string; tool?: string; args?: Record<string, unknown> }> = [];
  const fakeMcp = {
    hasEnabledForScope: (scope: string) => scope === "personal",
    listForScope: (scope: string) => {
      called.push({ op: "list_servers", scope });
      return [{ name: "deepwiki", description: "Repo wiki", transport: "http" as const, status: "connected" as const, enabledToolsCount: 1, lastError: null }];
    },
    listToolsForScope: async (scope: string, server: string) => {
      called.push({ op: "list_tools", scope, server });
      return { server, tools: [{ name: "ask_wiki_question", description: "Ask wiki", inputSchema: { type: "object" } }] };
    },
    callForScope: async (scope: string, server: string, tool: string, args: Record<string, unknown>) => {
      called.push({ op: "call", scope, server, tool, args });
      return { isError: false, text: "wiki answer", images: [] };
    }
  } as unknown as McpService;

  const s = setup({ mcp: fakeMcp });
  const side = s.open();

  expect(SIDE_CHAT_BOUNDARY).not.toContain("mcp");

  const servers = await s.call(side.id, "mcp", { action: "list_servers" });
  expect(servers.isError).toBeFalsy();
  expect(JSON.stringify(servers.result)).toContain("deepwiki");

  const tools = await s.call(side.id, "mcp", { action: "list_tools", server: "deepwiki" });
  expect(tools.isError).toBeFalsy();
  expect(JSON.stringify(tools.result)).toContain("ask_wiki_question");

  const directCall = await s.call(side.id, "mcp", {
    action: "call",
    server: "deepwiki",
    tool: "ask_wiki_question",
    arguments: { repo: "acme/widget", question: "how does routing work?" }
  });
  expect(directCall.isError).toBeFalsy();
  expect(directCall.result).toBe("wiki answer");

  const deferred = await s.call(side.id, CALL_TOOL_NAME, {
    tool: "mcp",
    args: { action: "list_servers" }
  });
  expect(deferred).not.toEqual({ isError: true, error: SIDE_CHAT_REFUSED });
  // Still refuses disallowed deferred tools like `monitor`.
  expect(await s.call(side.id, CALL_TOOL_NAME, { tool: "monitor", args: { action: "list" } })).toEqual({
    isError: true,
    error: SIDE_CHAT_REFUSED
  });

  expect(called).toEqual([
    { op: "list_servers", scope: "personal" },
    { op: "list_tools", scope: "personal", server: "deepwiki" },
    { op: "call", scope: "personal", server: "deepwiki", tool: "ask_wiki_question", args: { repo: "acme/widget", question: "how does routing work?" } }
  ]);
});
