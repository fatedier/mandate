import { expect, test } from "bun:test";
import { PaneMonitorManager } from "../src/server/modules/agent/pane-monitor-manager.js";
import { CommandMonitorManager, type MonitorRunResult } from "../src/server/modules/agent/command-monitor-manager.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshStoresEnv } from "./helpers/fixtures.js";

// What a thread's agent is still waiting on: a pane monitor or a
// command monitor from registration until it fires, times out or is
// cancelled. The chat shows it as a waiting line; the managers say when the
// set changes, and the feed sends the thread's current set.

const MIN = 60_000;
const quietSince = () => new Date(Date.now() - 60 * MIN).toISOString();

interface Delivery {
  /** Whether the thread is mid-turn: a fired monitor then waits for it. */
  busy?: () => boolean;
  /** The threads woken, in order. */
  wakes?: string[];
}

/** Each change as the feed would see it: the thread's live watch ids, read
 *  from the manager itself when it says the set changed. */
function paneMonitors(env: ReturnType<typeof freshStoresEnv>, changes: string[][], told: string[], delivery: Delivery = {}) {
  const start = Date.now();
  let now = start;
  const manager: PaneMonitorManager = new PaneMonitorManager({
    db: env.store.db,
    stableMs: 45_000,
    agentStore: env.agentStore,
    sse: { emit: () => {} } as unknown as AgentSseEmitter,
    onWake: (threadId) => { delivery.wakes?.push(threadId); return "wake-1"; },
    isThreadBusy: () => delivery.busy?.() ?? false,
    getPaneState: () => ({ status: "ok", changedAt: quietSince() }),
    capturePaneTail: async () => "",
    now: () => now,
    // An update keeps the id: its parameters say whether it was told after.
    onPendingChanged: (threadId) => {
      told.push(threadId);
      changes.push(manager.list(threadId).map((paneMonitor) => `${paneMonitor.id}:${paneMonitor.stableMs}:${paneMonitor.timeoutAtMs - start}`));
    }
  });
  return { manager, advance: (ms: number) => { now += ms; } };
}

/** As the feed would see it: the pending ids and labels when told. The
 *  command's output is the test's. */
function commandMonitors(env: ReturnType<typeof freshStoresEnv>, changes: string[][], told: string[], delivery: Delivery = {}) {
  const clock = { now: Date.parse("2026-10-08T12:00:00.000Z") };
  const run = { output: "pending\n" };
  const manager: CommandMonitorManager = new CommandMonitorManager({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: { emit: () => {} } as unknown as AgentSseEmitter,
    onWake: (threadId) => { delivery.wakes?.push(threadId); return "wake-1"; },
    isThreadBusy: () => delivery.busy?.() ?? false,
    runner: { run: async (): Promise<MonitorRunResult> => ({ stdout: run.output, stderr: "", exitCode: 0, timedOut: false }) },
    clock: { now: () => clock.now, sleep: async (ms) => { clock.now += ms; }, setInterval: () => 0, clearInterval: () => {} },
    onPendingChanged: (threadId) => {
      told.push(threadId);
      changes.push(manager.list(threadId).map((monitor) => `${monitor.id}:${monitor.description ?? ""}:${monitor.everyMs}`));
    }
  });
  return { manager, clock, run };
}

test("a command monitor says the thread's waiting changed when it is registered, relabelled, fired or cancelled, and not for the same request again", async () => {
  const env = freshStoresEnv("md-pending-cmd-");
  const changes: string[][] = [];
  const told: string[] = [];
  const { manager, clock, run } = commandMonitors(env, changes, told);
  try {
    const thread = env.agentStore.getOrCreateThread("manager", null);
    const monitor = (command: string, description: string | null = null) => manager.register({
      ownerThreadId: thread.id, command, cwd: "/tmp", everyMs: 5 * MIN, wakeWhen: "changed",
      timeoutMs: 60 * MIN, note: "report the CI result", description
    });
    const first = (await monitor("gh pr checks 48") as { monitorId: string }).monitorId;
    expect(changes).toStrictEqual([[`${first}::300000`]]);
    await monitor("gh pr checks 48");
    expect(changes).toHaveLength(1);
    await monitor("gh pr checks 48", "project-1 CI on PR 48");
    expect(changes.at(-1)).toEqual([`${first}:project-1 CI on PR 48:300000`]);
    run.output = "passed\n";
    clock.now += 5 * MIN;
    await manager.runDue();
    expect(changes.at(-1)).toStrictEqual([]);
    expect(changes).toHaveLength(3);

    // Registered again with another interval: the same monitor, changed.
    run.output = "pending\n";
    const again = (await monitor("gh pr checks 48") as { monitorId: string }).monitorId;
    await manager.register({
      ownerThreadId: thread.id, command: "gh pr checks 48", cwd: "/tmp", everyMs: 10 * MIN, wakeWhen: "changed",
      timeoutMs: 60 * MIN, note: "report the CI result"
    });
    expect(changes.slice(3)).toEqual([[`${again}::300000`], [`${again}::600000`]]);
    // Asked to wait for success that already holds: it waits on nothing now.
    await manager.register({
      ownerThreadId: thread.id, command: "gh pr checks 48", cwd: "/tmp", everyMs: 5 * MIN, wakeWhen: "succeeds",
      timeoutMs: 60 * MIN, note: "report the CI result"
    });
    expect(changes.at(-1)).toStrictEqual([]);
    expect(changes).toHaveLength(6);

    const second = (await monitor("gh run list") as { monitorId: string }).monitorId;
    manager.cancel(second, thread.id);
    expect(changes.slice(6)).toEqual([[`${second}::300000`], []]);
    const third = (await monitor("gh run view") as { monitorId: string }).monitorId;
    manager.cancelThread(thread.id);
    expect(changes.slice(8)).toEqual([[`${third}::300000`], []]);
    manager.cancelThread(thread.id);
    expect(changes).toHaveLength(10);
    expect(told).toStrictEqual(Array(10).fill(thread.id));
  } finally {
    manager.dispose();
  }
});

// A monitor that fires while its thread is mid-turn is no longer waited on
// then: its wake waits for the turn to end, and says nothing more when it is
// delivered.
test("a pane monitor or a command monitor that fires while its thread is busy says so when it fires, not when its wake is delivered", async () => {
  const env = freshStoresEnv("md-pending-busy-");
  const changes: string[][] = [];
  const told: string[] = [];
  const wakes: string[] = [];
  let busy = true;
  const panes = paneMonitors(env, changes, told, { busy: () => busy, wakes });
  const commands = commandMonitors(env, changes, told, { busy: () => busy, wakes });
  try {
    const thread = env.agentStore.getOrCreateThread("manager", null);
    panes.manager.register({ ownerThreadId: thread.id, windowKey: "md-project-1:pr_48", paneId: "%103", timeoutMs: 30 * MIN, note: "read the review" });
    await commands.manager.register({
      ownerThreadId: thread.id, command: "gh pr checks 48", cwd: "/tmp", everyMs: 5 * MIN, wakeWhen: "changed",
      timeoutMs: 60 * MIN, note: "report the CI result"
    });
    expect(changes).toHaveLength(2);

    panes.advance(60_000);
    await (panes.manager as unknown as { checkAll(): Promise<void> }).checkAll();
    expect(changes.slice(2)).toEqual([[]]);
    commands.run.output = "passed\n";
    commands.clock.now += 5 * MIN;
    await commands.manager.runDue();
    expect(changes.slice(3)).toEqual([[]]);
    expect(wakes).toStrictEqual([]);

    busy = false;
    await panes.manager.flushPendingWake(thread.id);
    await commands.manager.flushPendingWake(thread.id);
    expect(wakes).toEqual([thread.id, thread.id]);
    expect(changes).toHaveLength(4);
    expect(told).toStrictEqual(Array(4).fill(thread.id));
  } finally {
    panes.manager.dispose();
    commands.manager.dispose();
  }
});
