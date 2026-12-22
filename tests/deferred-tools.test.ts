import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { CALL_TOOL_NAME, DESCRIBE_TOOLS_NAME, describedToolNames, unwrapDeferredToolCall } from "../src/shared/deferred-tools.js";
import { ToolDispatcher, ToolRegistry, type ToolContext } from "../src/server/modules/agent/tool-registry.js";
import { TOOL_INPUT_SCHEMAS } from "../src/server/modules/agent/tool-schema-catalog.js";
import { buildToolSet } from "../src/server/modules/agent/tool-set.js";
import { renderDeferredToolCatalog } from "../src/server/modules/agent/deferred-tools.js";
import { calendarParams } from "../src/server/modules/calendar/tools/calendar-tools-schema.js";
import { managerChatHistoryParams } from "../src/server/modules/agent/tools/chat-history-schema.js";
import { schedulesParams } from "../src/server/modules/schedules/tools/schedule-tools-schema.js";
import { reviewKind } from "../src/server/modules/tool-review/gate.js";
import { RepeatFailureTracker } from "../src/server/modules/agent/repeat-failures.js";
import { selfWrittenSectionKeysForCall } from "../src/server/modules/agent/wake-runtime-context.js";
import { buildSideChatScope } from "../src/server/modules/side-chat/side-chat-scope.js";
import { SIDE_CHAT_REFUSED } from "../src/server/modules/side-chat/side-chat-texts.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { toolKind } from "../src/client/routes/window/chat/tool-kind.js";
import { describeCall } from "../src/client/routes/window/chat/tool-run-summary.js";
import { askedBy, withdrawnBy } from "../src/client/routes/window/chat/ask-lines.js";
import { startedTask } from "../src/client/routes/window/chat/subagent-lines.js";
import { secretAskedOf, secretRequestStates, secretWithdrawnOf } from "../src/shared/secrets.js";
import { indexAgentHistoryMessage } from "../src/server/modules/agent/history-index.js";

const ctx: ToolContext = {
  threadId: "thr_test",
  wakeId: "wak_test",
  scope: { kind: "manager", managerDir: "/tmp/mgr", projectWorkingDirs: [] },
  spoolResults: false
};

describe("deferred tools (describe_tools + call_tool)", () => {
  test("shared unwrap helpers extract target tool and requested describe list", () => {
    expect(unwrapDeferredToolCall({ toolName: "bash", args: { command: "ls" } })).toEqual({
      toolName: "bash",
      args: { command: "ls" },
      deferred: false
    });
    expect(unwrapDeferredToolCall({
      toolName: CALL_TOOL_NAME,
      args: { tool: "schedules", args: { action: "list" } }
    })).toEqual({
      toolName: "schedules",
      args: { action: "list" },
      deferred: true
    });
    expect(describedToolNames({ toolName: DESCRIBE_TOOLS_NAME, args: { tools: ["schedules", " calendar ", ""] } }))
      .toEqual(["schedules", "calendar"]);
  });

  test("catalog auto-extracts real Zod actions and verifies zero-arg direct reads", () => {
    const catalog = renderDeferredToolCatalog([
      { name: "schedules", description: "Manage recurring duty checks.", parameters: schedulesParams, handler: async () => null },
      { name: "calendar", description: "Manage timed reminders.", parameters: calendarParams, handler: async () => null },
      { name: "chat_history", description: "Search older messages.", parameters: managerChatHistoryParams, handler: async () => null },
      { name: "secrets", description: "List saved secrets.", parameters: z.object({ action: z.enum(["list"]) }), handler: async () => null },
      { name: "verbose", description: "A deliberately long summary sentence that exceeds one hundred and ten characters so truncation happens cleanly between whole words rather than midword.", parameters: z.object({}), handler: async () => null }
    ]);
    expect(catalog).toContain('- schedules: Manage recurring duty checks. (actions: list/create/update/pause/resume/run_now/delete; direct read ok: {action:"list"})');
    expect(catalog).toContain('- calendar: Manage timed reminders. (actions: add/update/remove/read; direct read ok: {action:"read"})');
    // Single-action read-only tools also advertise zero-arg direct reads.
    expect(catalog).toContain('- secrets: List saved secrets. (actions: list; direct read ok: {action:"list"})');
    // Long first sentences truncate at a word boundary, never mid-word.
    expect(catalog).toContain("- verbose: A deliberately long summary sentence that exceeds one hundred and ten characters so truncation happens… (no args: {})");
    // chat_history requires query or threadId+seq via superRefine, so it must NOT advertise a zero-arg direct read.
    expect(catalog).toContain("- chat_history: Search older messages. (actions: search/read)");
    expect(catalog).not.toContain('chat_history: Search older messages. (actions: search/read; direct read ok');
  });

  test("ToolRegistry hides deferred tools behind static meta-tools while keeping offeredSpecs catalog-backed", async () => {
    let calendarEnabled = true;
    const registry = new ToolRegistry();
    registry.register({
      name: "read",
      description: "Read a file.",
      parameters: z.object({ path: z.string() }),
      handler: async ({ path }) => ({ path })
    });
    registry.register({
      name: "schedules",
      description: "Manage recurring schedules.",
      parameters: schedulesParams,
      handler: async (args) => ({ ran: args.action })
    });
    registry.register({
      name: "calendar",
      description: "Manage calendar entries.",
      parameters: calendarParams,
      available: () => calendarEnabled,
      handler: async (args) => ({ cal: args.action })
    });
    registry.deferTools(["schedules", "calendar"]);

    const firstTools = registry.tools;
    expect(Object.keys(firstTools)).toEqual(["read", DESCRIBE_TOOLS_NAME, CALL_TOOL_NAME]);
    expect(registry.tools).toBe(firstTools); // stable reference for prompt cache fingerprinting
    expect(registry.rawDefinitions.map((d) => d.name)).toEqual(["read", "schedules", "calendar"]);

    // When all schemas are in TOOL_INPUT_SCHEMAS, offeredSpecs() includes both meta-tools and builds cleanly.
    const catalogRegistry = new ToolRegistry();
    catalogRegistry.register({ name: "schedules", description: "Schedules.", parameters: schedulesParams, handler: async () => null });
    catalogRegistry.deferTools(["schedules"]);
    const specs = catalogRegistry.offeredSpecs();
    expect(specs?.map((s) => s.name)).toEqual([DESCRIBE_TOOLS_NAME, CALL_TOOL_NAME]);
    expect(Object.keys(buildToolSet(specs!, TOOL_INPUT_SCHEMAS))).toEqual([DESCRIBE_TOOLS_NAME, CALL_TOOL_NAME]);

    const dispatcher = new ToolDispatcher(registry);
    // Batch describe_tools returns full schemas for deferred tools.
    const described = await dispatcher.dispatch({
      toolCallId: "d1",
      toolName: DESCRIBE_TOOLS_NAME,
      args: { tools: ["schedules", "calendar"] }
    }, ctx);
    expect(described.isError).toBeFalsy();
    const specText = String((described.result as { specs: string }).specs);
    expect(specText).toContain("### Tool: schedules");
    expect(specText).toContain("### Tool: calendar");

    // call_tool executes valid deferred call.
    const listed = await dispatcher.dispatch({
      toolCallId: "c1",
      toolName: CALL_TOOL_NAME,
      args: { tool: "schedules", args: { action: "list" } }
    }, ctx);
    expect(listed).toEqual({ result: { ran: "list" } });

    // Validation failure on call_tool attaches the exact schema for next-step self-healing.
    const invalid = await dispatcher.dispatch({
      toolCallId: "c2",
      toolName: CALL_TOOL_NAME,
      args: { tool: "calendar", args: { action: "list" } }
    }, ctx);
    expect(invalid.isError).toBe(true);
    expect(invalid.error).toContain("parameter validation failed for calendar");
    expect(invalid.error).toContain("### Tool: calendar");

    // Calling a core tool through call_tool nudges the model to call it directly.
    const wrappedCore = await dispatcher.dispatch({
      toolCallId: "c3",
      toolName: CALL_TOOL_NAME,
      args: { tool: "read", args: { path: "/tmp/a" } }
    }, ctx);
    expect(wrappedCore.isError).toBe(true);
    expect(wrappedCore.error).toContain('call "read" directly');

    // Dynamic availability hides unavailable deferred tools from both describe_tools and call_tool.
    calendarEnabled = false;
    expect(registry.deferredDefinitions.map((d) => d.name)).toEqual(["schedules"]);
    const unavailable = await dispatcher.dispatch({
      toolCallId: "c4",
      toolName: CALL_TOOL_NAME,
      args: { tool: "calendar", args: { action: "read" } }
    }, ctx);
    expect(unavailable.isError).toBe(true);
    expect(unavailable.error).toContain('Unknown deferred tool: "calendar"');
  });

  test("personal/manager/worker scopes defer low-frequency tools while side chat guards unwrapped calls", async () => {
    const env = freshStoresEnv("md-deferred-");
    const runtime = testAgentRuntime(env, {
      scheduleRunner: { run: async () => ({ stdout: '{"wake":false}', stderr: "", exitCode: 0, timedOut: false }) }
    });
    try {
      const personalOffered = runtime.scopes.personal.wrappedDispatcher.registry.definitions!.map((d) => d.name);
      expect(personalOffered).toContain(DESCRIBE_TOOLS_NAME);
      expect(personalOffered).toContain(CALL_TOOL_NAME);
      expect(personalOffered).toContain("chat_history");
      expect(personalOffered).not.toContain("schedules");
      expect(personalOffered).not.toContain("projects");
      // Raw definitions remain intact for non-wake-loop consumers like Voice.
      expect(runtime.scopes.personal.toolDefinitions.map((d) => d.name)).toContain("schedules");
      expect(runtime.scopes.personal.wrappedDispatcher.registry.offeredSpecs!()).not.toBeNull();

      const managerOffered = runtime.scopes.manager.wrappedDispatcher.registry.definitions!.map((d) => d.name);
      expect(managerOffered).toContain(DESCRIBE_TOOLS_NAME);
      expect(managerOffered).toContain("chat_history");
      expect(managerOffered).not.toContain("secrets");

      const workerOffered = runtime.scopes.worker.wrappedDispatcher.registry.definitions!.map((d) => d.name);
      expect(workerOffered).toContain(DESCRIBE_TOOLS_NAME);
      expect(workerOffered).toContain("chat_history");
      expect(workerOffered).toContain("web_fetch");
      expect(workerOffered).not.toContain("secrets");
      expect(workerOffered).not.toContain("list_tasks");

      // Side chat shares personal's offered tools, allows describe_tools and read-only call_tool,
      // and refuses mutations wrapped inside call_tool.
      const sideChat = buildSideChatScope({ personal: () => runtime.scopes.personal, agentStore: env.agentStore });
      const scThread = env.agentStore.createSideChatThread();
      const scCtx: ToolContext = { threadId: scThread.id, wakeId: "w1", scope: sideChat.buildToolScope(scThread.id), spoolResults: false };

      const scDesc = await sideChat.wrappedDispatcher.dispatch({
        toolCallId: "sc1", toolName: DESCRIBE_TOOLS_NAME, args: { tools: ["projects"] }
      }, scCtx);
      expect(scDesc.isError).toBeFalsy();

      const scRead = await sideChat.wrappedDispatcher.dispatch({
        toolCallId: "sc2", toolName: CALL_TOOL_NAME, args: { tool: "projects", args: { action: "list" } }
      }, scCtx);
      expect(scRead.isError).toBeFalsy();

      const scWrite = await sideChat.wrappedDispatcher.dispatch({
        toolCallId: "sc3", toolName: CALL_TOOL_NAME, args: { tool: "schedules", args: { action: "create", name: "x" } }
      }, scCtx);
      expect(scWrite).toEqual({ isError: true, error: SIDE_CHAT_REFUSED });

      const scMalformed = await sideChat.wrappedDispatcher.dispatch({
        toolCallId: "sc4", toolName: CALL_TOOL_NAME, args: { args: {} }
      }, scCtx);
      expect(scMalformed).toEqual({ isError: true, error: SIDE_CHAT_REFUSED });
    } finally {
      runtime.dispose();
    }
  });

  test("ToolReviewGate, RepeatFailureTracker, runtime-context self-writes, and openQuestions unwrap call_tool", async () => {
    const env = freshStoresEnv("md-deferred-gate-");
    // ToolReviewGate reviews schedules.create check scripts through call_tool, skips schedules.list.
      const reviewDeps = { thread: "personal" as const, registeredRepos: [], workers: env.workers };
      expect(await reviewKind({
        toolCallId: "r1",
        toolName: CALL_TOOL_NAME,
        args: { tool: "schedules", args: { action: "create", check: "echo hi" } }
      }, ctx.scope, reviewDeps)).toEqual({ kind: "review" });
      expect(await reviewKind({
        toolCallId: "r2",
        toolName: CALL_TOOL_NAME,
        args: { tool: "schedules", args: { action: "list" } }
      }, ctx.scope, reviewDeps)).toEqual({ kind: "skip" });

      // RepeatFailureTracker treats describe_tools as bookkeeping and tracks unwrapped failures.
      const tracker = new RepeatFailureTracker();
      for (let i = 1; i <= 3; i += 1) {
        tracker.beginStep("thr_rf");
        const v = tracker.record("thr_rf", {
          toolName: CALL_TOOL_NAME,
          args: { tool: "schedules", args: { action: "create" } },
          isError: true,
          error: "bad cron"
        });
        tracker.record("thr_rf", {
          toolName: DESCRIBE_TOOLS_NAME,
          args: { tools: ["schedules"] },
          isError: false
        });
        expect(v.count).toBe(i);
        expect(v.nudge).toBe(i === 3);
      }

      // Self-write echo suppression sees calendar mutations inside call_tool.
      const mutated = selfWrittenSectionKeysForCall({
        toolName: CALL_TOOL_NAME,
        args: { tool: "calendar", args: { action: "add", title: "Standup" } }
      });
      expect(mutated.keys.has("calendar")).toBe(true);

      // AgentStore.openQuestions indexes questions asked and withdrawn via call_tool.
      const thread = env.agentStore.createManagerThread("Deferred Q");
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "tool",
        source: "self",
        content: {
          type: "tool_result",
          toolCallId: "q1",
          toolName: CALL_TOOL_NAME,
          result: { asked: true, questionId: "q_def_1", question: "Ship A2?", options: [{ label: "Yes" }] }
        }
      });
      expect(env.agentStore.openQuestions(thread.id).map((q) => q.id)).toEqual(["q_def_1"]);
      env.agentStore.appendMessage({
        threadId: thread.id,
        role: "tool",
        source: "self",
        content: {
          type: "tool_result",
          toolCallId: "q2",
          toolName: CALL_TOOL_NAME,
          result: { withdrawn: true, questionId: "q_def_1" }
        }
      });
      expect(env.agentStore.openQuestions(thread.id)).toEqual([]);
  });

  test("Chat UI helpers transparently unwrap call_tool and summarize describe_tools", () => {
    expect(toolKind(CALL_TOOL_NAME, { tool: "schedules", args: { action: "create" } })).toBe("schedule");
    expect(toolKind(CALL_TOOL_NAME, { tool: "settings", args: { action: "get" } })).toBe("settings");
    expect(toolKind(DESCRIBE_TOOLS_NAME, { tools: ["schedules"] })).toBe("tool");

    const schedulePhrase = describeCall({
      call: { toolCallId: "u1", toolName: CALL_TOOL_NAME, args: { tool: "schedules", args: { action: "create", name: "Gateway check" } } },
      result: { result: { ok: true } },
      isRunning: false
    });
    expect(schedulePhrase.lead).toBe("Created schedule");
    expect(schedulePhrase.detail).toBe("Gateway check");

    const describePhrase = describeCall({
      call: { toolCallId: "u2", toolName: DESCRIBE_TOOLS_NAME, args: { tools: ["schedules", "calendar"] } },
      result: { result: { specs: "..." } },
      isRunning: false
    });
    expect(describePhrase.lead).toBe("Loaded tool schemas");
    expect(describePhrase.detail).toBe("schedules, calendar");

    const asked = askedBy(
      { toolCallId: "u3", toolName: CALL_TOOL_NAME, args: { tool: "questions", args: { action: "ask", question: "Ship?" } } },
      { result: { asked: true, questionId: "q_1", question: "Ship?", options: [] }, createdAt: "2026-12-16T00:00:00Z" }
    );
    expect(asked?.id).toBe("q_1");
    expect(withdrawnBy(
      { toolCallId: "u4", toolName: CALL_TOOL_NAME, args: { tool: "questions", args: { action: "withdraw", questionId: "q_1" } } },
      { result: { withdrawn: true, questionId: "q_1" } }
    )).toBe("q_1");

    const task = startedTask(
      { toolCallId: "u5", toolName: CALL_TOOL_NAME, args: { tool: "subagent", args: { title: "Audit logs" } } },
      { result: { taskId: "tsk_sub_1", status: "started" } }
    );
    expect(task).toEqual({ taskId: "tsk_sub_1", title: "Audit logs", kind: "subagent", type: "general" });

    // Secret requests asked and withdrawn via call_tool are parsed by shared helpers.
    const askContent = {
      type: "tool_result" as const,
      toolCallId: "u6",
      toolName: CALL_TOOL_NAME,
      result: { asked: true, requestId: "sreq_1", name: "API_TOKEN", for: "API access", why: "Needed", replaces: false, dir: "~/.mandate/private/secrets" }
    };
    const withdrawContent = {
      type: "tool_result" as const,
      toolCallId: "u7",
      toolName: CALL_TOOL_NAME,
      result: { withdrawn: true, requestId: "sreq_1", name: "API_TOKEN" }
    };
    expect(secretAskedOf(askContent, "2026-12-16T00:00:00Z")?.requestId).toBe("sreq_1");
    expect(secretWithdrawnOf(withdrawContent)?.requestId).toBe("sreq_1");
    expect(secretRequestStates([
      { role: "tool", source: "self", content: askContent, createdAt: "2026-12-16T00:00:00Z" },
      { role: "tool", source: "self", content: withdrawContent, createdAt: "2026-12-16T00:01:00Z" }
    ])).toEqual([
      expect.objectContaining({ state: "withdrawn", request: expect.objectContaining({ requestId: "sreq_1" }) })
    ]);
  });

  test("history indexing projects unwrapped target tool names for deferred calls without indexing args", () => {
    const env = freshStoresEnv("md-deferred-history-");
    const thread = env.agentStore.createManagerThread("Deferred history");
    const msg = env.agentStore.appendMessage({
      threadId: thread.id,
      role: "assistant",
      source: "self",
      content: {
        type: "assistant",
        text: "Updated the recurring check.",
        toolCalls: [
          {
            toolCallId: "h1",
            toolName: CALL_TOOL_NAME,
            args: { tool: "schedules", args: { action: "create", name: "SecretPayloadName" } }
          }
        ]
      }
    });
    indexAgentHistoryMessage(env.store.db, msg);
    const row = env.store.db.prepare(
      "select tool_names_json, content_text from agent_message_search_entries where message_id = ?"
    ).get(msg.id) as { tool_names_json: string; content_text: string } | undefined;
    expect(JSON.parse(row?.tool_names_json ?? "[]")).toEqual(["schedules"]);
    expect(row?.content_text).not.toContain("SecretPayloadName");
  });
});
