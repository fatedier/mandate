import { expect, test } from "bun:test";
import { z } from "zod";
import * as fs from "node:fs";
import * as path from "node:path";
import { PaneMonitorManager } from "../src/server/modules/agent/pane-monitor-manager.js";
import { CommandMonitorManager, type MonitorRunResult } from "../src/server/modules/agent/command-monitor-manager.js";
import { buildMonitorTools } from "../src/server/modules/agent/tools/monitor.js";
import { ToolDispatcher, ToolRegistry, type ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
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

interface JsonObjectSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonObjectSchema>;
  required?: string[];
  anyOf?: JsonObjectSchema[];
}

function unwrapObjectSchema(schema: JsonObjectSchema | undefined): JsonObjectSchema {
  if (!schema) return {};
  if (schema.properties) return schema;
  const branch = schema.anyOf?.find((item) => item.type === "object" || item.properties);
  return branch ? { ...branch, description: schema.description ?? branch.description } : schema;
}

test("monitor(register) takes exactly one source and requires note", async () => {
  const env = freshStoresEnv("md-mtools-one-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m }), "monitor");
  const ctx = toolContext({ threadId: thread.id });
  const error = { error: "monitor takes exactly one of pane or command" };
  expect(await monitor.handler({ action: "register", note: "x" }, ctx)).toEqual(error);
  expect(await monitor.handler({ action: "register", note: "x", pane: { paneId: "%1", workerId: "f" }, command: { run: "echo", every: "5m", description: "Echo check" } }, ctx)).toEqual(error);
  expect(await monitor.handler({ action: "register", pane: { paneId: "%1", workerId: "f" }, note: "  " }, ctx))
    .toEqual({ error: "note is required for action 'register'" });
  expect(m.runs).toStrictEqual([]);
  m.dispose();
});

test("a pane monitor registers through the pane monitor manager: 30s unchanged, and its timeout as a duration", async () => {
  const env = freshStoresEnv("md-mtools-pane-");
  const projectId = seedProject(env.projects, { tmuxSessionName: "md-p" });
  const workerId = seedWorker(env.workers, projectId, { tmuxWindowName: "f" });
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m, projectsStore: env.projects, workersStore: env.workers }), "monitor");
  const result = await monitor.handler({ action: "register", pane: { paneId: "%1", workerId }, timeout: "1h", note: "build" }, toolContext({ threadId: thread.id }));
  expect(result).toMatchObject({ status: "registered", kind: "pane", unchangedFor: "30s" });
  expect(result.monitorId).toMatch(/^mon_/);
  expect(m.paneMonitorManager.list(thread.id)[0]).toMatchObject({ windowKey: "md-p:f", paneId: "%1", stableMs: 30_000, timeoutMs: 3_600_000, note: "build" });
  // Null or blank timeout falls back to the default timeout.
  const withNullTimeout = await monitor.handler({ action: "register", pane: { paneId: "%2", workerId }, timeout: null, note: "build 2" }, toolContext({ threadId: thread.id }));
  expect(withNullTimeout).toMatchObject({ status: "registered", kind: "pane", unchangedFor: "30s" });
  m.dispose();
});

// The manager names the worker by its id; slugs are not taken.
test("a pane monitor from the manager is on the window of the worker it names, and needs that worker", async () => {
  const env = freshStoresEnv("md-watch-tool-slug-");
  const projectId = seedProject(env.projects, { tmuxSessionName: "md-p" });
  const workerId = seedWorker(env.workers, projectId, { tmuxWindowName: "wkr-a" });
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const seen: Array<{ windowKey: string; paneId: string | undefined }> = [];
  const m = managers(env, undefined, (windowKey, paneId) => {
    seen.push({ windowKey, paneId });
    return { status: "ok", changedAt: null };
  });

  const monitor = tool(buildMonitorTools({
    paneMonitorManager: m.paneMonitorManager,
    scope: "manager",
    projectsStore: env.projects,
    workersStore: env.workers
  }), "monitor");
  await expect(monitor.handler({ action: "register", pane: { paneId: "%1" }, note: "build" }, toolContext({ threadId: thread.id, wakeId: "wake-owner" })))
    .rejects.toThrow("workerId is required");
  await monitor.handler(
    { action: "register", pane: { workerId, paneId: "%1" }, note: "build" },
    toolContext({ threadId: thread.id, wakeId: "wake-owner" })
  );
  await (m.paneMonitorManager as any).checkAll();

  expect(seen.at(-1)).toMatchObject({ windowKey: "md-p:wkr-a", paneId: "%1" });
  m.dispose();
});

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

test("a pane timeout over 2h is refused before anything registers", async () => {
  const env = freshStoresEnv("md-mtools-panetimeout-");
  const projectId = seedProject(env.projects, { tmuxSessionName: "md-p" });
  const workerId = seedWorker(env.workers, projectId, { tmuxWindowName: "f" });
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m, projectsStore: env.projects, workersStore: env.workers }), "monitor");
  expect(await monitor.handler({ action: "register", pane: { paneId: "%1", workerId }, timeout: "3h", note: "build" }, toolContext({ threadId: thread.id })))
    .toEqual({ error: "a pane monitor's timeout is at most 2h" });
  expect(m.paneMonitorManager.list(thread.id)).toStrictEqual([]);
  m.dispose();
});

test("a command monitor runs where bash runs by default and returns its first output", async () => {
  const env = freshStoresEnv("md-mtools-command-");
  const managerThread = env.agentStore.getOrCreateThread("manager", null);
  const workerThread = env.agentStore.getOrCreateThread("worker", "wkr-a");
  const worktree = path.join(env.dir, "worktree");
  fs.mkdirSync(worktree);
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m }), "monitor");
  const result = await monitor.handler(
    { action: "register", command: { run: "gh pr view 1 --json comments --jq '.comments[].id'", every: "5m", description: "New review comments on PR 1" }, note: "reviews" },
    toolContext({ threadId: managerThread.id, scope: managerScope(env.dir) })
  );
  expect(result).toMatchObject({ status: "registered", kind: "command", every: "5m", wakeWhen: "changed", output: "101" });
  expect(result.monitorId).toMatch(/^mon_/);
  // The two registration runs, in the manager's directory.
  expect(m.runs.map((r) => r.cwd)).toStrictEqual([env.dir, env.dir]);
  const workerMonitor = tool(buildMonitorTools({ scope: "worker", ...m }), "monitor");
  await workerMonitor.handler(
    { action: "register", command: { run: "gh pr checks 1", every: "5m", wakeWhen: "succeeds", description: "CI checks on PR 1" }, note: "ci" },
    toolContext({ threadId: workerThread.id, scope: { kind: "worker", worker: { workingDir: worktree }, project: { workingDir: env.dir } } })
  );
  expect(m.runs.at(-1)).toEqual({ command: "gh pr checks 1", cwd: worktree });
  m.dispose();
});

test("a command monitor's first run that wrote to stderr is returned with it, and under succeeds a failed one with a warning", async () => {
  const env = freshStoresEnv("md-mtools-stderr-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env, () => ({ exitCode: 1, stderr: "Unknown flag: --jq" }));
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m }), "monitor");
  const result = await monitor.handler(
    { action: "register", command: { run: "glab api projects/7/jobs/8 --jq .status | grep -q success", every: "1m", wakeWhen: "succeeds", description: "Image build job 8" }, note: "image built" },
    toolContext({ threadId: thread.id, scope: managerScope(env.dir) })
  );
  expect(result).toMatchObject({ status: "registered", exitCode: 1, output: "", stderr: "Unknown flag: --jq" });
  expect(result.warning).toContain("may be an error");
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

test("monitor(list) lists both kinds with their parameters, and only this thread's", async () => {
  const env = freshStoresEnv("md-mtools-list-");
  const projectId = seedProject(env.projects, { tmuxSessionName: "md-p" });
  const workerId = seedWorker(env.workers, projectId, { tmuxWindowName: "f" });
  const a = env.agentStore.getOrCreateThread("manager", null);
  const b = env.agentStore.createManagerThread("other");
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "manager", ...m, projectsStore: env.projects, workersStore: env.workers }), "monitor");
  const ctxA = toolContext({ threadId: a.id, scope: managerScope(env.dir) });
  const ctxB = toolContext({ threadId: b.id, scope: managerScope(env.dir) });
  const pane = await monitor.handler({ action: "register", pane: { paneId: "%1", workerId }, note: "build" }, ctxA);
  const command = await monitor.handler({ action: "register", command: { run: "echo 1", every: "5m", description: "  Count of one  " }, note: "x" }, ctxA);
  await monitor.handler({ action: "register", command: { run: "echo 2", every: "5m", description: "Count of two" }, note: "y" }, ctxB);
  const listed = (await monitor.handler({ action: "list" }, ctxA)).monitors;
  expect(listed.map((x: { monitorId: string; kind: string }) => [x.monitorId, x.kind])).toEqual([[pane.monitorId, "pane"], [command.monitorId, "command"]]);
  // The whole field set of each kind, so a field silently dropping out shows.
  expect(Object.keys(listed[0]).sort()).toEqual(["createdAt", "kind", "monitorId", "note", "paneId", "timeoutAt", "unchangedFor", "windowKey"]);
  expect(listed[0]).toMatchObject({ paneId: "%1", windowKey: "md-p:f", unchangedFor: "30s", note: "build" });
  expect(Object.keys(listed[1]).sort()).toEqual(["command", "consecutiveFailures", "createdAt", "cwd", "description", "every", "kind", "lastRunAt", "monitorId", "nextRunAt", "note", "timeoutAt", "wakeWhen"]);
  expect(listed[1]).toMatchObject({ command: "echo 1", cwd: env.dir, every: "5m", wakeWhen: "changed", note: "x", consecutiveFailures: 0, description: "Count of one" });
  for (const entry of listed) {
    expect(Date.parse(entry.createdAt)).not.toBeNaN();
    expect(Date.parse(entry.timeoutAt)).not.toBeNaN();
  }
  expect((await monitor.handler({ action: "list" }, ctxB)).monitors.map((x: { command?: string }) => x.command)).toEqual(["echo 2"]);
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

test("the monitor description teaches succeeds, stable output and || true", () => {
  const env = freshStoresEnv("md-mtools-desc-");
  const m = managers(env);
  const monitor = tool(buildMonitorTools({ scope: "worker", ...m }), "monitor");
  expect(monitor.description).toContain("succeeds");
  expect(monitor.description).toContain("never times or durations");
  expect(monitor.description).toContain("|| true");
  expect(monitor.description).toContain("Registering a monitor is an action");
  // A broken check looks like one still waiting: what the first run said, and
  // stderr on a failed run, tell them apart. No flag of one CLI as the example.
  expect(monitor.description).toContain("a check that cannot run looks like one still waiting");
  expect(monitor.description).toContain("send stderr to /dev/null");
  expect(monitor.description).not.toContain("--jq");
  m.dispose();
});

test("a command monitor's description is required in the schema and rejected when missing or blank", async () => {
  const env = freshStoresEnv("md-mtools-description-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const m = managers(env);
  for (const scope of ["worker", "manager", "personal"] as const) {
    const monitor = tool(buildMonitorTools({ scope, ...m }), "monitor");
    // Read as the model receives it: the JSON schema, narrowed to the part asked about.
    const schema = z.toJSONSchema(monitor.parameters) as unknown as JsonObjectSchema;
    const commandSchema = unwrapObjectSchema(schema.properties?.command);
    const asked = commandSchema.properties?.description?.description ?? "";
    expect(asked).toMatch(/^What this command waits on/);
    expect(asked).toContain("in place of the command");
    expect(asked).toContain("5-10 words");
    expect(commandSchema.required ?? []).toContain("description");
    expect(monitor.description).toContain("description");
  }
  const registry = new ToolRegistry();
  for (const t of buildMonitorTools({ scope: "manager", ...m })) registry.register(t);
  const dispatcher = new ToolDispatcher(registry);
  const ctx = toolContext({ threadId: thread.id, scope: managerScope(env.dir) });
  const missing = await dispatcher.dispatch({ toolCallId: "c1", toolName: "monitor", args: { action: "register", command: { run: "echo 1", every: "5m" }, note: "x" } }, ctx);
  expect(missing.isError).toBe(true);
  const blank = await dispatcher.dispatch({ toolCallId: "c2", toolName: "monitor", args: { action: "register", command: { run: "echo 1", every: "5m", description: "   " }, note: "x" } }, ctx);
  expect(blank.isError).toBe(true);
  expect(m.runs).toStrictEqual([]);
  m.dispose();
});

// How long a pane's screen must stay unchanged is Mandate's, not the agent's:
// agents set it to how long the work would take (two wordings failed), and no
// other agent tool lets the model choose its quiet window.
test("the pane monitor waits 30s of an unchanged screen and offers no window to choose", () => {
  const env = freshStoresEnv("md-mtools-quiet-");
  const m = managers(env);
  for (const scope of ["worker", "manager"] as const) {
    const monitor = tool(buildMonitorTools({ scope, ...m }), "monitor");
    expect(monitor.description).toContain("- pane: wakes you when a tmux pane's screen has stayed unchanged for 30s. Use it after starting long-running work in a pane: a program at work keeps its screen changing, so this suits long work too.\n");
    expect(monitor.description).not.toContain("unchangedFor");
    const schema = z.toJSONSchema(monitor.parameters) as unknown as JsonObjectSchema;
    const paneSchema = unwrapObjectSchema(schema.properties?.pane);
    expect(paneSchema.description).toBe("Wake when this tmux pane's screen has been unchanged for 30s.");
    expect(["unchangedFor", "quietFor"].map((name) => name in (paneSchema.properties ?? {}))).toEqual([false, false]);
    expect(monitor.description).not.toContain("no content changes");
    // An agent copying an old call of its own (unchangedFor, or quietFor
    // before that) is not refused: the old key is dropped, and it waits the
    // 30s as any other does.
    // The manager names the worker as well.
    const pane = scope === "manager" ? { workerId: "wkr_a", paneId: "%1" } : { paneId: "%1" };
    for (const old of [{ unchangedFor: "4m" }, { quietFor: "4m" }]) {
      expect(monitor.parameters.parse({ action: "register", pane: { ...pane, ...old }, note: "build" })).toEqual({ action: "register", pane, note: "build" });
    }
  }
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
