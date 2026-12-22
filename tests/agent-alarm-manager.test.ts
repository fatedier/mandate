import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeAgentSchema } from "../src/server/modules/agent/schema.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import {
  AgentAlarmManager,
  type AgentAlarmTimerHandle,
  type AgentAlarmTimers
} from "../src/server/modules/agent/agent-alarm-manager.js";
import { buildAlarmTools } from "../src/server/modules/agent/tools/alarm-tools.js";
import { ToolDispatcher, ToolRegistry } from "../src/server/modules/agent/tool-registry.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { stub, toolContext } from "./helpers/typed.js";
interface FakeAlarmTimerHandle {
  callback: () => void;
  fireAt: number;
  ms: number;
  cleared: boolean;
}

class FakeAlarmTimers implements AgentAlarmTimers {
  nowMs = Date.parse("2026-05-15T00:00:00.000Z");
  handles: FakeAlarmTimerHandle[] = [];

  now() {
    return this.nowMs;
  }

  setTimeout(callback: () => void, ms: number): AgentAlarmTimerHandle {
    const handle = { callback, fireAt: this.nowMs + ms, ms, cleared: false };
    this.handles.push(handle);
    return handle;
  }

  clearTimeout(timer: AgentAlarmTimerHandle): void {
    (timer as FakeAlarmTimerHandle).cleared = true;
  }

  advance(ms: number): void {
    this.nowMs += ms;
    this.fireDueTimers();
  }

  private fireDueTimers(): void {
    while (true) {
      const next = this.handles
        .filter((handle) => !handle.cleared && handle.fireAt <= this.nowMs)
        .sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!next) return;
      next.cleared = true;
      next.callback();
    }
  }
}

function setup(opts: { onPendingChanged?: (threadId: string) => void; timeZone?: string } = {}) {
  const db = new Database(":memory:");
  initializeAgentSchema(db);
  const agentStore = new AgentStore(db);
  const thread = agentStore.getOrCreateThread("manager", null);
  const timers = new FakeAlarmTimers();
  const wakeCalls: Array<[string, string, string | null]> = [];
  const sseEmissions: Array<{ event: string; data: unknown }> = [];
  const manager: AgentAlarmManager = new AgentAlarmManager({
    ...(opts.onPendingChanged ? { onPendingChanged: opts.onPendingChanged } : {}),
    ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
    db,
    agentStore,
    sse: stub<AgentSseEmitter>({
      emit: (event, data) => sseEmissions.push({ event, data })
    }),
    onWake: (threadId, reason, triggerMessageId) => {
      wakeCalls.push([threadId, reason, triggerMessageId ?? null]);
      return "wake-" + wakeCalls.length;
    },
    timers
  });
  return { db, agentStore, thread, wakeCalls, sseEmissions, manager, timers };
}

test("schedule_wake rejects too-soon and too-far times", () => {
  const { thread, manager } = setup();
  expect(() => manager.schedule({
    threadId: thread.id, when: "500ms", note: "too soon"
  })).toThrow(/at least/);
  expect(() => manager.schedule({
    threadId: thread.id, when: "31d", note: "too far"
  })).toThrow(/30 days/);
  manager.dispose();
});

test("alarms(schedule) returns only the useful scheduling fields and validates required inputs", async () => {
  const { thread, manager, timers } = setup();
  const tools = buildAlarmTools(manager);
  expect(tools.map((t) => t.name)).toEqual(["alarms"]);
  const tool = tools[0]!;
  const ctx = {
    threadId: thread.id,
    wakeId: "wake-test",
    scope: { kind: "manager" as const, managerDir: "", projectWorkingDirs: [] }
  };

  const registry = new ToolRegistry();
  registry.register(tool);
  const dispatcher = new ToolDispatcher(registry);
  expect(await dispatcher.dispatch({ toolCallId: "c1", toolName: "alarms", args: { action: "schedule", when: "", note: "follow up" } }, ctx))
    .toMatchObject({ isError: true, error: expect.stringContaining("when is required for action 'schedule'") });
  expect(await dispatcher.dispatch({ toolCallId: "c2", toolName: "alarms", args: { action: "schedule", when: "60s", note: null } }, ctx))
    .toMatchObject({ isError: true, error: expect.stringContaining("note is required for action 'schedule'") });
  await expect(tool.handler({ action: "schedule", when: "", note: "follow up" }, ctx))
    .rejects.toThrow("when is required for action 'schedule'");
  await expect(tool.handler({ action: "schedule", when: "60s", note: null }, ctx))
    .rejects.toThrow("note is required for action 'schedule'");

  const result = await tool.handler({
    action: "schedule",
    when: "60s",
    note: "follow up",
    includeFired: null,
    alarmId: null
  }, ctx);

  expect(Object.keys(result as Record<string, unknown>).sort()).toEqual(["alarmId", "fireAt"]);
  expect((result as { alarmId: string }).alarmId).toStartWith("alm_");
  expect(Date.parse((result as { fireAt: string }).fireAt) - timers.now()).toBeGreaterThan(50_000);
  manager.dispose();
});

test("alarms(list) and alarms(cancel) return compact summaries and validate alarmId", async () => {
  const { thread, manager } = setup();
  const alarmsTool = buildAlarmTools(manager).find((candidate) => candidate.name === "alarms");
  expect(alarmsTool).toBeTruthy();
  const created = manager.schedule({
    threadId: thread.id,
    when: "60s",
    note: "compact output"
  });
  const ctx = toolContext({
    threadId: thread.id,
    wakeId: "wake-test"
  });

  const listed = await alarmsTool!.handler({ action: "list" }, ctx);
  const alarm = (listed as { alarms: Array<Record<string, unknown>> }).alarms[0]!;
  expect(Object.keys(alarm).sort()).toEqual(["alarmId", "fireAt", "note", "status"]);
  expect(alarm.alarmId).toBe(created.id);

  const registry = new ToolRegistry();
  registry.register(alarmsTool!);
  const dispatcher = new ToolDispatcher(registry);
  expect(await dispatcher.dispatch({ toolCallId: "c3", toolName: "alarms", args: { action: "cancel", alarmId: "" } }, ctx))
    .toMatchObject({ isError: true, error: expect.stringContaining("alarmId is required for action 'cancel'") });
  await expect(alarmsTool!.handler({ action: "cancel", alarmId: "" }, ctx))
    .rejects.toThrow("alarmId is required for action 'cancel'");

  const canceled = await alarmsTool!.handler({ action: "cancel", alarmId: created.id }, ctx);
  expect(canceled).toEqual({
    ok: true,
    alarmId: created.id,
    status: "canceled"
  });

  const withCanceled = await alarmsTool!.handler({ action: "list", includeFired: true }, ctx);
  expect((withCanceled as { alarms: Array<{ alarmId: string; status: string }> }).alarms).toMatchObject([
    { alarmId: created.id, status: "canceled" }
  ]);
  manager.dispose();
});

test("an alarm whose wake is refused every time is waited on until it gives up, then says so, again until that is heard", () => {
  const db = new Database(":memory:");
  initializeAgentSchema(db);
  const agentStore = new AgentStore(db);
  const thread = agentStore.getOrCreateThread("manager", null);
  const timers = new FakeAlarmTimers();
  const abandoned: string[] = [];
  const told: string[] = [];
  let refuseAbandon = true;
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const manager: AgentAlarmManager = new AgentAlarmManager({
    db, agentStore, sse: stub<AgentSseEmitter>({ emit: () => {} }),
    onWake: () => { throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }); },
    onPendingChanged: (threadId) => told.push(`${threadId}:${manager.listWaitedOn(threadId).length}`),
    // Judging the thread's waits writes too: refused once, it is tried again.
    onWakeAbandoned: (threadId) => {
      if (refuseAbandon) { refuseAbandon = false; throw new Error("database is locked"); }
      abandoned.push(threadId);
    },
    timers
  });
  try {
    manager.schedule({ threadId: thread.id, when: "1s", note: "wake me" });
    timers.advance(1000);
    expect([manager.listWaitedOn(thread.id).length, abandoned]).toEqual([1, []]);
    for (let i = 0; i < 20; i++) timers.advance(1000);
    expect([manager.listWaitedOn(thread.id).length, told.at(-1), abandoned]).toEqual([0, `${thread.id}:0`, []]);
    timers.advance(30_000);
    expect(abandoned).toStrictEqual([thread.id]);
  } finally {
    logged.mockRestore();
    manager.dispose();
  }
});
