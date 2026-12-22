import { expect, test } from "bun:test";
import { groupToolRuns } from "@/routes/window/chat/group-tool-runs";
import type { AgentMessage } from "@/store/agent-chat";

function step(id: string, opts: { text?: string; tools?: number; wakeId?: string | null; role?: "assistant" | "user"; createdAt?: string } = {}): AgentMessage {
  const role = opts.role ?? "assistant";
  return {
    id,
    threadId: "thr",
    seq: 1,
    role,
    source: "self",
    sourceThreadId: null,
    wakeId: opts.wakeId === undefined ? "wake-1" : opts.wakeId,
    content: role === "user"
      ? { type: "text", text: opts.text ?? "hi" }
      : {
          type: "assistant",
          text: opts.text ?? "",
          toolCalls: Array.from({ length: opts.tools ?? 1 }, (_, i) => ({ toolCallId: `${id}-${i}`, toolName: "bash", args: {} }))
        },
    createdAt: opts.createdAt ?? "2026-09-25T10:00:00.000"
  } as AgentMessage;
}

type Item = { kind: "msg"; message: AgentMessage; runTail?: AgentMessage[] } | { kind: "pending" };
const msg = (m: AgentMessage): Item => ({ kind: "msg", message: m });
const shape = (items: Item[]) =>
  items.map((item) => item.kind === "msg" ? [item.message.id, ...(item.runTail ?? []).map((t) => t.id)] : ["pending"]);

test("a step after which the run ends (it sent a card) keeps the steps after it out: they start a run of their own", () => {
  const sent = new Set(["b"]);
  const items = [msg(step("a", { text: "Looking" })), msg(step("b")), msg(step("c")), msg(step("d"))];
  expect(shape(groupToolRuns(items, (m) => sent.has(m.id)))).toEqual([["a", "b"], ["c", "d"]]);
  // The head itself can end its run.
  expect(shape(groupToolRuns([msg(step("b")), msg(step("c"))], (m) => sent.has(m.id)))).toEqual([["b"], ["c"]]);
  // Without the rule, one run, as before.
  expect(shape(groupToolRuns(items))).toEqual([["a", "b", "c", "d"]]);
});
