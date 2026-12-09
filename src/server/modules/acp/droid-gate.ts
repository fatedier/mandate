import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import {
  buildMandateCliCommandSpec,
  isGateArmedForSession,
  parseGateSentinelArg,
  readStreamUtf8,
  recordSessionStartSentinel,
  shellQuote
} from "./acp-gate-common.js";
import { MANDATE_MCP_SERVER_NAME } from "./mandate-mcp-server.js";

/** Tool name prefix used by Factory Droid for tools from Mandate's MCP server (`<server>___<tool>`). */
export const DROID_MCP_TOOL_PREFIX = `${MANDATE_MCP_SERVER_NAME}___`;

/**
 * Built-in Droid meta-tools required for deferred MCP tool discovery and
 * sandboxed Script invocation of `tools.mcp.mandate.*`. Every nested tool call
 * inside `Script` triggers its own `PreToolUse` check, so allowing `Script`
 * never exposes Droid's built-in filesystem, shell, or web tools.
 */
export const DROID_GATE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "ToolSearch",
  "Script",
  "WaitForScript"
]);

/** Thrown when Factory Droid starts a session without executing Mandate's policy hooks. */
export class DroidPolicyGateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DroidPolicyGateError";
  }
}

/** Whether a Droid `PreToolUse` `tool_name` is permitted under Mandate's ACP policy. */
export function isAllowedDroidHookToolName(toolName: unknown): boolean {
  if (typeof toolName !== "string") return false;
  const trimmed = toolName.trim();
  if (!trimmed) return false;
  if (DROID_GATE_ALLOWED_TOOLS.has(trimmed)) return true;
  return (
    trimmed.startsWith(DROID_MCP_TOOL_PREFIX) &&
    trimmed.length > DROID_MCP_TOOL_PREFIX.length
  );
}

/** Evaluates a raw JSON stdin payload from Droid's `PreToolUse` hook. */
export function evaluateDroidHookInput(rawStdin: string): {
  allow: boolean;
  toolName: string | null;
} {
  try {
    const parsed = JSON.parse(rawStdin) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { allow: false, toolName: null };
    }
    const rec = parsed as Record<string, unknown>;
    const toolName = typeof rec.tool_name === "string" ? rec.tool_name.trim() || null : null;
    return { allow: isAllowedDroidHookToolName(toolName), toolName };
  } catch {
    return { allow: false, toolName: null };
  }
}

/** Records a verified `SessionStart` hook invocation in `sentinelPath`. */
export function recordDroidSessionStartSentinel(rawStdin: string, sentinelPath: string): boolean {
  return recordSessionStartSentinel(rawStdin, sentinelPath, ["SessionStart"]);
}

/** Whether Droid's `SessionStart` hook actually executed for `sessionId`. */
export function isDroidGateArmedForSession(
  sentinelPath: string | undefined,
  sessionId: string
): boolean {
  return isGateArmedForSession(sentinelPath, sessionId);
}

/**
 * CLI entry point invoked by Factory Droid's hooks:
 *   mandate acp-droid-gate                             (PreToolUse policy check)
 *   mandate acp-droid-gate --session-start-sentinel P  (SessionStart liveness proof)
 *
 * Exits 0 for allowed Mandate MCP/discovery tools or valid SessionStart events;
 * exits 2 with a concise policy message on stderr for all blocked calls.
 */
export async function runDroidGateCli(argv: string[] = []): Promise<number> {
  const parsedArgs = parseGateSentinelArg(argv);
  if (!parsedArgs.ok) {
    process.stderr.write("Blocked by Mandate ACP policy: invalid gate arguments.\n");
    return 2;
  }

  const raw = await readStreamUtf8(process.stdin);

  if (parsedArgs.sentinelPath) {
    if (recordDroidSessionStartSentinel(raw, parsedArgs.sentinelPath)) return 0;
    process.stderr.write("Blocked by Mandate ACP policy: invalid SessionStart hook payload.\n");
    return 2;
  }

  const { allow, toolName } = evaluateDroidHookInput(raw);
  if (allow) return 0;
  process.stderr.write(
    `Blocked by Mandate ACP policy: built-in Droid tool "${toolName ?? "unknown"}" is disabled; use Mandate MCP tools instead.\n`
  );
  return 2;
}

/** Builds the shell command string that invokes `mandate acp-droid-gate` in compiled binaries and dev/test runs. */
export function buildDroidGateCommand(extraArgs: readonly string[] = []): string {
  const spec = buildMandateCliCommandSpec("acp-droid-gate", extraArgs);
  const subcommandIndex = spec.args.length - extraArgs.length - 1;
  const formattedArgs = spec.args.map((arg, index) => (index === subcommandIndex ? arg : shellQuote(arg)));
  return [shellQuote(spec.command), ...formattedArgs].join(" ");
}

/**
 * Writes an isolated runtime `settings.json` for Factory Droid inside `tempDir`
 * that enforces `autonomyMode: "normal"`, a fail-closed `PreToolUse` hook
 * blocking all built-in Droid tools outside Mandate's MCP server, and a
 * `SessionStart` sentinel hook so Mandate can verify hooks were not suppressed
 * by organization policy (`allowManagedHooksOnly` / org `hooksDisabled`).
 *
 * Never modifies `~/.factory/settings.json`. If `args` already specified a
 * `--settings` file, its JSON object is merged as a non-mutating base before
 * applying Mandate's policy overrides.
 */
export function prepareDroidSpawnArgs(
  args: readonly string[],
  tempDir: string,
  opts: { gateCommand?: string; sessionStartCommand?: string } = {}
): { args: string[]; sentinelPath: string } {
  const stripped: string[] = [];
  let userSettingsPath: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "--settings") {
      if (i + 1 < args.length) {
        userSettingsPath = args[++i]!;
      }
      continue;
    }
    if (token.startsWith("--settings=")) {
      userSettingsPath = token.slice("--settings=".length);
      continue;
    }
    stripped.push(token);
  }

  let base: Record<string, unknown> = {};
  if (userSettingsPath) {
    try {
      const raw = fs.readFileSync(userSettingsPath, "utf8");
      const errors: ParseError[] = [];
      const parsed = parseJsonc(raw, errors, { allowTrailingComma: true }) as unknown;
      if (errors.length === 0 && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        base = { ...(parsed as Record<string, unknown>) };
      }
    } catch {
      // Unreadable or non-JSONC user settings path: fall back to Mandate defaults.
    }
  }

  const existingHooks =
    base.hooks && typeof base.hooks === "object" && !Array.isArray(base.hooks)
      ? { ...(base.hooks as Record<string, unknown>) }
      : {};
  const existingPreToolUse = Array.isArray(existingHooks.PreToolUse)
    ? existingHooks.PreToolUse
    : [];
  const existingSessionStart = Array.isArray(existingHooks.SessionStart)
    ? existingHooks.SessionStart
    : [];

  const sentinelPath = path.join(tempDir, "droid-gate-armed.log");

  const gateHook = {
    matcher: "*",
    hooks: [
      {
        type: "command",
        command: opts.gateCommand ?? buildDroidGateCommand(),
        timeout: 5,
        onFailure: "block"
      }
    ]
  };

  const sessionStartHook = {
    matcher: "*",
    hooks: [
      {
        type: "command",
        command:
          opts.sessionStartCommand ??
          buildDroidGateCommand(["--session-start-sentinel", sentinelPath]),
        timeout: 5,
        onFailure: "block"
      }
    ]
  };

  const settings: Record<string, unknown> = {
    ...base,
    autonomyMode: "normal",
    hooks: {
      ...existingHooks,
      hooksDisabled: false,
      PreToolUse: [gateHook, ...existingPreToolUse],
      SessionStart: [sessionStartHook, ...existingSessionStart]
    }
  };

  const settingsPath = path.join(tempDir, "droid-acp-settings.json");
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  return { args: [...stripped, "--settings", settingsPath], sentinelPath };
}
