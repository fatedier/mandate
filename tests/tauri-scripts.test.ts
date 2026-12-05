import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const RUN_LIMIT_MS = 20_000;
// An empty directory as the whole PATH: a machine without Rust installed.
const noTools = mkdtempSync(path.join(os.tmpdir(), "mandate-no-rust-"));
afterAll(() => {
  rmSync(noTools, { recursive: true, force: true });
});

async function runWithoutRust(script: string) {
  const env: Record<string, string | undefined> = { ...process.env, PATH: noTools };
  // Tauri passes the target in these when it runs a script; a direct run has none.
  for (const key of Object.keys(env)) {
    if (key.startsWith("TAURI_ENV_")) delete env[key];
  }
  const child = Bun.spawn([process.execPath, script], { cwd: repoRoot, env, stdout: "pipe", stderr: "pipe" });
  const limit = setTimeout(() => child.kill(), RUN_LIMIT_MS);
  try {
    const [stderr, status] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    return { stderr, status };
  } finally {
    clearTimeout(limit);
  }
}

describe("desktop build scripts on a machine without Rust", () => {
  for (const script of ["src-tauri/scripts/tauri-build.ts", "src-tauri/scripts/prepare-sidecar.ts"]) {
    test(`${path.basename(script)} stops with how to install Rust`, async () => {
      const { stderr, status } = await runWithoutRust(script);
      expect(status).toBe(1);
      expect(stderr).toContain("rustc was not found");
      expect(stderr).toContain("https://rustup.rs");
      expect(stderr).not.toContain("ShellError");
    });
  }
});
