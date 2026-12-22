import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { pendingWakeRecovery } from "../src/server/modules/agent/wake-recovery.js";
function setup() {
  const db = new Database(":memory:");
  initializeAgentSchema(db);
  const store = new AgentStore(db);
  const thread = store.getOrCreateThread("manager", null);
  const trigger = store.appendMessage({ threadId: thread.id, role: "user", source: "user",
    content: { type: "text", text: "Inspect the current progress and finish the task." } });
  const wake = store.createWake({ threadId: thread.id, reason: "user", triggerMessageId: trigger.id });
  return { db, store, thread, wake, trigger };
}

function seedPartialTools(s: ReturnType<typeof setup>) {
  s.store.appendMessage({ threadId: s.thread.id, role: "assistant", source: "self", wakeId: s.wake.id,
    content: { type: "assistant", toolCalls: [
      { toolCallId: "done", toolName: "read_file", args: { path: "README.md" } },
      { toolCallId: "unknown", toolName: "send_command", args: { command: "make build" } }
    ] } });
  s.store.appendMessage({ threadId: s.thread.id, role: "tool", source: "self", wakeId: s.wake.id,
    content: { type: "tool_result", toolCallId: "done", toolName: "read_file", result: "saved file contents" } });
}

test("repeated restart before consumption merges the pending request and repairs only once", () => {
  const s = setup();
  try {
    seedPartialTools(s);
    s.store.recoverInterruptedWakes("restart");
    expect(s.store.recoverInterruptedWakes("restart again")).toBe(0);
    const next = s.store.createWake({ threadId: s.thread.id, reason: "user", triggerMessageId: null });
    expect(next.triggerMessageId).toBe(s.trigger.id);
    s.store.recoverInterruptedWakes("restart before mailbox drain");
    expect(pendingWakeRecovery(s.db, s.thread.id)?.wakeIds).toEqual([s.wake.id, next.id]);
    const third = s.store.createWake({ threadId: s.thread.id, reason: "user", triggerMessageId: null });
    const delivered = s.store.drainMailboxToMessages(s.thread.id, third.id);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.source).toBe("restart-recovery");
    expect(s.store.getActiveMessages(s.thread.id).filter((m) => m.role === "tool")).toHaveLength(2);
    s.store.finishWake(third.id, "finished");
    expect(s.store.recoverInterruptedWakes("restart after completion")).toBe(0);
    expect(s.store.listThreadIdsWithQueuedMailboxMessages()).toEqual([]);
  } finally { s.db.close(); }
});

test("durable stop intent prevents recovery even before the running loop exits", () => {
  const s = setup();
  try {
    seedPartialTools(s);
    s.store.recoverInterruptedWakes("restart");
    const next = s.store.createWake({ threadId: s.thread.id, reason: "user", triggerMessageId: null });
    s.store.requestWakeCancellation(next.id);
    expect(s.store.getWakeById(next.id)?.status).toBe("running");
    s.store.recoverInterruptedWakes("restart before abort completes");
    expect(s.store.getWakeById(next.id)?.status).toBe("canceled");
    expect(s.store.listThreadIdsWithQueuedMailboxMessages()).toEqual([]);
  } finally { s.db.close(); }
});
