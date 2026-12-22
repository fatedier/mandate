import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import path from "node:path";
import { freshAgentEnv } from "./helpers/fixtures.js";

const setup = () => freshAgentEnv("md-store-mgr-");

test("agent-store: latestManagerThread titles a new thread only when the caller names it", () => {
  const env = setup();
  expect(env.agentStore.latestManagerThread("pr-33").title).toBe("pr-33");
  // An open thread exists now: the name is not applied to it.
  expect(env.agentStore.latestManagerThread("other").title).toBe("pr-33");
});

// An agent may write Mandate's database itself (sqlite3 in a shell). A read
// that left the server's connection inside a read transaction made every
// write after such a commit fail SQLITE_BUSY_SNAPSHOT, waiting or not.
test("agent-store: lastVisibleSeq leaves no read open, so a write after another connection's commit lands", () => {
  const env = setup();
  const t = env.agentStore.createManagerThread();
  env.agentStore.appendMessage({ threadId: t.id, role: "assistant", source: "manager", content: { type: "assistant", text: "Earlier." } });
  const latest = env.agentStore.appendMessage({ threadId: t.id, role: "assistant", source: "manager", content: { type: "assistant", text: "Latest." } });
  // It finds the newest row and stops there, with older rows unread.
  expect(env.agentStore.lastVisibleSeq(t.id)).toBe(latest.seq);
  const other = new Database(path.join(env.dir, "mandate.db"));
  try {
    other.exec("pragma busy_timeout = 5000");
    other.prepare("update agent_threads set title = ? where id = ?").run("Renamed outside", t.id);
  } finally {
    other.close();
  }
  const after = env.agentStore.appendMessage({ threadId: t.id, role: "user", source: "user", content: { type: "text", text: "Still writable." } });
  expect(after.seq).toBeGreaterThan(latest.seq);
});

test("agent-store: a turn's newest reply is read without leaving a read open, so a write after another connection's commit lands", () => {
  const env = setup();
  const t = env.agentStore.createManagerThread();
  const wake = env.agentStore.createWake({ threadId: t.id, reason: "user", triggerMessageId: null });
  env.agentStore.appendMessage({ threadId: t.id, role: "assistant", source: "manager", wakeId: wake.id, content: { type: "assistant", text: "Earlier." } });
  const latest = env.agentStore.appendMessage({ threadId: t.id, role: "assistant", source: "manager", wakeId: wake.id, content: { type: "assistant", text: "Latest." } });
  // The newest has words: it stops there, with the older row unread.
  expect(env.agentStore.latestAssistantTextOfWake(t.id, wake.id)).toBe("Latest.");
  const other = new Database(path.join(env.dir, "mandate.db"));
  try {
    other.exec("pragma busy_timeout = 5000");
    other.prepare("update agent_threads set title = ? where id = ?").run("Renamed outside", t.id);
  } finally {
    other.close();
  }
  const after = env.agentStore.appendMessage({ threadId: t.id, role: "user", source: "user", content: { type: "text", text: "Still writable." } });
  expect(after.seq).toBeGreaterThan(latest.seq);
});

test("agent-store: a walk stopped early leaves no read open, so a write after another connection's commit lands", () => {
  const env = setup();
  const t = env.agentStore.createManagerThread();
  for (const text of ["older", "newer"]) env.agentStore.appendMessage({ threadId: t.id, role: "assistant", source: "manager", content: { type: "assistant", text } });
  env.agentStore.forEachNewestFirst(t.id, () => false);
  env.agentStore.newestUserStatement(t.id, () => true);
  const other = new Database(path.join(env.dir, "mandate.db"));
  try {
    other.exec("pragma busy_timeout = 5000");
    other.prepare("update agent_threads set title = ? where id = ?").run("Renamed outside", t.id);
  } finally {
    other.close();
  }
  const after = env.agentStore.appendMessage({ threadId: t.id, role: "user", source: "user", content: { type: "text", text: "Still writable." } });
  expect(after.seq).toBe(3);
});
