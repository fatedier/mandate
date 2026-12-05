import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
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
  try {
    const parsed = JSON.parse(rawStdin) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const rec = parsed as Record<string, unknown>;
    const eventName =
      typeof rec.hook_event_name === "string"
        ? rec.hook_event_name.trim()
        : typeof rec.hookEventName === "string"
          ? rec.hookEventName.trim()
          : "";
    if (eventName !== "SessionStart") return false;
    const sessionId =
      typeof rec.session_id === "string"
        ? rec.session_id.trim()
        : typeof rec.sessionId === "string"
          ? rec.sessionId.trim()
          : "";
    if (!sessionId) return false;
    fs.appendFileSync(sentinelPath, `${sessionId}\n`, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Whether Droid's `SessionStart` hook actually executed for `sessionId`. */
export function isDroidGateArmedForSession(
  sentinelPath: string | undefined,
  sessionId: string
): boolean {
  const target = sessionId.trim();
  if (!sentinelPath || !target) return false;
  try {
    const raw = fs.readFileSync(sentinelPath, "utf8");
    return raw
      .split(/\r?\n/)
      .some((line) => line.trim() === target);
  } catch {
    return false;
  }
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
  let sentinelPath = "";
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        "session-start-sentinel": { type: "string" }
      },
      strict: true,
      allowPositionals: false
    });
    sentinelPath = parsed.values["session-start-sentinel"]?.trim() ?? "";
  } catch {
    process.stderr.write("Blocked by Mandate ACP policy: invalid gate arguments.\n");
    return 2;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");

  if (sentinelPath) {
    if (recordDroidSessionStartSentinel(raw, sentinelPath)) return 0;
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

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Builds the shell command string that invokes `mandate acp-droid-gate` in compiled binaries and dev/test runs. */
export function buildDroidGateCommand(extraArgs: readonly string[] = []): string {
  const isCompiledBinary = Boolean(process.argv[1]?.startsWith("/$bunfs/"));
  const suffix = extraArgs.length > 0 ? ` ${extraArgs.map(shellQuote).join(" ")}` : "";
  if (isCompiledBinary) {
    return `${shellQuote(process.execPath)} acp-droid-gate${suffix}`;
  }
  const serverEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server.ts");
  return `${shellQuote(process.execPath)} ${shellQuote(serverEntry)} acp-droid-gate${suffix}`;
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
