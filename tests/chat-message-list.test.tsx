import { afterEach, beforeEach, expect, jest, test, setSystemTime } from "bun:test";
import { act } from "react";
import { ChatMessageList } from "../src/client/routes/window/chat/ChatMessageList.js";
import { newThreadState, useAgentChatStore, type ThreadState } from "../src/client/store/agent-chat.js";
import { useWorkItemsStore } from "../src/client/store/work-items.js";
import { useProjectsStore } from "../src/client/store/projects.js";
import { workerMessageReplyMetadata } from "../src/shared/worker-message.js";
import { runCleanups } from "./helpers/cleanup.js";
import { mount, mountAsync, settle } from "./helpers/mount.js";
import { clientWorker, clientProject } from "./helpers/client-builders.js";
import type { ToolCall } from "../src/shared/agent-message-types.js";
import type { AgentWakeReason } from "../src/shared/api/agents.js";
import { fakeClock } from "./helpers/fake-clock.js";
import { fireAnimation, slotAnimating } from "./helpers/motion.js";

beforeEach(() => {
  useWorkItemsStore.setState({
    ...useWorkItemsStore.getInitialState(),
    items: new Map()
  }, true);
  useAgentChatStore.setState({ messageStreams: new Map() });
});

afterEach(() => {
  // Unmount before the work items the list reads are reset under it.
  runCleanups();
  setSystemTime();
  useWorkItemsStore.setState({
    ...useWorkItemsStore.getInitialState(),
    items: new Map()
  }, true);
  useAgentChatStore.setState({ messageStreams: new Map() });
});

// A reply names its worker only when the thread has more than one: its live
// workers, and every worker whose reply is in the transcript.
const workerReply = (seq: number, workerId: string, workerName: string) => row({
  role: "user", source: "worker-message", sourceThreadId: `thr-${workerId}`,
  content: { type: "text", text: `${workerName} says done.`, metadata: workerMessageReplyMetadata({ workerId: workerId, workerName: workerName }) }
});

test("a thread with two workers names a reply even when only one of them has replied", async () => {
  const at = "2026-08-02T00:00:00Z";
  const worker = (id: string) => clientWorker(id, { createdAt: at, updatedAt: at, ownerThreadId: "thr-1" });
  const project = clientProject("p1", { createdAt: at, updatedAt: at, workers: [worker("wkr-1"), worker("wkr-2")] });
  act(() => useProjectsStore.getState().setProjectsState([project]));
  try {
    const { container } = await renderList(makeThread([workerReply(1, "wkr-1", "Parser")]));
    expect(container.querySelector('[data-slot="worker-reply"]')!.firstElementChild!.textContent).toBe("Worker repliedParser");
  } finally {
    act(() => useProjectsStore.getState().setProjectsState([]));
  }
});

// Rows for the model only draw nothing: not their text, not a date row, not a
// cause line.
const modelOnlyRows: Array<{
  name: string;
  message: Pick<ThreadState["messages"][number], "source" | "wakeReason" | "content">;
  /** The stored text that must not show. */
  hidden: string;
}> = [
  {
    // A routing digest for the model, not an event: nothing, not even a date row.
    name: "a runtime context snapshot is not shown at all",
    message: {
      source: "runtime-context",
      wakeReason: "sweep",
      content: {
        type: "text",
        text: "[runtime_context]\nRAW WORK ITEM SNAPSHOT",
        metadata: { runtimeContextKind: "update" }
      }
    },
    hidden: "RAW WORK ITEM SNAPSHOT"
  },
  {
    name: "a plan reminder is not shown at all",
    message: {
      source: "plan-reminder",
      wakeReason: "pane-monitor",
      content: { type: "text", text: "<plan-reminder>\nRAW PLAN REMINDER\n</plan-reminder>" }
    },
    hidden: "RAW PLAN REMINDER"
  }
];

test.each(modelOnlyRows)("$name", async ({ message, hidden }) => {
  const thread = makeThread({
    id: "msg-1",
    threadId: "thr-1",
    seq: 1,
    role: "user",
    sourceThreadId: null,
    wakeId: "wake-1",
    createdAt: "2026-05-28T00:30:00Z",
    ...message
  });

  const { container } = await renderList(thread);
  expect(container.textContent).not.toContain(hidden);
  expect(container.querySelector('[role="separator"]') === null).toBe(true);
  expect(labels(container)).toEqual([]);
});

test("a read of a saved output says whose output it is, not the file's random id", async () => {
  const step = (seq: number, toolCallId: string, toolName: string, args: unknown, text = ""): ChatMessage => ({
    id: `assistant-${seq}`, threadId: "thr-1", seq, role: "assistant", source: "self", sourceThreadId: null, wakeId: "wake-1",
    content: { type: "assistant", text, toolCalls: [{ toolCallId, toolName, args }] },
    createdAt: `2026-08-02T10:04:0${seq}.000Z`
  });
  const result = (seq: number, toolCallId: string, toolName: string, value: unknown): ChatMessage => ({
    id: `tool-${seq}`, threadId: "thr-1", seq, role: "tool", source: "self", sourceThreadId: null, wakeId: null,
    content: { type: "tool_result", toolCallId, toolName, result: value },
    createdAt: `2026-08-02T10:04:0${seq}.500Z`
  });
  const path = "/Users/u/.mandate/resources/projects/p1/tool-output/thr_1/4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a.txt";
  const saved = [
    "<persisted-output>",
    "Output too large (80.0KB, 2400 lines). Full output saved to:",
    path,
    "",
    "Use read with this path plus offset/limit to inspect more.",
    "",
    "Preview (first 4.0KB):",
    "package session",
    "</persisted-output>"
  ].join("\n");
  const thread = makeThread([
    step(1, "c-spawn", "spawn_pane", { name: "Sample source" }, "Opening a pane"),
    result(2, "c-spawn", "spawn_pane", { paneId: "%12" }),
    step(3, "c-pane", "read_pane", { paneId: "%12" }, "Reading the source"),
    result(4, "c-pane", "read_pane", saved),
    step(5, "c-file", "read", { path, offset: 401, limit: 400 }, "Reading the next part"),
    result(6, "c-file", "read", "   401\tfunc (c *Cache) Store() {}")
  ]);
  const { container } = await renderList(thread);
  const lines = [...container.querySelectorAll('[data-slot="tool-run-line"]')].map((l) => l.textContent);
  expect(lines[2]).toContain("Read saved output ofSample source");
  expect(lines[2]).not.toContain("4d5e6f7a");
});

type ChatMessage = ThreadState["messages"][number];

function userMessage(seq: number, createdAt: string, text: string): ChatMessage {
  return {
    id: `user-${seq}`,
    threadId: "thr-1",
    seq,
    role: "user",
    source: "user",
    sourceThreadId: null,
    wakeId: null,
    content: { type: "text", text },
    createdAt
  };
}

/** The cause lines on the page, by their label. */
function labels(container: ParentNode): Array<string | null> {
  return [...container.querySelectorAll('[data-slot="provenance-label"]')].map((el) => el.textContent);
}

function makeThread(
  message: ThreadState["messages"][number] | ThreadState["messages"][number][]
): ThreadState {
  const messages = Array.isArray(message) ? message : [message];
  return {
    ...newThreadState(),
    threadId: "thr-1",
    messages,
    oldestSeqLoaded: messages[0]?.seq ?? 1
  };
}

/** Tool runs render collapsed; open every one so its calls are on the page. */
async function openRuns(container: HTMLElement) {
  await act(async () => {
    for (const line of container.querySelectorAll<HTMLButtonElement>('[data-slot="tool-run-line"]')) line.click();
  });
}

/** renderList on a fake clock, for the working line's own timers: mounted at
 *  once (settle waits on a real timer), and the clock is the test's to move. */
function renderListOnFakeClock(thread: ThreadState) {
  fakeClock();
  const { host, unmount } = mount(
    <ChatMessageList
      thread={thread}
      onLoadOlder={async () => {}}
      onRetryFailed={() => {}}
      onOpenWorker={() => {}}
    />
  );
  return { container: host, unmount };
}

async function renderList(thread: ThreadState) {
  const { host, unmount } = await mountAsync(
    <ChatMessageList
      thread={thread}
      onLoadOlder={async () => {}}
      onRetryFailed={() => {}}
      onOpenWorker={() => {}}
    />
  );
  await settle();
  return { container: host, unmount };
}

// ── why the agent spoke ─────────────────────────────────────────────────

type Row = ThreadState["messages"][number];
let rowSeq = 0;
function row(fields: Partial<Row> & Pick<Row, "role" | "source" | "content">): Row {
  rowSeq += 1;
  return {
    id: `row-${rowSeq}`, threadId: "thr-1", seq: rowSeq, sourceThreadId: null, wakeId: null,
    createdAt: `2026-08-02T10:${String(rowSeq).padStart(2, "0")}:00.000Z`,
    ...fields
  } as Row;
}
const reply = (text: string, wakeId: string, wakeReason: AgentWakeReason, toolCalls: ToolCall[] = []) => row({
  role: "assistant", source: "self", wakeId, wakeReason,
  content: { type: "assistant", text, toolCalls }
});

const monitorEvent = (lines: string[]) => row({
  role: "user", source: "command-monitor",
  content: { type: "text", text: ["[Mandate monitor event]", "monitorId: mon_1", "kind: command", ...lines].join("\n") }
});

test("a command monitor's wake is a cause line: what it watched and what happened, then the note", async () => {
  const cases: Array<[string[], string]> = [
    [["command: gh pr checks 123", "description: CI checks on PR 123", "result: succeeded"], "CI checks on PR 123 · succeeded"],
    [["command: gh api repos/o/r/issues/1/comments --jq '.[].id'", "description: New review comments", "result: changed"], "New review comments · changed"],
    [["command: gh pr checks 123", "description: CI checks on PR 123", "result: timeout"], "CI checks on PR 123 · timed out"],
    [["command: gh pr checks 123", "description: CI checks on PR 123", "result: failing"], "CI checks on PR 123 · failed 5 runs in a row"],
    // Without a description, the command, in code type.
    [["command: gh pr checks 123", "result: succeeded"], "gh pr checks 123 · succeeded"]
  ];
  for (const [lines, expected] of cases) {
    const { container, unmount } = await renderList(makeThread([monitorEvent([...lines, "note: Merge when green"]), reply("On it.", "wake-m", "command-monitor")]));
    expect(labels(container)).toEqual([expected]);
    expect(container.querySelector('[data-slot="provenance-detail"]')!.textContent).toBe("Merge when green");
    const code = container.querySelector('[data-slot="provenance-label"] code');
    expect([expected, code?.textContent ?? null]).toEqual([expected, lines.some((l) => l.startsWith("description:")) ? null : "gh pr checks 123"]);
    unmount();
  }
});

test("a pane monitor's wake is one cause line, and its timeout names the monitor", async () => {
  const paneMonitor = (result: string) => row({
    role: "user", source: "pane-monitor",
    content: { type: "text", text: ["[Mandate monitor event]", "monitorId: mon_pane_1", "kind: pane", "paneId: %12", "unchangedFor: 30s", result, "note: Wait for the server to settle"].join("\n") }
  });
  const cases: Array<[string, string]> = [["result: settled", "%12 went quiet for 30s"], ["result: timeout", "Monitor on %12 timed out"], ["result: target_missing", "%12 is gone"]];
  for (const [result, expected] of cases) {
    const { container, unmount } = await renderList(makeThread([paneMonitor(result)]));
    expect(labels(container)).toEqual([expected]);
    unmount();
  }
});

test("a pane monitor's event goes by its own monitorId, whatever its note says, and names the pane the monitor of that id did", async () => {
  const thread = makeThread([
    row({ role: "assistant", source: "self", wakeId: "w0", wakeReason: "user", content: { type: "assistant", text: "Opening a pane.", toolCalls: [{ toolCallId: "c-spawn", toolName: "spawn_pane", args: { name: "dev server" } }] } }),
    row({ role: "tool", source: "self", content: { type: "tool_result", toolCallId: "c-spawn", toolName: "spawn_pane", result: { paneId: "%12" } } }),
    row({ role: "assistant", source: "self", wakeId: "w0", wakeReason: "user", content: { type: "assistant", text: "Watching it.", toolCalls: [{ toolCallId: "c-watch", toolName: "monitor", args: { pane: { paneId: "%12" }, note: "x" } }] } }),
    row({ role: "tool", source: "self", content: { type: "tool_result", toolCallId: "c-watch", toolName: "monitor", result: { status: "registered", monitorId: "mon_pane_1", kind: "pane" } } }),
    // A note that spans lines, with a line that looks like a field.
    row({ role: "user", source: "pane-monitor", content: { type: "text", text: ["[Mandate monitor event]", "monitorId: mon_pane_1", "kind: pane", "paneId: %12", "unchangedFor: 30s", "result: timeout", "note: Wait for it", "monitorId: mon_pane_9", "result: settled"].join("\n") } }),
    reply("Still going.", "wake-9", "pane-monitor")
  ]);
  const { container } = await renderList(thread);
  expect(labels(container)).toEqual(["Monitor on dev server timed out"]);
});

test("a compaction's summary dialog counts what that compaction compacted", async () => {
  const open = async (extra: object) => {
    const summary = row({
      role: "user", source: "compression",
      content: { type: "summary", summary: "The gist so far.", replacedRange: [1, 1900], replacedCount: 1900, compactedCount: 1900, retained: [], ...extra }
    });
    const { container, unmount } = await renderList(makeThread([summary]));
    await act(async () => { (container.querySelector('[data-slot="context-boundary"] button') as HTMLButtonElement).click(); });
    await settle();
    const said = document.body.querySelector('[role="dialog"] p')?.textContent ?? "";
    unmount();
    return said;
  };
  expect(await open({ compactedCount: 327 })).toStartWith("Compacted 327 earlier messages for future replies.");
  expect(await open({ compactedCount: 1 })).toStartWith("Compacted 1 earlier message for future replies.");
});

const workingLineOf = (container: HTMLElement) => container.querySelector('[data-slot="working-indicator"]');
const slotText = (container: HTMLElement, slot: string) =>
  container.querySelector(`[data-slot="working-indicator"] [data-slot="${slot}"]`)?.textContent ?? null;

test("the working line fades in as a turn starts and out as it ends; opened mid-turn, it is just there", async () => {
  slotAnimating("shown", (el) => (el.className.includes("animate-out") ? "exit" : "none"));
  const list = (thread: ThreadState) => <ChatMessageList thread={thread} onLoadOlder={async () => {}} onRetryFailed={() => {}} onOpenWorker={() => {}} />;
  const idle = makeThread([]);
  const running: ThreadState = { ...idle, wakePhase: { wakeId: "w1", phase: "thinking" } };
  const fading = (host: HTMLElement) => workingLineOf(host)?.closest('[data-slot="shown"]')?.className.split(/\s+/).filter((c) => c === "animate-in" || c === "animate-out") ?? null;
  const midTurn = await mountAsync(list(running));
  expect(fading(midTurn.host)).toEqual([]);
  midTurn.unmount();
  const { host, rerender } = await mountAsync(list(idle));
  expect(workingLineOf(host) === null).toBe(true);
  await act(async () => { rerender(list(running)); });
  expect(fading(host)).toEqual(["animate-in"]);
  // The turn ends: the line fades out as it was, then is gone.
  await act(async () => { rerender(list(idle)); });
  expect([fading(host), slotText(host, "working-verb")]).toEqual([["animate-out"], "Working…"]);
  fireAnimation(host.querySelector('[data-slot="shown"]')!, "animationend", "exit");
  await settle();
  expect(workingLineOf(host) === null).toBe(true);
});

function timedReply(id: string, seq: number, wakeId: string, createdAt: string, wakeStartedAt: string, text: string): ThreadState["messages"][number] {
  return {
    id, threadId: "thr-1", seq, role: "assistant", source: "self", sourceThreadId: null, wakeId, wakeStartedAt, createdAt,
    content: { type: "assistant", text }
  };
}

function ask(id: string, seq: number, createdAt: string, text: string): ThreadState["messages"][number] {
  return { id, threadId: "thr-1", seq, role: "user", source: "user", sourceThreadId: null, wakeId: null, createdAt, content: { type: "text", text } };
}

test("the mark stops turning when reduced motion is switched on mid-turn", async () => {
  const REDUCE = "(prefers-reduced-motion: reduce)";
  const listeners = new Set<(event: { matches: boolean }) => void>();
  let reduce = false;
  const realMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    get matches() { return query === REDUCE && reduce; },
    media: query, onchange: null,
    addEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { if (query === REDUCE) listeners.add(listener); },
    removeEventListener: (_type: string, listener: (event: { matches: boolean }) => void) => { listeners.delete(listener); },
    addListener() {}, removeListener() {}, dispatchEvent: () => false
  })) as unknown as typeof window.matchMedia;
  const view = renderListOnFakeClock({ ...makeThread([]), wakePhase: { wakeId: "w1", phase: "thinking" } });
  try {
    act(() => {
      reduce = true;
      for (const listener of listeners) listener({ matches: true });
    });
    const seen = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      seen.add(slotText(view.container, "working-glyph") ?? "");
      act(() => { jest.advanceTimersByTime(130); });
    }
    expect([...seen]).toEqual(["✻"]);
  } finally {
    view.unmount();
    window.matchMedia = realMatchMedia;
  }
});

// ── a message's action line ────────────────────────────────
// The user's message and each turn's last reply have a line of their own
// under them, in the row: a Copy and the row's time. A reply's Copy takes
// everything the agent said in its turn; a long turn's time also says how
// long it worked. Only the most recent reply's line always shows. Hover,
// keyboard focus and the touch rule are CSS that happy-dom does not apply, so
// the classes are pinned here and e2e/message-copy.test.ts checks what is drawn.

/** Runs with a clipboard that records what is written to it. */
async function withClipboard(run: (writes: string[]) => Promise<void>) {
  const writes: string[] = [];
  const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const secure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { writes.push(text); } } });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  try {
    await run(writes);
  } finally {
    if (original) Object.defineProperty(navigator, "clipboard", original);
    else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    if (secure) Object.defineProperty(window, "isSecureContext", secure);
  }
}

const classesOf = (el: Element) => el.className.split(/\s+/).filter(Boolean);
const actionLines = (container: ParentNode) => [...container.querySelectorAll<HTMLElement>('[data-slot="row-actions"]')];
/** An action line as the reader meets it: its side, whether it shows at rest, what it says, whether it can copy. */
const lineOf = (line: HTMLElement) => ({
  side: line.dataset.side,
  shown: !classesOf(line).includes("opacity-0"),
  says: line.textContent,
  copies: line.querySelector('button[aria-label="Copy message"]') !== null
});
// ── the manager's messages in a worker's chat ───────
// Every bubble in a worker's chat was its manager's, drawn as
// the user's own. They now say whose they are, and a long one is folded.

function fromManager(seq: number, createdAt: string, text: string): ChatMessage {
  return { ...userMessage(seq, createdAt, text), id: `manager-${seq}`, source: "manager" };
}
const LONG_TASK = `Task: sort this week's export records.\n${"Check each record's source and time. ".repeat(60)}`;
const bubbles = (container: ParentNode) => [...container.querySelectorAll<HTMLElement>('[data-slot="transcript-row"]')]
  .filter((row) => row.querySelector('[data-slot="user-bubble"]'))
  .map((row) => ({
    sender: row.querySelector('[data-slot="sender-label"]')?.textContent ?? null,
    fold: row.querySelector('[data-slot="bubble-fold"]')?.textContent ?? null,
    clamped: classesOf(row.querySelector('[data-slot="bubble-text"]')!).includes("line-clamp-8")
  }));

test("Show more opens a folded message in place and Show less folds it again; Copy takes all of it either way", async () => {
  await withClipboard(async (writes) => {
    const { container } = await renderList(makeThread([
      fromManager(1, "2026-10-09T15:54:00.000Z", LONG_TASK),
      timedReply("r1", 2, "w1", "2026-10-09T15:56:00.000Z", "2026-10-09T15:54:01.000Z", "Checked.")
    ]));
    // The line's one button: for 1.5s after a copy its label reads Copied.
    const copyTask = async () => {
      await act(async () => { container.querySelector<HTMLElement>('[data-slot="row-actions"][data-side="end"] button')!.click(); });
    };
    await copyTask();
    await act(async () => { container.querySelector<HTMLElement>('[data-slot="bubble-fold"]')!.click(); });
    expect(bubbles(container)[0]).toEqual({ sender: "Manager", fold: "Show less", clamped: false });
    await copyTask();
    await act(async () => { container.querySelector<HTMLElement>('[data-slot="bubble-fold"]')!.click(); });
    expect(bubbles(container)[0]).toEqual({ sender: "Manager", fold: "Show more", clamped: true });
    expect(writes).toStrictEqual([LONG_TASK, LONG_TASK]);
  });
});

// ── a turn that ends without a reply ────────────────────────────────────
// The agent tidied up and had nothing to add. The last thing such a turn drew
// was a folded run of tool calls, which is also what a turn still working
// looks like. Its last row now has a line of its own: under the sentence the
// agent closed with, the time; with no such sentence, that it finished.

type NamedCall = [id: string, name: string, args?: Record<string, unknown>];
function called(seq: number, wakeId: string, createdAt: string, calls: NamedCall[], wakeStartedAt: string, text = ""): Row {
  return {
    id: `step-${seq}`, threadId: "thr-1", seq, role: "assistant", source: "self", sourceThreadId: null, wakeId, wakeStartedAt, createdAt,
    content: { type: "assistant", text, toolCalls: calls.map(([toolCallId, toolName, args]) => ({ toolCallId, toolName, args: args ?? {} })) }
  };
}
function answered(seq: number, wakeId: string, toolCallId: string, toolName: string, createdAt: string): Row {
  return {
    id: `answer-${seq}`, threadId: "thr-1", seq, role: "tool", source: "self", sourceThreadId: null, wakeId, createdAt,
    content: { type: "tool_result", toolCallId, toolName, result: { ok: true } }
  };
}
const CLOSING = "The rewrite is finished and nothing is waiting on a worker.";
/** A question and its answer, then a turn that tidies up and says nothing. `last` is what its final call is. */
function afterTidyingUp(last: NamedCall | null, endsAt = "2026-10-10T01:06:10.000Z"): Row[] {
  const began = "2026-10-10T01:06:00.000Z";
  return [
    ask("q1", 1, "2026-10-10T01:00:00.000Z", "Post the comment as written."),
    timedReply("r1", 2, "wake-0", "2026-10-10T01:01:00.000Z", "2026-10-10T01:00:01.000Z", "Posted as written."),
    called(3, "wake-1", "2026-10-10T01:06:01.000Z", [["c1", "read_plan"]], began),
    answered(4, "wake-1", "c1", "read_plan", "2026-10-10T01:06:02.000Z"),
    called(5, "wake-1", "2026-10-10T01:06:03.000Z", [["c2", "dismiss_work_item"], ["c3", "memory_update"]], began),
    answered(6, "wake-1", "c2", "dismiss_work_item", "2026-10-10T01:06:04.000Z"),
    answered(7, "wake-1", "c3", "memory_update", "2026-10-10T01:06:05.000Z"),
    ...(last ? [called(8, "wake-1", "2026-10-10T01:06:06.000Z", [last], began), answered(9, "wake-1", last[0], last[1], "2026-10-10T01:06:07.000Z")] : []),
    called(10, "wake-1", endsAt, [], began)
  ];
}
const settledLines = (container: ParentNode) => [...container.querySelectorAll('[data-slot="turn-settled"]')].map((el) => el.textContent);
const runLines = (container: ParentNode) => [...container.querySelectorAll('[data-slot="tool-run-line"]')].map((el) => el.textContent);

test("a turn that closed its follow-up and said nothing ends with the sentence it gave; the call leaves the run", async () => {
  const { container } = await renderList(makeThread(afterTidyingUp(["c4", "end_sweep", { reason: CLOSING }])));
  expect(settledLines(container)).toEqual([CLOSING]);
  // Three calls are left in the run, where there were four.
  expect(runLines(container)).toEqual(["Read a plan, used 2 tools"]);
  // The sentence is the row's last thing, after its run.
  const row = container.querySelector('[data-slot="turn-settled"]')!.closest('[data-slot="transcript-row"]')!;
  const order = [...row.querySelectorAll('[data-slot="tool-run-line"], [data-slot="turn-settled"], [data-slot="row-actions"]')].map((el) => (el as HTMLElement).dataset.slot);
  expect(order).toStrictEqual(["tool-run-line", "turn-settled", "row-actions"]);
  expect(actionLines(container).map(lineOf)).toEqual([
    { side: "end", shown: false, says: "01:00", copies: true },
    // The last reply keeps its line in sight: the turn after it said nothing.
    { side: "start", shown: true, says: "01:01", copies: true },
    // Under the sentence only the time: the sentence says the rest.
    { side: "start", shown: true, says: "01:06", copies: false }
  ]);
  await openRuns(container);
  const calls = [...container.querySelectorAll('[data-slot="tool-call"]')].map((el) => el.textContent ?? "");
  expect(calls).toHaveLength(3);
  expect(calls.filter((text) => text.includes("Ended the sweep"))).toEqual([]);
});
