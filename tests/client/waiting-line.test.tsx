import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { ChatMessageList } from "../../src/client/routes/window/chat/ChatMessageList.js";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "../../src/client/store/agent-chat.js";
import type { AgentPendingMonitorDto } from "../../src/shared/api/agents.js";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settle } from "../helpers/mount.js";
// The waiting line: an agent that ended its turn on a monitor
// still waits on it. While no turn runs, the transcript ends with what it
// waits on, and that monitor's row reads in the present.

// The deadline reads as a clock on the day itself: pin the day.
beforeEach(() => { setSystemTime(new Date("2026-10-08T12:52:00.000Z")); });
afterEach(() => {
  runCleanups();
  setSystemTime();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
});

const at = "2026-10-08T12:50:00.000Z";
const row = (seq: number, m: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">): AgentMessage => ({
  id: `m${seq}`, threadId: "t1", seq, source: "self", sourceThreadId: null, wakeId: "w1", createdAt: at, ...m
} as AgentMessage);

// A Codex pane opened by name, then watched.
const messages: AgentMessage[] = [
  row(1, { role: "user", source: "user", wakeId: null, content: { type: "text", text: "Review PR 48" } }),
  row(2, { role: "assistant", content: { type: "assistant", text: "", toolCalls: [
    { toolCallId: "c1", toolName: "spawn_pane", args: { name: "Codex PR48" } },
    { toolCallId: "c2", toolName: "monitor", args: { pane: { paneId: "%103", quietFor: "45s" }, note: "read the review" } }
  ] } }),
  row(3, { role: "tool", content: { type: "tool_result", toolCallId: "c1", toolName: "spawn_pane", result: { paneId: "%103" } } }),
  row(4, { role: "tool", content: { type: "tool_result", toolCallId: "c2", toolName: "monitor", result: { status: "registered", kind: "pane", monitorId: "mon_pane_1", quietFor: "45s", timeoutAt: "2026-10-08T13:21:00.000Z" } } }),
  row(5, { role: "assistant", content: { type: "assistant", text: "Codex is reviewing; I will read it when it settles." } })
];
const thread = (patch: Partial<ThreadState>): ThreadState =>
  ({ ...newThreadState(), threadId: "t1", loaded: true, messages, oldestSeqLoaded: 1, ...patch });

async function render(state: ThreadState) {
  const { host } = await mountAsync(<ChatMessageList thread={state} onLoadOlder={async () => {}} onRetryFailed={() => {}} />);
  await settle();
  return host;
}

// The card behind a command monitor's line: how many times it ran, the last
// and next run, its last five runs and its command. The same card the cause
// lines open; a pane monitor or an alarm has none.
const RUNNING: AgentPendingMonitorDto = {
  kind: "command", id: "mon_1", command: "glab ci status --branch fix/evict-order | tail -1", description: "CI pipeline for MR !12", everyMs: 120_000,
  wakeWhen: "succeeds", timeoutAt: "2026-10-08T19:57:00.000Z", note: "When it passes, merge MR !12 and tell the user.", createdAt: "2026-10-08T12:00:00.000Z",
  runCount: 23, lastRunAt: "2026-10-08T12:50:00.000Z", nextRunAt: "2026-10-08T12:52:30.000Z",
  recentRuns: [
    { at: "2026-10-08T12:50:00.000Z", exitCode: 1, timedOut: false, changed: false, line: "pipeline 34 running · stage 4/5" },
    { at: "2026-10-08T12:48:00.000Z", exitCode: 1, timedOut: false, changed: false, line: "pipeline 34 running · stage 3/5" }
  ]
};
const card = () => document.querySelector<HTMLElement>('[data-slot="cause-details"]');

test("a command monitor's waiting line opens its card: runs counted, last and next, the recent runs, the command", async () => {
  const host = await render(thread({ monitors: [RUNNING] }));
  const trigger = host.querySelector<HTMLButtonElement>('[data-slot="waiting-line"] [data-slot="cause-details-trigger"]')!;
  expect(trigger.textContent).toContain("Monitoring CI pipeline for MR !12");
  expect(card() === null).toBe(true);
  await act(async () => { trigger.click(); });
  const shown = card()!;
  expect(shown.querySelector('[data-slot="cause-details-title"]')!.textContent).toBe("CI pipeline for MR !12");
  expect(shown.querySelector('[data-slot="cause-details-meta"]')!.textContent).toBe("Ran 23 times · last 12:50 · next 12:52 · every 2m · until 19:57");
  expect(shown.querySelector('[data-slot="cause-details-note"]')!.textContent).toBe("When it passes, merge MR !12 and tell the user.");
  const runs = [...shown.querySelectorAll('[data-slot="cause-details-run"]')].map((row) => [...row.children].map((cell) => cell.textContent));
  expect(runs).toEqual([["12:50", "exit 1", "pipeline 34 running · stage 4/5"], ["12:48", "exit 1", "pipeline 34 running · stage 3/5"]]);
  expect(shown.querySelector('[data-slot="cause-details-runs-earlier"]')!.textContent).toBe("21 earlier runs");
  expect([...shown.querySelectorAll('[data-slot="cause-details-block-label"]')].map((label) => label.textContent)).toEqual(["Command"]);
});
