import { expect, test } from "bun:test";
import { PaneMonitorManager } from "../src/server/modules/agent/pane-monitor-manager.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { onCleanup } from "./helpers/cleanup.js";
/** The manager only ever calls `emit`; stand in for the emitter class with just that. */
function fakeSse(emit: AgentSseEmitter["emit"]): AgentSseEmitter {
  return { emit } as unknown as AgentSseEmitter;
}

// Helper: build a manager where getPaneState returns a fixed timestamp. It is
// disposed after the test, before the test's database closes (cleanups run
// newest first): its ticker and timeouts would outlive the database.
function makeManager(
  env: ReturnType<typeof freshStoresEnv>,
  changedAtProvider: (windowKey: string, paneId: string) => string | null,
  onWake?: (...args: any[]) => any,
  targetStatus: "ok" | "snapshot_unavailable" | "not_found" = "ok",
  capturePaneTail: (windowKey: string, paneId: string, lines: number) => Promise<string | null> = async () => "",
  isThreadBusy: (threadId: string) => boolean = () => false,
  /** The manager's quiet window; null leaves Mandate's own. */
  stableMs: number | null = 5000
) {
  let nowMs = Date.now();
  const wakes: Array<{ threadId: string; reason: string; messageId: string | null }> = [];
  const emitted: Array<{ event: string; data: any }> = [];
  const manager = new PaneMonitorManager({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: fakeSse((event, data) => { emitted.push({ event, data }); }),
    onWake: (threadId, reason, messageId) => {
      wakes.push({ threadId, reason, messageId });
      if (onWake) return onWake(threadId, reason, messageId);
      return "wake-1";
    },
    isThreadBusy,
    getPaneState: (windowKey, paneId) =>
      targetStatus === "ok"
        ? { status: "ok", changedAt: changedAtProvider(windowKey, paneId) }
        : { status: targetStatus },
    capturePaneTail,
    now: () => nowMs,
    ...(stableMs === null ? {} : { stableMs })
  });
  onCleanup(() => manager.dispose());
  return {
    manager,
    wakes,
    emitted,
    advanceTime(ms: number) { nowMs += ms; }
  };
}

test("a pane monitor supersedes a queued trigger when the same target is monitored again", async () => {
  const env = freshStoresEnv("md-monitor-supersede-pending-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const oldTimestamp = new Date(Date.now() - 60_000).toISOString();
  let busy = true;
  const { manager, wakes, advanceTime } = makeManager(
    env,
    () => oldTimestamp,
    undefined,
    "ok",
    async () => "latest pane output",
    () => busy
  );

  const oldMonitor = manager.register({
    ownerThreadId: thread.id,
    windowKey: "md-test:2",
    paneId: "%1",
    timeoutMs: 60_000,
    note: "old pending watch"
  });
  advanceTime(5000);
  await (manager as any).checkAll();
  expect(manager.pendingWakeCount()).toBe(1);

  const newMonitor = manager.register({
    ownerThreadId: thread.id,
    windowKey: "md-test:2",
    paneId: "%1",
    timeoutMs: 60_000,
    note: "new active watch"
  });

  expect(newMonitor.monitorId).not.toBe(oldMonitor.monitorId);
  expect(manager.pendingWakeCount()).toBe(0);
  expect(manager.list(thread.id)).toHaveLength(1);
  busy = false;
  expect(await manager.flushPendingWake(thread.id)).toBeNull();

  advanceTime(5000);
  await (manager as any).checkAll();

  expect(wakes).toHaveLength(1);
  const messages = env.agentStore.getActiveMessages(thread.id);
  expect(messages).toHaveLength(1);
  expect(JSON.stringify(messages[0]!.content)).toContain(`monitorId: ${newMonitor.monitorId}`);
  expect(JSON.stringify(messages[0]!.content)).toContain("new active watch");
  expect(JSON.stringify(messages[0]!.content)).not.toContain("old pending watch");
  manager.dispose();
});

test("hasMonitorForPane returns the monitor for the pane asked about", () => {
  const env = freshStoresEnv("md-monitor-haspane-");
  const a = env.agentStore.getOrCreateThread("manager", null);
  env.agentStore.appendMessage({
    threadId: a.id, role: "user", source: "user", content: { type: "text", text: "hi" }
  });
  const b = env.agentStore.createManagerThread(null);
  const { manager } = makeManager(env, () => null);
  // TWO panes on the same thread, with different timeouts. With only one
  // monitor registered, "finds the right one" and "returns whatever it has"
  // are indistinguishable — the fixture has to vary in the dimension the
  // assertion reads.
  manager.register({ ownerThreadId: a.id, windowKey: "s:w", paneId: "%1", timeoutMs: 60_000 });
  manager.register({ ownerThreadId: a.id, windowKey: "s:w", paneId: "%2", timeoutMs: 420_000 });
  const first = manager.hasMonitorForPane(a.id, "%1");
  // Read the value together with the name it sits under: a lookup that
  // returned the %2 monitor would still have a paneId, just the wrong one.
  expect({ paneId: first?.paneId, timeoutMs: first?.timeoutMs })
    .toEqual({ paneId: "%1", timeoutMs: 60_000 });
  expect(manager.hasMonitorForPane(a.id, "%2")?.timeoutMs).toBe(420_000);
  expect(manager.hasMonitorForPane(b.id, "%1")).toBeNull();
  expect(manager.hasMonitorForPane(a.id, "%9")).toBeNull();
});

const monitorRowIds = (env: ReturnType<typeof freshStoresEnv>) =>
  (env.store.db.prepare("select id from agent_pane_monitors order by created_at").all() as Array<{ id: string }>).map((r) => r.id);
const settledLongAgo = () => new Date(0).toISOString();

test("a server stopping while a monitor's wake message is written keeps its row, so it fires after the restart", async () => {
  const env = freshStoresEnv("md-monitor-row-stopping-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  let manager: PaneMonitorManager | null = null;
  const harness = makeManager(env, settledLongAgo, undefined, "ok", async () => {
    manager!.dispose();
    return "";
  });
  manager = harness.manager;
  const reg = manager.register({ ownerThreadId: thread.id, windowKey: "md-test:2", paneId: "%1", timeoutMs: 60_000 });
  harness.advanceTime(2000);
  await (manager as any).checkAll();
  expect(harness.wakes).toStrictEqual([]);
  expect(monitorRowIds(env)).toEqual([reg.monitorId]);
});

test("a monitor replaced while its wake message is written, by a monitor then cancelled, does not come back after a restart", async () => {
  const env = freshStoresEnv("md-monitor-row-replaced-cancelled-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  let manager: PaneMonitorManager | null = null;
  const harness = makeManager(env, settledLongAgo, undefined, "ok", async () => {
    // While the first monitor's pane tail is read: replaced, the replacement
    // cancelled, and the server stopped before the first one settles.
    const replacement = manager!.register({ ownerThreadId: thread.id, windowKey: "md-test:2", paneId: "%1", timeoutMs: 60_000 });
    manager!.cancel(replacement.monitorId, thread.id);
    manager!.dispose();
    return "";
  });
  manager = harness.manager;
  manager.register({ ownerThreadId: thread.id, windowKey: "md-test:2", paneId: "%1", timeoutMs: 60_000 });
  harness.advanceTime(6000);
  await (manager as any).checkAll();
  expect(monitorRowIds(env)).toEqual([]);
  const restarted = makeManager(env, settledLongAgo);
  expect(restarted.manager.list(thread.id)).toHaveLength(0);
  restarted.manager.dispose();
});
