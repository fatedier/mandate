import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { z } from "zod";
import { MandateStore } from "../src/server/app/store.js";
import { AgentStore } from "../src/server/modules/agent/agent-store.js";
import { AcpSessionStore } from "../src/server/modules/acp/acp-session-store.js";
import {
  AcpClientManager, type AcpProcessSpawner
} from "../src/server/modules/acp/acp-client-manager.js";
import { AcpTurnRunner } from "../src/server/modules/acp/acp-turn-runner.js";
import { MandateMcpServer } from "../src/server/modules/acp/mandate-mcp-server.js";
import { SideChatService } from "../src/server/modules/side-chat/side-chat-service.js";
import { SIDE_CHAT_BOUNDARY } from "../src/server/modules/side-chat/side-chat-texts.js";
import type { ResolvedProviderConfig } from "../src/server/config/types.js";
import type { AgentLlmCallRecorder } from "../src/server/modules/activity/llm-call-recorder.js";
const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-acp-fork-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

interface RecordedRpcEvent {
  procId: number;
  method: string;
  params: Record<string, unknown>;
}

function createFakeAcpForkSpawner(opts: {
  preset: "agy" | "droid" | "grok";
  advertiseFork?: boolean;
  failFork?: boolean;
  armDroidSentinelOnFork?: boolean;
  onFork?: () => Promise<void> | void;
  usageUsedTokens?: number;
}): {
  spawner: AcpProcessSpawner;
  events: RecordedRpcEvent[];
  prompts: Array<{ sessionId: string; text: string }>;
} {
  let procSeq = 0;
  let sessionSeq = 0;
  const knownSessions = new Set<string>();
  const events: RecordedRpcEvent[] = [];
  const prompts: Array<{ sessionId: string; text: string }> = [];

  const spawner: AcpProcessSpawner = (_cmd, args) => {
    const procId = ++procSeq;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter() as unknown as ChildProcess & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      killed: boolean;
      kill: (sig?: NodeJS.Signals | number) => boolean;
    };
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        child.exitCode = 0;
        stdout.end();
        stderr.end();
        child.emit("exit", 0, null);
      }
      return true;
    };

    // Extract Droid settings sentinel path if present (--settings <path>).
    let droidSentinelPath: string | null = null;
    if (opts.preset === "droid") {
      const settingsIdx = args.indexOf("--settings");
      if (settingsIdx >= 0 && args[settingsIdx + 1]) {
        try {
          const settings = JSON.parse(fs.readFileSync(args[settingsIdx + 1]!, "utf8")) as {
            hooks?: { SessionStart?: Array<{ hooks?: Array<{ command?: string }> }> };
          };
          const cmd = settings.hooks?.SessionStart?.[0]?.hooks?.[0]?.command ?? "";
          const match = /--session-start-sentinel['"]?\s+(?:'([^']+)'|"([^"]+)"|(\S+))/.exec(cmd);
          droidSentinelPath = match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
        } catch {
          // ignore
        }
      }
    }

    const writeDroidSentinel = (sessionId: string) => {
      if (!droidSentinelPath) return;
      fs.appendFileSync(droidSentinelPath, `${sessionId}\n`, "utf8");
    };

    const send = (msg: Record<string, unknown>) => {
      if (!stdout.destroyed && !stdout.writableEnded) {
        stdout.write(`${JSON.stringify(msg)}\n`);
      }
    };

    let buf = "";
    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
          if (msg.method && msg.id !== undefined) {
            const params = msg.params ?? {};
            events.push({ procId, method: msg.method, params });
            if (msg.method === "initialize") {
              send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: {
                    loadSession: opts.preset !== "grok",
                    ...(opts.advertiseFork !== false
                      ? { sessionCapabilities: { fork: {} } }
                      : {}),
                    promptCapabilities: { image: true }
                  }
                }
              });
            } else if (msg.method === "session/new") {
              const sid = `${opts.preset}_sess_${++sessionSeq}`;
              knownSessions.add(sid);
              if (opts.preset === "droid") writeDroidSentinel(sid);
              send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  sessionId: sid,
                  configOptions: [
                    {
                      id: "model",
                      name: "Model",
                      category: "model",
                      type: "select",
                      currentValue: "gemini-alpha",
                      options: [
                        { value: "gemini-alpha", name: "Gemini Alpha" },
                        { value: "gemini-beta", name: "Gemini Beta" }
                      ]
                    }
                  ]
                }
              });
            } else if (msg.method === "session/fork") {
              const sourceId = String(params.sessionId ?? "");
              const finishFork = () => {
                if (opts.failFork || !knownSessions.has(sourceId)) {
                  send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    error: { code: -32602, message: "Unknown session identifier" }
                  });
                } else {
                  const newSid = `${opts.preset}_fork_${++sessionSeq}`;
                  knownSessions.add(newSid);
                  if (opts.preset === "droid" && opts.armDroidSentinelOnFork !== false) {
                    writeDroidSentinel(newSid);
                  }
                  send({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: {
                      sessionId: newSid,
                      configOptions: [
                        {
                          id: "model",
                          name: "Model",
                          category: "model",
                          type: "select",
                          currentValue: "gemini-alpha",
                          options: [
                            { value: "gemini-alpha", name: "Gemini Alpha" },
                            { value: "gemini-beta", name: "Gemini Beta" }
                          ]
                        }
                      ]
                    }
                  });
                }
              };
              if (opts.onFork) {
                void Promise.resolve(opts.onFork()).then(finishFork);
              } else {
                finishFork();
              }
            } else if (msg.method === "session/load") {
              const sid = String(params.sessionId ?? "");
              if (!knownSessions.has(sid)) {
                send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Not found" } });
              } else {
                if (opts.preset === "droid") writeDroidSentinel(sid);
                send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions: [] } });
              }
            } else if (msg.method === "session/set_config_option") {
              send({ jsonrpc: "2.0", id: msg.id, result: {} });
            } else if (msg.method === "session/prompt") {
              const sid = String(params.sessionId ?? "");
              const blocks = Array.isArray(params.prompt)
                ? (params.prompt as Array<{ type?: string; text?: string }>)
                : [];
              const text = blocks
                .filter((b) => b.type === "text" && typeof b.text === "string")
                .map((b) => b.text)
                .join("\n");
              prompts.push({ sessionId: sid, text });
              if (opts.usageUsedTokens && opts.usageUsedTokens > 0) {
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: sid,
                    update: {
                      sessionUpdate: "usage_update",
                      used: opts.usageUsedTokens,
                      size: 128000
                    }
                  }
                });
              }
              send({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: sid,
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `REPLY:${sid}` }
                  }
                }
              });
              send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
            }
          }
        }
        nl = buf.indexOf("\n");
      }
    });

    return child as unknown as ChildProcess;
  };

  return { spawner, events, prompts };
}

function makeTarget(preset: "agy" | "droid", model = "gemini-alpha"): ResolvedProviderConfig {
  return {
    providerName: preset,
    provider: "acp",
    providerType: "acp",
    model,
    modelRef: `${preset}/${model}`,
    apiKey: "",
    baseURL: "",
    organizationId: "",
    reasoningEffort: "provider-default",
    serviceTier: "",
    acp: {
      preset,
      command: preset,
      args: preset === "agy" ? ["acp", "--app-data-dir", "mandate-acp"] : ["exec", "--output-format", "acp"],
      ...(preset === "agy" ? { appDataDir: "mandate-acp" } : {})
    }
  };
}

describe("ACP idle eviction & Side chat native session/fork", () => {
  test.each(["agy", "droid"] as const)(
    "%s: SideChatService.open() triggers cross-process native session/fork with delta-only first turn",
    async (preset) => {
      const dir = makeTempDir();
      const store = new MandateStore(dir);
      const agentStore = new AgentStore(store.db);
      const sessionStore = new AcpSessionStore(store.db);
      const fake = createFakeAcpForkSpawner({ preset });
      const clientManager = new AcpClientManager({ homeDir: dir, spawner: fake.spawner });
      const mcpServer = new MandateMcpServer();
      const runner = new AcpTurnRunner({
        agentStore,
        sessionStore,
        clientManager,
        mcpServer,
        sse: { emit: () => {} },
        buildSystemPrompt: () => "Personal system prompt.",
        buildToolScope: () => ({ kind: "manager", managerDir: dir, projectWorkingDirs: [] }),
        toolDefinitionsForThread: () => [
          {
            name: "read_only_probe",
            description: "Probe",
            parameters: z.object({}),
            handler: async () => ({})
          }
        ],
        toolDispatcherForThread: () => ({
          registry: { tools: {} },
          dispatch: async () => ({ result: "ok" })
        }),
        createCallRecorder: () =>
          ({
            startCall: () => "call_fork",
            finishCall: () => {}
          }) as unknown as AgentLlmCallRecorder
      });

      const sideChats = new SideChatService({
        agentStore,
        backgroundTasks: { countRunning: () => 0 },
        queue: {
          flushQueuedIntoThread: () => [],
          submitThreadUserMessage: () => ({ accepted: true, messageId: "m", wakeId: null, queued: false }) as never
        },
        sends: { add: () => {}, remove: () => {}, list: () => [] },
        deletion: { deleteSideChat: () => ({ ok: true }) as never, sideChatStillWorking: () => false },
        sse: { emit: () => {} },
        turnRunning: () => false,
        stopWork: () => {},
        stepPrompt: async () => ({ system: "", messages: [], tools: {}, candidates: [] }) as never,
        callModel: async () => ({ text: "", cutOff: false }) as never,
        onSideChatOpened: (info) => runner.registerForkSeed(info),
        archiveDir: () => dir,
        timeZone: "UTC",
        now: () => new Date()
      });

      const target = makeTarget(preset);
      try {
        const personal = agentStore.getOrCreatePersonalThread();
        const pm1 = agentStore.appendMessage({
          threadId: personal.id,
          role: "user",
          source: "user",
          content: { type: "text", text: "PARENT_TURN_ONE_CONTEXT" }
        });
        const pw1 = agentStore.createWake({ threadId: personal.id, reason: "user", triggerMessageId: pm1.id });
        agentStore.finishWake(pw1.id, "finished");
        await runner.runTurn({ threadId: personal.id, wakeId: pw1.id, target, signal: new AbortController().signal });
        const parentSid = sessionStore.get(personal.id)?.acpSessionId;
        expect(parentSid).toBe(`${preset}_sess_1`);

        // Open a Side chat via SideChatService (registers fork seed automatically).
        const opened = sideChats.open();
        expect(runner.willReplayFullHistory(opened.id, target)).toBe(false);

        const sm1 = agentStore.appendMessage({
          threadId: opened.id,
          role: "user",
          source: "user",
          content: { type: "text", text: "SIDE_CHAT_FOLLOW_UP" }
        });
        const sw1 = agentStore.createWake({ threadId: opened.id, reason: "user", triggerMessageId: sm1.id });
        agentStore.finishWake(sw1.id, "finished");
        await runner.runTurn({ threadId: opened.id, wakeId: sw1.id, target, signal: new AbortController().signal });

        const sideSid = sessionStore.get(opened.id)?.acpSessionId;
        expect(sideSid).toBe(`${preset}_fork_2`);
        expect(sideSid).not.toBe(parentSid);
        expect(fake.events.some((e) => e.method === "session/fork" && e.params.sessionId === parentSid)).toBe(true);

        // First Side chat prompt sent ONLY the delta (boundary + new user prompt), NOT parent Turn 1 replay!
        const sidePrompt = fake.prompts.find((p) => p.sessionId === sideSid);
        expect(sidePrompt?.text).toContain(SIDE_CHAT_BOUNDARY);
        expect(sidePrompt?.text).toContain("SIDE_CHAT_FOLLOW_UP");
        expect(sidePrompt?.text).not.toContain("PARENT_TURN_ONE_CONTEXT");
      } finally {
        await runner.dispose();
        await clientManager.dispose();
        await mcpServer.dispose();
        store.db.close();
      }
    }
  );

});
