import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { AcpQuotaBucketDto } from "../../../shared/api/settings.js";
import { supportsAcpQuota, type AcpProviderConfig } from "../../../shared/settings.js";
import { errorText } from "../../../shared/error-text.js";
import { acpChildProcessEnv } from "./acp-client-manager.js";
import { fetchCodexQuota } from "./codex-app-server.js";

const QUOTA_TIMEOUT_MS = 15_000;
const DEFAULT_QUOTA_RETRY_DELAY_MS = 500;
const MAX_OUTPUT_BYTES = 256 * 1024;

function isNonRetryableQuotaError(err: unknown): boolean {
  return /\b(ENOENT|EACCES|EISDIR)\b/i.test(errorText(err));
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export interface AcpQuotaSnapshot {
  groupName: string;
  buckets: AcpQuotaBucketDto[];
}

interface RawAgyBucket {
  id?: unknown;
  name?: unknown;
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
}

interface RawAgyGroup {
  name?: unknown;
  buckets?: unknown;
}

function normalizeResetAt(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function windowSortRank(window: string): number {
  const w = window.trim().toLowerCase();
  if (w === "5h" || w.includes("5")) return 0;
  if (w === "weekly" || w === "7d" || w.includes("week")) return 1;
  return 2;
}

function parseJsonPayload(stdout: string, label = "agy"): Record<string, unknown> {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(`${label} usage returned empty output`);
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to scanning lines in reverse in case CLI emitted spinner/status lines.
    const lines = trimmed.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line.startsWith("{") || !line.endsWith("}")) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // continue scanning
      }
    }
  }
  throw new Error(`${label} usage returned invalid JSON`);
}

/**
 * Parses official `agy usage --json` output and extracts ONLY the first-party
 * Gemini Models quota group (aligned with the agy ACP preset's Gemini-only rule).
 */
export function parseAgyUsageJson(stdout: string): AcpQuotaSnapshot {
  const parsed = parseJsonPayload(stdout);
  if (typeof parsed.status === "string" && parsed.status.toUpperCase() !== "SUCCESS") {
    const detail = typeof parsed.error === "string" && parsed.error.trim() ? `: ${parsed.error.trim()}` : "";
    throw new Error(`agy usage reported status ${parsed.status}${detail}`);
  }
  const command = parsed.command && typeof parsed.command === "object"
    ? (parsed.command as Record<string, unknown>)
    : null;
  const data = command?.data && typeof command.data === "object"
    ? (command.data as Record<string, unknown>)
    : null;
  const rawGroups = Array.isArray(data?.groups) ? (data.groups as RawAgyGroup[]) : [];

  const geminiGroup = rawGroups.find((group) => {
    const name = typeof group?.name === "string" ? group.name.trim().toLowerCase() : "";
    if (name.includes("gemini")) return true;
    const buckets = Array.isArray(group?.buckets) ? (group.buckets as RawAgyBucket[]) : [];
    return buckets.some((b) => typeof b?.id === "string" && b.id.trim().toLowerCase().startsWith("gemini"));
  });

  if (!geminiGroup) {
    throw new Error("Gemini quota group not found in agy usage output");
  }

  const rawBuckets = Array.isArray(geminiGroup.buckets) ? (geminiGroup.buckets as RawAgyBucket[]) : [];
  const buckets: AcpQuotaBucketDto[] = [];
  for (const raw of rawBuckets) {
    const fraction = typeof raw?.remaining_fraction === "number" && Number.isFinite(raw.remaining_fraction)
      ? Math.min(1, Math.max(0, raw.remaining_fraction))
      : null;
    if (fraction === null) continue;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `bucket-${buckets.length}`;
    const win = typeof raw.window === "string" && raw.window.trim() ? raw.window.trim() : id;
    const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : win;
    buckets.push({
      id,
      name,
      window: win,
      remainingFraction: fraction,
      remainingPercent: Math.round(fraction * 100),
      resetAt: normalizeResetAt(raw.reset_time)
    });
  }

  if (buckets.length === 0) {
    throw new Error("No Gemini quota buckets found in agy usage output");
  }

  buckets.sort((a, b) => windowSortRank(a.window) - windowSortRank(b.window));

  return {
    groupName: typeof geminiGroup.name === "string" && geminiGroup.name.trim()
      ? geminiGroup.name.trim()
      : "Gemini Models",
    buckets
  };
}

export interface AgyQuotaProcessLike {
  stdout: Readable | null;
  stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "close", listener: (code: number | null) => void): unknown;
}

export type AgyQuotaSpawner = (
  command: string,
  args: readonly string[],
  options: { stdio: ["ignore", "pipe", "pipe"]; env: NodeJS.ProcessEnv }
) => AgyQuotaProcessLike;

/**
 * Parses official `grok usage --json` output into Mandate's shared ACP quota snapshot.
 *
 * Expected shape:
 * `{ status: "ok", plan: "Plus", period: "weekly", usedPercent: 41.5, resetsAt: "..." }`
 */
export function parseGrokUsageJson(stdout: string): AcpQuotaSnapshot {
  const parsed = parseJsonPayload(stdout, "grok");
  if (typeof parsed.status === "string") {
    const st = parsed.status.trim().toLowerCase();
    if (st && st !== "ok" && st !== "success") {
      const detail =
        typeof parsed.error === "string" && parsed.error.trim()
          ? `: ${parsed.error.trim()}`
          : typeof parsed.message === "string" && parsed.message.trim()
            ? `: ${parsed.message.trim()}`
            : "";
      throw new Error(`grok usage reported status ${parsed.status}${detail}`);
    }
  }

  const usedPct =
    typeof parsed.usedPercent === "number" && Number.isFinite(parsed.usedPercent)
      ? Math.min(100, Math.max(0, parsed.usedPercent))
      : null;
  if (usedPct === null) {
    throw new Error("No usage percentage found in grok usage output");
  }

  const remainingFraction = Math.min(1, Math.max(0, (100 - usedPct) / 100));
  const remainingPercent = Math.round(remainingFraction * 100);
  const rawPeriod = typeof parsed.period === "string" && parsed.period.trim() ? parsed.period.trim() : "weekly";
  const periodLower = rawPeriod.toLowerCase();
  const windowLabel =
    periodLower === "weekly" || periodLower === "7d" || periodLower.includes("week")
      ? "weekly"
      : periodLower === "5h" || periodLower.includes("5")
        ? "5h"
        : rawPeriod;
  const bucketName =
    windowLabel === "weekly"
      ? "Weekly limit"
      : windowLabel === "5h"
        ? "5-hour limit"
        : `${rawPeriod} limit`;

  const plan = typeof parsed.plan === "string" && parsed.plan.trim() ? parsed.plan.trim() : "";
  const groupName = plan ? `Grok ${plan}` : "Grok";

  return {
    groupName,
    buckets: [
      {
        id: `grok-${windowLabel}`,
        name: bucketName,
        window: windowLabel,
        remainingFraction,
        remainingPercent,
        resetAt: normalizeResetAt(parsed.resetsAt)
      }
    ]
  };
}

function runCliUsageJson(
  command: string,
  label: string,
  env: NodeJS.ProcessEnv,
  parse: (stdout: string) => AcpQuotaSnapshot,
  opts: { timeoutMs?: number; spawner?: AgyQuotaSpawner } = {}
): Promise<AcpQuotaSnapshot> {
  const timeoutMs = opts.timeoutMs ?? QUOTA_TIMEOUT_MS;
  const runSpawn: AgyQuotaSpawner = opts.spawner ?? ((cmd, args, options) => spawn(cmd, args, options));

  return new Promise<AcpQuotaSnapshot>((resolve, reject) => {
    const proc = runSpawn(command, ["usage", "--json"], {
      stdio: ["ignore", "pipe", "pipe"],
      env
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(() => reject(new Error(`${label} usage timed out after ${Math.round(timeoutMs / 1000)}s`)));
    }, timeoutMs);
    timer.unref?.();

    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
      }
    });

    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    });

    proc.once("error", (err) => {
      finish(() => reject(new Error(`Failed to run ${command} usage: ${errorText(err)}`)));
    });

    proc.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).slice(-2).join(" | ");
        finish(() =>
          reject(
            new Error(`${command} usage exited with code ${code ?? "unknown"}${detail ? ` (${detail})` : ""}`)
          )
        );
        return;
      }
      try {
        const parsed = parse(stdout);
        finish(() => resolve(parsed));
      } catch (err) {
        finish(() => reject(err));
      }
    });
  });
}

/**
 * Fetches remaining Gemini quota via the official `agy usage --json` CLI
 * subcommand using the provider's configured executable and non-sensitive env.
 */
export async function fetchAgyQuota(
  config: AcpProviderConfig,
  opts: { timeoutMs?: number; spawner?: AgyQuotaSpawner } = {}
): Promise<AcpQuotaSnapshot> {
  if (config.preset !== "agy") {
    throw new Error("Quota lookup is only supported for the Antigravity (agy) ACP preset");
  }
  const command = config.command.trim();
  if (!command) {
    throw new Error("ACP command is not configured");
  }
  return runCliUsageJson(command, "agy", acpChildProcessEnv(config.env), parseAgyUsageJson, opts);
}

/**
 * Fetches remaining subscription quota via the official `grok usage --json`
 * CLI subcommand using the provider's configured executable and env.
 */
export async function fetchGrokQuota(
  config: AcpProviderConfig,
  opts: { timeoutMs?: number; spawner?: AgyQuotaSpawner } = {}
): Promise<AcpQuotaSnapshot> {
  if (config.preset !== "grok") {
    throw new Error("Quota lookup is only supported for the Grok (grok) ACP preset");
  }
  const command = config.command.trim();
  if (!command) {
    throw new Error("ACP command is not configured");
  }
  const env = { ...acpChildProcessEnv(config.env), GROK_DISABLE_AUTOUPDATER: "1" };
  return runCliUsageJson(command, "grok", env, parseGrokUsageJson, opts);
}

/** Fetches subscription quota for any supported ACP/CLI provider (`agy`, `grok`, or Codex `openai`),
 *  retrying once after a brief delay on transient CLI or network failures. */
export async function fetchAcpQuota(
  config: AcpProviderConfig,
  opts: { timeoutMs?: number; spawner?: AgyQuotaSpawner; retryDelayMs?: number } = {}
): Promise<AcpQuotaSnapshot> {
  if (!supportsAcpQuota(config)) {
    throw new Error(`Quota lookup is not supported for ACP preset "${config.preset ?? "custom"}"`);
  }
  if (!config.command.trim()) {
    throw new Error(config.preset === "codex" ? "Codex command is not configured" : "ACP command is not configured");
  }
  const retryDelayMs = opts.retryDelayMs ?? DEFAULT_QUOTA_RETRY_DELAY_MS;
  const runOnce = (): Promise<AcpQuotaSnapshot> => {
    if (config.preset === "codex") {
      return fetchCodexQuota(config, acpChildProcessEnv(config.env), { timeoutMs: opts.timeoutMs });
    }
    if (config.preset === "grok") {
      return fetchGrokQuota(config, opts);
    }
    return fetchAgyQuota(config, opts);
  };
  try {
    return await runOnce();
  } catch (err) {
    if (isNonRetryableQuotaError(err)) throw err;
    await sleep(retryDelayMs);
    return runOnce();
  }
}
