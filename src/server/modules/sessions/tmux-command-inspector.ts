import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TmuxCommandKind } from "../../../shared/api-contracts.js";
import { execFileText } from "../../platform/process/exec.js";
import { shellSingleQuote } from "../../platform/process/shell-snapshot.js";
import { listProcessesForTtys } from "../../platform/tmux/tmux-state.js";
import type { TmuxClient } from "../../platform/tmux/tmux-commands.js";
import type { PaneProcessInfo, RawTmuxPane } from "../../platform/tmux/tmux-types.js";

const SHELL_COMMANDS = new Set([
  "zsh",
  "-zsh",
  "bash",
  "-bash",
  "sh",
  "-sh",
  "fish",
  "-fish",
  "nu",
  "-nu",
  "nushell",
  "dash",
  "ksh",
  "tcsh",
  "csh",
  "login"
]);

export interface InspectedPaneCommand {
  commandKind: TmuxCommandKind;
  lastCommand: string | null;
  resumeCommand: string | null;
  summary: string | null;
}

type AiIdentitySource = "observed" | "argv" | "fallback";

interface AiResolveResult {
  inspected: InspectedPaneCommand;
  /** Confidence tier: open rollout/transcript ("observed") > startup argv ("argv") > generic ("fallback"). */
  source: AiIdentitySource;
}

export interface CommandInspectorDeps {
  homeDir?: string;
  now?: () => number;
  aiCacheTtlMs?: number;
  listProcesses?: (paneTtys: readonly string[]) => Promise<Map<string, PaneProcessInfo[]>>;
  listOpenFilesForPid?: (pid: number) => Promise<string[]>;
  readFirstLine?: (filePath: string) => string | null;
  readTextFile?: (filePath: string) => string | null;
}

export function isShellCommand(command: string | null | undefined): boolean {
  const base = path.basename((command ?? "").trim().split(/\s+/)[0] ?? "").replace(/^-/, "");
  return !base || SHELL_COMMANDS.has(base);
}

function normalizeTty(paneTty: string): string {
  return paneTty.replace(/^\/dev\//, "");
}

const MAX_HEADER_LINE_BYTES = 256 * 1024;

function firstLineOfFile(filePath: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const chunkSize = 8192;
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < MAX_HEADER_LINE_BYTES) {
      const buf = Buffer.alloc(chunkSize);
      const bytes = fs.readSync(fd, buf, 0, chunkSize, total);
      if (bytes <= 0) break;
      const slice = buf.subarray(0, bytes);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(slice.subarray(0, nl));
        return Buffer.concat(chunks).toString("utf8").trim();
      }
      chunks.push(slice);
      total += bytes;
    }
    if (chunks.length === 0) return null;
    // Truncated without reaching newline within cap: refuse partial JSON.
    if (total >= MAX_HEADER_LINE_BYTES) return null;
    return Buffer.concat(chunks).toString("utf8").trim();
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function safeReadFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

async function defaultListOpenFilesForPid(pid: number, client: TmuxClient): Promise<string[]> {
  try {
    const out = await execFileText("lsof", ["-Fn", "-p", String(pid)], { timeout: 1200 }, client.runner);
    return out
      .split("\n")
      .filter((line) => line.startsWith("n/"))
      .map((line) => line.slice(1).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function parseCodexProfiles(configToml: string | null): Map<string, string> {
  // Maps model_provider -> profile name from `[profiles.<name>]` blocks.
  const byProvider = new Map<string, string>();
  if (!configToml) return byProvider;
  let currentProfile: string | null = null;
  for (const rawLine of configToml.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const section = line.match(/^\[profiles\.([^\]]+)\]$/);
    if (section) {
      currentProfile = (section[1] ?? "").replace(/^["']|["']$/g, "").trim() || null;
      continue;
    }
    if (line.startsWith("[")) {
      currentProfile = null;
      continue;
    }
    if (currentProfile) {
      const match = line.match(/^model_provider\s*=\s*["']([^"']+)["']/);
      if (match?.[1] && !byProvider.has(match[1])) {
        byProvider.set(match[1], currentProfile);
      }
    }
  }
  return byProvider;
}

const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_UNQUOTED_PATH_RE = /^[A-Za-z0-9._/@:+-]+$/;

function isSafeCliToken(value: string | null | undefined): value is string {
  return Boolean(value && SAFE_CLI_TOKEN_RE.test(value));
}

function formatShellPathToken(filePath: string): string {
  return SAFE_UNQUOTED_PATH_RE.test(filePath)
    ? filePath
    : `'${shellSingleQuote(filePath)}'`;
}

const DEFAULT_AI_CACHE_TTL_MS = 30_000;
const WRAPPER_EXECUTABLES = new Set(["env", "node", "bun", "deno", "npx", "pnpm", "yarn", "tsx", "timeout"]);

function parseCodexArgvProfile(commandLine: string): string | null {
  const tokens = commandLine.trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if ((tok === "-p" || tok === "--profile") && isSafeCliToken(tokens[i + 1])) {
      return tokens[i + 1]!;
    }
    if (tok.startsWith("--profile=")) {
      const value = tok.slice("--profile=".length);
      if (isSafeCliToken(value)) return value;
    }
  }
  return null;
}

function parseCodexArgvResumeId(commandLine: string): string | null {
  const tokens = commandLine.trim().split(/\s+/);
  const resumeIdx = tokens.findIndex((t) => t === "resume");
  if (resumeIdx < 0) return null;
  const candidate = tokens[resumeIdx + 1];
  if (!isSafeCliToken(candidate) || candidate.startsWith("-")) return null;
  return candidate;
}

function parseClaudeArgvResume(commandLine: string): string | null {
  const match = commandLine.match(/(?:^|\s)(?:--resume|-r)\s+([A-Za-z0-9._-]+)/);
  return isSafeCliToken(match?.[1]) ? match![1]! : null;
}

function matchesCurrentCommand(proc: PaneProcessInfo, currentCommand: string): boolean {
  const cur = path.basename((currentCommand ?? "").trim()).toLowerCase();
  if (!cur) return false;
  const firstToken = proc.command.trim().split(/\s+/)[0] ?? "";
  return path.basename(firstToken).toLowerCase() === cur;
}

function nonShellProcesses(pane: RawTmuxPane, processes: PaneProcessInfo[]): PaneProcessInfo[] {
  // Include the pane root process itself when the pane was launched directly
  // with a non-shell command (e.g. `tmux new-window codex`).
  const nonShell = processes.filter((proc) => !isShellCommand(proc.command));
  const fg = nonShell.filter((proc) => proc.state.includes("+"));
  if (fg.length > 0) return fg;
  // Fallback when a platform/mock omits `+`: narrow to processes matching
  // tmux's reported foreground command so background jobs are not picked first.
  const matched = nonShell.filter((proc) => matchesCurrentCommand(proc, pane.currentCommand));
  return matched.length > 0 ? matched : nonShell;
}

function pickForegroundProcess(pane: RawTmuxPane, processes: PaneProcessInfo[]): PaneProcessInfo | null {
  const candidates = nonShellProcesses(pane, processes);
  if (candidates.length === 0) return null;
  const direct = candidates.find((proc) => proc.ppid === pane.panePid);
  const root = candidates.find((proc) => proc.pid === pane.panePid);
  return direct ?? root ?? candidates[0]!;
}

function classifyAiExecutable(token: string): "codex" | "claude" | null {
  const base = path.basename(token.trim()).toLowerCase().replace(/^-/, "");
  if (!base) return null;
  if (base === "codex" || base.startsWith("codex-")) return "codex";
  if (base === "claude" || base.startsWith("claude-")) return "claude";
  return null;
}

function detectAiToolFromCommandLine(commandLine: string): "codex" | "claude" | null {
  const tokens = commandLine.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const first = classifyAiExecutable(tokens[0]!);
  if (first) return first;

  // Inspect only recognized runtime/script wrappers (`node /path/to/codex`,
  // `env FOO=1 codex`, `npx claude`), never arbitrary arguments to unrelated
  // commands like `tail -f /tmp/codex`.
  let idx = 0;
  while (idx < tokens.length) {
    const base = path.basename(tokens[idx]!).toLowerCase();
    if (!WRAPPER_EXECUTABLES.has(base)) break;
    idx += 1;
    // Skip wrapper flags and `env` VAR=VALUE assignments.
    while (idx < tokens.length) {
      const next = tokens[idx]!;
      if (next === "--") {
        idx += 1;
        break;
      }
      if (next.startsWith("-") || (base === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next))) {
        idx += 1;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) return null;
    const hit = classifyAiExecutable(tokens[idx]!);
    if (hit) return hit;
  }
  return null;
}

function detectAiToolForPane(candidates: readonly PaneProcessInfo[], currentCommand: string): "codex" | "claude" | null {
  for (const proc of candidates) {
    const hit = detectAiToolFromCommandLine(proc.command);
    if (hit) return hit;
  }
  return classifyAiExecutable(currentCommand);
}

function sanitizeCommandText(cmd: string): string {
  // Strip control characters and collapse runs of whitespace to one space.
  return cmd.replace(/[\r\n\t\0]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 400);
}

/** Lightweight, PID-cached inspector that resolves foreground command lines
 *  and exact AI CLI resume commands (Codex / Claude Code) while periodically
 *  revalidating active rollouts in case a running CLI switches conversations. */
export class TmuxCommandInspector {
  private readonly aiCache = new Map<number, { inspected: InspectedPaneCommand; source: "observed" | "argv"; expiresAtMs: number }>();
  private readonly homeDir: string;

  constructor(
    private readonly tmuxClient: TmuxClient,
    private readonly deps: CommandInspectorDeps = {}
  ) {
    this.homeDir = deps.homeDir ?? os.homedir();
  }

  async inspectPanes(panes: readonly RawTmuxPane[]): Promise<Map<string, InspectedPaneCommand>> {
    const nowMs = (this.deps.now ?? Date.now)();
    const ttlMs = this.deps.aiCacheTtlMs ?? DEFAULT_AI_CACHE_TTL_MS;
    const out = new Map<string, InspectedPaneCommand>();
    const nonShellPanes = panes.filter((pane) => !isShellCommand(pane.currentCommand));
    const livePids = new Set<number>();

    if (nonShellPanes.length === 0) {
      this.aiCache.clear();
      return out;
    }

    const ttys = nonShellPanes.map((pane) => pane.paneTty).filter(Boolean);
    const listProcs = this.deps.listProcesses ?? ((t) => listProcessesForTtys(t, this.tmuxClient));
    const procsByTty = ttys.length > 0 ? await listProcs(ttys) : new Map<string, PaneProcessInfo[]>();

    for (const pane of nonShellPanes) {
      const procs = pane.processes.length > 0
        ? pane.processes
        : (procsByTty.get(normalizeTty(pane.paneTty)) ?? []);
      const candidates = nonShellProcesses(pane, procs);
      for (const proc of candidates) livePids.add(proc.pid);

      const fg = pickForegroundProcess(pane, procs);
      const rawCommand = sanitizeCommandText(fg?.command || pane.currentCommand);
      if (!rawCommand || isShellCommand(rawCommand)) continue;

      const aiProc = candidates.find((proc) => detectAiToolFromCommandLine(proc.command) !== null) ?? fg;
      const aiTool = detectAiToolForPane(candidates, pane.currentCommand);
      if (aiTool) {
        // Inspect every non-shell candidate PID on this tty (wrapper + native
        // child). Never include a parent shell's panePid in candidate/cache
        // keys: a shell outlives individual AI CLI runs, so caching under the
        // shell PID would leak an exited session's ID onto a replacement CLI.
        // Only fall back to pane.panePid when ps reported no processes at all
        // and the pane root itself is directly running the AI binary.
        const candidatePids: number[] = [];
        const seenPids = new Set<number>();
        const pushPid = (pid: number) => {
          if (pid > 0 && !seenPids.has(pid)) {
            seenPids.add(pid);
            candidatePids.push(pid);
          }
        };
        if (aiProc) pushPid(aiProc.pid);
        for (const proc of candidates) pushPid(proc.pid);
        if (candidatePids.length === 0 && pane.panePid > 0) {
          pushPid(pane.panePid);
          livePids.add(pane.panePid);
        }

        let cached: InspectedPaneCommand | undefined;
        let previousEntry: { inspected: InspectedPaneCommand; source: "observed" | "argv" } | undefined;
        for (const pid of candidatePids) {
          const entry = this.aiCache.get(pid);
          if (!entry) continue;
          if (entry.expiresAtMs > nowMs) {
            cached = entry.inspected;
            break;
          }
          if (!previousEntry || (previousEntry.source !== "observed" && entry.source === "observed")) {
            previousEntry = entry;
          }
        }
        if (cached) {
          out.set(pane.paneId, cached);
          continue;
        }

        const aiCmdText = sanitizeCommandText(aiProc?.command || rawCommand);
        const resolved = await this.resolveAiCommand(aiTool, candidatePids, aiCmdText);
        // Never downgrade a previously observed open-file identity to stale
        // startup argv or a generic `--last`/`--continue` fallback when `lsof`
        // fails transiently after TTL expiry.
        if (resolved.source === "observed") {
          const expiresAtMs = nowMs + ttlMs;
          for (const pid of candidatePids) {
            this.aiCache.set(pid, { inspected: resolved.inspected, source: "observed", expiresAtMs });
          }
          out.set(pane.paneId, resolved.inspected);
        } else if (previousEntry?.source === "observed") {
          out.set(pane.paneId, previousEntry.inspected);
        } else if (resolved.source === "argv") {
          const expiresAtMs = nowMs + ttlMs;
          for (const pid of candidatePids) {
            this.aiCache.set(pid, { inspected: resolved.inspected, source: "argv", expiresAtMs });
          }
          out.set(pane.paneId, resolved.inspected);
        } else {
          out.set(pane.paneId, previousEntry?.inspected ?? resolved.inspected);
        }
        continue;
      }

      // `ps` display lines do not preserve shell quoting for arbitrary
      // arguments, so keep generic process commands display-only (`lastCommand`)
      // and leave `resumeCommand` null rather than replaying unquoted text.
      out.set(pane.paneId, {
        commandKind: "process",
        lastCommand: rawCommand,
        resumeCommand: null,
        summary: `Running: ${pane.currentCommand}`
      });
    }

    for (const pid of this.aiCache.keys()) {
      if (!livePids.has(pid)) this.aiCache.delete(pid);
    }

    return out;
  }

  private async resolveAiCommand(
    tool: "codex" | "claude",
    pids: readonly number[],
    rawCommand: string
  ): Promise<AiResolveResult> {
    if (tool === "codex") {
      return this.resolveCodex(pids, rawCommand);
    }
    return this.resolveClaude(pids, rawCommand);
  }

  private async collectOpenFiles(pids: readonly number[]): Promise<string[]> {
    const listFiles = this.deps.listOpenFilesForPid ?? ((p) => defaultListOpenFilesForPid(p, this.tmuxClient));
    const files: string[] = [];
    for (const pid of pids) {
      const opened = await listFiles(pid);
      if (opened.length > 0) files.push(...opened);
    }
    return files;
  }

  private async resolveCodex(pids: readonly number[], rawCommand: string): Promise<AiResolveResult> {
    const readFirst = this.deps.readFirstLine ?? firstLineOfFile;
    const readText = this.deps.readTextFile ?? safeReadFile;

    const defaultCodexHome = path.join(this.homeDir, ".codex");
    const defaultSessionsPrefix = path.join(defaultCodexHome, "sessions");
    // Match both default `~/.codex/sessions/...` and custom `CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl`
    // directly from the process's open file descriptors (no env var dependency).
    const customRolloutRe = /(?:^|\/)sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/;
    const openFiles = await this.collectOpenFiles(pids);
    const rolloutPath = openFiles.find(
      (filePath) =>
        (filePath.startsWith(defaultSessionsPrefix) && filePath.endsWith(".jsonl"))
        || customRolloutRe.test(filePath)
    );

    let sessionId: string | null = null;
    let modelProvider: string | null = null;
    let codexHomeDir = defaultCodexHome;

    if (rolloutPath) {
      const sessionsMarkerIdx = rolloutPath.lastIndexOf("/sessions/");
      if (sessionsMarkerIdx > 0) {
        codexHomeDir = rolloutPath.slice(0, sessionsMarkerIdx);
      }
      const firstLine = readFirst(rolloutPath);
      if (firstLine) {
        try {
          const parsed = JSON.parse(firstLine) as {
            type?: string;
            payload?: { id?: string; model_provider?: string };
          };
          if (
            (!parsed.type || parsed.type === "session_meta")
            && typeof parsed.payload?.id === "string"
            && isSafeCliToken(parsed.payload.id.trim())
          ) {
            sessionId = parsed.payload.id.trim();
          }
          if (typeof parsed.payload?.model_provider === "string" && parsed.payload.model_provider.trim()) {
            modelProvider = parsed.payload.model_provider.trim();
          }
        } catch {
          // Ignore malformed rollout header and fall back to argv.
        }
      }
    }

    const explicitProfile = parseCodexArgvProfile(rawCommand);
    const observedFromRollout = Boolean(sessionId);
    if (!sessionId) {
      sessionId = parseCodexArgvResumeId(rawCommand);
    }

    if (sessionId) {
      let profile = explicitProfile;
      if (!profile && modelProvider && modelProvider !== "openai") {
        const configPath = path.join(codexHomeDir, "config.toml");
        const profiles = parseCodexProfiles(readText(configPath));
        const matched = profiles.get(modelProvider) ?? null;
        profile = isSafeCliToken(matched) ? matched : null;
      }
      const baseResume = profile
        ? `codex resume ${sessionId} -p ${profile}`
        : `codex resume ${sessionId}`;
      const resumeCommand = codexHomeDir !== defaultCodexHome
        ? `CODEX_HOME=${formatShellPathToken(codexHomeDir)} ${baseResume}`
        : baseResume;
      const label = profile ? `Codex session (${profile})` : modelProvider ? `Codex session (${modelProvider})` : "Codex session";
      return {
        source: observedFromRollout ? "observed" : "argv",
        inspected: {
          commandKind: "ai",
          lastCommand: rawCommand,
          resumeCommand,
          summary: label
        }
      };
    }

    const fallbackResume = explicitProfile
      ? `codex resume --last -p ${explicitProfile}`
      : "codex resume --last";
    return {
      source: "fallback",
      inspected: {
        commandKind: "ai",
        lastCommand: rawCommand,
        resumeCommand: fallbackResume,
        summary: explicitProfile ? `Codex session (${explicitProfile})` : "Codex session"
      }
    };
  }

  private async resolveClaude(pids: readonly number[], rawCommand: string): Promise<AiResolveResult> {
    // Prefer the currently open transcript over startup argv so in-place
    // `/resume` switches update to the active conversation ID.
    const claudeProjectsPrefix = path.join(this.homeDir, ".claude", "projects");
    const openFiles = await this.collectOpenFiles(pids);
    const jsonl = openFiles.find(
      (filePath) => filePath.startsWith(claudeProjectsPrefix) && filePath.endsWith(".jsonl")
    );
    if (jsonl) {
      const id = path.basename(jsonl, ".jsonl").trim();
      if (isSafeCliToken(id)) {
        return {
          source: "observed",
          inspected: {
            commandKind: "ai",
            lastCommand: rawCommand,
            resumeCommand: `claude --resume ${id}`,
            summary: "Claude Code session"
          }
        };
      }
    }

    const argvId = parseClaudeArgvResume(rawCommand);
    if (argvId) {
      return {
        source: "argv",
        inspected: {
          commandKind: "ai",
          lastCommand: rawCommand,
          resumeCommand: `claude --resume ${argvId}`,
          summary: "Claude Code session"
        }
      };
    }

    return {
      source: "fallback",
      inspected: {
        commandKind: "ai",
        lastCommand: rawCommand,
        resumeCommand: "claude --continue",
        summary: "Claude Code session"
      }
    };
  }
}
