import { expect, test } from "bun:test";
import type { BackgroundTaskDto } from "@shared/api-contracts";
import { endedOpenKey, openEndedPausesFollow, peekOpenKey } from "@/routes/window/chat/subagent-lines";
import type { TranscriptItem } from "@/routes/window/chat/transcript-rows";
import { agentMessage } from "../helpers/typed.js";
import { backgroundTask } from "../helpers/subagent-client.js";

// The commands a row started that have ended read as one line once two or
// more have: what they were, latest first, and how many failed, were stopped
// or were cut short. Everything else a row started keeps its own line.

const ended = (n: number, over: Partial<BackgroundTaskDto>): BackgroundTaskDto =>
  backgroundTask({ id: `task_${n}`, kind: "command", childThreadId: null, title: `Job ${n}`, status: "finished", exitCode: 0, ...over });
const held = (...tasks: BackgroundTaskDto[]) => new Map(tasks.map((task) => [task.id, task]));
const startCall = (n: number) => ({ toolCallId: `c${n}`, toolName: "bash", args: { command: `job-${n}`, run_in_background: true } });
const step = (id: string, calls: Array<{ toolCallId: string; toolName: string; args: unknown }>, text = "") => agentMessage({
  id, threadId: "thr_m", role: "assistant", source: "self", wakeId: "w1", createdAt: "2026-10-18T09:00:00.000Z",
  content: { type: "assistant", text, toolCalls: calls }
});
const startResults = new Map<string, { result: unknown }>([
  ["c1", { result: { taskId: "task_1", status: "running" } }],
  ["c2", { result: { taskId: "task_2", status: "running" } }],
  ["c3", { result: { taskId: "task_3", status: "running" } }],
  ["c-ls", { result: "stdout:\nok\nexitCode: 0" }]
]);
const twoEnded = held(ended(1, { finishedAt: "2026-10-18T09:00:10.000Z" }), ended(2, { finishedAt: "2026-10-18T09:00:20.000Z" }));
const msgRows = (...messages: ReturnType<typeof step>[]): TranscriptItem[] => messages.map((message) => ({ kind: "msg", message }));

test("the pause splits runs where the list does: a step that sent a card ends its run", () => {
  const open = new Set([endedOpenKey("c2")]);
  const rows = msgRows(step("a1", [startCall(1)]), step("a2", [startCall(2)]));
  expect(openEndedPausesFollow(rows, startResults, open, twoEnded)).toBe(true);
  // a1 sent a card: a2 is a row of its own, with one ended command, no fold.
  expect(openEndedPausesFollow(rows, startResults, open, twoEnded, (m) => m.id === "a1")).toBe(false);
});

test("a command whose steps are open is kept out of the fold for the pause as for the drawing", () => {
  // The fold lost its other commands (the cache trimmed them) but kept its
  // mark; the reader opened the remaining command's steps; another ended.
  const rows = msgRows(step("a2", [startCall(2), startCall(3)]));
  const ended23 = held(ended(2, { finishedAt: "2026-10-18T09:00:20.000Z" }), ended(3, { finishedAt: "2026-10-18T09:00:30.000Z" }));
  expect(openEndedPausesFollow(rows, startResults, new Set([endedOpenKey("c2")]), ended23)).toBe(true);
  // c2 kept as its own line: one ended command left to fold, no fold drawn, nothing to hold.
  expect(openEndedPausesFollow(rows, startResults, new Set([endedOpenKey("c2"), peekOpenKey("c2")]), ended23)).toBe(false);
});
