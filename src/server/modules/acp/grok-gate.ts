import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildMandateCliCommandSpec,
  isGateArmedForSession,
  parseGateSentinelArg,
  readStreamUtf8,
  recordSessionStartSentinel,
  type MandateCliCommandSpec
} from "./acp-gate-common.js";
import { MANDATE_MCP_SERVER_NAME } from "./mandate-mcp-server.js";
import { WakeCanceledError } from "../agent/wake-canceled-error.js";

/** Tool name prefix used by Grok CLI for tools from Mandate's MCP server (`<server>__<tool>`). */
export const GROK_MCP_TOOL_PREFIX = `${MANDATE_MCP_SERVER_NAME}__`;

/** Claude-compat MCP tool prefix also accepted by Grok hook matchers (`mcp__<server>__<tool>`). */
export const GROK_CLAUDE_MCP_TOOL_PREFIX = `mcp__${MANDATE_MCP_SERVER_NAME}__`;

/**
 * Environment variables merged into `grok agent` subprocesses to disable
 * inherited Claude/Cursor/Codex compatibility layers (MCPs, hooks, rules,
 * skills, agents, sessions), built-in memory, subagents, managed MCPs /
 * gateway tools, workflows, backend search, feedback/recap/summary UI
 * helpers, background refresh loops, and auto-updates so every turn runs
 * cleanly through Mandate's own tools. Also raises Grok's local
 * auto-compaction threshold to 95% (above Mandate's 90% ACP compaction cap)
 * so Mandate compacts first while keeping a 5% mid-turn overflow buffer,
 * and raises `GROK_MAX_MCP_OUTPUT_BYTES` above Mandate's inline MCP cap so
 * Grok 2.0+ does not truncate MCP tool results at its 20 KB default into
 * CLI-local files unreadable under Mandate's fail-closed `PreToolUse` gate.
 */
export const GROK_ISOLATION_ENV: Readonly<Record<string, string>> = {
  GROK_CLAUDE_AGENTS_ENABLED: "0",
  GROK_CLAUDE_HOOKS_ENABLED: "0",
  GROK_CLAUDE_MCPS_ENABLED: "0",
  GROK_CLAUDE_RULES_ENABLED: "0",
  GROK_CLAUDE_SESSIONS_ENABLED: "0",
  GROK_CLAUDE_SKILLS_ENABLED: "0",
  GROK_CODEX_AGENTS_ENABLED: "0",
  GROK_CODEX_HOOKS_ENABLED: "0",
  GROK_CODEX_MCPS_ENABLED: "0",
  GROK_CODEX_RULES_ENABLED: "0",
  GROK_CODEX_SESSIONS_ENABLED: "0",
  GROK_CODEX_SKILLS_ENABLED: "0",
  GROK_CURSOR_AGENTS_ENABLED: "0",
  GROK_CURSOR_HOOKS_ENABLED: "0",
  GROK_CURSOR_MCPS_ENABLED: "0",
  GROK_CURSOR_PROJECT_POLICY: "0",
  GROK_CURSOR_RULES_ENABLED: "0",
  GROK_CURSOR_SESSIONS_ENABLED: "0",
  GROK_CURSOR_SKILLS_ENABLED: "0",
  GROK_MEMORY: "0",
  GROK_SUBAGENTS: "0",
  GROK_SUBAGENT_BUNDLE: "0",
  GROK_MANAGED_MCPS_ENABLED: "0",
  GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "0",
  GROK_WORKFLOWS: "0",
  GROK_BACKEND_SEARCH: "0",
  GROK_ASK_USER_QUESTION: "0",
  GROK_ASK_LOCAL_READS: "0",
  GROK_CLOUD_AGENTS: "0",
  GROK_SEND_FEEDBACK_TOOL: "0",
  GROK_PLUGIN_REFRESH_ON_OPEN: "0",
  GROK_MODEL_LIST_REFRESH: "0",
  GROK_SESSION_RECAP: "0",
  GROK_TURN_SUMMARY: "0",
  GROK_DISABLE_AUTOUPDATER: "1",
  GROK_AUTO_COMPACT_THRESHOLD_PERCENT: "95",
  GROK_MAX_MCP_OUTPUT_BYTES: "524288"
};

/** Thrown when Grok CLI starts an ACP session without executing Mandate's policy hooks. */
export class GrokPolicyGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GrokPolicyGateError";
  }
}

export function isMandateGrokMcpToolName(toolName: unknown): boolean {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  return (
    (trimmed.startsWith(GROK_MCP_TOOL_PREFIX) && trimmed.length > GROK_MCP_TOOL_PREFIX.length) ||
    (trimmed.startsWith(GROK_CLAUDE_MCP_TOOL_PREFIX) &&
      trimmed.length > GROK_CLAUDE_MCP_TOOL_PREFIX.length)
  );
}

/**
 * Evaluates a raw JSON stdin payload from Grok CLI's `PreToolUse` hook.
 *
 * Permits ONLY:
 * 1. Direct calls to Mandate's MCP tools (`mandate__*` / `mcp__mandate__*`),
 * 2. `GetDynamicTools` schema discovery strictly scoped to `namespace === "mandate"`,
 * 3. `GetMcpTools` schema discovery strictly scoped to `server === "mandate"`,
 * 4. `search_tool` read-only MCP schema discovery on Grok's native shell route
 *    (which returns metadata only; actual execution still passes through `PreToolUse`), and
 * 5. Inline `use_tool` invocations on Grok's native shell route strictly targeting
 *    Mandate's MCP tools (`mandate__*` / `mcp__mandate__*`), explicitly denying
 *    file-backed forms (`file`, `tool_input_file`) so local files cannot be read.
 *
 * Every built-in Grok tool (`Shell`, `Read`, `Write`, `Edit`, `Glob`, `Grep`,
 * `WebSearch`, `WebFetch`, `Task`, `Execute`, etc.) and every non-Mandate MCP
 * server is denied fail-closed.
 */
export function evaluateGrokHookInput(rawStdin: string): {
  allow: boolean;
  toolName: string | null;
} {
  try {
    const parsed = JSON.parse(rawStdin) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { allow: false, toolName: null };
    }
    const rec = parsed as Record<string, unknown>;
    const rawName =
      typeof rec.toolName === "string"
        ? rec.toolName
        : typeof rec.tool_name === "string"
          ? rec.tool_name
          : "";
    const toolName = rawName.trim() || null;
    if (!toolName) return { allow: false, toolName: null };

    if (isMandateGrokMcpToolName(toolName)) {
      return { allow: true, toolName };
    }

    if (toolName === "search_tool") {
      return { allow: true, toolName };
    }

    const input =
      rec.toolInput && typeof rec.toolInput === "object" && !Array.isArray(rec.toolInput)
        ? (rec.toolInput as Record<string, unknown>)
        : rec.tool_input && typeof rec.tool_input === "object" && !Array.isArray(rec.tool_input)
          ? (rec.tool_input as Record<string, unknown>)
          : null;

    if (toolName === "use_tool") {
      if (!input) return { allow: false, toolName };
      // Deny file-backed `use_tool` variants (`file`, `tool_input_file`, `toolInputFile`)
      // so the model cannot read arbitrary local files through the MCP wrapper.
      if ("file" in input || "tool_input_file" in input || "toolInputFile" in input) {
        return { allow: false, toolName };
      }
      const hasSnake = "tool_name" in input && input.tool_name !== undefined;
      const hasCamel = "toolName" in input && input.toolName !== undefined;
      if (hasSnake && typeof input.tool_name !== "string") return { allow: false, toolName };
      if (hasCamel && typeof input.toolName !== "string") return { allow: false, toolName };
      const snakeTarget = hasSnake ? (input.tool_name as string).trim() : "";
      const camelTarget = hasCamel ? (input.toolName as string).trim() : "";
      if (hasSnake && hasCamel && snakeTarget !== camelTarget) {
        return { allow: false, toolName };
      }
      const target = snakeTarget || camelTarget;
      return { allow: isMandateGrokMcpToolName(target), toolName };
    }

    if (toolName === "GetDynamicTools") {
      const namespace = typeof input?.namespace === "string" ? input.namespace.trim() : "";
      if (namespace === MANDATE_MCP_SERVER_NAME) {
        return { allow: true, toolName };
      }
      return { allow: false, toolName };
    }

    if (toolName === "GetMcpTools") {
      const server =
        typeof input?.server === "string"
          ? input.server.trim()
          : typeof input?.serverName === "string"
            ? input.serverName.trim()
            : typeof input?.server_name === "string"
              ? input.server_name.trim()
              : "";
      if (server === MANDATE_MCP_SERVER_NAME) {
        return { allow: true, toolName };
      }
      return { allow: false, toolName };
    }

    return { allow: false, toolName };
  } catch {
    return { allow: false, toolName: null };
  }
}

/** Records a verified `SessionStart` hook invocation in `sentinelPath`. */
export function recordGrokSessionStartSentinel(rawStdin: string, sentinelPath: string): boolean {
  return recordSessionStartSentinel(rawStdin, sentinelPath, ["SessionStart", "session_start"]);
}

/** Whether Grok's `SessionStart` hook actually executed for `sessionId`. */
export function isGrokGateArmedForSession(
  sentinelPath: string | undefined,
  sessionId: string
): boolean {
  return isGateArmedForSession(sentinelPath, sessionId);
}

/** Default wait budget for Grok's asynchronous `SessionStart` hook chain
 *  (which may run user hooks before Mandate's plugin hook after `session/new`). */
export const DEFAULT_GROK_GATE_WAIT_MS = 5_000;

/** Waits for Grok's asynchronous `SessionStart` hook chain to register `sessionId`. */
export async function waitForGrokGateArmed(
  sentinelPath: string | undefined,
  sessionId: string,
  timeoutMs = DEFAULT_GROK_GATE_WAIT_MS,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) throw new WakeCanceledError();
  if (isGrokGateArmedForSession(sentinelPath, sessionId)) return true;
  if (!sentinelPath || !sessionId.trim() || timeoutMs <= 0) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const step = Math.min(25, Math.max(1, deadline - Date.now()));
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, step);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    if (signal?.aborted) throw new WakeCanceledError();
    if (isGrokGateArmedForSession(sentinelPath, sessionId)) return true;
  }
  return false;
}

export interface GrokGateCliIo {
  stdin?: AsyncIterable<Buffer | string>;
  stdout?: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
}

/**
 * CLI entry point invoked by Grok CLI's `--plugin-dir` hooks:
 *   mandate acp-grok-gate                             (PreToolUse policy check)
 *   mandate acp-grok-gate --session-start-sentinel P  (SessionStart liveness proof)
 */
export async function runGrokGateCli(argv: string[] = [], io: GrokGateCliIo = {}): Promise<number> {
  const stdin = io.stdin ?? process.stdin;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;

  const parsedArgs = parseGateSentinelArg(argv);
  if (!parsedArgs.ok) {
    stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Blocked by Mandate ACP policy: invalid gate arguments."
        }
      })}\n`
    );
    return 0;
  }

  const raw = await readStreamUtf8(stdin);

  if (parsedArgs.sentinelPath) {
    if (recordGrokSessionStartSentinel(raw, parsedArgs.sentinelPath)) return 0;
    stderr.write("Blocked by Mandate ACP policy: invalid SessionStart hook payload.\n");
    return 2;
  }

  const { allow, toolName } = evaluateGrokHookInput(raw);
  if (allow) {
    stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow"
        }
      })}\n`
    );
    return 0;
  }

  stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Blocked by Mandate ACP policy: built-in Grok tool "${toolName ?? "unknown"}" is disabled; use Mandate MCP tools (${GROK_MCP_TOOL_PREFIX}*) instead.`
      }
    })}\n`
  );
  return 0;
}

export type GrokGateCommandSpec = MandateCliCommandSpec;

/** Builds the argv spec that invokes `mandate acp-grok-gate` in compiled binaries and dev/test runs. */
export function buildGrokGateCommandSpec(extraArgs: readonly string[] = []): GrokGateCommandSpec {
  return buildMandateCliCommandSpec("acp-grok-gate", extraArgs);
}

const GROK_AGENT_TRANSPORTS = new Set(["stdio", "serve", "headless", "leader"]);

/**
 * Writes a per-process Grok `--plugin-dir` inside `tempDir` containing a
 * fail-closed `PreToolUse` hook (blocking all built-in tools outside Mandate's
 * MCP server) and a `SessionStart` sentinel hook (verifying hooks ran and were
 * not suppressed by enterprise policy such as `allow_managed_hooks_only`).
 *
 * Also enforces `--no-leader` and `--always-approve` in the agent option slot
 * (after `agent` and before `stdio`) so Mandate MCP tools execute without
 * interactive prompts while each thread stays isolated in its own subprocess.
 */
export function prepareGrokSpawnArgs(
  args: readonly string[],
  tempDir: string,
  opts: {
    gateSpec?: GrokGateCommandSpec;
    sessionStartSpec?: GrokGateCommandSpec;
  } = {}
): { args: string[]; sentinelPath: string; pluginDir: string } {
  const baseArgs = args.length > 0 ? [...args] : ["agent", "--no-leader", "--always-approve", "stdio"];
  const sentinelPath = path.join(tempDir, "grok-gate-armed.log");
  const pluginDir = path.join(tempDir, "mandate-grok-gate");
  fs.mkdirSync(path.join(pluginDir, ".claude-plugin"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(pluginDir, "hooks"), { recursive: true, mode: 0o700 });

  fs.writeFileSync(
    path.join(pluginDir, ".claude-plugin", "plugin.json"),
    `${JSON.stringify(
      {
        name: "mandate-grok-gate",
        version: "1.0.0",
        description: "Mandate ACP fail-closed tool policy gate"
      },
      null,
      2
    )}\n`,
    { encoding: "utf8", mode: 0o600 }
  );

  const gateSpec = opts.gateSpec ?? buildGrokGateCommandSpec();
  const sessionStartSpec =
    opts.sessionStartSpec ?? buildGrokGateCommandSpec(["--session-start-sentinel", sentinelPath]);

  const hooksPayload = {
    hooks: {
      PreToolUse: [
        {
          hooks: [
            {
              type: "command",
              command: gateSpec.command,
              args: gateSpec.args,
              timeout: 5,
              failClosed: true
            }
          ]
        }
      ],
      SessionStart: [
        {
          hooks: [
            {
              type: "command",
              command: sessionStartSpec.command,
              args: sessionStartSpec.args,
              timeout: 5
            }
          ]
        }
      ]
    }
  };

  fs.writeFileSync(
    path.join(pluginDir, "hooks", "hooks.json"),
    `${JSON.stringify(hooksPayload, null, 2)}\n`,
    { encoding: "utf8", mode: 0o600 }
  );

  // Strip `--leader` so sessions stay isolated per Mandate thread, and preserve
  // any user flags while placing `--no-leader`, `--always-approve`, and
  // `--plugin-dir` before the transport subcommand (`stdio`).
  const cleaned: string[] = [];
  let hasNoLeader = false;
  let hasAlwaysApprove = false;
  for (let i = 0; i < baseArgs.length; i++) {
    const token = baseArgs[i]!;
    if (token === "--leader") continue;
    if (token === "--no-leader") {
      if (!hasNoLeader) {
        cleaned.push(token);
        hasNoLeader = true;
      }
      continue;
    }
    if (token === "--always-approve" || token === "--yolo") {
      if (!hasAlwaysApprove) {
        cleaned.push("--always-approve");
        hasAlwaysApprove = true;
      }
      continue;
    }
    cleaned.push(token);
  }

  const injected: string[] = [];
  if (!hasNoLeader) injected.push("--no-leader");
  if (!hasAlwaysApprove) injected.push("--always-approve");
  injected.push("--plugin-dir", pluginDir);

  const agentIdx = cleaned.indexOf("agent");
  const transportIdx =
    agentIdx >= 0
      ? cleaned.findIndex((tok, idx) => idx > agentIdx && GROK_AGENT_TRANSPORTS.has(tok))
      : cleaned.findIndex((tok) => GROK_AGENT_TRANSPORTS.has(tok));

  const finalArgs =
    transportIdx >= 0
      ? [...cleaned.slice(0, transportIdx), ...injected, ...cleaned.slice(transportIdx)]
      : [...cleaned, ...injected];

  return { args: finalArgs, sentinelPath, pluginDir };
}
