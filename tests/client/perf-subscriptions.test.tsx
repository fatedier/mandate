import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { useThreadStatusStore } from "@/store/thread-status";
import { useProjectsStore } from "@/store/projects";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { useWakeActivityStore } from "@/store/wake-activity";
import { useMonitorActivityStore } from "@/store/monitor-activity";
import { useWorkItemsStore } from "@/store/work-items";
import { newThreadState, type AgentMessage, type ThreadState } from "@/store/agent-chat";
import { useBackgroundTasksStore } from "@/store/background-tasks";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import * as groupToolRunsModule from "@/routes/window/chat/group-tool-runs";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  useThreadStatusStore.setState({ states: new Map(), waiting: [] });
  useProjectsStore.setState({ projects: [], bySlug: {}, loaded: false });
  useWorkerPlansStore.setState({ plans: new Map() });
  useWakeActivityStore.setState({ activeByWorkerId: new Map() });
  useMonitorActivityStore.setState({ waitingByThread: new Map() });
  useWorkItemsStore.setState({ items: new Map() });
  useBackgroundTasksStore.setState({ byThread: new Map() });
});

test("toggling tool-run and ended-commands folds does not re-run groupToolRuns when the New divider is active", async () => {
  const threadId = "thr_fold";
  const toolCalls = [
    { toolCallId: "cmd_1", toolName: "bash", args: { command: "echo one", background: true } },
    { toolCallId: "cmd_2", toolName: "bash", args: { command: "echo two", background: true } },
    { toolCallId: "rd_1", toolName: "read", args: { path: "README.md" } }
  ];
  const messages: AgentMessage[] = [
    { id: "m1", threadId, seq: 1, role: "user", source: "user", sourceThreadId: null, wakeId: null, createdAt: "2026-12-01T10:00:00.000Z", content: { type: "text", text: "Run checks" } },
    { id: "m2", threadId, seq: 2, role: "assistant", source: "self", sourceThreadId: null, wakeId: "w1", createdAt: "2026-12-01T10:00:01.000Z", content: { type: "assistant", text: "", toolCalls } },
    ...toolCalls.map((call, i) => ({
      id: `m${i + 3}`,
      threadId,
      seq: i + 3,
      role: "tool",
      source: "self",
      sourceThreadId: null,
      wakeId: "w1",
      createdAt: "2026-12-01T10:00:02.000Z",
      content: { type: "tool_result", toolCallId: call.toolCallId, toolName: call.toolName, result: i < 2 ? { taskId: `task_${i + 1}`, status: "running" } : "ok" }
    })),
    { id: "m6", threadId, seq: 6, role: "assistant", source: "self", sourceThreadId: null, wakeId: "w1", createdAt: "2026-12-01T10:00:05.000Z", content: { type: "assistant", text: "Done." } }
  ] as AgentMessage[];
  const endedTasks: BackgroundTaskDto[] = [1, 2].map((n) => ({
    id: `task_${n}`,
    kind: "command",
    parentThreadId: threadId,
    childThreadId: null,
    type: "general",
    title: `Command ${n}`,
    status: "finished",
    stoppedBy: null,
    error: null,
    createdAt: "2026-12-01T10:00:01.000Z",
    startedAt: "2026-12-01T10:00:01.000Z",
    finishedAt: "2026-12-01T10:00:04.000Z",
    seq: n,
    exitCode: 0,
    command: `echo ${n}`,
    outputPath: null
  }));
  useBackgroundTasksStore.setState({ byThread: new Map([[threadId, endedTasks]]) });

  const thread: ThreadState = { ...newThreadState(), threadId, loaded: true, oldestSeqLoaded: 1, messages };
  const spy = spyOn(groupToolRunsModule, "groupToolRuns");
  try {
    const { host } = await mountAsync(
      <ChatMessageList thread={thread} newSince={1} onLoadOlder={async () => {}} />,
      { path: "/agent" }
    );
    await settle();
    expect(host.querySelector('[data-slot="new-replies-line"]') !== null).toBe(true);
    spy.mockClear();

    for (const slot of ["tool-run-line", "ended-commands-line"]) {
      const btn = () => host.querySelector<HTMLButtonElement>(`[data-slot="${slot}"]`)!;
      expect(btn().getAttribute("aria-expanded")).toBe("false");
      for (const expected of ["true", "false", "true"]) {
        await act(async () => { btn().click(); });
        expect(btn().getAttribute("aria-expanded")).toBe(expected);
        expect(spy.mock.calls.length).toBe(0);
      }
    }
  } finally {
    spy.mockRestore();
  }
});
