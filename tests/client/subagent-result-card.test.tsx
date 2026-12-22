import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "@/store/agent-chat";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil } from "../helpers/mount.js";
import { agentMessage } from "../helpers/typed.js";
import { backgroundTask, resetBackgroundTasksStore, taskDetail } from "../helpers/subagent-client.js";
import { useBackgroundTasksStore } from "@/store/background-tasks";

// A subagent's result lands in the conversation that started it as one line:
// not the user's words, and the cause of the agent's next turn. Its reply
// opens from the line, in a box at it (on a phone, the sheet), as a worker's
// reply does on Personal agent's page. The line is drawn from what the result
// records (its metadata); the message's text is what the model reads, and is
// not drawn.

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const REPLY = "Found **two call sites** of retryWake: the runtime's dispatcher and the wake loop's step.";
const MODEL_TEXT = `[Subagent result] “Find the retry call sites”: finished after 4m 12s.\n\n${REPLY}`;

function result(over: { text?: string; metadata?: Record<string, unknown> } = {}): AgentMessage {
  return agentMessage({
    id: "res-1", threadId: "thr_m", seq: 5, role: "user", source: "subagent-result", sourceThreadId: "thr_child_r",
    createdAt: "2026-10-18T09:04:14.000Z",
    content: {
      type: "text",
      text: over.text ?? MODEL_TEXT,
      metadata: over.metadata ?? { taskId: "task_1", outcome: "finished", title: "Find the retry call sites", durationMs: 252_000, reply: REPLY }
    }
  });
}
const answered = agentMessage({
  id: "a-6", threadId: "thr_m", seq: 6, role: "assistant", source: "self", wakeId: "w_res", wakeReason: "subagent-result",
  createdAt: "2026-10-18T09:04:20.000Z", content: { type: "assistant", text: "Both call sites are in the wake path." }
});

async function list(messages: AgentMessage[]) {
  const thread: ThreadState = { ...newThreadState(), threadId: "thr_m", loaded: true, messages, oldestSeqLoaded: messages[0]!.seq };
  const { host } = await mountAsync(<ChatMessageList thread={thread} onLoadOlder={async () => {}} />, { path: "/threads/thr_m" });
  await settle();
  return host;
}
const card = (host: ParentNode) => host.querySelector('[data-slot="subagent-result"]');
const box = () => document.querySelector<HTMLElement>('[data-slot="subagent-reply"]');
const openReply = (host: ParentNode) => act(() => { host.querySelector<HTMLElement>('[data-slot="subagent-result-open"]')!.click(); });

test("a failed one says why, as its run recorded it; one that did not fail, or a result from before the reason was kept, says nothing more", async () => {
  const failed = await list([result({ metadata: {
    taskId: "task_1", outcome: "failed", title: "Find the retry call sites", durationMs: 42_000, reply: null, error: "The provider refused the request."
  } })]);
  expect(card(failed)!.querySelector('[data-slot="subagent-result-head"]')!.textContent).toBe("Subagent · Find the retry call sites · Failed · 42s");
  await openReply(failed);
  expect(box()!.querySelector('[data-slot="subagent-result-error"]')!.textContent).toBe("The provider refused the request.");
  expect(box()!.querySelector('[data-slot="subagent-reply-state"]')!.textContent).toBe("Subagent · Failed · 42s");
  runCleanups();
  // Nothing to open: the line alone.
  const older = await list([result({ metadata: { taskId: "task_1", outcome: "failed", title: "Find the retry call sites", durationMs: 42_000, reply: null } })]);
  expect(card(older)!.querySelector('[data-slot="subagent-result-open"]') === null).toBe(true);
  expect(card(older)!.querySelector('[data-slot="subagent-result-head"]')!.textContent).toBe("Subagent · Find the retry call sites · Failed · 42s");
  runCleanups();
  const finished = await list([result({ metadata: { taskId: "task_1", outcome: "finished", title: "Find the retry call sites", durationMs: 42_000, reply: REPLY, error: "stale" } })]);
  await openReply(finished);
  expect(box()!.querySelector('[data-slot="subagent-result-error"]') === null).toBe(true);
  expect(box()!.querySelector('[data-slot="subagent-result-reply"]') !== null).toBe(true);
});

// A background command's end lands as one line: what it was, how it ended
// and how long it ran; never its output. It woke the turn under it, so it
// reads as that turn's cause, as a pane's change or an alarm does: smaller
// and fainter than the line where the command started, not a second command.
const ended = agentMessage({
  id: "cmd-1", threadId: "thr_m", seq: 5, role: "user", source: "command-result", createdAt: "2026-10-18T09:04:14.000Z",
  content: {
    type: "text",
    text: "[Background command] “Lint the whole tree”: exited 1 after 3m 09s.\n\nLast 1 of 412 lines (the whole output is in /out/x.log):\n3 issues found",
    metadata: { taskId: "task_lint", title: "Lint the whole tree", outcome: "exited", exitCode: 1, signal: null, durationMs: 189_000, outputLines: 412 }
  }
});

// Its line opens what the line where it started opens: the command and its output.
test("a command's result line opens the command and its output once its task is read", async () => {
  resetBackgroundTasksStore();
  onCleanup(resetBackgroundTasksStore);
  const lint = backgroundTask({
    id: "task_lint", kind: "command", childThreadId: null, title: "Lint the whole tree", command: "make lint", outputPath: "/out/x.log",
    status: "failed", exitCode: 1, error: "exit 1", startedAt: "2026-10-18T09:01:05.000Z", finishedAt: "2026-10-18T09:04:14.000Z"
  });
  act(() => { useBackgroundTasksStore.setState({ byThread: new Map([["thr_m", [lint]]]) }); });
  mockFetch(({ url }) => (/\/api\/agents\/tasks\/task_lint$/.test(new URL(url, "http://x").pathname)
    ? jsonResponse(taskDetail(lint, { brief: "make lint", reply: "src/a.ts:3 unused import\n3 issues found" }))
    : jsonResponse({ error: "not served" }, 500)));
  const host = await list([ended, { ...answered, wakeReason: "command-result" }]);
  const open = host.querySelector<HTMLElement>('[data-slot="command-result"] button')!;
  expect(open.textContent).toBe("Lint the whole tree · ended · Exit 1 · 3m 09s");
  await act(async () => { open.click(); });
  const steps = () => document.querySelector('[data-slot="task-steps-popover"]');
  await settleUntil(() => steps()?.querySelector('[data-slot="task-output-text"]') != null, "the command's output");
  expect(steps()!.querySelector('[data-slot="task-command-text"]')!.textContent).toBe("make lint");
  expect(steps()!.querySelector('[data-slot="task-output-text"]')!.textContent).toBe("src/a.ts:3 unused import\n3 issues found");
});

// A command's result that lands while the turn that started it goes on draws
// no line of its own: the line where it started already shows how it ended.
// One that wakes a later turn, or that nothing has answered yet, keeps it.
test("a command's result that lands in the turn that started it draws no line; one that wakes a later turn does", async () => {
  mockFetch(() => jsonResponse({ error: "not served" }, 500));
  const start = (wakeId: string) => [
    agentMessage({
      id: "s-1", threadId: "thr_m", seq: 1, role: "assistant", source: "self", wakeId, createdAt: "2026-10-21T14:17:17.000Z",
      content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "c-1", toolName: "bash", args: { command: "curl -s localhost", description: "Send two requests", run_in_background: true } }] }
    }),
    agentMessage({
      id: "s-2", threadId: "thr_m", seq: 2, role: "tool", source: "self", wakeId, createdAt: "2026-10-21T14:17:17.500Z",
      content: { type: "tool_result", toolCallId: "c-1", toolName: "bash", result: { taskId: "task_bg", status: "running", message: "Running in the background as task_bg." } }
    })
  ];
  const landed = agentMessage({
    id: "r-1", threadId: "thr_m", seq: 3, role: "user", source: "command-result", createdAt: "2026-10-21T14:17:27.000Z",
    content: {
      type: "text",
      text: "[Background command] “Send two requests”: exited 0 after 9s.",
      metadata: { taskId: "task_bg", title: "Send two requests", outcome: "exited", exitCode: 0, signal: null, durationMs: 9_000, outputLines: 12 }
    }
  });
  const after = (wakeId: string) => agentMessage({
    id: "n-1", threadId: "thr_m", seq: 4, role: "assistant", source: "self", wakeId, createdAt: "2026-10-21T14:17:45.000Z",
    content: { type: "assistant", text: "Both requests came back 200." }
  });
  const resultLine = (host: ParentNode) => host.querySelector('[data-slot="command-result"]') !== null;

  const sameTurn = await list([...start("w_a"), landed, after("w_a")]);
  expect(sameTurn.textContent).toContain("Both requests came back 200.");
  expect(resultLine(sameTurn)).toBe(false);
  expect(resultLine(await list([...start("w_a"), landed, { ...after("w_b"), wakeReason: "command-result" }]))).toBe(true);
  expect(resultLine(await list([...start("w_a"), landed]))).toBe(true);
  // Mail that lands with it (here the turn's runtime context) does not decide.
  const context = agentMessage({ id: "x-1", threadId: "thr_m", seq: 4, role: "user", source: "runtime-context", createdAt: "2026-10-21T14:17:28.000Z", content: { type: "text", text: "[runtime_context]" } });
  expect(resultLine(await list([...start("w_a"), landed, context, { ...after("w_a"), seq: 5 }]))).toBe(false);
  // Older messages not loaded yet: without the call that started it there is no
  // start line on the page, so the result keeps its line.
  expect(resultLine(await list([start("w_a")[1]!, landed, after("w_a")]))).toBe(true);
});

test("on a phone a reply with nothing to tap can still be reached from the keyboard: focus in it raises the sheet", async () => {
  onCleanup(fakePhoneWidth());
  const host = await list([result(), answered]);
  await openReply(host);
  await settleUntil(() => Boolean(box()?.querySelector('[data-slot="bottom-sheet-body"]')), "subagent reply sheet mounted");
  const body = box()!.querySelector<HTMLElement>('[data-slot="bottom-sheet-body"]')!;
  expect(body.className).toContain("overflow-hidden");
  const reachable = body.querySelector<HTMLElement>('[tabindex="0"]');
  expect(reachable === null).toBe(false);
  // happy-dom counts every focus as from the keyboard.
  await act(async () => { reachable!.focus(); });
  expect(body.className).toContain("overflow-y-auto");
});
