import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import type {
  AcpProviderConfig,
  ReasoningEffort
} from "../../../shared/settings.js";
import { errorText } from "../../../shared/error-text.js";
import { logError } from "../../platform/logger.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";
import {
  ACP_INIT_TIMEOUT_MS as INIT_TIMEOUT_MS,
  ACP_SESSION_OP_TIMEOUT_MS as SESSION_OP_TIMEOUT_MS,
  drainProcessStderr as drainStderr
} from "./acp-process-utils.js";
import type {
  AcpMcpServerSpec,
  SessionToolDefinition
} from "./mandate-mcp-server.js";
import {
  DROID_ISOLATION_ENV,
  DroidPolicyGateError,
  isDroidGateArmedForSession,
  neutralizeDroidPromptBlocks,
  prepareDroidSpawnArgs,
  readDroidSessionUsageSnapshot,
  resolveDroidSessionSettingsPath,
  waitForDroidUsageDelta,
  type DroidSessionTokenUsage
} from "./droid-gate.js";
import {
  DEFAULT_GROK_GATE_WAIT_MS,
  GROK_ISOLATION_ENV,
  GrokPolicyGateError,
  prepareGrokSpawnArgs,
  waitForGrokGateArmed
} from "./grok-gate.js";
import {
  CodexJsonRpcConnection,
  cancelCodexTurn,
  createCodexSession,
  effectiveCodexClientName,
  forkCodexSession,
  initializeCodexAppServer,
  needsCodexSessionResetForEffort,
  prepareCodexAppServerArgs,
  releaseCodexSession,
  resumeCodexSession,
  runCodexTurn,
  steerCodexTurn,
  wireCodexAppServerHandlers,
  type CodexAppServerRuntime,
  type CodexToolInvoker
} from "./codex-app-server.js";
import {
  AGY_ACP_ENV,
  acpChildProcessEnv,
  attachSystemPrompt,
  buildAcpStream,
  choosePermissionOutcome,
  ensureAgyStrictSettings,
  isMandateMcpPermissionRequest,
  matchModelOption,
  matchThoughtLevelOption,
  mergeConfigOptionsFromResponse,
  normalizeAcpError,
  parseSessionMeta,
  parsePromptContextTokens,
  parseUsageSummary,
  probeAcpProvider,
  resolveAgyMcpSchemaRoot,
  withTimeout,
  type AcpProbeResult,
  type AcpProcessSpawner,
  type AcpPromptResult,
  type AcpSessionConfigOption,
  type AcpSessionMeta,
  type AcpUsageSummary,
  type MandateMcpPermissionOptions
} from "./acp-protocol.js";

export {
  AGY_ACP_ENV,
  acpChildProcessEnv,
  choosePermissionOutcome,
  ensureAgyStrictSettings,
  isMandateMcpPermissionRequest,
  normalizeAcpError,
  probeAcpProvider,
  resolveAgyMcpSchemaRoot,
  type AcpProbeResult,
  type AcpProcessSpawner,
  type AcpPromptResult,
  type AcpSessionConfigOption,
  type AcpSessionMeta,
  type AcpUsageSummary,
  type MandateMcpPermissionOptions
};

export type AcpUpdateListener = (update: acp.SessionUpdate) => void;
export type AcpPermissionRejectionListener = (toolLabel: string) => void;

export interface ManagedAcpProcess {
  threadId: string;
  backendKey: string;
  config: AcpProviderConfig;
  proc: ChildProcess;
  connection?: acp.ClientConnection;
  codex?: CodexAppServerRuntime;
  initResult: acp.InitializeResponse;
  listeners: Map<string, Set<AcpUpdateListener>>;
  permissionRejectionListeners: Map<string, Set<AcpPermissionRejectionListener>>;
  sessionMetas: Map<string, AcpSessionMeta>;
  sessionCwds: Map<string, string>;
  availableCommandsBySession: Map<string, Set<string>>;
  droidUsageBaselines: Map<string, DroidSessionTokenUsage>;
  toolNamesById: Map<string, string>;
  stderrTail: string[];
  activeTurns: number;
  retireAfterTurn: boolean;
  idleEvictTimer: ReturnType<typeof setTimeout> | null;
  tempDir?: string;
  droidGateSentinelPath?: string;
  grokGateSentinelPath?: string;
  closed: boolean;
}

const MAX_TRACKED_TOOL_NAMES = 512;
export const DEFAULT_ACP_IDLE_EVICT_MS = 30 * 60_000;

/** Whether `managed` supports native session forking (`session/fork` on standard
 *  ACP backends advertising `sessionCapabilities.fork`, or `thread/fork` on
 *  Codex app-server). Grok is excluded because its private fork + `session/load`
 *  flow does not fire `SessionStart` hooks and pins the parent's temp plugin dir. */
export function supportsAcpForkSession(managed: Pick<ManagedAcpProcess, "codex" | "config" | "initResult">): boolean {
  if (managed.codex) return true;
  if (managed.config.preset === "grok") return false;
  const caps = managed.initResult.agentCapabilities as Record<string, unknown> | undefined;
  const sessionCaps = caps?.sessionCapabilities;
  if (!sessionCaps || typeof sessionCaps !== "object" || Array.isArray(sessionCaps)) {
    return false;
  }
  const forkCap = (sessionCaps as Record<string, unknown>).fork;
  return forkCap !== null && forkCap !== undefined && forkCap !== false;
}

/**
 * Manages per-thread ACP agent subprocesses with idle eviction.
 * Isolates each thread in its own subprocess so canceling or stalling one turn
 * never affects concurrent threads, and enforces strict permission gating so
 * only `mcp_mandate_*` tools are allowed.
 */
export class AcpClientManager {
  private processes = new Map<string, ManagedAcpProcess>();
  private starting = new Map<string, { backendKey: string; promise: Promise<ManagedAcpProcess> }>();
  private pendingProcesses = new Set<ManagedAcpProcess>();
  private threadGenerations = new Map<string, number>();
  private disposeGeneration = 0;
  private homeDir?: string;
  private idleEvictMs: number;
  private spawner?: AcpProcessSpawner;

  constructor(opts: { homeDir?: string; idleEvictMs?: number; spawner?: AcpProcessSpawner } = {}) {
    this.homeDir = opts.homeDir;
    this.idleEvictMs = opts.idleEvictMs ?? DEFAULT_ACP_IDLE_EVICT_MS;
    this.spawner = opts.spawner;
  }

  private threadGen(threadId: string): number {
    return this.threadGenerations.get(threadId) ?? 0;
  }

  private bumpThreadGen(threadId: string): number {
    const next = this.threadGen(threadId) + 1;
    this.threadGenerations.set(threadId, next);
    return next;
  }

  private clearIdleEvict(managed: ManagedAcpProcess): void {
    if (managed.idleEvictTimer !== null) {
      clearTimeout(managed.idleEvictTimer);
      managed.idleEvictTimer = null;
    }
  }

  private scheduleIdleEvict(managed: ManagedAcpProcess): void {
    this.clearIdleEvict(managed);
    if (this.idleEvictMs <= 0 || managed.closed || managed.activeTurns > 0) return;
    managed.idleEvictTimer = setTimeout(() => {
      managed.idleEvictTimer = null;
      if (!managed.closed && managed.activeTurns === 0) {
        this.terminateProcess(managed);
      }
    }, this.idleEvictMs);
    managed.idleEvictTimer.unref?.();
  }

  hasLiveProcess(threadId: string): boolean {
    const existing = this.processes.get(threadId);
    return Boolean(existing && !existing.closed);
  }

  beginTurn(managed: ManagedAcpProcess): void {
    this.clearIdleEvict(managed);
    managed.activeTurns++;
  }

  endTurn(managed: ManagedAcpProcess): void {
    managed.activeTurns = Math.max(0, managed.activeTurns - 1);
    if (managed.activeTurns > 0 || managed.closed) return;
    if (managed.retireAfterTurn) {
      this.terminateProcess(managed);
      return;
    }
    this.scheduleIdleEvict(managed);
  }

  async ensureProcess(
    threadId: string,
    backendKey: string,
    config: AcpProviderConfig,
    signal?: AbortSignal
  ): Promise<ManagedAcpProcess> {
    if (signal?.aborted) throw new WakeCanceledError();
    const existing = this.processes.get(threadId);
    if (existing && !existing.closed) {
      if (existing.backendKey === backendKey && !existing.retireAfterTurn) {
        this.clearIdleEvict(existing);
        return existing;
      }
      this.terminateProcess(existing);
    }

    let entry = this.starting.get(threadId);
    if (entry && entry.backendKey !== backendKey) {
      this.terminateThread(threadId);
      entry = undefined;
    }
    if (!entry) {
      const promise = this.spawnProcess(threadId, backendKey, config).finally(() => {
        if (this.starting.get(threadId)?.promise === promise) {
          this.starting.delete(threadId);
        }
      });
      entry = { backendKey, promise };
      this.starting.set(threadId, entry);
    }
    const managed = await withTimeout(entry.promise, INIT_TIMEOUT_MS, "ACP initialize", signal);
    this.clearIdleEvict(managed);
    return managed;
  }

  private async spawnProcess(
    threadId: string,
    backendKey: string,
    config: AcpProviderConfig
  ): Promise<ManagedAcpProcess> {
    if (!config.command.trim()) {
      throw new Error("ACP command is not configured");
    }
    const startGen = this.disposeGeneration;
    const startThreadGen = this.threadGen(threadId);
    ensureAgyStrictSettings(config, this.homeDir);

    if (config.preset === "codex") {
      return this.spawnCodexProcess(threadId, backendKey, config, startGen, startThreadGen);
    }

    let tempDir: string | undefined;
    let droidGateSentinelPath: string | undefined;
    let grokGateSentinelPath: string | undefined;
    let spawnArgs = config.args;
    let spawnEnv = acpChildProcessEnv(config.env, config.preset === "agy" ? AGY_ACP_ENV : undefined);
    if (config.preset === "droid") {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-droid-acp-"));
      try {
        const prepared = prepareDroidSpawnArgs(config.args, tempDir);
        spawnArgs = prepared.args;
        droidGateSentinelPath = prepared.sentinelPath;
        spawnEnv = { ...spawnEnv, ...DROID_ISOLATION_ENV };
      } catch (err) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw err;
      }
    } else if (config.preset === "grok") {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-grok-acp-"));
      try {
        const prepared = prepareGrokSpawnArgs(config.args, tempDir);
        spawnArgs = prepared.args;
        grokGateSentinelPath = prepared.sentinelPath;
        spawnEnv = { ...spawnEnv, ...GROK_ISOLATION_ENV };
      } catch (err) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw err;
      }
    }

    const stderrTail: string[] = [];
    const listeners = new Map<string, Set<AcpUpdateListener>>();
    const permissionRejectionListeners = new Map<string, Set<AcpPermissionRejectionListener>>();
    const sessionMetas = new Map<string, AcpSessionMeta>();
    const sessionCwds = new Map<string, string>();
    const availableCommandsBySession = new Map<string, Set<string>>();
    const droidUsageBaselines = new Map<string, DroidSessionTokenUsage>();
    const toolNamesById = new Map<string, string>();
    const spawnProc: AcpProcessSpawner = this.spawner ?? ((cmd, args, options) => spawn(cmd, args, options));
    let proc: ChildProcess;
    try {
      proc = spawnProc(config.command, spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: spawnEnv
      });
    } catch (err) {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
    proc.on("error", () => {});
    drainStderr(proc, stderrTail);

    const agyMcpSchemaRoot = resolveAgyMcpSchemaRoot(config, this.homeDir);
    const stream = buildAcpStream(proc);
    const connection = acp
      .client({ name: "mandate" })
      .onRequest(acp.methods.client.session.requestPermission, (ctx) => {
        const tcId = ctx.params.toolCall?.toolCallId;
        const knownName = tcId ? toolNamesById.get(`${ctx.params.sessionId}:${tcId}`) : undefined;
        const allow = isMandateMcpPermissionRequest(ctx.params, knownName, { agyMcpSchemaRoot });
        if (!allow) {
          const tc = ctx.params.toolCall as Record<string, unknown> | undefined;
          const label =
            (typeof tc?.name === "string" && tc.name.trim()) ||
            knownName?.trim() ||
            (typeof tc?.title === "string" && tc.title.trim()) ||
            "built-in tool";
          const set = permissionRejectionListeners.get(ctx.params.sessionId);
          if (set) {
            for (const fn of set) {
              try {
                fn(label);
              } catch (err) {
                logError("acp permission rejection listener failed", err);
              }
            }
          }
        }
        return choosePermissionOutcome(ctx.params, allow);
      })
      .onNotification(acp.methods.client.session.update, (ctx) => {
        const update = ctx.params.update as Record<string, unknown>;
        if (update.sessionUpdate === "config_option_update") {
          const tracked = sessionMetas.get(ctx.params.sessionId);
          if (tracked) {
            mergeConfigOptionsFromResponse(tracked, update);
          }
        }
        if (
          update.sessionUpdate === "available_commands_update" &&
          Array.isArray(update.availableCommands)
        ) {
          const names = new Set<string>();
          for (const entry of update.availableCommands) {
            if (
              entry &&
              typeof entry === "object" &&
              typeof (entry as Record<string, unknown>).name === "string"
            ) {
              const name = ((entry as Record<string, unknown>).name as string).trim().toLowerCase();
              if (name) names.add(name);
            }
          }
          availableCommandsBySession.set(ctx.params.sessionId, names);
        }
        if (
          (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          typeof update.toolCallId === "string" &&
          typeof update.name === "string" &&
          update.name.trim()
        ) {
          const key = `${ctx.params.sessionId}:${update.toolCallId}`;
          toolNamesById.set(key, update.name.trim());
          if (toolNamesById.size > MAX_TRACKED_TOOL_NAMES) {
            const oldest = toolNamesById.keys().next().value;
            if (oldest !== undefined) toolNamesById.delete(oldest);
          }
        }
        const set = listeners.get(ctx.params.sessionId);
        if (!set) return;
        for (const fn of set) {
          try {
            fn(ctx.params.update);
          } catch (err) {
            logError("acp session/update listener failed", err);
          }
        }
      })
      .connect(stream);

    const managed: ManagedAcpProcess = {
      threadId,
      backendKey,
      config,
      proc,
      connection,
      initResult: { protocolVersion: acp.PROTOCOL_VERSION },
      listeners,
      permissionRejectionListeners,
      sessionMetas,
      sessionCwds,
      availableCommandsBySession,
      droidUsageBaselines,
      toolNamesById,
      stderrTail,
      activeTurns: 0,
      retireAfterTurn: false,
      idleEvictTimer: null,
      ...(tempDir ? { tempDir } : {}),
      ...(droidGateSentinelPath ? { droidGateSentinelPath } : {}),
      ...(grokGateSentinelPath ? { grokGateSentinelPath } : {}),
      closed: false
    };

    const cleanupTempDir = () => {
      const dir = managed.tempDir;
      if (!dir) return;
      managed.tempDir = undefined;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    };

    const markClosed = () => {
      managed.closed = true;
      this.clearIdleEvict(managed);
      cleanupTempDir();
      this.pendingProcesses.delete(managed);
      if (this.processes.get(threadId) === managed) {
        this.processes.delete(threadId);
      }
    };
    this.pendingProcesses.add(managed);
    void connection.closed.then(markClosed, markClosed);
    proc.once("exit", markClosed);
    proc.once("error", markClosed);

    try {
      managed.initResult = await withTimeout(
        connection.agent.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {}
        }),
        INIT_TIMEOUT_MS,
        "ACP initialize"
      );
      this.pendingProcesses.delete(managed);
      if (this.disposeGeneration !== startGen || this.threadGen(threadId) !== startThreadGen) {
        this.terminateProcess(managed, { force: true });
        throw new Error("ACP client manager disposed during initialization");
      }
      const replaced = this.processes.get(threadId);
      if (replaced && replaced !== managed) {
        this.terminateProcess(replaced);
      }
      this.processes.set(threadId, managed);
      // Arm idle eviction immediately so an aborted caller before beginTurn cannot leak the subprocess.
      this.scheduleIdleEvict(managed);
      return managed;
    } catch (err) {
      this.pendingProcesses.delete(managed);
      markClosed();
      try {
        connection.close();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
      throw new Error(`ACP initialize failed: ${errorText(err)}${tail}`);
    }
  }

  private async spawnCodexProcess(
    threadId: string,
    backendKey: string,
    config: AcpProviderConfig,
    startGen: number,
    startThreadGen: number
  ): Promise<ManagedAcpProcess> {
    const spawnEnv = acpChildProcessEnv(config.env);
    const spawnArgs = prepareCodexAppServerArgs(config, "session", {
      env: spawnEnv,
      homeDir: this.homeDir
    });
    const stderrTail: string[] = [];
    const listeners = new Map<string, Set<AcpUpdateListener>>();
    const permissionRejectionListeners = new Map<string, Set<AcpPermissionRejectionListener>>();
    const sessionMetas = new Map<string, AcpSessionMeta>();
    const sessionCwds = new Map<string, string>();
    const availableCommandsBySession = new Map<string, Set<string>>();
    const droidUsageBaselines = new Map<string, DroidSessionTokenUsage>();
    const toolNamesById = new Map<string, string>();
    const spawnProc: AcpProcessSpawner = this.spawner ?? ((cmd, args, options) => spawn(cmd, args, options));
    const proc = spawnProc(config.command, spawnArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: spawnEnv
    });
    proc.on("error", () => {});
    drainStderr(proc, stderrTail);

    const rpc = new CodexJsonRpcConnection(proc, stderrTail);
    const codex: CodexAppServerRuntime = {
      rpc,
      sessions: new Map(),
      defaultEffortByModel: new Map(),
      loadedDefaultEffortsForProvider: new Set()
    };
    wireCodexAppServerHandlers(codex, listeners, permissionRejectionListeners);

    const managed: ManagedAcpProcess = {
      threadId,
      backendKey,
      config,
      proc,
      codex,
      initResult: {
        protocolVersion: acp.PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { fork: {} },
          promptCapabilities: { image: true }
        }
      } as acp.InitializeResponse,
      listeners,
      permissionRejectionListeners,
      sessionMetas,
      sessionCwds,
      availableCommandsBySession,
      droidUsageBaselines,
      toolNamesById,
      stderrTail,
      activeTurns: 0,
      retireAfterTurn: false,
      idleEvictTimer: null,
      closed: false
    };

    const markClosed = () => {
      managed.closed = true;
      this.clearIdleEvict(managed);
      this.pendingProcesses.delete(managed);
      if (this.processes.get(threadId) === managed) {
        this.processes.delete(threadId);
      }
    };
    this.pendingProcesses.add(managed);
    void rpc.closed.then(markClosed, markClosed);
    proc.once("exit", markClosed);
    proc.once("error", markClosed);

    try {
      await initializeCodexAppServer(rpc, INIT_TIMEOUT_MS, undefined, effectiveCodexClientName(config));
      this.pendingProcesses.delete(managed);
      if (this.disposeGeneration !== startGen || this.threadGen(threadId) !== startThreadGen) {
        this.terminateProcess(managed, { force: true });
        throw new Error("ACP client manager disposed during initialization");
      }
      const replaced = this.processes.get(threadId);
      if (replaced && replaced !== managed) {
        this.terminateProcess(replaced);
      }
      this.processes.set(threadId, managed);
      this.scheduleIdleEvict(managed);
      return managed;
    } catch (err) {
      this.pendingProcesses.delete(managed);
      markClosed();
      try {
        rpc.close();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      const tail = stderrTail.length > 0 ? ` (${stderrTail.slice(-3).join(" | ")})` : "";
      throw new Error(`Codex app-server initialize failed: ${errorText(err)}${tail}`);
    }
  }

  /** Whether `threadId`'s live ACP subprocess currently has an in-flight turn. */
  hasActiveTurn(threadId: string): boolean {
    const managed = this.processes.get(threadId);
    return Boolean(managed && !managed.closed && managed.activeTurns > 0);
  }

  subscribeSession(managed: ManagedAcpProcess, sessionId: string, listener: AcpUpdateListener): () => void {
    let set = managed.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      managed.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) managed.listeners.delete(sessionId);
    };
  }

  subscribePermissionRejection(
    managed: ManagedAcpProcess,
    sessionId: string,
    listener: AcpPermissionRejectionListener
  ): () => void {
    let set = managed.permissionRejectionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      managed.permissionRejectionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) managed.permissionRejectionListeners.delete(sessionId);
    };
  }

  private verifyDroidPolicyGateArmed(managed: ManagedAcpProcess, meta: AcpSessionMeta): void {
    if (managed.config.preset !== "droid") return;
    if (isDroidGateArmedForSession(managed.droidGateSentinelPath, meta.sessionId)) return;
    this.terminateProcess(managed, { force: true });
    throw new DroidPolicyGateError(
      "Refusing to start Factory Droid ACP session: Mandate's tool-policy hook did not run (hooks may be suppressed by Factory organization policy such as allowManagedHooksOnly or org hooksDisabled)."
    );
  }

  private async verifyGrokPolicyGateArmed(
    managed: ManagedAcpProcess,
    meta: AcpSessionMeta,
    signal?: AbortSignal
  ): Promise<void> {
    if (managed.config.preset !== "grok") return;
    if (
      await waitForGrokGateArmed(
        managed.grokGateSentinelPath,
        meta.sessionId,
        DEFAULT_GROK_GATE_WAIT_MS,
        signal
      )
    ) {
      return;
    }
    this.terminateProcess(managed, { force: true });
    throw new GrokPolicyGateError(
      "Refusing to start Grok CLI ACP session: Mandate's tool-policy hook did not run (hooks may be suppressed by Grok policy such as allow_managed_hooks_only)."
    );
  }

  private async enforceDroidNormalMode(
    managed: ManagedAcpProcess,
    meta: AcpSessionMeta,
    signal?: AbortSignal
  ): Promise<void> {
    if (managed.config.preset !== "droid" || !meta.sessionId || !managed.connection) return;
    const modeOpt = meta.configOptions.find(
      (o) => o.category === "mode" || o.id === "autonomy_level"
    );
    if (!modeOpt || modeOpt.currentValue === "normal") return;
    if (modeOpt.options?.length && !modeOpt.options.some((o) => o.value === "normal")) return;
    const res = await withTimeout(
      managed.connection.agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: meta.sessionId,
        configId: modeOpt.id,
        value: "normal"
      }),
      SESSION_OP_TIMEOUT_MS,
      "ACP session/set_config_option(autonomy_level)",
      signal
    );
    mergeConfigOptionsFromResponse(meta, res);
    const refreshed = meta.configOptions.find((o) => o.id === modeOpt.id);
    if (refreshed) refreshed.currentValue = "normal";
    else modeOpt.currentValue = "normal";
  }

  async createSession(
    managed: ManagedAcpProcess,
    input: {
      cwd: string;
      model?: string;
      mcpServers: AcpMcpServerSpec[];
      systemPromptAppend?: string;
      contextWindowTokens?: number;
      ephemeral?: boolean;
      dynamicTools?: SessionToolDefinition[];
      invokeTool?: CodexToolInvoker;
    },
    signal?: AbortSignal
  ): Promise<AcpSessionMeta> {
    if (managed.codex) {
      const session = await createCodexSession(
        managed.codex,
        managed.config,
        {
          cwd: input.cwd,
          model: input.model,
          systemPrompt: input.systemPromptAppend,
          ...(input.contextWindowTokens !== undefined
            ? { contextWindowTokens: input.contextWindowTokens }
            : {}),
          ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
          dynamicTools: input.dynamicTools,
          invokeTool: input.invokeTool
        },
        signal
      );
      const meta: AcpSessionMeta = {
        sessionId: session.threadId,
        configOptions: [],
        availableModelIds: [],
        currentModelId: session.desiredModel,
        systemPromptApplied: Boolean(input.systemPromptAppend)
      };
      managed.sessionMetas.set(meta.sessionId, meta);
      return meta;
    }
    const connection = managed.connection!;
    const params: Record<string, unknown> = {
      cwd: input.cwd,
      mcpServers: input.mcpServers
    };
    const systemPromptApplied = attachSystemPrompt(managed, params, input.systemPromptAppend, "new");
    const raw = (await withTimeout(
      connection.agent.request(
        acp.methods.agent.session.new,
        params as acp.NewSessionRequest
      ),
      SESSION_OP_TIMEOUT_MS,
      "ACP session/new",
      signal
    )) as unknown as Record<string, unknown>;
    const meta: AcpSessionMeta = { ...parseSessionMeta(raw), systemPromptApplied };
    this.verifyDroidPolicyGateArmed(managed, meta);
    await this.verifyGrokPolicyGateArmed(managed, meta, signal);
    await this.enforceDroidNormalMode(managed, meta, signal);
    if (meta.sessionId) {
      managed.sessionMetas.set(meta.sessionId, meta);
      managed.sessionCwds.set(meta.sessionId, input.cwd);
      this.seedDroidUsageBaseline(managed, meta.sessionId, input.cwd);
    }
    return meta;
  }

  async loadSession(
    managed: ManagedAcpProcess,
    input: {
      sessionId: string;
      cwd: string;
      model?: string;
      mcpServers: AcpMcpServerSpec[];
      systemPromptAppend?: string;
      defaultThoughtLevel?: string | null;
      contextWindowTokens?: number;
      dynamicTools?: SessionToolDefinition[];
      invokeTool?: CodexToolInvoker;
      previousModel?: string | null;
      previousThoughtLevel?: string | null;
    },
    signal?: AbortSignal
  ): Promise<AcpSessionMeta | null> {
    if (managed.codex) {
      try {
        const session = await resumeCodexSession(
          managed.codex,
          managed.config,
          {
            threadId: input.sessionId,
            cwd: input.cwd,
            model: input.model,
            systemPrompt: input.systemPromptAppend,
            ...(input.contextWindowTokens !== undefined
              ? { contextWindowTokens: input.contextWindowTokens }
              : {}),
            dynamicTools: input.dynamicTools,
            invokeTool: input.invokeTool,
            previousModel: input.previousModel,
            previousThoughtLevel: input.previousThoughtLevel
          },
          signal
        );
        const meta: AcpSessionMeta = {
          sessionId: session.threadId,
          configOptions: [],
          availableModelIds: [],
          currentModelId: session.desiredModel,
          systemPromptApplied: Boolean(input.systemPromptAppend)
        };
        managed.sessionMetas.set(meta.sessionId, meta);
        return meta;
      } catch (err) {
        if (err instanceof WakeCanceledError || signal?.aborted) {
          throw new WakeCanceledError();
        }
        return null;
      }
    }
    if (
      managed.config.preset === "grok" ||
      !managed.connection ||
      !managed.initResult.agentCapabilities?.loadSession
    ) {
      // Grok CLI pins a persisted session to its original --plugin-dir path,
      // which is cleaned up when a subprocess exits; reopen a fresh session
      // with Mandate transcript replay after idle eviction or restart instead.
      return null;
    }
    try {
      const params: Record<string, unknown> = {
        sessionId: input.sessionId,
        cwd: input.cwd,
        mcpServers: input.mcpServers
      };
      const systemPromptApplied = attachSystemPrompt(managed, params, input.systemPromptAppend, "load");
      const raw = (await withTimeout(
        managed.connection.agent.request(
          acp.methods.agent.session.load,
          params as acp.LoadSessionRequest
        ),
        SESSION_OP_TIMEOUT_MS,
        "ACP session/load",
        signal
      )) as unknown as Record<string, unknown>;
      const parsed = parseSessionMeta(raw ?? {}, input.sessionId);
      if (input.defaultThoughtLevel) {
        const thoughtOpt = parsed.configOptions.find(
          (o) => o.category === "thought_level" || o.id === "thought_level"
        );
        if (thoughtOpt) {
          thoughtOpt.defaultValue = input.defaultThoughtLevel;
        }
      }
      const meta: AcpSessionMeta = { ...parsed, systemPromptApplied };
      this.verifyDroidPolicyGateArmed(managed, meta);
      await this.enforceDroidNormalMode(managed, meta, signal);
      if (meta.sessionId) {
        managed.sessionMetas.set(meta.sessionId, meta);
        managed.sessionCwds.set(meta.sessionId, input.cwd);
        this.seedDroidUsageBaseline(managed, meta.sessionId, input.cwd);
      }
      return meta;
    } catch (err) {
      if (err instanceof WakeCanceledError || signal?.aborted) {
        throw new WakeCanceledError();
      }
      if (err instanceof DroidPolicyGateError) {
        throw err;
      }
      return null;
    }
  }

  /** Forks an existing persisted session (`session/fork` on standard ACP
   *  backends advertising `sessionCapabilities.fork`, or `thread/fork` on
   *  Codex app-server) into a brand-new independent session ID bound to the
   *  caller's MCP / dynamic-tool dispatcher. Returns `null` on unsupported
   *  backends or recoverable RPC failures so callers can fall back to replay. */
  async forkSession(
    managed: ManagedAcpProcess,
    input: {
      sourceSessionId: string;
      cwd: string;
      model?: string;
      mcpServers: AcpMcpServerSpec[];
      systemPromptAppend?: string;
      defaultThoughtLevel?: string | null;
      contextWindowTokens?: number;
      ephemeral?: boolean;
      dynamicTools?: SessionToolDefinition[];
      invokeTool?: CodexToolInvoker;
      previousModel?: string | null;
      previousThoughtLevel?: string | null;
    },
    signal?: AbortSignal
  ): Promise<AcpSessionMeta | null> {
    if (!supportsAcpForkSession(managed)) {
      return null;
    }
    if (managed.codex) {
      try {
        const session = await forkCodexSession(
          managed.codex,
          managed.config,
          {
            sourceThreadId: input.sourceSessionId,
            cwd: input.cwd,
            model: input.model,
            systemPrompt: input.systemPromptAppend,
            ...(input.contextWindowTokens !== undefined
              ? { contextWindowTokens: input.contextWindowTokens }
              : {}),
            ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
            dynamicTools: input.dynamicTools,
            invokeTool: input.invokeTool,
            previousModel: input.previousModel,
            previousThoughtLevel: input.previousThoughtLevel
          },
          signal
        );
        const meta: AcpSessionMeta = {
          sessionId: session.threadId,
          configOptions: [],
          availableModelIds: [],
          currentModelId: session.desiredModel,
          systemPromptApplied: Boolean(input.systemPromptAppend)
        };
        managed.sessionMetas.set(meta.sessionId, meta);
        return meta;
      } catch (err) {
        if (err instanceof WakeCanceledError || signal?.aborted) {
          throw new WakeCanceledError();
        }
        return null;
      }
    }
    if (!managed.connection) {
      return null;
    }
    try {
      const params: Record<string, unknown> = {
        sessionId: input.sourceSessionId,
        cwd: input.cwd,
        mcpServers: input.mcpServers
      };
      const systemPromptApplied = attachSystemPrompt(managed, params, input.systemPromptAppend, "load");
      const raw = (await withTimeout(
        managed.connection.agent.request("session/fork" as never, params as never),
        SESSION_OP_TIMEOUT_MS,
        "ACP session/fork",
        signal
      )) as unknown as Record<string, unknown>;
      const parsed = parseSessionMeta(raw ?? {});
      // Never accept an empty id or the parent's own sessionId as a fork result.
      if (!parsed.sessionId || parsed.sessionId === input.sourceSessionId) {
        return null;
      }
      if (input.defaultThoughtLevel) {
        const thoughtOpt = parsed.configOptions.find(
          (o) => o.category === "thought_level" || o.id === "thought_level"
        );
        if (thoughtOpt) {
          thoughtOpt.defaultValue = input.defaultThoughtLevel;
        }
      }
      const meta: AcpSessionMeta = { ...parsed, systemPromptApplied };
      this.verifyDroidPolicyGateArmed(managed, meta);
      await this.enforceDroidNormalMode(managed, meta, signal);
      managed.sessionMetas.set(meta.sessionId, meta);
      managed.sessionCwds.set(meta.sessionId, input.cwd);
      this.seedDroidUsageBaseline(managed, meta.sessionId, input.cwd);
      return meta;
    } catch (err) {
      if (err instanceof WakeCanceledError || signal?.aborted) {
        throw new WakeCanceledError();
      }
      if (err instanceof DroidPolicyGateError) {
        throw err;
      }
      return null;
    }
  }

  async needsSessionResetForModelOrEffort(
    managed: ManagedAcpProcess,
    sessionId: string,
    modelId: string,
    effort: ReasoningEffort,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!managed.codex) return false;
    return needsCodexSessionResetForEffort(managed.codex, sessionId, modelId, effort, signal);
  }

  releaseSession(managed: ManagedAcpProcess, sessionId: string): void {
    managed.sessionMetas.delete(sessionId);
    managed.sessionCwds.delete(sessionId);
    managed.availableCommandsBySession.delete(sessionId);
    managed.droidUsageBaselines.delete(sessionId);
    if (managed.codex) {
      releaseCodexSession(managed.codex, sessionId, !managed.closed);
      return;
    }
    const supportsClose = Boolean(
      managed.initResult.agentCapabilities?.sessionCapabilities?.close
    );
    if (!managed.closed && supportsClose && managed.connection && sessionId) {
      void managed.connection.agent
        .request(acp.methods.agent.session.close, { sessionId })
        .catch(() => {
          // Best-effort cleanup on a live ACP connection.
        });
    }
  }

  private droidSettingsPathForSession(
    managed: ManagedAcpProcess,
    sessionId: string,
    cwdOverride?: string
  ): string | null {
    if (managed.config.preset !== "droid") return null;
    const cwd = cwdOverride ?? managed.sessionCwds.get(sessionId);
    if (!cwd) return null;
    return resolveDroidSessionSettingsPath({
      cwd,
      sessionId,
      env: { ...process.env, ...managed.config.env },
      homeDir: this.homeDir
    });
  }

  private seedDroidUsageBaseline(
    managed: ManagedAcpProcess,
    sessionId: string,
    cwd: string
  ): void {
    const settingsPath = this.droidSettingsPathForSession(managed, sessionId, cwd);
    if (!settingsPath) return;
    const snapshot = readDroidSessionUsageSnapshot(settingsPath);
    if (snapshot) {
      managed.droidUsageBaselines.set(sessionId, snapshot.tokenUsage);
    }
  }

  async applyModelAndEffort(
    managed: ManagedAcpProcess,
    meta: AcpSessionMeta,
    modelId: string,
    effort: ReasoningEffort,
    signal?: AbortSignal,
    serviceTier?: string
  ): Promise<{ modelId: string; thoughtLevel: string | null }> {
    if (managed.codex) {
      const session = managed.codex.sessions.get(meta.sessionId);
      if (!session) {
        throw new Error(`Unknown Codex app-server session: ${meta.sessionId}`);
      }
      session.desiredModel = modelId;
      session.desiredEffort = effort;
      session.desiredServiceTier = serviceTier ?? "";
      meta.currentModelId = modelId;
      return {
        modelId,
        thoughtLevel: effort !== "provider-default" ? effort : null
      };
    }
    const connection = managed.connection!;
    let appliedModel = modelId;
    let appliedThought: string | null = null;

    const modelOpt = meta.configOptions.find((o) => o.category === "model" || o.id === "model");
    if (modelOpt) {
      const matched = matchModelOption(modelOpt, modelId);
      if (!matched) {
        throw new Error(`ACP model "${modelId}" is not available on this session`);
      }
      if (matched !== modelOpt.currentValue) {
        const res = await withTimeout(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: meta.sessionId,
            configId: modelOpt.id,
            value: matched
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_config_option(model)",
          signal
        );
        mergeConfigOptionsFromResponse(meta, res, { resetThoughtDefault: true });
        const refreshedModelOpt = meta.configOptions.find((o) => o.id === modelOpt.id);
        if (refreshedModelOpt) refreshedModelOpt.currentValue = matched;
        else modelOpt.currentValue = matched;
      }
      appliedModel = matched;
    } else if (meta.availableModelIds.length > 0 && modelId !== meta.currentModelId) {
      // Unstable session/set_model fallback for agents without configOptions.
      try {
        await withTimeout(
          connection.agent.request("session/set_model", {
            sessionId: meta.sessionId,
            modelId
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_model",
          signal
        );
        meta.currentModelId = modelId;
        appliedModel = modelId;
      } catch (err) {
        if (err instanceof WakeCanceledError || signal?.aborted) {
          throw new WakeCanceledError();
        }
        throw new Error(`ACP agent failed to select model "${modelId}": ${errorText(err)}`);
      }
    }

    const thoughtOpt = meta.configOptions.find(
      (o) => o.category === "thought_level" || o.id === "thought_level"
    );
    if (thoughtOpt && effort !== "provider-default") {
      const mapped = matchThoughtLevelOption(thoughtOpt, effort);
      if (mapped && mapped !== thoughtOpt.currentValue) {
        await withTimeout(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: meta.sessionId,
            configId: thoughtOpt.id,
            value: mapped
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_config_option(thought_level)",
          signal
        );
        thoughtOpt.currentValue = mapped;
      }
      appliedThought = mapped ?? thoughtOpt.currentValue ?? null;
    } else if (thoughtOpt) {
      if (thoughtOpt.defaultValue && thoughtOpt.currentValue !== thoughtOpt.defaultValue) {
        await withTimeout(
          connection.agent.request(acp.methods.agent.session.setConfigOption, {
            sessionId: meta.sessionId,
            configId: thoughtOpt.id,
            value: thoughtOpt.defaultValue
          }),
          SESSION_OP_TIMEOUT_MS,
          "ACP session/set_config_option(thought_level)",
          signal
        );
        thoughtOpt.currentValue = thoughtOpt.defaultValue;
      }
      appliedThought = thoughtOpt.currentValue ?? null;
    }

    return { modelId: appliedModel, thoughtLevel: appliedThought };
  }

  canSteer(managed: ManagedAcpProcess): boolean {
    return Boolean(managed.codex);
  }

  async steer(
    managed: ManagedAcpProcess,
    sessionId: string,
    blocks: readonly acp.ContentBlock[],
    opts?: { onAccepted?: () => void }
  ): Promise<{ steered: boolean; turnId?: string; indeterminate?: boolean }> {
    if (!managed.codex) {
      return { steered: false };
    }
    return steerCodexTurn(managed.codex, sessionId, blocks, opts);
  }

  async prompt(
    managed: ManagedAcpProcess,
    sessionId: string,
    blocks: acp.ContentBlock[],
    opts?: { onTurnReady?: () => void }
  ): Promise<AcpPromptResult> {
    if (managed.codex) {
      return runCodexTurn(managed.codex, sessionId, blocks, opts);
    }
    const promptBlocks =
      managed.config.preset === "droid"
        ? neutralizeDroidPromptBlocks(blocks, managed.availableCommandsBySession.get(sessionId))
        : blocks;
    const droidSettingsPath = this.droidSettingsPathForSession(managed, sessionId);
    const beforeDroidUsage = droidSettingsPath
      ? (managed.droidUsageBaselines.get(sessionId) ??
        readDroidSessionUsageSnapshot(droidSettingsPath)?.tokenUsage ??
        null)
      : null;
    let raw: Record<string, unknown>;
    try {
      raw = (await managed.connection!.agent.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: promptBlocks
      })) as unknown as Record<string, unknown>;
    } catch (err) {
      throw normalizeAcpError(err);
    }
    const metaUsage =
      raw._meta && typeof raw._meta === "object"
        ? (raw._meta as Record<string, unknown>).usage
        : undefined;
    let usage = parseUsageSummary(raw.usage) ?? parseUsageSummary(metaUsage);
    let contextTokens = parsePromptContextTokens(raw, usage);
    if (droidSettingsPath) {
      if (!usage) {
        const resolved = await waitForDroidUsageDelta(droidSettingsPath, beforeDroidUsage);
        if (resolved) {
          usage = resolved.usage;
          managed.droidUsageBaselines.set(sessionId, resolved.snapshot.tokenUsage);
          if (contextTokens === undefined && resolved.snapshot.lastCallContextTokens !== undefined) {
            contextTokens = resolved.snapshot.lastCallContextTokens;
          }
        } else {
          const latest = readDroidSessionUsageSnapshot(droidSettingsPath);
          if (latest) {
            managed.droidUsageBaselines.set(sessionId, latest.tokenUsage);
          }
        }
      } else {
        const latest = readDroidSessionUsageSnapshot(droidSettingsPath);
        if (latest) {
          managed.droidUsageBaselines.set(sessionId, latest.tokenUsage);
        }
      }
    }
    let promptError: AcpPromptResult["error"];
    if (typeof raw.error === "string" && raw.error.trim()) {
      promptError = { message: raw.error.trim() };
    } else if (raw.error && typeof raw.error === "object" && !Array.isArray(raw.error)) {
      const rec = raw.error as Record<string, unknown>;
      const message = typeof rec.message === "string" && rec.message.trim() ? rec.message.trim() : undefined;
      const code =
        typeof rec.code === "number" || (typeof rec.code === "string" && rec.code.trim())
          ? rec.code
          : undefined;
      const status =
        typeof rec.status === "number" && Number.isInteger(rec.status) ? rec.status : undefined;
      const hasData = rec.data !== undefined;
      if (message !== undefined || code !== undefined || status !== undefined || hasData) {
        promptError = {
          ...(message !== undefined ? { message } : {}),
          ...(code !== undefined ? { code } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(hasData ? { data: rec.data } : {})
        };
      }
    }
    return {
      stopReason: (typeof raw.stopReason === "string" ? raw.stopReason : "end_turn") as AcpPromptResult["stopReason"],
      usage,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(promptError !== undefined ? { error: promptError } : {})
    };
  }

  async cancel(managed: ManagedAcpProcess, sessionId: string): Promise<void> {
    if (managed.codex) {
      await cancelCodexTurn(managed.codex, sessionId);
      return;
    }
    try {
      await managed.connection!.agent.notify(acp.methods.agent.session.cancel, { sessionId });
    } catch {
      // Ignore cancel notification errors on closing connections.
    }
  }

  /** Terminates any live or initializing ACP subprocess owned by `threadId`. */
  terminateThread(threadId: string, opts: { force?: boolean } = {}): void {
    this.bumpThreadGen(threadId);
    this.starting.delete(threadId);
    const live = this.processes.get(threadId);
    if (live) {
      this.terminateProcess(live, opts);
    }
    for (const pending of [...this.pendingProcesses]) {
      if (pending.threadId === threadId) {
        this.pendingProcesses.delete(pending);
        this.terminateProcess(pending, opts);
      }
    }
  }

  /** Retires subprocesses whose backend configuration no longer matches any
   *  current ACP provider: idle processes terminate immediately; active ones
   *  terminate as soon as their current turn finishes. */
  evictStaleBackends(validBackendKeys: ReadonlySet<string>): void {
    for (const managed of [...this.processes.values()]) {
      if (validBackendKeys.has(managed.backendKey)) continue;
      managed.retireAfterTurn = true;
      if (managed.activeTurns === 0) {
        this.terminateProcess(managed);
      }
    }
    for (const pending of [...this.pendingProcesses]) {
      if (!validBackendKeys.has(pending.backendKey)) {
        pending.retireAfterTurn = true;
      }
    }
  }

  /** Closes and kills an ACP subprocess. With `force: true` (after a cancel or
   *  idle timeout), sends SIGKILL immediately so processes ignoring SIGTERM
   *  cannot survive as orphans; otherwise sends SIGTERM with SIGKILL escalation. */
  terminateProcess(managed: ManagedAcpProcess, opts: { force?: boolean } = {}): void {
    managed.closed = true;
    this.clearIdleEvict(managed);
    managed.sessionMetas.clear();
    managed.sessionCwds.clear();
    managed.availableCommandsBySession.clear();
    managed.droidUsageBaselines.clear();
    if (this.processes.get(managed.threadId) === managed) {
      this.processes.delete(managed.threadId);
    }
    const dir = managed.tempDir;
    if (dir) {
      managed.tempDir = undefined;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
    try {
      managed.connection?.close();
    } catch {
      // ignore
    }
    try {
      managed.codex?.rpc.close();
    } catch {
      // ignore
    }
    if (managed.proc.exitCode !== null || managed.proc.signalCode !== null) return;
    if (opts.force) {
      try {
        managed.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      return;
    }
    try {
      managed.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
    const escalate = setTimeout(() => {
      if (managed.proc.exitCode === null && managed.proc.signalCode === null) {
        try {
          managed.proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }, 1000);
    escalate.unref?.();
    managed.proc.once("exit", () => clearTimeout(escalate));
  }

  async dispose(): Promise<void> {
    this.disposeGeneration++;
    const list = new Set<ManagedAcpProcess>([
      ...this.processes.values(),
      ...this.pendingProcesses.values()
    ]);
    this.processes.clear();
    this.pendingProcesses.clear();
    this.starting.clear();
    this.threadGenerations.clear();
    for (const managed of list) {
      this.terminateProcess(managed);
    }
  }
}
