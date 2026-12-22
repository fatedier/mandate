import { afterEach, expect, test } from "bun:test";
import { ChatMessageList } from "../../src/client/routes/window/chat/ChatMessageList.js";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "../../src/client/store/agent-chat.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";

// Quick commands: the run's line named a call only while it ran, a frame
// for a quick one, so a turn read "Ran N commands" and "Working…" and
// nothing of what it did; and the working line left for each call and came
// back, moving the whole chat by its height twice a call. While the running
// turn is on a run, its line now names the latest call, and the working line
// stays: one clock, the turn's, and a height that holds.

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const at = (second: number) => `2026-10-17T09:00:${String(second).padStart(2, "0")}.000Z`;
const base = { threadId: "t1", sourceThreadId: null } as const;
const user = (seq: number, text: string): AgentMessage =>
  ({ ...base, id: `u${seq}`, seq, role: "user", source: "user", wakeId: null, createdAt: at(seq), content: { type: "text", text } } as AgentMessage);
const step = (seq: number, wakeId: string, text: string, call?: { id: string; description: string }): AgentMessage => ({
  ...base, id: `a${seq}`, seq, role: "assistant", source: "self", wakeId, createdAt: at(seq),
  content: { type: "assistant", text, toolCalls: call ? [{ toolCallId: call.id, toolName: "bash", args: { command: "true", description: call.description } }] : [] }
} as AgentMessage);
const result = (seq: number, wakeId: string, callId: string): AgentMessage => ({
  ...base, id: `t${seq}`, seq, role: "tool", source: "self", wakeId, createdAt: at(seq),
  content: { type: "tool_result", toolCallId: callId, toolName: "bash", result: { exitCode: 0, stdout: "ok" } }
} as AgentMessage);

/** Three quick commands of wake w1; the third has no result yet when `running`. */
function turn(running: boolean): AgentMessage[] {
  return [
    user(1, "Clean up the docker leftovers"),
    step(2, "w1", "", { id: "c1", description: "List e2e containers" }),
    result(3, "w1", "c1"),
    step(4, "w1", "", { id: "c2", description: "Find the e2e image" }),
    result(5, "w1", "c2"),
    step(6, "w1", "", { id: "c3", description: "Remove stopped containers" }),
    ...(running ? [] : [result(7, "w1", "c3")])
  ];
}

const thinking = (messages: AgentMessage[], over: Partial<ThreadState> = {}): ThreadState => ({
  ...newThreadState(), threadId: "t1", loaded: true, messages, oldestSeqLoaded: 1,
  wakePhase: { wakeId: "w1", phase: "thinking", startedAt: at(1) }, ...over
});

async function draw(state: ThreadState) {
  const { host } = await mountAsync(<ChatMessageList thread={state} onLoadOlder={async () => {}} onRetryFailed={() => {}} />);
  await settle();
  return host;
}
const lines = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>('[data-slot="tool-run-line"]')];
// A step that wrote nothing (empty, or reasoning only) while the turn goes
// on is drawn as nothing: it is not where the turn is.
test("a step the turn drew nothing for leaves the line on the run", async () => {
  const host = await draw(thinking([...turn(false), step(8, "w1", "")]));
  const [line] = lines(host);
  expect(line!.textContent).toContain("RanRemove stopped containers");
  expect(line!.textContent).toContain("· 3 calls");
});
