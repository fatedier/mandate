import { expect, test } from "bun:test";
import { commandResultOf } from "@/routes/window/chat/subagent-lines";
import { agentMessage } from "../helpers/typed.js";

// Which calls become a background task's line, and which messages a
// command's result line: read from the rows alone.

test("a command's result is read from its metadata alone; any other message, or a malformed one, is none", () => {
  const message = (metadata: unknown, source = "command-result") => agentMessage({
    id: "m1", threadId: "thr_m", seq: 3, role: "user", source: source as "command-result", createdAt: "2026-10-19T09:00:00.000Z",
    content: { type: "text", text: "[Background command] …", metadata: metadata as Record<string, unknown> }
  });
  const meta = { taskId: "task_1", title: "Lint the whole tree", outcome: "exited" as const, exitCode: 1, signal: null, durationMs: 189_000, outputLines: 412 };
  expect(commandResultOf(message(meta))).toEqual(meta);
  expect(commandResultOf(message(meta, "subagent-result"))).toBeNull();
  expect(commandResultOf(message({ ...meta, outcome: "exploded" }))).toBeNull();
  expect(commandResultOf(message({ ...meta, exitCode: "1" }))).toBeNull();
  expect(commandResultOf(message({ ...meta, durationMs: undefined }))).toBeNull();
});
