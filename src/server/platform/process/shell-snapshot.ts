import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// Capture the user's login shell environment once, then source that snapshot
// before each bash-tool command, so commands see the same PATH and environment
// as the user's terminal.

export type UserShellType = "zsh" | "bash" | "sh";

export interface UserShell {
  path: string;
  type: UserShellType;
}

const SNAPSHOT_MARKER = "# Snapshot file";
const SNAPSHOT_TIMEOUT_MS = 10000;

const SHELL_TYPES: Record<string, UserShellType> = {
  zsh: "zsh",
  bash: "bash",
  sh: "sh"
};

function classifyShell(shellPath: string | null | undefined): UserShell | null {
  if (!shellPath) return null;
  const type = SHELL_TYPES[path.basename(shellPath)];
  if (!type) return null;
  return { path: shellPath, type };
}

function passwdShell(): string | null {
  try {
    return os.userInfo().shell;
  } catch {
    return null;
  }
}

export function detectUserShell(
  opts: { passwdShell?: string | null; env?: Record<string, string | undefined> } = {}
): UserShell {
  const fromPasswd = classifyShell("passwdShell" in opts ? opts.passwdShell : passwdShell());
  if (fromPasswd) return fromPasswd;
  const fromEnv = classifyShell((opts.env ?? process.env).SHELL);
  if (fromEnv) return fromEnv;
  return { path: "/bin/bash", type: "bash" };
}

export function shellSingleQuote(value: string): string {
  return value.replaceAll("'", "'\\''");
}

/** Never carried into a command: `PWD` and `OLDPWD` say where the capture
 *  ran, and `TMUX` / `TMUX_PANE` bind child shells to the server's own tmux
 *  pane (making `TMUX_TMPDIR=... tmux` ignore `TMUX_TMPDIR` and target the
 *  host server). Keep `TMUX_TMPDIR` so custom tmux socket directories work. */
const NOT_CARRIED = ["PWD", "OLDPWD", "TMUX", "TMUX_PANE"];

/** Removes host tmux pane-attachment variables (`TMUX`, `TMUX_PANE`) while
 *  preserving `TMUX_TMPDIR` and all other environment variables. */
export function stripHostTmuxEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = env ? { ...env } : { ...process.env };
  delete cleaned.TMUX;
  delete cleaned.TMUX_PANE;
  return cleaned;
}

/** awk: the lines it is given, each behind `prefix`, under "# <label> (<count>)".
 *  The count comes from the same listing as the lines printed below it. It is
 *  of every line, or with `blankLines: false` of the lines that have something
 *  on them (a value of several lines may hold an empty one). The label and the
 *  prefix are written into the program: an argument of the form name=value is
 *  not safe to pass (bash's keyword mode takes it for an assignment). */
const listingAwk = (label: string, { prefix = "", blankLines = true } = {}) => String.raw`{ kept[++n] = "${prefix}" $0; counted += ${blankLines ? "1" : '($0 != "")'} }
END { printf "# ${label} (%d)\n", counted; for (i = 1; i <= n; i++) print kept[i] }`;

/** awk: which of zsh's "export -p" lines go into a snapshot. A line is
 *  "export [-letters] NAME[=value]"; letters with a T tie the scalar to an
 *  array named next ("export -T PATH path=( … )"). Kept: a plain name, or a
 *  tied one that is not read-only. Any other attribute (read-only, a number
 *  type, a case fold) is left to the shell that starts later, and so are the
 *  names never carried. */
const ZSH_EXPORTS_AWK = String.raw`BEGIN { ${NOT_CARRIED.map((name) => `left_out["${name}"] = 1`).join("; ")} }
{
  rest = $0
  if (!sub(/^(export|typeset -x|declare -x) /, "", rest)) next
  tied = 0
  if (rest ~ /^-/) {
    if (!match(rest, /^-[A-Za-z]* /)) next
    letters = substr(rest, 1, RLENGTH)
    if (letters ~ /r/ || letters !~ /T/) next
    rest = substr(rest, RLENGTH + 1)
    tied = 1
  }
  if (!match(rest, /^[A-Za-z_][A-Za-z0-9_]*/)) next
  name = substr(rest, 1, RLENGTH)
  after = substr(rest, RLENGTH + 1)
  if (name in left_out) next
  if (after == "" || after ~ /^=/ || (tied && after ~ /^ [A-Za-z_][A-Za-z0-9_]*=/)) kept[++n] = $0
}
END { printf "# exported variables (%d)\n", n; for (i = 1; i <= n; i++) print kept[i] }`;

// Each script loads what an interactive shell of its kind would have loaded,
// then writes four parts: function definitions, options, aliases and exported
// variables. Every listing is taken once and piped through awk, which is the
// only program either script runs. Neither sets a variable of its own in the
// shell it captures, so a start-up file that exports everything (allexport)
// cannot put one into the snapshot.

const ZSH_SNAPSHOT_SCRIPT = String.raw`if [[ -n "$ZDOTDIR" ]]; then
  [[ -r "$ZDOTDIR/.zshrc" ]] && . "$ZDOTDIR/.zshrc"
else
  [[ -r "$HOME/.zshrc" ]] && . "$HOME/.zshrc"
fi
print -r -- '# Snapshot file
# aliases go first: one could stand in for a function defined below
unalias -a 2>/dev/null || true
# function definitions'
functions
print
setopt | awk '${listingAwk("options", { prefix: "setopt " })}'
print
alias -L | awk '${listingAwk("aliases")}'
print
export -p | awk '${ZSH_EXPORTS_AWK}'
`;

// bash reads its script a line at a time, so an alias from the start-up file
// could rewrite the lines below it: they are dropped first, which is also why a
// bash snapshot lists none. The options are listed from a command substitution,
// where bash has errexit off: a start-up file's "set -e" stays out of the
// snapshot, and so out of the shell that sources it before every command.
// compgen answers 1 when nothing is exported, which is a listing of nothing and
// not a failure (it would be one under pipefail). The exported names are walked
// with errexit off, so that a step of the walk that fails (assigning a
// read-only IFS, say) does not end it with nothing written. bash 3.2 also lists
// names from the environment that are not shell names: those are told by a
// regular expression, whose letter ranges do not follow the locale's collation
// as a pattern's would (a pattern lets an accented letter through).
const BASH_SNAPSHOT_SCRIPT = String.raw`if [[ -z $BASH_ENV && -r $HOME/.bashrc ]]; then
  . "$HOME/.bashrc"
fi
unalias -a 2>/dev/null || :
printf '%s\n' '# Snapshot file' '# aliases go first: one could stand in for a function defined below' '# function definitions'
declare -f
printf '\n'
printf '%s\n' "$(set +o)" | awk '!/^set -o / { next } ${listingAwk("options")}'
printf '\n'
alias -p | awk '${listingAwk("aliases")}'
printf '\n'
{ compgen -e || :; } | {
  set +e
  while IFS= read -r name; do
    case $name in ${NOT_CARRIED.join(" | ")}) continue ;; esac
    [[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    declare -p "$name" 2>/dev/null
  done
  :
} | awk '${listingAwk("exported variables", { blankLines: false })}'
`;

function snapshotScriptFor(type: UserShellType): string | null {
  switch (type) {
    case "zsh":
      return ZSH_SNAPSHOT_SCRIPT;
    case "bash":
      return BASH_SNAPSHOT_SCRIPT;
    case "sh":
      return null;
  }
}

export function stripSnapshotPreamble(raw: string): string | null {
  const start = raw.indexOf(SNAPSHOT_MARKER);
  if (start < 0) return null;
  return raw.slice(start);
}

/** Interpreter for the command itself. The user's shell supplies the
 *  ENVIRONMENT (outer layer sources the snapshot / runs -l), but the command
 *  is always interpreted by bash: the model writes bash syntax, and zsh
 *  differs where it hurts (nomatch aborts unmatched globs, 1-based arrays,
 *  no word-splitting of unquoted vars). */
const COMMAND_INTERPRETER = "/bin/bash";

export function wrapWithSnapshot(command: string, shell: UserShell, snapshotPath: string): string[] {
  const script =
    `if . '${shellSingleQuote(snapshotPath)}' >/dev/null 2>&1; then :; fi\n\n` +
    `exec '${shellSingleQuote(COMMAND_INTERPRETER)}' -c '${shellSingleQuote(command)}'`;
  return [shell.path, "-c", script];
}

/** No-snapshot fallback: a login shell supplies the environment, bash still
 *  interprets the command. */
export function wrapLoginFallback(command: string, shell: UserShell): string[] {
  return [
    shell.path,
    "-lc",
    `exec '${shellSingleQuote(COMMAND_INTERPRETER)}' -c '${shellSingleQuote(command)}'`
  ];
}

const MAX_DIAGNOSTIC_STDERR_BYTES = 4096;

interface ShellRunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  error?: string;
}

export interface ShellSnapshotFailure {
  stage: "unsupported" | "capture" | "preamble" | "write" | "validation";
  exitCode?: number;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  stdoutLength?: number;
  stderr?: string;
  error?: string;
}

function runShell(
  argv: string[],
  opts: { env?: Record<string, string>; cwd?: string; timeoutMs: number }
): Promise<ShellRunResult> {
  return new Promise((resolve) => {
    const [executable = "/bin/bash", ...args] = argv;
    // Ignore stdin at spawn time so an rc file reading from the terminal cannot
    // hang the capture and no extra stdin pipe is opened or closed.
    const child: ChildProcess = spawn(executable, args, {
      cwd: opts.cwd ?? os.homedir(),
      env: opts.env ?? stripHostTmuxEnv(),
      stdio: ["ignore", "pipe", "pipe"]
    });
    // Accumulate raw buffers and decode once at the end: per-chunk toString
    // corrupts multibyte characters split across pipe-chunk boundaries.
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let closed = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let stdoutEnded = !child.stdout;
    let stderrEnded = !child.stderr;

    const finish = (code: number, signal: NodeJS.Signals | null, timedOut = false, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(tid);
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode: code,
        signal,
        timedOut,
        ...(error ? { error } : {})
      });
    };
    const maybeFinish = () => {
      if (closed && stdoutEnded && stderrEnded) {
        finish(closeCode ?? exitCode ?? -1, closeSignal ?? exitSignal);
      }
    };
    const tid = setTimeout(() => {
      if (!exited) {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      finish(exited ? (exitCode ?? -1) : -1, exited ? exitSignal : null, true);
    }, opts.timeoutMs);
    child.stdout?.on("data", (b: Buffer) => {
      stdoutChunks.push(b);
    });
    child.stdout?.once("end", () => { stdoutEnded = true; maybeFinish(); });
    child.stdout?.once("close", () => { stdoutEnded = true; maybeFinish(); });
    child.stderr?.on("data", (b: Buffer) => {
      if (stderrBytes >= MAX_DIAGNOSTIC_STDERR_BYTES) return;
      const slice = b.length + stderrBytes > MAX_DIAGNOSTIC_STDERR_BYTES
        ? b.subarray(0, MAX_DIAGNOSTIC_STDERR_BYTES - stderrBytes)
        : b;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.stderr?.once("end", () => { stderrEnded = true; maybeFinish(); });
    child.stderr?.once("close", () => { stderrEnded = true; maybeFinish(); });
    child.once("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
    });
    child.once("close", (code, signal) => {
      closed = true;
      closeCode = code;
      closeSignal = signal;
      maybeFinish();
    });
    child.once("error", (err) => finish(-1, null, false, err.message));
  });
}

interface CaptureShellSnapshotOptions {
  shell: UserShell;
  outPath: string;
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  onFailure?: (failure: ShellSnapshotFailure) => void;
}

/**
 * Capture the user's login-shell environment into a sourceable snapshot file.
 * Returns the snapshot path, or null when the shell has no snapshot support,
 * the capture fails/times out, or the snapshot does not survive validation.
 */
export async function captureShellSnapshot(
  opts: CaptureShellSnapshotOptions
): Promise<string | null> {
  const script = snapshotScriptFor(opts.shell.type);
  if (!script) {
    opts.onFailure?.({ stage: "unsupported" });
    return null;
  }
  const timeoutMs = opts.timeoutMs ?? SNAPSHOT_TIMEOUT_MS;
  const capture = await runShell([opts.shell.path, "-lc", script], {
    env: opts.env,
    cwd: opts.cwd,
    timeoutMs
  });
  if (capture.timedOut || capture.exitCode !== 0) {
    opts.onFailure?.({
      stage: "capture",
      exitCode: capture.exitCode,
      signal: capture.signal,
      timedOut: capture.timedOut,
      stdoutLength: capture.stdout.length,
      stderr: capture.stderr,
      ...(capture.error ? { error: capture.error } : {})
    });
    return null;
  }
  const snapshot = stripSnapshotPreamble(capture.stdout);
  if (!snapshot) {
    opts.onFailure?.({
      stage: "preamble",
      exitCode: capture.exitCode,
      stdoutLength: capture.stdout.length,
      stderr: capture.stderr
    });
    return null;
  }
  try {
    mkdirSync(path.dirname(opts.outPath), { recursive: true });
    writeFileSync(opts.outPath, snapshot, { mode: 0o600 });
  } catch (err) {
    opts.onFailure?.({
      stage: "write",
      error: err instanceof Error ? err.message : String(err)
    });
    return null;
  }
  const validation = await runShell(
    [opts.shell.path, "-c", `set -e; . '${shellSingleQuote(opts.outPath)}'`],
    { env: opts.env, cwd: opts.cwd, timeoutMs }
  );
  if (validation.timedOut || validation.exitCode !== 0) {
    try {
      rmSync(opts.outPath, { force: true });
    } catch {
      /* ignore */
    }
    opts.onFailure?.({
      stage: "validation",
      exitCode: validation.exitCode,
      signal: validation.signal,
      timedOut: validation.timedOut,
      stdoutLength: validation.stdout.length,
      stderr: validation.stderr,
      ...(validation.error ? { error: validation.error } : {})
    });
    return null;
  }
  return opts.outPath;
}
