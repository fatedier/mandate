import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { userText } from "@/routes/window/chat/row-actions";
import { type AgentMessage } from "@/store/agent-chat";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { taskCommentMetadata } from "@shared/task-board";
import { runCleanups } from "../helpers/cleanup.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

// What the personal agent's chat shows of a task's @agent comment and of the
// reminder it gets.

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  act(() => { usePersonalAgentStore.setState({ agent: null }); });
});

const A = "tsk_aaaaaaaaaaa";
const at = "2026-11-09T10:00:00.000Z";
const message = (seq: number, source: string, text: string, metadata: Record<string, unknown>): AgentMessage => ({
  id: `m${seq}`, threadId: "thr_g", seq, role: "user", source, sourceThreadId: null, wakeId: null, createdAt: at,
  content: { type: "text", text, metadata }
} as unknown as AgentMessage);

// Copy under the comment copies what it shows.
test("Copy under a task comment copies the owner's words only", () => {
  const m = message(1, "task-comment", `[Task comment] The user commented on "Prices from one source" (${A}) and asked you to act:\n@Jarvis go\n\n[Task …]`, taskCommentMetadata({ taskId: A, text: "@Jarvis go" }));
  expect(userText({ kind: "msg", message: m } as never)).toBe("@Jarvis go");
});
