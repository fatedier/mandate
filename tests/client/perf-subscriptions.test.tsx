import { afterEach, expect, spyOn, test } from "bun:test";
import { act, Profiler } from "react";
import { useThreadStatusStore } from "@/store/thread-status";
import { useProjectsStore } from "@/store/projects";
import { useWorkerPlansStore } from "@/store/worker-plans";
import { useWakeActivityStore } from "@/store/wake-activity";
import { useMonitorActivityStore } from "@/store/monitor-activity";
import { useWorkItemsStore } from "@/store/work-items";
import { newThreadState, type AgentMessage, type ThreadState } from "@/store/agent-chat";
import { useBackgroundTasksStore } from "@/store/background-tasks";
import { useWorkerStrip } from "@/hooks/useWorkerStrip";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import * as groupToolRunsModule from "@/routes/window/chat/group-tool-runs";
import { useTranscriptViewport } from "@/routes/window/chat/useTranscriptViewport";
import { emptyPlan } from "@shared/api/plans";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import type { WaitingEntryDto } from "@shared/api/thread-status";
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

test("useThreadStatusStore.replace skips notifications and preserves references on unchanged snapshots", () => {
  const waitingEntry: WaitingEntryDto = {
    key: "thread:t1:decision",
    kind: "thread",
    waiting: "decision",
    threadId: "t1",
    threadTitle: "Thread 1",
    workerId: null,
    workerName: null,
    text: "Pick an option",
    place: null
  };
  useThreadStatusStore.getState().replace({
    threads: [{ threadId: "t1", state: "working" }],
    waiting: [waitingEntry]
  });
  const firstStates = useThreadStatusStore.getState().states;
  const firstWaiting = useThreadStatusStore.getState().waiting;

  let notifications = 0;
  const unsub = useThreadStatusStore.subscribe(() => { notifications += 1; });
  try {
    // Identical payload (fresh array/object copies) produces zero notifications.
    useThreadStatusStore.getState().replace({
      threads: [{ threadId: "t1", state: "working" }],
      waiting: [{ ...waitingEntry }]
    });
    expect(notifications).toBe(0);
    expect(useThreadStatusStore.getState().states).toBe(firstStates);
    expect(useThreadStatusStore.getState().waiting).toBe(firstWaiting);

    // Changing only waiting preserves the states Map reference.
    useThreadStatusStore.getState().replace({
      threads: [{ threadId: "t1", state: "working" }],
      waiting: []
    });
    expect(notifications).toBe(1);
    expect(useThreadStatusStore.getState().states).toBe(firstStates);
    expect(useThreadStatusStore.getState().waiting).toEqual([]);

    // Changing only thread states preserves the waiting array reference.
    const emptyWaiting = useThreadStatusStore.getState().waiting;
    useThreadStatusStore.getState().replace({
      threads: [{ threadId: "t1", state: "idle" }],
      waiting: []
    });
    expect(notifications).toBe(2);
    expect(useThreadStatusStore.getState().states.get("t1")).toBe("idle");
    expect(useThreadStatusStore.getState().waiting).toBe(emptyWaiting);
  } finally {
    unsub();
  }
});

test("useWorkerStrip with workersOf=null does not re-render on global worker store updates", async () => {
  let renders = 0;
  function Probe() {
    renders += 1;
    const strip = useWorkerStrip({ workersOf: null, tasksOf: null });
    return <span data-slot="probe">{strip.workers.length}</span>;
  }
  await mountAsync(<Probe />);
  const initialRenders = renders;

  act(() => {
    useWorkerPlansStore.getState().upsert({ ...emptyPlan("wkr_1"), conclusion: "done", updatedAt: "2026-12-01T00:00:00.000Z" });
    useWakeActivityStore.setState({ activeByWorkerId: new Map([["wkr_1", { wakeId: "wk_1", startedAt: "2026-12-01T00:00:00.000Z" }]]) });
    useMonitorActivityStore.setState({ waitingByThread: new Map([["thr_w1", { scope: "worker", scopeId: "wkr_1", monitors: [], waitsOn: null, revision: { boot: 1, seq: 1 } }]]) });
    useProjectsStore.setState({ projects: [], bySlug: {}, loaded: true });
    useWorkItemsStore.setState({ items: new Map() });
  });
  expect(renders).toBe(initialRenders);
});

test("useTranscriptViewport observes scroller and column only, not individual rows on DOM mutations", async () => {
  const observed: Element[] = [];
  let disconnects = 0;
  const savedObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe(target: Element) { observed.push(target); }
    unobserve() {}
    disconnect() { disconnects += 1; }
  } as unknown as typeof ResizeObserver;

  try {
    function List({ count }: { count: number }) {
      const { scrollRef } = useTranscriptViewport({
        threadId: "thr_obs",
        itemCount: count,
        hasMoreOlder: false,
        loadOlder: async () => {},
        followPaused: false,
        sentAt: null,
        growthKey: String(count)
      });
      return (
        <div ref={scrollRef}>
          <div data-slot="transcript-column">
            {Array.from({ length: count }, (_, i) => (
              <div key={i} data-slot="transcript-row">row {i}</div>
            ))}
          </div>
        </div>
      );
    }

    const { rerender, unmount } = await mountAsync(<List count={50} />);
    expect(observed.length).toBe(2);
    expect(observed[1]!.getAttribute("data-slot")).toBe("transcript-column");
    expect(disconnects).toBe(0);

    // Appending rows does not disconnect or re-observe every child row.
    await act(async () => { rerender(<List count={55} />); });
    expect(observed.length).toBe(2);
    expect(disconnects).toBe(0);

    unmount();
    expect(disconnects).toBe(1);
  } finally {
    globalThis.ResizeObserver = savedObserver;
  }
});

test("mounted ChatMessageList without worker messages or worker notices does not re-render on unrelated project/worker updates", async () => {
  const messages: AgentMessage[] = [
    {
      id: "m1",
      threadId: "thr_personal",
      seq: 1,
      role: "user",
      source: "user",
      sourceThreadId: null,
      wakeId: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      content: { type: "text", text: "Hello" }
    },
    {
      id: "m2",
      threadId: "thr_personal",
      seq: 2,
      role: "assistant",
      source: "self",
      sourceThreadId: null,
      wakeId: "w1",
      createdAt: "2026-12-01T10:00:05.000Z",
      content: { type: "assistant", text: "Hi there." }
    }
  ] as AgentMessage[];
  const thread: ThreadState = { ...newThreadState(), threadId: "thr_personal", loaded: true, oldestSeqLoaded: 1, messages };
  let commits = 0;
  await mountAsync(
    <Profiler id="chat-list" onRender={() => { commits += 1; }}>
      <ChatMessageList thread={thread} onLoadOlder={async () => {}} />
    </Profiler>
  );
  await settle();
  const settledCommits = commits;

  type ProjectEntry = ReturnType<typeof useProjectsStore.getState>["projects"][number];
  const project = {
    id: "prj_other",
    name: "Other",
    repoPath: "/repo/other",
    tmuxSessionName: "other",
    sortOrder: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    workers: [{
      id: "wkr_other",
      projectId: "prj_other",
      name: "worker-1",
      mode: "worktree",
      branch: "main",
      baseRef: "main",
      worktreePath: "/repo/other/wt",
      tmuxWindowName: "worker-1",
      ownership: "mandate",
      pinnedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      archivedAt: null,
      ownerThreadId: "thr_other"
    }]
  } as unknown as ProjectEntry;

  act(() => {
    useProjectsStore.setState({ projects: [project], bySlug: { other: project }, loaded: true });
    useWorkerPlansStore.getState().upsert({ ...emptyPlan("wkr_other"), conclusion: "done", updatedAt: "2026-12-01T10:01:00.000Z" });
    useWakeActivityStore.setState({ activeByWorkerId: new Map([["wkr_other", { wakeId: "wk_2", startedAt: "2026-12-01T10:01:00.000Z" }]]) });
    useMonitorActivityStore.setState({ waitingByThread: new Map([["thr_other_w", { scope: "worker", scopeId: "wkr_other", monitors: [], waitsOn: null, revision: { boot: 1, seq: 2 } }]]) });
  });
  expect(commits).toBe(settledCommits);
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
