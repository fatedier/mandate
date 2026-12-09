import type { ChildProcess } from "node:child_process";

export const ACP_MAX_STDERR_LINES = 30;
export const ACP_PROBE_TIMEOUT_MS = 25_000;
export const ACP_INIT_TIMEOUT_MS = 25_000;
export const ACP_SESSION_OP_TIMEOUT_MS = 30_000;

/** Continuously drains a child process's stderr into a bounded ring buffer of non-empty lines. */
export function drainProcessStderr(
  proc: ChildProcess,
  tail: string[],
  maxLines = ACP_MAX_STDERR_LINES
): void {
  const stderr = proc.stderr;
  if (!stderr) return;
  let buf = "";
  stderr.setEncoding("utf8");
  stderr.on("data", (chunk: string) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > maxLines) tail.shift();
    }
  });
  stderr.on("end", () => {
    if (buf.trim()) {
      tail.push(buf.trim());
      if (tail.length > maxLines) tail.shift();
    }
  });
  stderr.on("error", () => {});
}
