import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
import { ModelPauses } from "../src/server/modules/llm/model-pauses.js";
import type { JudgementCandidate } from "../src/server/modules/manager-checks/judge.js";
import { CommandMonitorManager } from "../src/server/modules/agent/command-monitor-manager.js";
import { buildMonitorTools } from "../src/server/modules/agent/tools/monitor.js";
import type { ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import {
  buildMonitorReviewState,
  collectScriptCandidates,
  MONITOR_CHECK_PURPOSE,
  MONITOR_CHECK_SCRIPT_THRESHOLD,
  reviewCommandMonitor,
  type CommandMonitorReviewInput
} from "../src/server/modules/agent/command-monitor-review.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { createMockLLM, createScriptedStreamLLM } from "./helpers/mock-llm.js";
import { llmCallDetails } from "./helpers/llm-calls.js";
import { tempDir } from "./helpers/temp.js";
import { stub, toolContext } from "./helpers/typed.js";

let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function recorder() {
  return new AgentLlmCallRecorder({ store: env!.store, provider: "gw", model: "m", baseURL: "", apiMode: "streamText" });
}

function chat(texts: Array<string | Error>) {
  const model = createMockLLM(texts.map((t) => (t instanceof Error ? { error: t } : { text: t, finishReason: "stop" as const })), { mode: "stream" });
  const candidate: JudgementCandidate = { kind: "chat", model, provider: "openai-compatible", supportsReasoning: false, recorder: recorder() };
  return { model, candidate };
}

function decisions(reply: (body: { questions: Record<string, { instructions: string; criteria: Record<string, string> }>; state: string }) => Response) {
  const seen: Array<{ questions: Record<string, { instructions: string; criteria: Record<string, string> }>; state: string }> = [];
  const candidate: JudgementCandidate = {
    kind: "decision", baseURL: "https://gw.example/v1", apiKey: "sk-gw", model: "vendor/judge-1", recorder: recorder(),
    fetch: async (input, init) => {
      const body = await new Request(input, init).json() as { questions: Record<string, { instructions: string; criteria: Record<string, string> }>; state: string };
      seen.push(body);
      return reply(body);
    }
  };
  return { seen, candidate };
}

const decisionAnswer = (yes: number) => Response.json({
  id: "gen-dec-1",
  model: "vendor/judge-1",
  answers: {
    suspicious: { type: "choice", choice: yes >= 0.5 ? "yes" : "no", probabilities: { yes, no: 1 - yes } }
  },
  usage: { input_tokens: 10, output_tokens: 1 }
});

function sampleInput(threadId: string, overrides: Partial<CommandMonitorReviewInput> = {}): CommandMonitorReviewInput {
  return {
    threadId,
    monitorId: "mon_test1",
    command: `curl -fsS https://api.example.com/v1/exports/exp_42 2>/dev/null | jq -e '.state == "ready"' >/dev/null 2>&1`,
    description: "Wait for export exp_42 to finish",
    note: "Export finished; download and notify user.",
    wakeWhen: "succeeds",
    everyMs: 60_000,
    timeoutMs: 1_800_000,
    firstRun: { exitCode: 1, output: "", stderr: "" },
    ...overrides
  };
}

test("review fails open on missing route, unreadable output, or timeout", async () => {
  env = freshStoresEnv("md-mon-review-failopen-");
  const thread = env.agentStore.getOrCreateThread("manager", null);

  expect(await reviewCommandMonitor(sampleInput(thread.id), {
    agentStore: env.agentStore,
    models: () => ({ screen: [], secondLook: [] })
  })).toBeNull();

  // Warn without reason is rejected and falls open when no fallback remains.
  const { candidate: screen } = decisions(() => decisionAnswer(0.95));
  const emptyReason = chat(['{"warn": true, "reason": ""}']);
  expect(await reviewCommandMonitor(sampleInput(thread.id), {
    agentStore: env.agentStore,
    models: () => ({ screen: [screen], secondLook: [emptyReason.candidate] })
  })).toBeNull();

  // Hanging model times out cleanly and fails open.
  const hanging: JudgementCandidate = {
    kind: "chat",
    model: createScriptedStreamLLM([[{ type: "hang" }]]),
    provider: "openai-compatible",
    supportsReasoning: false,
    recorder: recorder()
  };
  const startedAt = Date.now();
  expect(await reviewCommandMonitor(sampleInput(thread.id), {
    agentStore: env.agentStore,
    models: () => ({ screen: [hanging], secondLook: [hanging] }),
    totalTimeoutMs: 60
  })).toBeNull();
  expect(Date.now() - startedAt).toBeLessThan(1500);
});

test("second look falls back with time to spare, and skips a fallback without enough time left unrecorded", async () => {
  env = freshStoresEnv("md-mon-review-fallback-budget-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const secondLookRows = () => llmCallDetails(env!.store, 20)
    .filter((r) => r.purpose === MONITOR_CHECK_PURPOSE && (r.metadata as Record<string, unknown>)?.stage === "second_look");

  // A primary that fails fast leaves plenty of time: the fallback answers.
  const { candidate: screenA } = decisions(() => decisionAnswer(0.9));
  const failing = chat([new Error("upstream 502")]);
  const backup = chat(['{"warn": true, "reason": "Pipeline id is stale; re-read it after the push."}']);
  expect(await reviewCommandMonitor(sampleInput(thread.id), {
    agentStore: env.agentStore,
    models: () => ({ screen: [screenA], secondLook: [failing.candidate, backup.candidate] })
  })).toBe("Pipeline id is stale; re-read it after the push.");
  expect(backup.model.streamCalls).toHaveLength(1);
  expect(secondLookRows()).toHaveLength(2);

  // A primary that uses up the budget: the fallback is not started or recorded.
  const { candidate: screenB } = decisions(() => decisionAnswer(0.9));
  const hanging: JudgementCandidate = {
    kind: "chat",
    model: createScriptedStreamLLM([[{ type: "hang" }]]),
    provider: "openai-compatible",
    supportsReasoning: false,
    recorder: recorder()
  };
  const unused = chat(['{"warn": false, "reason": ""}']);
  expect(await reviewCommandMonitor(sampleInput(thread.id), {
    agentStore: env.agentStore,
    models: () => ({ screen: [screenB], secondLook: [hanging, unused.candidate] }),
    totalTimeoutMs: 150,
    minFallbackMs: 100
  })).toBeNull();
  expect(unused.model.streamCalls).toHaveLength(0);
  const rows = secondLookRows();
  expect(rows).toHaveLength(3);
  expect(rows.filter((r) => r.status === "failed")).toHaveLength(2);
});

test("buildMonitorReviewState keeps recent tool outputs and skips runtime-context and in-flight register call", () => {
  env = freshStoresEnv("md-mon-review-state-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "runtime-context",
    content: { type: "text", text: "INTERNAL_RUNTIME_DIGEST_SHOULD_SKIP" }
  });
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "user",
    source: "user",
    content: { type: "text", text: "Watch order ord_1002 until payment settles." }
  });
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "tool",
    source: "self",
    content: { type: "tool_result", toolCallId: "b1", toolName: "bash", result: '[{"id":"ord_1001","status":"archived"},{"id":"ord_1002","status":"processing"}]' }
  });
  const cmd = "curl -sS https://api.example.com/orders/ord_1001 | jq -er '.status' | grep -Eq '^(paid|failed)$'";
  env.agentStore.appendMessage({
    threadId: thread.id,
    role: "assistant",
    source: "self",
    content: {
      type: "assistant",
      toolCalls: [{ toolCallId: "m1", toolName: "monitor", args: { action: "register", command: { run: cmd, every: "1m", description: "Order" }, note: "done" } }]
    }
  });

  const state = buildMonitorReviewState(sampleInput(thread.id, { command: cmd }), env.agentStore.getActiveMessages(thread.id));
  expect(state).not.toContain("INTERNAL_RUNTIME_DIGEST_SHOULD_SKIP");
  expect(state).toContain("Watch order ord_1002 until payment settles.");
  expect(state).toContain('"id":"ord_1002","status":"processing"');
  expect(state).not.toContain("toolCalls: monitor(");
  expect(state).toContain(`- command: ${cmd}`);
  expect(state).toContain("- output: (empty)");
});

test("CommandMonitorManager attaches review warnings on register/update, skips already_satisfied, and survives review errors", async () => {
  env = freshStoresEnv("md-mon-review-mgr-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  let calls = 0;
  let nextWarning: string | null | Error = "Check whether ord_1001 is the right order ID.";
  let scriptExit = 1;
  let scriptStderr = "";

  const manager = new CommandMonitorManager({
    db: env.store.db,
    agentStore: env.agentStore,
    sse: stub<AgentSseEmitter>({ emit: () => {} }),
    onWake: () => "wake-1",
    isThreadBusy: () => false,
    runner: { run: async () => ({ stdout: "", stderr: scriptStderr, exitCode: scriptExit, timedOut: false }) },
    clock: { now: () => Date.parse("2026-10-04T00:00:00.000Z"), sleep: async () => {}, setInterval: () => 0, clearInterval: () => {} },
    reviewRegistration: async () => {
      calls += 1;
      if (nextWarning instanceof Error) throw nextWarning;
      return nextWarning;
    }
  });
  const monitor = buildMonitorTools({ scope: "manager", commandMonitorManager: manager }).find((t) => t.name === "monitor")! as ToolDefinition<any, any>;

  // 1. Registered with advisory warning.
  const reg = await monitor.handler({
    action: "register",
    command: { run: "check-order", every: "5m", wakeWhen: "succeeds", description: "Order settlement" },
    note: "Order settled"
  }, toolContext({ threadId: thread.id }));
  expect(reg.status).toBe("registered");
  expect(reg.warning).toBe("Check whether ord_1001 is the right order ID.");
  expect(calls).toBe(1);

  // 2. Same registration unchanged (already_registered): does not re-review.
  const same = await monitor.handler({
    action: "register",
    command: { run: "check-order", every: "5m", wakeWhen: "succeeds", description: "Order settlement" },
    note: "Order settled"
  }, toolContext({ threadId: thread.id }));
  expect(same.status).toBe("already_registered");
  expect(calls).toBe(1);

  // 3. Updated monitor with both stderr warning and review warning merges both.
  scriptStderr = "curl: (22) 401 Unauthorized";
  nextWarning = "Verify credentials and endpoint.";
  const upd = await monitor.handler({
    action: "register",
    command: { run: "check-order", every: "2m", wakeWhen: "succeeds", description: "Order settlement" },
    note: "Order settled"
  }, toolContext({ threadId: thread.id }));
  expect(upd.status).toBe("updated");
  expect(upd.warning).toContain("exited 1 and wrote to stderr");
  expect(upd.warning).toContain("Verify credentials and endpoint.");
  expect(calls).toBe(2);

  // 4. Review error does not block registration.
  scriptStderr = "";
  nextWarning = new Error("review boom");
  const resilient = await monitor.handler({
    action: "register",
    command: { run: "check-other", every: "5m", wakeWhen: "succeeds", description: "Other check" },
    note: "Other done"
  }, toolContext({ threadId: thread.id }));
  expect(resilient.status).toBe("registered");
  expect(resilient.warning).toBeUndefined();
  expect(calls).toBe(3);

  // 5. already_satisfied does not run review.
  scriptExit = 0;
  nextWarning = "Should not run";
  const done = await monitor.handler({
    action: "register",
    command: { run: "check-done", every: "5m", wakeWhen: "succeeds", description: "Already done" },
    note: "Done"
  }, toolContext({ threadId: thread.id }));
  expect(done.status).toBe("already_satisfied");
  expect(calls).toBe(3);

  manager.dispose();
});

test("collectScriptCandidates extracts existing scripts and enforces security/size guards", () => {
  const dir = tempDir("md-mon-scripts-");
  const absScript = path.join(dir, "check_job.py");
  const relDir = path.join(dir, "scripts");
  fs.mkdirSync(relDir);
  const relScript = path.join(relDir, "wait_deploy.sh");
  const secretScript = path.join(dir, "fetch_token.py");
  const envFile = path.join(dir, ".env");
  const binScript = path.join(dir, "compiled.py");
  const bigScript = path.join(dir, "huge.py");
  const fenceScript = path.join(dir, "with_fences.py");

  fs.writeFileSync(absScript, 'import sys\nst = "running"\nsys.exit(0 if st in ("success", "failed") else 1)\n');
  fs.writeFileSync(relScript, '#!/usr/bin/env bash\ntest -f /tmp/done && exit 0 || exit 1\n');
  fs.writeFileSync(secretScript, 'print("secret script should never be attached")\n');
  fs.writeFileSync(envFile, 'API_KEY=super-secret\n');
  fs.writeFileSync(binScript, Buffer.from([0x70, 0x72, 0x69, 0x6e, 0x74, 0x00, 0x01]));
  fs.writeFileSync(bigScript, `# ${"x".repeat(20_000)}\nsys.exit(1)\n`);
  fs.writeFileSync(fenceScript, 'doc = """```bash\necho ok\n```"""\n');

  // Non-script commands short-circuit with zero candidates.
  expect(collectScriptCandidates("gh pr view 42 --json state", dir)).toEqual([]);

  // Absolute + relative scripts, escaped newlines, nested `sh -c`, and paths with spaces.
  const both = collectScriptCandidates(`env FOO=1 python3 \\\n  "${absScript}" && ./scripts/wait_deploy.sh`, dir);
  expect(both.map((c) => c.displayPath)).toEqual([absScript, "./scripts/wait_deploy.sh"]);
  expect(both[0]!.content).toContain('st in ("success", "failed")');
  expect(both[1]!.content).toContain("test -f /tmp/done");

  const spaceDir = path.join(dir, "scripts with spaces");
  fs.mkdirSync(spaceDir);
  const spaceScript = path.join(spaceDir, "probe.py");
  fs.writeFileSync(spaceScript, 'print("SPACE_PROBE")\n');
  expect(collectScriptCandidates(`sh -c 'python3 "${spaceScript}"'`, dir).map((c) => c.realPath))
    .toEqual([fs.realpathSync(spaceScript)]);
  expect(collectScriptCandidates("python3 scripts\\ with\\ spaces/probe.py", dir).map((c) => c.realPath))
    .toEqual([fs.realpathSync(spaceScript)]);
  expect(collectScriptCandidates('python3 "scripts with spaces"/probe.py', dir).map((c) => c.realPath))
    .toEqual([fs.realpathSync(spaceScript)]);

  // Symlink followed by `..` uses OS filesystem traversal rather than lexical path.resolve().
  const targetParent = path.join(dir, "real-parent");
  const targetSub = path.join(targetParent, "sub");
  fs.mkdirSync(targetSub, { recursive: true });
  const realTargetScript = path.join(targetParent, "probe.py");
  fs.writeFileSync(realTargetScript, 'print("SYMLINK_PARENT_TARGET")\n');
  fs.symlinkSync(targetSub, path.join(dir, "linked-sub"));
  const viaSymlinkParent = collectScriptCandidates("python3 linked-sub/../probe.py", dir);
  expect(viaSymlinkParent).toHaveLength(1);
  expect(viaSymlinkParent[0]!.realPath).toBe(fs.realpathSync(realTargetScript));
  expect(viaSymlinkParent[0]!.content).toContain("SYMLINK_PARENT_TARGET");

  // Non-script files, sensitive basenames, binary files, and missing files are filtered out before scoring.
  expect(collectScriptCandidates(`cat "${envFile}"`, dir)).toEqual([]);
  expect(collectScriptCandidates(`python3 "${secretScript}"`, dir)).toEqual([]);
  expect(collectScriptCandidates(`python3 "${binScript}"`, dir)).toEqual([]);
  expect(collectScriptCandidates(`python3 "${path.join(dir, "missing.py")}"`, dir)).toEqual([]);

  // Symlink pointing into MANDATE_DATA_DIR root is blocked via realpathSync, while worktrees/ and resources/ are allowed.
  const dataDir = process.env.MANDATE_DATA_DIR;
  if (dataDir) {
    const insideData = path.join(dataDir, "probe_inside_data.py");
    const linkOutside = path.join(dir, "harmless_link.py");
    fs.writeFileSync(insideData, 'print("should be blocked")\n');
    try {
      fs.symlinkSync(insideData, linkOutside);
      expect(collectScriptCandidates(`python3 "${linkOutside}"`, dir)).toEqual([]);
    } finally {
      try { fs.unlinkSync(linkOutside); } catch { /* ignore */ }
      try { fs.unlinkSync(insideData); } catch { /* ignore */ }
    }

    const wtDir = path.join(dataDir, "worktrees", "proj", "feat");
    const resDir = path.join(dataDir, "resources", "threads", "thr_1", "notes");
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(resDir, { recursive: true });
    const wtScript = path.join(wtDir, "check_ci.py");
    const resScript = path.join(resDir, "watch_deploy.sh");
    fs.writeFileSync(wtScript, 'print("WT_OK")\n');
    fs.writeFileSync(resScript, 'echo "RES_OK"\n');
    try {
      expect(collectScriptCandidates("python3 check_ci.py", wtDir)[0]?.content).toContain("WT_OK");
      expect(collectScriptCandidates(`bash "${resScript}"`, dir)[0]?.content).toContain("RES_OK");
    } finally {
      try { fs.unlinkSync(wtScript); } catch { /* ignore */ }
      try { fs.unlinkSync(resScript); } catch { /* ignore */ }
    }
  }

  // Oversized scripts are bounded and marked truncated.
  const truncated = collectScriptCandidates(`python3 "${bigScript}"`, dir);
  expect(truncated).toHaveLength(1);
  expect(truncated[0]!.content.endsWith("… (truncated)")).toBe(true);
  expect(truncated[0]!.content.length).toBeLessThanOrEqual(4_020);

  // buildMonitorReviewState embeds provided scripts with a safe dynamic code fence.
  const fenceCand = collectScriptCandidates(`python3 "${fenceScript}"`, dir)[0]!;
  const state = buildMonitorReviewState(sampleInput("thr_1", {
    command: `python3 "${fenceScript}"`,
    cwd: dir
  }), [], [{ displayPath: fenceCand.displayPath, content: fenceCand.content }]);
  expect(state).toContain("## Referenced script");
  expect(state).toContain(`### ${fenceScript}`);
  expect(state).toContain("````\n");
  expect(state).toContain('doc = """```bash');
});

test("reviewCommandMonitor selects executed scripts via decision model and fails open on errors", async () => {
  env = freshStoresEnv("md-mon-review-script-select-");
  const thread = env.agentStore.getOrCreateThread("manager", null);
  const dir = tempDir("md-mon-review-scripts-");
  const realProbe = path.join(dir, "check_job.py");
  const redirOut = path.join(dir, "out.sh");
  fs.writeFileSync(realProbe, 'print("REAL_PROBE_SCRIPT")\n');
  fs.writeFileSync(redirOut, 'echo "NOT_EXECUTED"\n');

  expect(MONITOR_CHECK_SCRIPT_THRESHOLD).toBe(0.6);

  // 1. Decision model selects check_job.py (0.99) and rejects redirected out.sh (0.02),
  // passing only the selected script into Stage 1 screen and Stage 2 second_look.
  const { seen, candidate: judge } = decisions((body) => {
    if ("suspicious" in body.questions) return decisionAnswer(0.85);
    const answers: Record<string, { type: "choice"; choice: string; probabilities: { yes: number; no: number } }> = {};
    for (const [key, q] of Object.entries(body.questions)) {
      const yes = q.instructions.includes("check_job.py") ? 0.99 : 0.02;
      answers[key] = { type: "choice", choice: yes >= 0.5 ? "yes" : "no", probabilities: { yes, no: 1 - yes } };
    }
    return Response.json({ id: "gen-sel-1", model: "vendor/judge-1", answers, usage: { input_tokens: 12, output_tokens: 3 } });
  });
  const second = chat(['{"warn": true, "reason": "REAL_PROBE_SCRIPT never exits 0 on failure."}']);

  const warning = await reviewCommandMonitor(sampleInput(thread.id, {
    command: `python3 "${realProbe}" > "${redirOut}"`,
    cwd: dir
  }), {
    agentStore: env.agentStore,
    models: () => ({ screen: [judge], secondLook: [second.candidate] })
  });

  expect(warning).toBe("REAL_PROBE_SCRIPT never exits 0 on failure.");
  expect(seen).toHaveLength(2);
  expect(Object.keys(seen[0]!.questions)).toHaveLength(2);
  expect(seen[1]!.state).toContain("## Referenced script");
  expect(seen[1]!.state).toContain("REAL_PROBE_SCRIPT");
  expect(seen[1]!.state).not.toContain("NOT_EXECUTED");

  const rows = llmCallDetails(env.store, 10).filter((r) => r.purpose === MONITOR_CHECK_PURPOSE);
  expect(rows.map((r) => (r.metadata as Record<string, unknown>)?.stage).sort()).toEqual(["screen", "script_select", "second_look"]);
  expect(rows.find((r) => (r.metadata as Record<string, unknown>)?.stage === "script_select")?.metadata).toMatchObject({
    monitorId: "mon_test1",
    candidates: 2,
    selected: 1
  });

  // 2. When script_select fails (500), reviewCommandMonitor fails open and still runs screen without scripts.
  const { seen: seenFallback, candidate: flakyJudge } = decisions((body) => {
    if ("suspicious" in body.questions) return decisionAnswer(0.2);
    return new Response("upstream 500", { status: 500 });
  });
  const okAfterError = await reviewCommandMonitor(sampleInput(thread.id, {
    command: `python3 "${realProbe}"`,
    cwd: dir
  }), {
    agentStore: env.agentStore,
    models: () => ({ screen: [flakyJudge], secondLook: [] })
  });
  expect(okAfterError).toBeNull();
  expect(seenFallback).toHaveLength(2);
  expect(seenFallback[1]!.state).not.toContain("## Referenced script");

  // 3. When screen chain has only chat models (no decision model), script_select is skipped cleanly.
  const chatOnly = chat(['{"warn": false, "reason": ""}']);
  expect(await reviewCommandMonitor(sampleInput(thread.id, {
    command: `python3 "${realProbe}"`,
    cwd: dir
  }), {
    agentStore: env.agentStore,
    models: () => ({ screen: [chatOnly.candidate], secondLook: [] })
  })).toBeNull();
  expect(chatOnly.model.streamCalls).toHaveLength(1);

  // 4. When the decision model is paused in cooldown, optional script_select skips it instead of calling it.
  const pauses = new ModelPauses();
  const pausedDecisionRecorder = new AgentLlmCallRecorder({
    store: env.store,
    provider: "openai-compatible",
    providerId: "gw",
    model: "vendor/judge-1",
    baseURL: "https://gw.example/v1",
    apiMode: "decisions"
  });
  pauses.pause("gw/vendor/judge-1", { durationMs: 60_000, reason: "503 cooldown" });
  let pausedCalled = false;
  const pausedDecision: JudgementCandidate = {
    kind: "decision",
    baseURL: "https://gw.example/v1",
    apiKey: "sk-gw",
    model: "vendor/judge-1",
    recorder: pausedDecisionRecorder,
    fetch: async () => {
      pausedCalled = true;
      return decisionAnswer(0.1);
    }
  };
  const healthyChat = chat(['{"warn": false, "reason": ""}']);
  expect(await reviewCommandMonitor(sampleInput(thread.id, {
    command: `python3 "${realProbe}"`,
    cwd: dir
  }), {
    agentStore: env.agentStore,
    modelPauses: pauses,
    models: () => ({ screen: [pausedDecision, healthyChat.candidate], secondLook: [] })
  })).toBeNull();
  expect(pausedCalled).toBe(false);
  expect(healthyChat.model.streamCalls).toHaveLength(1);
});
