import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { testAgentRuntime } from "./helpers/agent-runtime.js";
import { waitUntil } from "./helpers/wait.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createManagerStopCheckStore } from "../src/server/modules/manager-checks/stop/store.js";
import { configJson } from "./helpers/config-file.js";
let env: StoresEnv | null = null;

const config = (enabled: boolean) => ({
  models: {
    default: { model: "gw/chat-1" },
    providers: { gw: { type: "custom", baseURL: "https://gw.example.test/v1", apiKey: "sk-test", models: [{ id: "chat-1", input: ["text"] }, { id: "vendor/judge-1", input: ["text"], kind: "decision" }] } }
  },
  agent: enabled ? { decisionModel: { model: "gw/vendor/judge-1", reasoningEffort: "provider-default" } } : {}
});

// The runtime hands the personal agent the verdicts it keeps: a stored decision on a
// stopped thread's unread reply is in its context, as on Home.
test("The personal agent's context reads the runtime's stored verdict on a stopped thread", async () => {
  env = freshStoresEnv("md-stop-check-runtime-context-");
  fs.writeFileSync(path.join(env.dir, "config.json"), configJson(config(true)));
  const runtime = testAgentRuntime(env);
  try {
    const thread = env.agentStore.createManagerThread("Release dates");
    env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Pick the release date" } });
    const reply = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "The 12th or the 19th?" } });
    createManagerStopCheckStore(env.store.db).set(thread.id, { replySeq: reply.seq, outcome: "decision", judgedAt: "2026-10-22T10:00:00.000Z" });
    expect(runtime.managerStopCheck.current(thread.id)?.verdict).toBe("decision");
    const personal = env.agentStore.getOrCreatePersonalThread();
    const text = (await runtime.scopes.personal.buildRuntimeContext!(personal.id))!;
    expect(text).toContain("- manager: Decision needed · thread: Release dates");
  } finally {
    runtime.dispose();
  }
});

// Ended after the verdict, on its own: a refused write is tried again by the
// runtime, and the notice still reaches the personal agent.
test("the runtime tries a waiting stop notice again when its write is refused", async () => {
  env = freshStoresEnv("md-stop-check-runtime-retry-");
  fs.writeFileSync(path.join(env.dir, "config.json"), configJson(config(true)));
  const runtime = testAgentRuntime(env, { stepRetryDelaysMs: [30, 30] });
  try {
    const personal = env.agentStore.getOrCreatePersonalThread();
    const thread = env.agentStore.createManagerThread("Release dates");
    env.store.db.prepare("insert into personal_handoffs (id, personal_thread_id, kind, state, text, spoken, target_thread_id, created_at, updated_at) values ('hof_wait', ?, 'thread', 'waiting', '', 0, ?, ?, ?)")
      .run(personal.id, thread.id, "2026-10-22T09:00:00.000Z", "2026-10-22T09:00:00.000Z");
    env.agentStore.appendMessage({ threadId: thread.id, role: "user", source: "user", content: { type: "text", text: "Pick the release date" } });
    const reply = env.agentStore.appendMessage({ threadId: thread.id, role: "assistant", source: "self", content: { type: "assistant", text: "The 12th or the 19th?" } });
    createManagerStopCheckStore(env.store.db).set(thread.id, { replySeq: reply.seq, outcome: "result", judgedAt: "2026-10-22T10:00:00.000Z" });
    // The database refuses the first write of the notice.
    const enqueue = env.agentStore.enqueueMailboxMessage.bind(env.agentStore);
    let refused = 0;
    env.agentStore.enqueueMailboxMessage = ((input: Parameters<typeof enqueue>[0]) => {
      if (input.source === "thread-notice" && refused === 0) {
        refused++;
        throw new Error("database is locked");
      }
      return enqueue(input);
    }) as typeof enqueue;
    runtime.handoffs.noteSettled(thread.id);
    const notice = () => (env!.store.db.prepare("select content from agent_mailbox where thread_id = ? and source = 'thread-notice'").get(personal.id) as { content: string } | null)?.content ?? "";
    await waitUntil(() => notice() !== "", { timeout: 3000, label: "the stop notice, tried again" });
    expect([refused, notice().includes("Manager stop check: its latest reply has a result for the user to read.")]).toEqual([1, true]);
  } finally {
    runtime.dispose();
  }
});
