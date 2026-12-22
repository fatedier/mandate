import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";
import type { AcpProviderConfig } from "../../../shared/settings.js";
import { resolveAgyProfileRoot, type AcpPromptResult } from "./acp-protocol.js";
import { detectAcpInlineErrorBanner } from "./acp-turn-helpers.js";

/** `CORTEX_STEP_TYPE_ERROR_MESSAGE` in Antigravity's native SQLite trajectory DB. */
const ERROR_STEP_TYPE = 17;
/** Bound reads of error-step payloads; harness error text precedes Go stack traces. */
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const NATIVE_SESSION_ID_RE = /^[\w-]+$/;

/** Older Antigravity Go harness format: `Error 429, Message: ..., Status: RESOURCE_EXHAUSTED`. */
const API_ERROR_RE =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
/** Antigravity 1.5+ Google account format: `RESOURCE_EXHAUSTED (code 429): message`. */
const STATUS_ERROR_RE = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;
const ERROR_JSON_START_RE = /\{\s*"error"\s*:/g;
const QUOTA_EXHAUSTED_RE = /\breason"?\s*:\s*"?(?:NON_RETRYABLE_)?QUOTA_EXHAUSTED\b/;
const INVALID_THINKING_SIGNATURE_RE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const RESET_TIMESTAMP_RE = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY_RE =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RETRY_DELAY_RE =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=[\s\]",}])/;
const RESETS_IN_RE = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000
};
const STREAM_IDLE_TIMEOUT_RE = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER_RE =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE_RE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
const MODEL_OUTPUT_ERROR_RE = /\bmodel output error:\s*(\P{Cc}+)/iu;

export type AgyOutcomeSource = "session_db" | "stop_reason" | "inline_banner";

export interface AgyPromptOutcomeError extends Error {
  status?: number;
  code?: string;
  resetAt?: string;
  acpInlineError: true;
  agyOutcomeSource: AgyOutcomeSource;
}

export interface AgyPromptOutcomeInput {
  stopReason: AcpPromptResult["stopReason"];
  bufferedText: string;
}

export type AgyPromptOutcomeCheck = (input: AgyPromptOutcomeInput) => AgyPromptOutcomeError | null;

export interface WatchAgyPromptOutcomeOptions {
  /** Override `<geminiDir>/<appDataDir>` profile directory (primarily for tests). */
  profileDir?: string;
  /** Override home directory when deriving the default `~/.gemini/<appDataDir>` path. */
  homeDir?: string;
  /** Override clock for deterministic reset timestamp calculation in tests. */
  now?: () => number;
}

interface VerifiedEntry {
  path: string;
  dev: number;
  ino: number;
}

interface SessionLogBaseline {
  profileRoot: string;
  segments: readonly [string, string];
  identity: { dev: number; ino: number } | null;
  startIndex: number;
}

interface LastStepRow {
  type: number;
  payload: Uint8Array | string | null;
}

/**
 * Verifies every path segment below `profileRoot` exists with the expected type
 * and contains no symlinks, preventing a symlinked session DB from redirecting
 * reads outside the isolated `agy` profile.
 */
function verifyManagedPath(
  profileRoot: string,
  segments: readonly string[],
  kind: "file" | "directory"
): VerifiedEntry | null {
  let current = profileRoot;
  let info: fs.Stats | null = null;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]!);
    try {
      info = fs.lstatSync(current);
    } catch {
      return null;
    }
    const expectFile = kind === "file" && i === segments.length - 1;
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() : !info.isDirectory())) {
      return null;
    }
  }
  if (!info) return null;
  try {
    if (fs.realpathSync(current) !== current) return null;
  } catch {
    return null;
  }
  return { path: current, dev: info.dev, ino: info.ino };
}

function entryExists(targetPath: string): boolean {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
}

function hasNonEmptyWal(dbPath: string): boolean {
  try {
    const stat = fs.lstatSync(`${dbPath}-wal`);
    return !stat.isFile() || stat.size > 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code !== "ENOENT";
  }
}

function isCantOpenSqliteError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; errno?: unknown };
  return rec.code === "SQLITE_CANTOPEN" || rec.errno === 14;
}

function openAgySessionDbReadOnly(dbPath: string): Database | null {
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 100");
    // Probe a lightweight read so a WAL DB without an existing `-shm` file
    // surfaces SQLITE_CANTOPEN here rather than inside the caller's query.
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (err) {
    try {
      db?.close();
    } catch {
      // Ignore close error on partially-opened handle.
    }
    // When `agy` cleanly closed a WAL-mode DB and removed `-shm`/`-wal`, SQLite
    // refuses `readonly: true` because it cannot create `-shm`. Only fall back
    // to `immutable=1` when no non-empty `-wal` exists, so live writes are never
    // bypassed.
    if (!isCantOpenSqliteError(err) || hasNonEmptyWal(dbPath)) {
      return null;
    }
  }
  try {
    const uri = `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`;
    return new Database(uri, { readonly: true });
  } catch {
    return null;
  }
}

function readSteps<T>(dbPath: string, reader: (db: Database) => T): { ok: true; value: T } | { ok: false } {
  const db = openAgySessionDbReadOnly(dbPath);
  if (!db) return { ok: false };
  try {
    const hasSteps =
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get() !== null;
    if (!hasSteps) return { ok: false };
    return { ok: true, value: reader(db) };
  } catch {
    return { ok: false };
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error.
    }
  }
}

function readLastStepIndex(db: Database): number {
  const row = db.prepare("SELECT max(idx) AS idx FROM steps").get() as { idx?: unknown } | null;
  return typeof row?.idx === "number" ? row.idx : -1;
}

function readLastStepAfter(db: Database, startIndex: number): LastStepRow | null {
  const row = db
    .prepare(
      "SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1"
    )
    .get(MAX_ERROR_PAYLOAD_BYTES, startIndex) as { type?: unknown; payload?: unknown } | null;
  if (typeof row?.type !== "number") return null;
  const payload =
    row.payload instanceof Uint8Array || typeof row.payload === "string" ? row.payload : null;
  return { type: row.type, payload };
}

function decodePayloadText(payload: Uint8Array | string | null): string {
  if (typeof payload === "string") return payload;
  if (payload instanceof Uint8Array) return new TextDecoder().decode(payload);
  return "";
}

function parseGoDurationMs(duration: string): number {
  let totalMs = 0;
  for (const match of duration.matchAll(GO_DURATION_PART_RE)) {
    const amount = Number(match[1]);
    const unitMs = GO_DURATION_UNIT_MS[match[2]!] ?? 0;
    if (Number.isFinite(amount)) totalMs += amount * unitMs;
  }
  return totalMs;
}

function formatCompactDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  let out = "";
  if (hours > 0) out += `${hours}h`;
  if (minutes > 0) out += `${minutes}m`;
  if (seconds > 0 || out === "") out += `${seconds}s`;
  return out;
}

function extractResetInfo(text: string, nowMs: number): { resetAt?: string; resetDelay?: string } {
  const delay =
    RESET_DELAY_RE.exec(text)?.[1] ?? RETRY_DELAY_RE.exec(text)?.[1] ?? RESETS_IN_RE.exec(text)?.[1];
  const delayMs = delay ? parseGoDurationMs(delay) : 0;

  const rawTs = RESET_TIMESTAMP_RE.exec(text)?.[1];
  if (rawTs) {
    const parsedMs = Date.parse(rawTs);
    if (Number.isFinite(parsedMs)) {
      const remainingMs = parsedMs - nowMs;
      const resetDelay =
        remainingMs > 0
          ? formatCompactDuration(remainingMs)
          : delay && delayMs > 0
            ? delay
            : undefined;
      return {
        resetAt: new Date(parsedMs).toISOString(),
        ...(resetDelay ? { resetDelay } : {})
      };
    }
  }
  if (!delay || delayMs <= 0) return {};
  return {
    resetAt: new Date(nowMs + delayMs).toISOString(),
    resetDelay: delay
  };
}

function appendResetDetail(message: string, info: { resetAt?: string; resetDelay?: string }): string {
  if (RESETS_IN_RE.test(message)) return message;
  if (info.resetDelay) return `${message} (Resets in ${info.resetDelay})`;
  if (info.resetAt) return `${message} (Resets at ${info.resetAt})`;
  return message;
}

function matchStatusError(text: string): readonly [string, string, string, string] | null {
  const match = STATUS_ERROR_RE.exec(text);
  return match === null ? null : ([match[0], match[2]!, match[3]!, match[1]!] as const);
}

function balancedJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function extractVerificationUrl(text: string): { required: boolean; url?: string } {
  for (const match of text.matchAll(ERROR_JSON_START_RE)) {
    const raw = balancedJsonObject(text, match.index ?? 0);
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    const errObj = (parsed as { error?: unknown }).error;
    if (!errObj || typeof errObj !== "object") continue;
    const { code, status, details } = errObj as {
      code?: unknown;
      status?: unknown;
      details?: unknown;
    };
    if (code !== 403 || status !== "PERMISSION_DENIED" || !Array.isArray(details)) continue;
    for (const detail of details) {
      if (!detail || typeof detail !== "object") continue;
      const rec = detail as Record<string, unknown>;
      if (
        rec["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" &&
        rec.domain === "cloudcode-pa.googleapis.com" &&
        rec.reason === "VALIDATION_REQUIRED"
      ) {
        const meta = rec.metadata as { validation_url?: unknown } | null | undefined;
        const candidate = typeof meta?.validation_url === "string" ? meta.validation_url.trim() : "";
        let safeUrl: string | undefined;
        if (candidate) {
          try {
            const parsedUrl = new URL(candidate);
            if (parsedUrl.protocol === "https:") safeUrl = parsedUrl.toString();
          } catch {
            // Ignore malformed URL.
          }
        }
        return { required: true, ...(safeUrl ? { url: safeUrl } : {}) };
      }
    }
  }
  return { required: false };
}

function makeOutcomeError(
  message: string,
  opts: {
    status?: number;
    code?: string;
    resetAt?: string;
    source: AgyOutcomeSource;
  }
): AgyPromptOutcomeError {
  return Object.assign(new Error(message), {
    ...(opts.status !== undefined ? { status: opts.status } : {}),
    ...(opts.code !== undefined ? { code: opts.code } : {}),
    ...(opts.resetAt !== undefined ? { resetAt: opts.resetAt } : {}),
    acpInlineError: true as const,
    agyOutcomeSource: opts.source
  });
}

/**
 * Classifies an Antigravity `CORTEX_STEP_TYPE_ERROR_MESSAGE` (`step_type = 17`)
 * payload or `stopReason: "refusal"` into a structured error compatible with
 * Mandate's L1 retry policy, `ModelPauses`, and L2 fallback judge.
 */
export function classifyAgyErrorStep(
  errorText: string | null,
  stopReason: AcpPromptResult["stopReason"],
  nowMs = Date.now()
): AgyPromptOutcomeError | null {
  if (errorText === null && stopReason !== "refusal") return null;
  const source: AgyOutcomeSource = errorText !== null ? "session_db" : "stop_reason";
  const text = errorText ?? "";
  const apiError = API_ERROR_RE.exec(text) ?? matchStatusError(text);
  const resetInfo = extractResetInfo(text, nowMs);

  // Antigravity maps only SDK QUOTA_EXHAUSTED stop reasons to `refusal`.
  if (stopReason === "refusal" || QUOTA_EXHAUSTED_RE.test(text)) {
    const baseMsg = apiError?.[2]?.trim() || "Antigravity quota exhausted for this period.";
    const code = apiError?.[3]?.trim() || "QUOTA_EXHAUSTED";
    const headline = `${code} (code 429): ${appendResetDetail(baseMsg, resetInfo)}`;
    return makeOutcomeError(headline, {
      status: 429,
      code,
      ...(resetInfo.resetAt ? { resetAt: resetInfo.resetAt } : {}),
      source
    });
  }

  if (INVALID_THINKING_SIGNATURE_RE.test(text)) {
    return makeOutcomeError(
      "Antigravity's saved conversation has an invalid thinking signature and must start a fresh session.",
      { status: 400, code: "INVALID_THINKING_SIGNATURE", source }
    );
  }

  const verification = extractVerificationUrl(text);
  if (verification.required) {
    const msg = verification.url
      ? `Verify your Google account, then retry this turn. (${verification.url})`
      : "Verify your Google account, then retry this turn.";
    return makeOutcomeError(msg, { status: 403, code: "VALIDATION_REQUIRED", source });
  }

  if (apiError !== null) {
    const httpStatus = Number(apiError[1]);
    const rawMsg = apiError[2]!.trim();
    const grpcStatus = apiError[3]!.trim();
    const rateLimited = httpStatus === 429 || grpcStatus === "RESOURCE_EXHAUSTED";
    const detail = rateLimited ? appendResetDetail(rawMsg, resetInfo) : rawMsg;
    return makeOutcomeError(`${grpcStatus} (code ${httpStatus}): ${detail}`, {
      ...(Number.isInteger(httpStatus) ? { status: httpStatus } : {}),
      code: grpcStatus,
      ...(rateLimited && resetInfo.resetAt ? { resetAt: resetInfo.resetAt } : {}),
      source
    });
  }

  if (STREAM_IDLE_TIMEOUT_RE.test(text)) {
    return makeOutcomeError(
      "Antigravity stream idle timeout while waiting for a response from the server.",
      { status: 504, code: "STREAM_IDLE_TIMEOUT", source }
    );
  }

  if (NETWORK_ISSUE_BANNER_RE.test(text) || TRANSPORT_ERROR_LINE_RE.test(text)) {
    return makeOutcomeError("Antigravity network error while connecting to the server.", {
      status: 503,
      code: "NETWORK_ERROR",
      source
    });
  }

  const modelOutputMatch = MODEL_OUTPUT_ERROR_RE.exec(text);
  if (modelOutputMatch?.[1]) {
    return makeOutcomeError(`Antigravity model output error: ${modelOutputMatch[1].trim()}`, {
      status: 502,
      code: "MODEL_OUTPUT_ERROR",
      source
    });
  }

  return makeOutcomeError("Antigravity stopped this turn because of an error.", {
    status: 502,
    code: "AGY_ERROR_STEP",
    source
  });
}

function captureSessionBaseline(
  profileDir: string,
  sessionId: string
): SessionLogBaseline | null {
  if (!NATIVE_SESSION_ID_RE.test(sessionId)) return null;
  let profileRoot: string;
  try {
    profileRoot = fs.realpathSync(profileDir);
  } catch {
    return null;
  }
  const segments: readonly [string, string] = ["conversations", `${sessionId}.db`];
  const conversationsDir = verifyManagedPath(profileRoot, ["conversations"], "directory");
  if (!conversationsDir) {
    // On a brand-new profile, `conversations/` may not exist until the first prompt.
    if (entryExists(path.join(profileRoot, "conversations"))) return null;
    return { profileRoot, segments, identity: null, startIndex: -1 };
  }

  const dbEntry = verifyManagedPath(profileRoot, segments, "file");
  if (!dbEntry) {
    // Reject if a symlink, directory, or other non-regular file already occupies the path.
    if (entryExists(path.join(profileRoot, ...segments))) return null;
    return { profileRoot, segments, identity: null, startIndex: -1 };
  }

  const start = readSteps(dbEntry.path, readLastStepIndex);
  if (!start.ok) return null;
  return {
    profileRoot,
    segments,
    identity: { dev: dbEntry.dev, ino: dbEntry.ino },
    startIndex: start.value
  };
}

/**
 * Watches an Antigravity (`agy`) ACP prompt by snapshotting the session's native
 * SQLite trajectory (`<profile>/conversations/<sessionId>.db`) before `session/prompt`
 * and inspecting only steps added by that prompt once it settles.
 *
 * `agy` surfaces upstream quota, capacity, transport, and model-output failures as
 * ordinary `agent_message_chunk` text (`\n⚠ ...`) plus `stopReason: "end_turn"`,
 * while recording `step_type = 17` (`CORTEX_STEP_TYPE_ERROR_MESSAGE`) in its own DB.
 * Reading the DB gives zero-false-positive detection and full structured error details,
 * falling back to `detectAcpInlineErrorBanner()` only when the session DB is unavailable.
 */
export function watchAgyPromptOutcome(
  config: AcpProviderConfig,
  sessionId: string,
  opts?: WatchAgyPromptOutcomeOptions
): AgyPromptOutcomeCheck {
  if (config.preset !== "agy") {
    return () => null;
  }

  const now = opts?.now ?? Date.now;
  const profileDir = opts?.profileDir ?? resolveAgyProfileRoot(config, opts?.homeDir);
  const baseline = profileDir ? captureSessionBaseline(profileDir, sessionId) : null;

  const fallbackFromTextOrRefusal = (
    stopReason: AcpPromptResult["stopReason"],
    bufferedText: string
  ): AgyPromptOutcomeError | null => {
    const inline = detectAcpInlineErrorBanner(bufferedText, config.preset);
    if (inline) {
      return Object.assign(inline, {
        ...(stopReason === "refusal" ? { status: 429, code: "QUOTA_EXHAUSTED" } : {}),
        agyOutcomeSource: "inline_banner" as const
      });
    }
    if (stopReason === "refusal") {
      return classifyAgyErrorStep(null, stopReason, now());
    }
    return null;
  };

  return ({ stopReason, bufferedText }) => {
    if (baseline) {
      const after = verifyManagedPath(baseline.profileRoot, baseline.segments, "file");
      const sameFile =
        after !== null &&
        (baseline.identity === null ||
          (after.dev === baseline.identity.dev && after.ino === baseline.identity.ino));
      if (sameFile && after) {
        const read = readSteps(after.path, (db) => readLastStepAfter(db, baseline.startIndex));
        if (read.ok && read.value !== null) {
          if (read.value.type === ERROR_STEP_TYPE) {
            return classifyAgyErrorStep(decodePayloadText(read.value.payload), stopReason, now());
          }
          if (stopReason === "refusal") {
            return fallbackFromTextOrRefusal(stopReason, bufferedText);
          }
          // Confirmed non-error trajectory step (e.g. step_type = 15 PLANNER_RESPONSE):
          // trust the native DB and skip text heuristics to guarantee zero false positives.
          return null;
        }
      }
    }

    // DB unavailable or produced no new step: prefer recognized inline `⚠ ...`
    // details (which preserve reset durations) before generic `refusal` fallback.
    return fallbackFromTextOrRefusal(stopReason, bufferedText);
  };
}
