import { expect, test } from "bun:test";
import { z } from "zod";
import { PaneMonitorManager } from "../src/server/modules/agent/pane-monitor-manager.js";
import { CommandMonitorManager, type MonitorRunResult } from "../src/server/modules/agent/command-monitor-manager.js";
import { buildMonitorTools } from "../src/server/modules/agent/tools/monitor.js";
import { type ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshStoresEnv, seedWorker, seedProject } from "./helpers/fixtures.js";
import { stub, toolContext } from "./helpers/typed.js";

const START = Date.parse("2026-10-04T00:00:00.000Z");
type PaneMonitorDeps = ConstructorParameters<typeof PaneMonitorManager>[0];

function managers(
  env: ReturnType<typeof freshStoresEnv>,
  script: (call: number) => Partial<MonitorRunResult> = () => ({ stdout: "101" }),
  getPaneState: PaneMonitorDeps["getPaneState"] = () => ({ status: "ok", changedAt: null })
) {
  const runs: Array<{ command: string; cwd: string }> = [];
  let now = START;
  const paneMonitorManager = new PaneMonitorManager({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    onWake: () => "wake-1",
    isThreadBusy: () => false,
    getPaneState,
    capturePaneTail: async () => ""
  });
  const commandMonitorManager = new CommandMonitorManager({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    onWake: () => "wake-1",
    isThreadBusy: () => false,
    runner: { run: async (command, opts) => { runs.push({ command, cwd: opts.cwd }); return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...script(runs.length) }; } },
    clock: { now: () => now, sleep: async (ms) => { now += ms; }, setInterval: () => 0, clearInterval: () => {} }
  });
  return { paneMonitorManager, commandMonitorManager, runs, dispose: () => { paneMonitorManager.dispose(); commandMonitorManager.dispose(); } };
}
// Reached through the untyped list the builder returns; results are read as records.
const tool = (tools: ToolDefinition[], name: string) => tools.find((t) => t.name === name)! as ToolDefinition<any, any>;
const managerScope = (dir: string) => ({ kind: "manager" as const, managerDir: dir, projectWorkingDirs: [] });

test("a worker's pane monitor is on its own worker's window", async () => {
  const env = freshStoresEnv("md-watch-tool-worker-");
  const projectId = seedProject(env.projects, { tmuxSessionName: "md-p" });
  const workerId = seedWorker(env.workers, projectId, { tmuxWindowName: "wkr-a" });
  const project = env.projects.getById(projectId)!;
  const worker = env.workers.getById(workerId)!;
  const thread = env.agentStore.getOrCreateThread("worker", workerId);
  const seen: Array<{ windowKey: string; paneId: string | undefined }> = [];
  const m = managers(env, undefined, (windowKey, paneId) => {
    seen.push({ windowKey, paneId });
    return { status: "ok", changedAt: null };
  });

  const monitor = tool(buildMonitorTools({ paneMonitorManager: m.paneMonitorManager, scope: "worker" }), "monitor");
  const result = await monitor.handler(
    { action: "register", pane: { paneId: "%1" }, note: "build" },
    toolContext({
      threadId: thread.id, wakeId: "wake-owner", project, worker,
      scope: { kind: "worker", worker: { workingDir: worker.worktreePath }, project: { workingDir: project.workingDir } }
    })
  );
  await (m.paneMonitorManager as any).checkAll();

  expect(result.status).toBe("registered");
  expect(seen[0]).toMatchObject({ windowKey: "md-p:wkr-a", paneId: "%1" });
  m.dispose();
});

test("a refused command monitor is a tool result with the error and the output, not a throw", async () => {
  const env = freshStoresEnv("md-mtools-refused-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env, (call) => ({ stdout: `at 12:00:0${call}` }));
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m }), "monitor");
  const result = await monitor.handler({ action: "register", command: { run: "date", every: "5m", description: "Current timestamp" }, note: "x" }, toolContext({ threadId: thread.id, scope: managerScope(env.dir) }));
  expect(result.error).toContain("changed between two runs");
  expect(typeof result.output).toBe("string");
  expect(m.commandMonitorManager.list(thread.id)).toStrictEqual([]);
  m.dispose();
});

test("a command monitor interval outside 1m..6h runs at the nearest bound and says so", async () => {
  const env = freshStoresEnv("md-mtools-clamp-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env, () => ({ stdout: "pending" }));
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m }), "monitor");
  const ctx = toolContext({ threadId: thread.id, scope: managerScope(env.dir) });
  const fast = await monitor.handler({ action: "register", command: { run: "echo fast", every: "30s", description: "Fast check" }, note: "x" }, ctx);
  expect(fast.error).toBeUndefined();
  expect(fast.every).toBe("1m");
  expect(fast.everyAdjusted).toContain("runs every 1m");
  const slow = await monitor.handler({ action: "register", command: { run: "echo slow", every: "12h", description: "Slow check" }, note: "y" }, ctx);
  expect(slow.every).toBe("6h");
  const normal = await monitor.handler({ action: "register", command: { run: "echo normal", every: "5m", description: "Normal check" }, note: "z" }, ctx);
  expect(normal.everyAdjusted).toBeUndefined();
  expect(m.commandMonitorManager.list(thread.id).map((x) => x.everyMs).sort((a, b) => a - b)).toEqual([60_000, 5 * 60_000, 6 * 3_600_000]);
  m.dispose();
});

test("monitor(cancel) cancels the monitor it names, of either kind, requires monitorId, and refuses another thread's", async () => {
  const env = freshStoresEnv("md-mtools-cancel-");
  const projectId = seedProject(env.projects, { tmuxSessionName: "md-p" });
  const workerId = seedWorker(env.workers, projectId, { tmuxWindowName: "f" });
  const a = env.agentStore.getOrCreateThread("manager", null);
  const b = env.agentStore.createManagerThread("other");
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m, projectsStore: env.projects, workersStore: env.workers }), "monitor");
  const ctxA = toolContext({ threadId: a.id, scope: managerScope(env.dir) });
  const register = (args: object, ctx = ctxA) => monitor.handler({ action: "register", ...args }, ctx);
  const ids = async () => (await monitor.handler({ action: "list" }, ctxA)).monitors.map((x: { monitorId: string }) => x.monitorId);
  // Two of each kind, cancelling the second registered of each: a handler
  // that cancelled the thread's first monitor instead would look the same
  // with a first-registered target.
  const pane1 = await register({ pane: { paneId: "%1", workerId }, note: "p1" });
  const pane2 = await register({ pane: { paneId: "%2", workerId }, note: "p2" });
  const command1 = await register({ command: { run: "echo 1", every: "5m", description: "Command one" }, note: "c1" });
  const command2 = await register({ command: { run: "echo 2", every: "5m", description: "Command two" }, note: "c2" });
  const theirs = await register({ command: { run: "echo 3", every: "5m", description: "Other thread command" }, note: "t" }, toolContext({ threadId: b.id, scope: managerScope(env.dir) }));

  expect(await monitor.handler({ action: "cancel", monitorId: "" }, ctxA)).toEqual({ error: "monitorId is required for action 'cancel'" });
  expect(await monitor.handler({ action: "cancel", monitorId: pane2.monitorId }, ctxA)).toEqual({ ok: true, monitorId: pane2.monitorId });
  expect(await ids()).toEqual([pane1.monitorId, command1.monitorId, command2.monitorId]);
  expect(await monitor.handler({ action: "cancel", monitorId: command2.monitorId }, ctxA)).toEqual({ ok: true, monitorId: command2.monitorId });
  expect(await ids()).toEqual([pane1.monitorId, command1.monitorId]);

  expect(await monitor.handler({ action: "cancel", monitorId: theirs.monitorId }, ctxA)).toEqual({ error: `monitor not found: ${theirs.monitorId}` });
  // A refusal, not a delete that also errored: it is still there for its owner.
  expect(m.commandMonitorManager.list(b.id).map((r) => r.id)).toEqual([theirs.monitorId]);
  m.dispose();
});

test("personal scope monitor exposes command monitors only, rejects pane, and registers/lists/cancels on the personal thread", async () => {
  const env = freshStoresEnv("md-mtools-personal-");
  const m = managers(env);
  const personal = env.agentStore.getOrCreatePersonalThread();
  const other = env.agentStore.createManagerThread("Other");
  const tools = buildMonitorTools({ scope: "personal", commandMonitorManager: m.commandMonitorManager });
  expect(tools.map((t) => t.name)).toEqual(["monitor"]);
  const monitor = tool(tools, "monitor");

  // Schema offers command and action, and omits pane completely.
  const schema = z.toJSONSchema(monitor.parameters) as unknown as {
    properties: Record<string, unknown>;
    required?: string[];
  };
  expect("pane" in schema.properties).toBe(false);
  expect("command" in schema.properties).toBe(true);
  expect(schema.required ?? []).toEqual(["action"]);
  expect(monitor.description).not.toContain("tmux pane");

  const personalCtx = toolContext({ threadId: personal.id, scope: managerScope(env.dir) });
  const otherCtx = toolContext({ threadId: other.id, scope: managerScope(env.dir) });

  // Direct pane argument is refused.
  expect(await monitor.handler({ action: "register", pane: { workerId: "wkr_1", paneId: "%1" }, note: "wait" }, personalCtx))
    .toEqual({ error: "pane monitors are not available here" });

  // Register a command monitor on the personal thread (cwd defaults to managerDir).
  const registered = await monitor.handler(
    { action: "register", command: { run: "echo ready", every: "5m", description: "CI checks on PR 1" }, note: "check PR" },
    personalCtx
  ) as { status: string; monitorId: string; kind: string };
  expect([registered.status, registered.kind]).toEqual(["registered", "command"]);

  // Another thread's monitor does not show up or get cancelled by personal.
  const managerTools = buildMonitorTools({ scope: "manager", ...m });
  const otherReg = await tool(managerTools, "monitor").handler(
    { action: "register", command: { run: "echo other", every: "5m", description: "Other thread check" }, note: "other" },
    otherCtx
  ) as { monitorId: string };

  const listed = (await monitor.handler({ action: "list" }, personalCtx) as { monitors: Array<{ monitorId: string; kind: string; cwd: string }> }).monitors;
  expect(listed.map((r) => [r.monitorId, r.kind, r.cwd])).toEqual([[registered.monitorId, "command", env.dir]]);

  expect(await monitor.handler({ action: "cancel", monitorId: otherReg.monitorId }, personalCtx)).toEqual({ error: `monitor not found: ${otherReg.monitorId}` });
  expect(await monitor.handler({ action: "cancel", monitorId: registered.monitorId }, personalCtx)).toEqual({ ok: true, monitorId: registered.monitorId });
  expect((await monitor.handler({ action: "list" }, personalCtx) as { monitors: unknown[] }).monitors).toEqual([]);
  m.dispose();
});
