import { expect, test } from "bun:test";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { historyEnv } from "./helpers/history-env.js";

// What a search and a read say about where a conversation is: a worker's
// thread is in its project, a manager's and the personal agent's are in none.
// Nothing stands in for "no project".

type Env = ReturnType<typeof historyEnv>;

function say(env: Env, threadId: string, text: string): void {
  env.agentStore.appendMessage({ threadId, role: "user", source: "user", content: { type: "text", text } });
}

test("with no project named a search has no project, and each thread outside one says whose it is", () => {
  const env = historyEnv();
  const release = env.agentStore.createManagerThread("3.21 release");
  const yours = env.agentStore.getOrCreatePersonalThread();
  say(env, release.id, "rollout marker in the release thread");
  say(env, yours.id, "rollout marker in the personal agent's thread");
  say(env, env.thread.id, "rollout marker in a worker thread");
  const history = new AgentHistoryStore(env.store.db);

  const result = history.search({ callerThreadId: env.caller.id, query: "rollout marker" });

  expect(result.project).toBeNull();
  expect(result.threads.map((thread) => [thread.kind, thread.id]).sort()).toEqual([["personal", yours.id], ["manager", release.id]].sort());
  expect(result.threads.find((thread) => thread.id === release.id)).toMatchObject({ kind: "manager", title: "3.21 release" });
});
