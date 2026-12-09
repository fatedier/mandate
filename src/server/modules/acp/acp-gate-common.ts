import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

export interface MandateCliCommandSpec {
  command: string;
  args: string[];
}

/** Records a verified `SessionStart` hook invocation in `sentinelPath`. */
export function recordSessionStartSentinel(
  rawStdin: string,
  sentinelPath: string,
  allowedEventNames: readonly string[]
): boolean {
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
    if (!allowedEventNames.includes(eventName)) return false;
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

/** Whether a policy gate's `SessionStart` hook actually executed for `sessionId`. */
export function isGateArmedForSession(
  sentinelPath: string | undefined,
  sessionId: string
): boolean {
  const target = sessionId.trim();
  if (!sentinelPath || !target) return false;
  try {
    const raw = fs.readFileSync(sentinelPath, "utf8");
    return raw.split(/\r?\n/).some((line) => line.trim() === target);
  } catch {
    return false;
  }
}

/** Parses the `--session-start-sentinel <path>` flag accepted by ACP gate CLIs. */
export function parseGateSentinelArg(
  argv: string[]
): { ok: true; sentinelPath: string } | { ok: false } {
  try {
    const parsed = parseArgs({
      args: argv,
      options: {
        "session-start-sentinel": { type: "string" }
      },
      strict: true,
      allowPositionals: false
    });
    return { ok: true, sentinelPath: parsed.values["session-start-sentinel"]?.trim() ?? "" };
  } catch {
    return { ok: false };
  }
}

/** Reads an entire UTF-8 stream (stdin or test fixture) into a single string. */
export async function readStreamUtf8(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Builds the argv spec that invokes `mandate <subcommand>` in compiled binaries and dev/test runs. */
export function buildMandateCliCommandSpec(
  subcommand: string,
  extraArgs: readonly string[] = []
): MandateCliCommandSpec {
  const isCompiledBinary = Boolean(process.argv[1]?.startsWith("/$bunfs/"));
  if (isCompiledBinary) {
    return {
      command: process.execPath,
      args: [subcommand, ...extraArgs]
    };
  }
  const serverEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../server.ts");
  return {
    command: process.execPath,
    args: [serverEntry, subcommand, ...extraArgs]
  };
}
