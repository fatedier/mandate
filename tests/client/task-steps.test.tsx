import { afterEach, beforeEach, expect, jest, setSystemTime, test } from "bun:test";
import { act, StrictMode, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { TaskSteps } from "@/routes/window/chat/TaskSteps";
import { formatClockMinutes } from "@/lib/format";
import { useAgentChatStore } from "@/store/agent-chat";
import { useBackgroundTasks, useBackgroundTasksStore } from "@/store/background-tasks";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchHandler } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
import { backgroundTask, resetBackgroundTasksStore, subagentPage, taskDetail } from "../helpers/subagent-client.js";
import { agentMessage } from "../helpers/typed.js";
import { fakeClock } from "../helpers/fake-clock.js";
// A task's steps, where the line, the strip and the list open them: what it
// is and its job, how it stands, Stop while it can be stopped, the calls it
// made as the transcript's own rows, and its reply.

beforeEach(() => { setSystemTime(new Date("2026-10-18T09:01:13.000Z")); });
afterEach(() => {
  runCleanups();
  setSystemTime();
  resetBackgroundTasksStore();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const task = (childThreadId: string, over: Partial<BackgroundTaskDto> = {}) => backgroundTask({ id: `task_${childThreadId}`, childThreadId, ...over });
const REPLY = "0.72 changes **the retry policy** and drops the legacy cache flag.";
/** Fetch as these tests serve it: a task's detail (GET agentTask) as the
 *  server answers it, everything else by `handler`. */
function mockFetchWithDetails(handler: FetchHandler) {
  return mockFetch((call, index) => {
    const detail = /\/api\/agents\/tasks\/([^/?]+)$/.exec(call.url);
    if (detail && call.method === "GET") {
      const id = decodeURIComponent(detail[1]!);
      return jsonResponse(taskDetail(backgroundTask({ id, childThreadId: id.replace(/^task_/, "") }), { reply: REPLY, stepCount: 3 }));
    }
    return handler(call, index);
  });
}
function serve(childThreadId: string, stage: "waiting" | "on" | "done", extra?: FetchHandler) {
  return mockFetchWithDetails((call, index) => (call.url.includes(`/api/agents/threads/${childThreadId}`)
    ? jsonResponse(subagentPage(childThreadId, stage))
    : extra ? extra(call, index) : jsonResponse({ error: "not served" }, 500)));
}
/** Opens its folded steps. */
const openSteps = (host: ParentNode) => act(async () => { host.querySelector<HTMLElement>('[data-slot="task-steps-toggle"]')!.click(); });
async function render(node: ReactNode) {
  const { host } = await mountAsync(node, { path: "/threads/thr_m" });
  return host;
}
/** A running command's open detail reads its output again every 2 s, by the
 *  clock: tests of that fake the clock and move it on, 100 ms at a time,
 *  letting the reads' promises run between. */
async function advanceUntil(predicate: () => boolean, label: string, rounds = 60) {
  for (let round = 0; round < rounds && !predicate(); round++) {
    await act(async () => {
      jest.advanceTimersByTime(100);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    });
  }
  if (!predicate()) throw new Error(`advanceUntil gave up: ${label}`);
}
const text = (host: ParentNode, slot: string) => host.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;
test("Stop asks the server to stop it; the answer, taken in, ends its clock and takes Stop away", async () => {
  const running = task("thr_child_t5", { parentThreadId: "thr_m5" });
  useBackgroundTasksStore.setState({ byThread: new Map([["thr_m5", [running]]]) });
  const calls = serve("thr_child_t5", "on", ({ url }) => (url.endsWith("/stop")
    ? jsonResponse({ task: { ...running, status: "stopped", seq: 9, stoppedBy: "user", finishedAt: "2026-10-18T09:01:13.000Z" } })
    : jsonResponse({ error: "not served" }, 500)));
  // As every host passes it: the store's copy.
  function Host() {
    const shown = useBackgroundTasks("thr_m5")[0]!;
    return <TaskSteps task={shown} />;
  }
  const host = await render(<Host />);
  await act(async () => { host.querySelector<HTMLElement>('[data-slot="task-stop"]')!.click(); });
  await settleUntil(() => (text(host, "task-steps-status") ?? "").startsWith("Stopped"), "stopped");
  expect(calls.filter((c) => c.method === "POST").map((c) => c.url)).toEqual(["/api/agents/tasks/task_thr_child_t5/stop"]);
  expect(text(host, "task-steps-status")).toBe(`Stopped · 1m 12s · ${formatClockMinutes("2026-10-18T09:01:13.000Z")}`);
  expect(host.querySelector('[data-slot="task-stop"]') === null).toBe(true);
});

test("a failed one says why, its status in red", async () => {
  serve("thr_child_t6", "on");
  const failed = task("thr_child_t6", { status: "failed", error: "Its replies kept reaching the output token limit.", finishedAt: "2026-10-18T09:02:11.000Z" });
  const host = await render(<TaskSteps task={failed} />);
  await settle();
  expect(text(host, "task-error")).toContain("output token limit");
  expect(host.querySelector('[data-slot="task-steps-status"]')!.classList.contains("text-destructive")).toBe(true);
});

/** A subagent's read of `/repo/<file>` (`step`) and its answer (`done`) in
 *  thread `id`, their message ids prefixed `prefix`. */
function readSteps(id: string, prefix: string) {
  return {
    step: (seq: number, callId: string, file: string) => agentMessage({
      id: `${prefix}-${seq}`, threadId: id, seq, role: "assistant", source: "self", wakeId: "w_child", createdAt: `2026-10-18T09:00:0${seq}.000Z`,
      content: { type: "assistant", text: "", toolCalls: [{ toolCallId: callId, toolName: "read", args: { path: `/repo/${file}` } }] }
    }),
    done: (seq: number, callId: string) => agentMessage({
      id: `${prefix}-${seq}`, threadId: id, seq, role: "tool", source: "self", wakeId: "w_child", createdAt: `2026-10-18T09:00:0${seq}.500Z`,
      content: { type: "tool_result", toolCallId: callId, toolName: "read", result: "…" }
    })
  };
}

test("a subagent's conversation that cannot be read says so, with Retry, instead of loading for good; Retry reads it again", async () => {
  let fail = true;
  mockFetchWithDetails(({ url }) => (url.includes("/api/agents/threads/thr_child_t9")
    ? (fail ? jsonResponse({ error: "Thread not found." }, 404) : jsonResponse(subagentPage("thr_child_t9", "done")))
    : jsonResponse({ error: "not served" }, 500)));
  const host = await render(<TaskSteps task={task("thr_child_t9", { status: "finished", finishedAt: "2026-10-18T09:04:13.000Z" })} />);
  await openSteps(host);
  await settleUntil(() => host.querySelector('[data-slot="inline-error"]') !== null, "the failure said");
  expect(host.querySelector('[data-slot="inline-error"]')!.textContent).toContain("Couldn't load its steps.");
  expect(host.querySelector('[data-slot="inline-error"]')!.textContent).toContain("Thread not found.");
  expect(host.querySelector('[data-slot="loading-line"]') === null).toBe(true);
  fail = false;
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!.click(); });
  await settleUntil(() => host.querySelectorAll('[data-slot="tool-call"]').length === 3, "its steps");
  expect(host.querySelector('[data-slot="inline-error"]') === null).toBe(true);
});

test("an older page that cannot be read says its earlier steps are missing, with Retry, which reads that page again", async () => {
  const id = "thr_child_pages_fail";
  const { step } = readSteps(id, "pf");
  let fail = true;
  const calls = mockFetchWithDetails(({ url }) => (url.includes("before=3")
    ? (fail ? jsonResponse({ error: "Server restarting." }, 503) : jsonResponse({ thread: { id }, messages: [step(1, "k1", "CHANGELOG.md")], hasMore: false }))
    : jsonResponse({ thread: { id }, messages: [step(3, "k2", "release-0.72.md")], hasMore: true, activeWake: null, readAt: null })));
  // Under StrictMode: the effect that asked is cleaned up before the answer.
  const { host } = await mountAsync(<StrictMode><MemoryRouter initialEntries={["/threads/thr_m"]}>
    <TaskSteps task={task(id, { status: "finished", finishedAt: "2026-10-18T09:04:13.000Z" })} />
  </MemoryRouter></StrictMode>);
  await openSteps(host);
  await settleUntil(() => host.querySelector('[data-slot="inline-error"]') !== null, "the missing steps said");
  expect(host.querySelector('[data-slot="inline-error"]')!.textContent).toContain("Couldn't load its earlier steps.");
  expect([...host.querySelectorAll('[data-slot="tool-call"] [data-slot="tool-detail"]')].map((d) => d.textContent)).toEqual(["release-0.72.md"]);
  fail = false;
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Retry")!.click(); });
  await settleUntil(() => host.querySelectorAll('[data-slot="tool-call"]').length === 2, "the earlier steps");
  expect([...host.querySelectorAll('[data-slot="tool-call"] [data-slot="tool-detail"]')].map((d) => d.textContent)).toEqual(["CHANGELOG.md", "release-0.72.md"]);
  expect(host.querySelector('[data-slot="inline-error"]') === null).toBe(true);
  expect(calls.filter((c) => c.url.includes("before=3")).length).toBe(2);
});

test("a task that cannot be read says so with the server's words; Retry reads it again", async () => {
  let refuse = true;
  const calls = mockFetch(({ url }) => (/\/api\/agents\/tasks\/[^/]+$/.test(url)
    ? (refuse ? jsonResponse({ error: "Server restarting." }, 503) : jsonResponse(taskDetail(task("thr_child_t13", { status: "finished" }), { reply: "Done." })))
    : jsonResponse({ error: "not served" }, 500)));
  const host = await render(<TaskSteps task={task("thr_child_t13", { status: "finished", finishedAt: "2026-10-18T09:04:13.000Z" })} />);
  await settleUntil(() => host.querySelector('[data-slot="task-brief"] [data-slot="inline-error"]') !== null, "why it could not be read");
  expect(text(host, "inline-error")).toContain("Couldn't load the task.");
  expect(text(host, "inline-error")).toContain("Server restarting.");
  refuse = false;
  await act(async () => { [...host.querySelectorAll<HTMLElement>('[data-slot="inline-error"] button')].find((b) => b.textContent === "Retry")!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="task-reply"]') !== null, "what it answered");
  expect([host.querySelector('[data-slot="inline-error"]') === null, calls.filter((c) => c.url.includes("/api/agents/tasks/")).length]).toEqual([true, 2]);
});

test("a command's output that can no longer be read says so under what was read, and says nothing once a read works again", async () => {
  const cmd = backgroundTask({ id: "task_cmd_flaky", kind: "command", childThreadId: null, title: "Run the e2e suite", command: "make e2e", outputPath: "/out/f.log" });
  let reads = 0;
  mockFetch(() => {
    reads++;
    if (reads === 2) return jsonResponse({ error: "Service unavailable" }, 503);
    return jsonResponse({ task: cmd, brief: "make e2e", reply: `ok ${reads}`, stepCount: 0, output: { shownLines: 1, totalLines: reads, bytes: 4, path: "/out/f.log" } });
  });
  fakeClock();
  const host = await render(<TaskSteps task={cmd} />);
  await advanceUntil(() => text(host, "task-output-text") === "ok 1", "its output");
  await advanceUntil(() => text(host, "task-output-error") !== null, "the failed read");
  expect(text(host, "task-output-error")).toContain("Couldn't load its output.");
  expect(text(host, "task-output-text")).toBe("ok 1");
  await advanceUntil(() => text(host, "task-output-text") === "ok 3", "the read that works again");
  expect([text(host, "task-output-text"), host.querySelector('[data-slot="task-output-error"]') === null]).toEqual(["ok 3", true]);
});
