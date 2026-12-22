import { afterEach, expect, test } from "bun:test";
import { mountAsync, settle } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import { newThreadState, useAgentChatStore, type AgentMessage, type ThreadState } from "@/store/agent-chat";
import { usePersonalAgentStore } from "@/store/personal-agent";
import type { PersonalHandoffDto } from "@shared/api/personal-agent";

// The personal agent sends with a tool call and then says where it went. The
// card stands where it was sent, in the order things happened: under the work
// that sent it, above what its turn says next. It never moves: not to the end
// of a long turn, nor down to the sentence written after it. Work the turn does
// after the send starts a line of its own below the card, so the line of what
// the turn is doing now stays last.

afterEach(() => {
  runCleanups();
  usePersonalAgentStore.setState({ agent: null, handoffs: new Map() });
  useAgentChatStore.setState({ messageStreams: new Map() });
});

const at = (second: number) => `2026-10-10T10:17:${String(second).padStart(2, "0")}.000Z`;
const handoff = (id: string, over: Partial<PersonalHandoffDto> = {}): PersonalHandoffDto => ({
  id, kind: "thread", state: "delivered", text: "Look into the invoice template", spoken: false,
  workerId: null, workerName: null, ownerThreadTitle: null,
  threadId: null, threadTitle: null, newThreadTitle: "Invoice template change", reply: null, reason: null, stop: null,
  createdAt: at(0), updatedAt: at(0), repliedAt: null, ...over
});
const base = { threadId: "thr_g", sourceThreadId: null } as const;
const says = (seq: number, wakeId: string | null, text: string, calls: Array<{ id: string; name: string; args?: Record<string, unknown> }> = []): AgentMessage => ({
  ...base, id: `a${seq}`, seq, role: "assistant", source: "self", wakeId, createdAt: at(seq),
  content: { type: "assistant", text, toolCalls: calls.map((c) => ({ toolCallId: c.id, toolName: c.name, args: c.args ?? {} })) }
} as AgentMessage);
const result = (seq: number, wakeId: string | null, callId: string, name: string, value: unknown): AgentMessage => ({
  ...base, id: `t${seq}`, seq, role: "tool", source: "self", wakeId, createdAt: at(seq),
  content: { type: "tool_result", toolCallId: callId, toolName: name, result: value }
} as AgentMessage);

const thread = (messages: AgentMessage[], over: Partial<ThreadState> = {}): ThreadState => ({ ...newThreadState(), threadId: "thr_g", messages, oldestSeqLoaded: 1, ...over });
async function draw(state: ThreadState) {
  const { host } = await mountAsync(<ChatMessageList thread={state} onLoadOlder={async () => {}} onRetryFailed={() => {}} />);
  await settle();
  return host;
}
const cardsOf = (host: HTMLElement) => [...host.querySelectorAll('[data-slot="handoff-card"]')];
const runLines = (host: HTMLElement) => [...host.querySelectorAll('[data-slot="tool-run-line"]')];

test("a send to a thread makes a card; a wait with nothing sent makes none; a refused call makes none", async () => {
  const host = await draw(thread([
    says(2, "w1", "", [{ id: "c1", name: "threads", args: { action: "send" } }, { id: "c2", name: "await_stop" }]),
    result(3, "w1", "c1", "threads", { handoff: handoff("hof_1", { state: "delivered" }) }),
    result(4, "w1", "c2", "await_stop", { waiting: true, handoff: handoff("hof_2", { state: "waiting", text: "" }) }),
    says(5, "w1", "Handed to the thread.")
  ]));
  expect(cardsOf(host).length).toBe(1);
  runCleanups();
  const refused = await draw(thread([
    says(2, "w1", "", [{ id: "c1", name: "threads", args: { action: "send" } }]),
    result(3, "w1", "c1", "threads", { error: "no such thread" })
  ]));
  expect([cardsOf(refused).length, runLines(refused).length]).toEqual([0, 1]);
});
