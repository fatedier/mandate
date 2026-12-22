import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { PaneMonitorManager } from "../src/server/modules/agent/pane-monitor-manager.js";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import type { AgentMessage, AgentStore, AgentThread } from "../src/server/modules/agent/agent-store.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { stub } from "./helpers/typed.js";

function freshDb(): Database {
  const db = new Database(":memory:");
  initializeAgentSchema(db);
  return db;
}

/** timeout_at and timeout_ms are selected because the update path writes them
 *  too: without them here, dropping either from that UPDATE leaves this whole
 *  file green while an agent that extended a monitor from 30 minutes to 2 hours
 *  gets its timeout wake at the 30-minute mark after a restart. */
interface PaneMonitorRow {
  id: string; pane_id: string; timeout_at: string; timeout_ms: number | null;
}
function rows(db: Database): PaneMonitorRow[] {
  return db.prepare<PaneMonitorRow, []>(
    "select id, pane_id, timeout_at, timeout_ms from agent_pane_monitors"
  ).all();
}

test("a row whose timeout already passed fires instead of being dropped", () => {
  const db = freshDb();
  const woken: string[] = [];
  db.prepare(
    `insert into agent_pane_monitors
       (id, thread_id, window_key, pane_id, note, created_at, timeout_at)
     values ('mon_pane_old', 'thr_a', 's:w', '%1', '', ?, ?)`
  ).run(new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() - 30_000).toISOString());

  const manager = new PaneMonitorManager({
    db,
    // getThreadById alone is not enough here: an immediate fire goes through
    // deliverTrigger's full path (no pending.messageId yet), which calls
    // agentStore.appendMessage() before onWake() — omitting it throws
    // "appendMessage is not a function" and onWake never runs, so `woken`
    // would stay empty for a reason that has nothing to do with rehydration.
    agentStore: stub<AgentStore>({
      getThreadById: () => stub<AgentThread>({ id: "thr_a", archivedAt: null }),
      appendMessage: () => stub<AgentMessage>({ id: "msg_1" })
    }),
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    // A wake that starts: one that does not (null) leaves the row until it is
    // delivered, so it survives a restart.
    onWake: (threadId) => { woken.push(threadId); return "wake_1"; },
    isThreadBusy: () => false,
    getPaneState: () => ({ status: "snapshot_unavailable" }),
    capturePaneTail: async () => null
  });
  // Give the rehydration's immediate timeout a tick to run. dispose() has to
  // happen inside the callback, not in an outer `finally`: with `return
  // new Promise(...)` in a try block, `finally` runs synchronously right
  // after the return statement is evaluated — before the promise settles —
  // so `manager.dispose()` there would clear the rehydrated monitor's timer
  // before it ever fires, and `woken` would stay empty for a reason that has
  // nothing to do with rehydration.
  return new Promise<void>((resolve) => setTimeout(() => {
    try {
      expect(woken).toContain("thr_a");
      expect(rows(db)).toEqual([]);
    } finally {
      manager.dispose();
      resolve();
    }
  }, 50));
});
