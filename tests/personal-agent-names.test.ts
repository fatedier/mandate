import { expect, test } from "bun:test";
import { freshStoresEnv } from "./helpers/fixtures.js";

// The agent above every thread is the personal agent in what is stored too:
// its tables, columns, indexes, its thread's scope and its config keys.

test("the personal agent's thread is stored with the scope personal, and only one is open", () => {
  const env = freshStoresEnv("md-personal-scope-");
  const thread = env.agentStore.getOrCreatePersonalThread();
  expect(thread.scope).toBe("personal");
  expect((env.store.db.prepare("select scope from agent_threads where id = ?").get(thread.id) as { scope: string }).scope).toBe("personal");
  expect(() => env.store.db.prepare("insert into agent_threads (id, scope, scope_id, created_at, updated_at) values ('thr_second', 'personal', null, 'x', 'x')").run()).toThrow(/UNIQUE/);
});
