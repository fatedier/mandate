import { expect, spyOn, test } from "bun:test";
import { AgentHistoryStore } from "../src/server/modules/agent/history-store.js";
import { historyEnv } from "./helpers/history-env.js";

// A search's reads run in a worker of their own, beside the server's
// connection: the answer is the one the server's thread would give, and a
// worker that cannot read leaves the reads to the server's thread.

type Env = ReturnType<typeof historyEnv>;

function seed(env: Env): void {
  for (const text of ["rollout notes for the release", "rollout checklist", "migration plan for staging", "数据库迁移的方案"]) {
    env.agentStore.appendMessage({ threadId: env.thread.id, role: "user", source: "user", content: { type: "text", text } });
  }
}

/** What a search answered, without what each call makes anew: the time
 *  range's start, counted back from now. */
function answered(result: ReturnType<AgentHistoryStore["search"]>) {
  return {
    ...result,
    timeRange: { ...result.timeRange, since: null },
  };
}

const query = (env: Env, text: string) => ({ callerThreadId: env.caller.id, projectId: env.projectId, query: text, includeOwnThread: true });

test("a worker that cannot open the database leaves the reads to the server's thread", async () => {
  const env = historyEnv();
  seed(env);
  const db = env.store.db;
  const store = new AgentHistoryStore(db);
  const here = store.search(query(env, "rollout"));
  Object.defineProperty(db, "filename", { value: `${env.dir}/missing/mandate.db`, configurable: true });
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const away = await store.searchAway(query(env, "rollout"));
    expect(answered(away)).toEqual(answered(here));
    expect(errors.mock.calls.some((args) => String(args[0]).includes("[mandate] history-search: "))).toBe(true);
  } finally {
    errors.mockRestore();
  }
});
