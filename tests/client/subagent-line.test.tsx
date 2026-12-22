import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { AssistantMessage } from "@/routes/window/chat/AssistantMessage";
import type { ToolResultSpec } from "@/routes/window/chat/tool-run-summary";
import { useAgentChatStore, type AgentMessage } from "@/store/agent-chat";
import { refetchBackgroundTasks, useBackgroundTasksStore } from "@/store/background-tasks";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
import { backgroundTask, resetBackgroundTasksStore, taskDetail } from "../helpers/subagent-client.js";
import { agentMessage } from "../helpers/typed.js";

// A subagent is a line of its own where it started, out of its run, as a
// question's line is: what it is, its job, the step it is on (or how it
// ended), and how long it has run. A click opens its steps in place; the
// transcript neither scrolls to anything nor opens anything.

beforeEach(() => { setSystemTime(new Date("2026-10-18T09:01:13.000Z")); });
afterEach(() => {
  runCleanups();
  setSystemTime();
  // Its box and its sheet portal into document.body, outside the host.
  document.body.innerHTML = "";
  resetBackgroundTasksStore();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const SUB = { toolCallId: "c-sub", toolName: "subagent", args: { title: "0.72 release notes", task: "Summarise what changed in 0.72 from the material below." } };
const started: ToolResultSpec = { result: { taskId: "task_1", status: "started", message: "Started the subagent “0.72 release notes”." }, createdAt: "2026-10-18T09:00:01.000Z" };

function reply(threadId: string, calls: Array<{ toolCallId: string; toolName: string; args: unknown }>): AgentMessage {
  return agentMessage({ id: `a-${threadId}`, threadId, role: "assistant", source: "self", wakeId: "w_parent", createdAt: "2026-10-18T09:00:00.000Z", content: { type: "assistant", text: "", toolCalls: calls } });
}
const task = (over: Partial<BackgroundTaskDto> = {}) => backgroundTask({ childThreadId: "thr_child_l", ...over });
async function render(message: AgentMessage, results: Map<string, ToolResultSpec>, onToolExpandedChange?: (id: string, open: boolean) => void) {
  const { host } = await mountAsync(
    <AssistantMessage message={message} toolResultsByCallId={results} activeToolCallId={null} onToolExpandedChange={onToolExpandedChange} />,
    { path: "/threads/thr_m" }
  );
  return host;
}
/** A task that ended after task_1: the one page of thr_m read, with older done ones left unread. */
const LATER = task({ id: "task_9", title: "A later job", status: "finished", finishedAt: "2026-10-18T09:05:00.000Z" });
function holdPaged() {
  act(() => {
    useBackgroundTasksStore.setState({ byThread: new Map([["thr_m", [LATER]]]), pages: new Map([["thr_m", { olderDone: "cursor-9", loadingOlder: false, seq: 60 }]]) });
  });
}
const line = (host: ParentNode) => host.querySelector<HTMLElement>('[data-slot="subagent-line"]');
const text = (host: ParentNode, slot: string) => host.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;

test("a task older than the pages its conversation's list has read is read by its id: the line says how it ended, and the list stays as read", async () => {
  holdPaged();
  const calls = mockFetch(({ url }) => (/\/api\/agents\/tasks\/task_1$/.test(url)
    ? jsonResponse(taskDetail(task({ status: "finished", finishedAt: "2026-10-18T09:04:13.000Z" })))
    : jsonResponse({ error: "not served" }, 500)));
  const host = await render(reply("thr_m", [SUB]), new Map([["c-sub", started]]));
  await settleUntil(() => text(host, "subagent-line-state") !== null, "how it ended");
  expect([text(host, "subagent-line-state"), text(host, "subagent-line-clock")]).toEqual([" · Finished", "· 4m 12s"]);
  expect(calls.map((c) => c.url)).toStrictEqual(["/api/agents/tasks/task_1"]);
  expect(useBackgroundTasksStore.getState().byThread.get("thr_m")!.map((t) => t.id)).toEqual(["task_9"]);
});

test("a task that could not be read by its id is read again once the stream is back", async () => {
  holdPaged();
  let refuse = true;
  const calls = mockFetch(({ url }) => {
    if (/\/api\/agents\/tasks\/task_1$/.test(url)) {
      return refuse ? jsonResponse({ error: "Server restarting." }, 503) : jsonResponse(taskDetail(task({ status: "finished", finishedAt: "2026-10-18T09:04:13.000Z" })));
    }
    if (url.includes("/api/agents/threads/thr_m/tasks")) return jsonResponse({ tasks: [], seq: 60 });
    return jsonResponse({ error: "not served" }, 500);
  });
  const host = await render(reply("thr_m", [SUB]), new Map([["c-sub", started]]));
  await settleUntil(() => calls.some((c) => c.url.endsWith("/tasks/task_1")), "its read by id");
  await settle(20);
  expect(line(host)!.getAttribute("data-status")).toBe("unread");
  refuse = false;
  await act(() => refetchBackgroundTasks());
  await settleUntil(() => text(host, "subagent-line-state") !== null, "how it ended");
  expect(text(host, "subagent-line-state")).toBe(" · Finished");
});
