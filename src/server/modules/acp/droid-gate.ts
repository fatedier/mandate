import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { AcpUsageSummary } from "./acp-protocol.js";
import {
  buildMandateCliCommandSpec,
  isGateArmedForSession,
  parseGateSentinelArg,
  readStreamUtf8,
  recordSessionStartSentinel,
  shellQuote
} from "./acp-gate-common.js";
import { MANDATE_MCP_SERVER_NAME } from "./mandate-mcp-server.js";

/** Tool name prefix used by Factory Droid >= 1.32 for tools from Mandate's MCP server (`<server>__<tool>`). */
export const DROID_MCP_TOOL_PREFIX = `${MANDATE_MCP_SERVER_NAME}__`;
/** Legacy tool name prefix used by Factory Droid <= 1.31 (`<server>___<tool>`). */
export const DROID_LEGACY_MCP_TOOL_PREFIX = `${MANDATE_MCP_SERVER_NAME}___`;

const DROID_SAFE_TOOL_SUFFIX_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Whether `trimmed` is a Mandate MCP tool name in either Droid >= 1.32 (`mandate__<tool>`)
 *  or legacy Droid <= 1.31 (`mandate___<tool>`) format. */
export function isDroidMandateMcpToolName(trimmed: string): boolean {
  const suffix = trimmed.startsWith(DROID_LEGACY_MCP_TOOL_PREFIX)
    ? trimmed.slice(DROID_LEGACY_MCP_TOOL_PREFIX.length)
    : trimmed.startsWith(DROID_MCP_TOOL_PREFIX)
      ? trimmed.slice(DROID_MCP_TOOL_PREFIX.length)
      : "";
  return suffix.length > 0 && DROID_SAFE_TOOL_SUFFIX_RE.test(suffix);
}

/**
 * Built-in Factory Droid skills disabled in Mandate's runtime `--settings` overlay.
 *
 * Droid's `--disable-builtin-skills` CLI flag is unsupported in ACP mode, so
 * disabling these via `disabledSkills` removes Droid's `<system-reminder>Available skills`
 * catalog from session context and stops built-in slash skills (such as `/review`)
 * from hijacking prompts that mention them inside runtime context or messages.
 */
export const DROID_DISABLED_BUILTIN_SKILLS: readonly string[] = [
  "agent-browser",
  "automation-memory",
  "autoresearch",
  "browse-wiki",
  "build-ios-apps",
  "capture",
  "cve-remediation",
  "dataset-maintenance",
  "dataset-publish",
  "deep-security-review",
  "define-mission-skills",
  "deliver",
  "disk-cleanup",
  "eval-hillclimb",
  "eval-runs",
  "excel",
  "fault-line",
  "fix-pull-request",
  "incident",
  "init",
  "install-code-review",
  "install-dependencies",
  "install-qa",
  "install-triage",
  "install-wiki",
  "learn-review-guidelines",
  "ledger",
  "migrate",
  "mission-ledger",
  "mission-planning",
  "mission-worker-base",
  "pdf-document",
  "powerpoint",
  "pr-risk-assessment",
  "pull-request-layer-manifest",
  "qa",
  "refactoring-playbook",
  "review",
  "review-recall",
  "scrutiny-validator",
  "security-review",
  "session-navigation",
  "setup-environment",
  "shared-context",
  "simplify",
  "suggest-automations",
  "tui-application-playbook",
  "tuistory",
  "user-testing-validator",
  "visualize",
  "wiki",
  "wiki-video-gen",
  "word-document",
  "workstream-ledger",
  "workstream-promise"
];

/**
 * Built-in Droid slash commands that have deferred prompt resolvers or leading-slash
 * handlers outside the skill registry (not disabled by `disabledSkills`).
 */
const DROID_BUILTIN_SLASH_COMMANDS: readonly string[] = [
  "agent-effectiveness-report",
  "clear",
  "compact",
  "compress",
  "help",
  "loop",
  "model",
  "readiness-fix",
  "readiness-report",
  "setup-incident-response",
  "skills",
  "statusline"
];

const DROID_FALLBACK_SLASH_NAMES: ReadonlySet<string> = new Set([
  ...DROID_DISABLED_BUILTIN_SKILLS,
  ...DROID_BUILTIN_SLASH_COMMANDS
]);

const DROID_SLASH_TOKEN_RE = /(^|\s)\/([^\s/]+)(?=$|\s)/g;
const WORD_JOINER = "\u2060";

/**
 * Neutralizes standalone `/<command>` tokens that Factory Droid would otherwise
 * intercept as embedded slash skills or deferred slash commands during ACP
 * `session/prompt` (for example `/review` appearing inside `[runtime_context update]`).
 *
 * Inserts U+2060 Word Joiner immediately before `/` (matching Droid's own internal
 * prompt-escaping convention) ONLY for names active on the session (reported via
 * `available_commands_update`) or known built-in Droid skills/commands, so ordinary
 * filesystem paths such as `/tmp` or `/etc/hosts` are left untouched.
 */
export function neutralizeDroidSlashCommands(
  text: string,
  activeCommands?: ReadonlySet<string>
): string {
  if (!text || !text.includes("/")) return text;
  return text.replace(DROID_SLASH_TOKEN_RE, (match, prefix: string, name: string) => {
    const normalized = name.toLowerCase();
    if (DROID_FALLBACK_SLASH_NAMES.has(normalized) || activeCommands?.has(normalized)) {
      return `${prefix}${WORD_JOINER}/${name}`;
    }
    return match;
  });
}

/**
 * Returns a copy of `blocks` with Droid slash-command tokens neutralized in text
 * blocks (returning the original array when no block needs changes).
 */
export function neutralizeDroidPromptBlocks(
  blocks: acp.ContentBlock[],
  activeCommands?: ReadonlySet<string>
): acp.ContentBlock[] {
  let changed = false;
  const next = blocks.map((block) => {
    if (block.type !== "text") return block;
    const sanitized = neutralizeDroidSlashCommands(block.text, activeCommands);
    if (sanitized === block.text) return block;
    changed = true;
    return { ...block, text: sanitized };
  });
  return changed ? next : blocks;
}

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
  return isDroidMandateMcpToolName(trimmed);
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
 * Environment variables merged into Factory Droid ACP subprocesses so untrusted
 * workspaces cannot auto-load their own `.factory/hooks.json`, `.factory/mcp.json`,
 * skills, droids, `AGENTS.md`, or `REVIEW.md`. Using the environment variable
 * instead of `--require-folder-trust` keeps older Droid CLIs compatible while
 * still allowing explicit opt-out via `--trust-folder` in provider args.
 */
export const DROID_ISOLATION_ENV: Readonly<Record<string, string>> = {
  FACTORY_REQUIRE_FOLDER_TRUST: "1"
};

/**
 * Writes an isolated runtime `settings.json` for Factory Droid inside `tempDir`
 * that enforces `autonomyMode: "normal"` and `sessionDefaultSettings`
 * (`interactionMode: "auto"`, `autonomyLevel: "off"`), disables Droid's built-in
 * skills via `disabledSkills`, installs a fail-closed `PreToolUse` hook blocking
 * all built-in Droid tools outside Mandate's MCP server, and adds a `SessionStart`
 * sentinel hook so Mandate can verify hooks were not suppressed by organization
 * policy (`allowManagedHooksOnly` / org `hooksDisabled`).
 *
 * Never modifies `~/.factory/settings.json`. If `args` already specified a
 * `--settings` file, its JSON object is merged as a non-mutating base before
 * applying Mandate's policy overrides.
 */
/** Per-request HTTP/stream timeout (90s) written into Droid's runtime settings
 *  overlay so a single stalled upstream request fails before Mandate's outer
 *  2-minute ACP idle watchdog instead of waiting Droid's 10-minute default. */
export const DROID_LLM_REQUEST_TIMEOUT_MS = 90_000;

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

  const existingDisabledSkills = Array.isArray(base.disabledSkills)
    ? base.disabledSkills
        .filter((entry): entry is string => typeof entry === "string")
        .map((entry) => entry.trim())
        .filter(Boolean)
    : [];
  const disabledSkillsSeen = new Set<string>();
  const disabledSkills: string[] = [];
  for (const name of [...existingDisabledSkills, ...DROID_DISABLED_BUILTIN_SKILLS]) {
    const key = name.toLowerCase();
    if (disabledSkillsSeen.has(key)) continue;
    disabledSkillsSeen.add(key);
    disabledSkills.push(name);
  }

  const existingLlmTimeout =
    typeof base.llmRequestTimeout === "number" &&
    Number.isFinite(base.llmRequestTimeout) &&
    base.llmRequestTimeout >= 1_000
      ? Math.floor(base.llmRequestTimeout)
      : null;
  const llmRequestTimeout =
    existingLlmTimeout !== null
      ? Math.min(existingLlmTimeout, DROID_LLM_REQUEST_TIMEOUT_MS)
      : DROID_LLM_REQUEST_TIMEOUT_MS;

  const existingSessionDefaults =
    base.sessionDefaultSettings &&
    typeof base.sessionDefaultSettings === "object" &&
    !Array.isArray(base.sessionDefaultSettings)
      ? { ...(base.sessionDefaultSettings as Record<string, unknown>) }
      : {};

  const settings: Record<string, unknown> = {
    ...base,
    autonomyMode: "normal",
    sessionDefaultSettings: {
      ...existingSessionDefaults,
      interactionMode: "auto",
      autonomyLevel: "off"
    },
    // Ensure Droid >= 1.31 waits for Mandate's MCP server to connect before turn #1 in ACP mode.
    blockOnStartupLoad: true,
    llmRequestTimeout,
    disabledSkills,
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

/** Cumulative session token counters persisted by Factory Droid in `<sessionId>.settings.json`. */
export interface DroidSessionTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  /** Cumulative model call count summed across `byModel`, when present (Droid >= 1.38). */
  modelCalls?: number;
}

export interface DroidSessionUsageSnapshot {
  tokenUsage: DroidSessionTokenUsage;
  lastCallContextTokens?: number;
}

const ZERO_DROID_USAGE: DroidSessionTokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  thinkingTokens: 0
};

/** Computes Factory Droid's session directory slug (`projectKey`) for `cwd`. */
export function droidSessionProjectKey(cwd: string, homeDir?: string): string {
  const expanded =
    cwd === "~" || cwd.startsWith("~/")
      ? path.join(homeDir || os.homedir(), cwd.slice(1))
      : cwd;
  const resolved = path.resolve(expanded);
  let canonical = resolved;
  try {
    if (fs.existsSync(resolved)) {
      canonical = fs.realpathSync(resolved);
    }
  } catch {
    // Fall back to resolved path when realpath fails.
  }
  return `-${canonical.replace(/[\\/]+$/, "").replace(/^\/+/, "").replace(/[\\/]+/g, "-")}`;
}

/** Resolves Factory Droid's persisted `<sessionId>.settings.json` path for a session. */
export function resolveDroidSessionSettingsPath(opts: {
  cwd: string;
  sessionId: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}): string | null {
  const sessionId = opts.sessionId.trim();
  if (
    !sessionId ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId.includes("\0") ||
    sessionId.includes("..")
  ) {
    return null;
  }
  const env = opts.env;
  const baseHome =
    env?.FACTORY_HOME_OVERRIDE?.trim() ||
    opts.homeDir ||
    env?.HOME?.trim() ||
    os.homedir();
  const factoryDir = env?.FACTORY_ENV === "development" ? ".factory-dev" : ".factory";
  const sessionsDir = path.join(baseHome, factoryDir, "sessions");
  const projectKey = droidSessionProjectKey(opts.cwd, baseHome);
  return path.join(sessionsDir, projectKey, `${sessionId}.settings.json`);
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseDroidUsageRecord(raw: unknown): DroidSessionTokenUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const usageRec = raw as Record<string, unknown>;
  const inputTokens = nonNegativeFinite(usageRec.inputTokens);
  const outputTokens = nonNegativeFinite(usageRec.outputTokens);
  const cacheCreationTokens = nonNegativeFinite(usageRec.cacheCreationTokens);
  const cacheReadTokens = nonNegativeFinite(usageRec.cacheReadTokens);
  const thinkingTokens = nonNegativeFinite(usageRec.thinkingTokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheCreationTokens === undefined &&
    cacheReadTokens === undefined &&
    thinkingTokens === undefined
  ) {
    return null;
  }
  let modelCalls: number | undefined;
  if (usageRec.byModel && typeof usageRec.byModel === "object" && !Array.isArray(usageRec.byModel)) {
    let sum = 0;
    let sawCalls = false;
    for (const entry of Object.values(usageRec.byModel as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const calls = nonNegativeFinite((entry as Record<string, unknown>).modelCalls);
      if (calls !== undefined) {
        sum += Math.floor(calls);
        sawCalls = true;
      }
    }
    if (sawCalls) modelCalls = sum;
  }
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    cacheCreationTokens: cacheCreationTokens ?? 0,
    cacheReadTokens: cacheReadTokens ?? 0,
    thinkingTokens: thinkingTokens ?? 0,
    ...(modelCalls !== undefined ? { modelCalls } : {})
  };
}

/** Reads Droid's persisted cumulative `inclusiveTokenUsage` (falling back to
 *  `tokenUsage`) and optional `lastCallTokenUsage` from `<sessionId>.settings.json`,
 *  returning `null` if unavailable or malformed. */
export function readDroidSessionUsageSnapshot(settingsPath: string): DroidSessionUsageSnapshot | null {
  let raw: string;
  try {
    raw = fs.readFileSync(settingsPath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const tokenUsage = parseDroidUsageRecord(rec.inclusiveTokenUsage) ?? parseDroidUsageRecord(rec.tokenUsage);
    if (!tokenUsage) return null;

    let lastCallContextTokens: number | undefined;
    const lastCall =
      rec.lastCallTokenUsage &&
      typeof rec.lastCallTokenUsage === "object" &&
      !Array.isArray(rec.lastCallTokenUsage)
        ? (rec.lastCallTokenUsage as Record<string, unknown>)
        : null;
    if (lastCall) {
      const lastIn = nonNegativeFinite(lastCall.inputTokens) ?? 0;
      const lastCacheRead = nonNegativeFinite(lastCall.cacheReadTokens) ?? 0;
      const sum = Math.round(lastIn + lastCacheRead);
      if (sum > 0) lastCallContextTokens = sum;
    }

    return {
      tokenUsage,
      ...(lastCallContextTokens !== undefined ? { lastCallContextTokens } : {})
    };
  } catch {
    return null;
  }
}

/**
 * Converts a before/after pair of Droid cumulative `tokenUsage` snapshots into a
 * per-turn Mandate `AcpUsageSummary` (inclusive `inputTokens` and `outputTokens`).
 *
 * In Factory Droid's session settings, `inputTokens` holds uncached fresh input
 * (excluding `cacheCreationTokens` and `cacheReadTokens`), whereas `outputTokens`
 * is already inclusive of `thinkingTokens`.
 */
export function computeDroidUsageDelta(
  before: DroidSessionTokenUsage | null,
  after: DroidSessionTokenUsage
): AcpUsageSummary | undefined {
  const base = before ?? ZERO_DROID_USAGE;
  const freshIn = after.inputTokens - base.inputTokens;
  const cacheWrite = after.cacheCreationTokens - base.cacheCreationTokens;
  const cacheRead = after.cacheReadTokens - base.cacheReadTokens;
  const rawOut = after.outputTokens - base.outputTokens;
  const thinking = after.thinkingTokens - base.thinkingTokens;
  if (freshIn < 0 || cacheWrite < 0 || cacheRead < 0 || rawOut < 0 || thinking < 0) {
    return undefined;
  }
  let modelCallsDelta: number | undefined;
  if (after.modelCalls !== undefined) {
    const baseCalls = before === null ? 0 : before.modelCalls;
    if (baseCalls !== undefined) {
      const delta = Math.floor(after.modelCalls - baseCalls);
      if (delta < 0) return undefined;
      if (delta >= 1) modelCallsDelta = delta;
    }
  }
  const totalIn = Math.round(freshIn + cacheWrite + cacheRead);
  const totalOut = Math.round(Math.max(rawOut, thinking));
  const roundedRead = Math.round(cacheRead);
  const roundedWrite = Math.round(cacheWrite);
  const roundedThinking = Math.round(thinking);
  if (totalIn === 0 && totalOut === 0) return undefined;
  return {
    inputTokens: totalIn,
    outputTokens: totalOut,
    cachedReadTokens: roundedRead,
    cachedWriteTokens: roundedWrite,
    ...(roundedThinking > 0 ? { thoughtTokens: roundedThinking } : {}),
    totalTokens: totalIn + totalOut,
    ...(modelCallsDelta !== undefined ? { modelCalls: modelCallsDelta } : {})
  };
}

/**
 * Waits briefly for Factory Droid's async `saveSessionSettings` write to flush
 * updated `tokenUsage` after `session/prompt` completes. Returns immediately on
 * the first read when counters have already advanced.
 */
export async function waitForDroidUsageDelta(
  settingsPath: string,
  before: DroidSessionTokenUsage | null,
  opts: { maxWaitMs?: number; pollMs?: number } = {}
): Promise<{ snapshot: DroidSessionUsageSnapshot; usage: AcpUsageSummary } | null> {
  const maxWaitMs = opts.maxWaitMs ?? 200;
  const pollMs = opts.pollMs ?? 25;
  const deadline = Date.now() + Math.max(0, maxWaitMs);

  while (true) {
    const snapshot = readDroidSessionUsageSnapshot(settingsPath);
    if (snapshot) {
      const usage = computeDroidUsageDelta(before, snapshot.tokenUsage);
      if (usage) return { snapshot, usage };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
}
