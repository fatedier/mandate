import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { monitorRunnerFrom } from "../src/server/modules/agent/command-monitor-manager.js";
import { testShellRunner } from "./helpers/shell-runner.js";

// An isolated runner, never the module default: that one captures the
// developer's real login shell and writes into the real data dir.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "md-cmon-real-home-"));
const runner = monitorRunnerFrom(testShellRunner(home));
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

test("a shell that cannot start says so, however small the output cap", async () => {
  const missing = testShellRunner(home, { shell: { path: "/no/such/bash", type: "bash" } });
  const result = await missing.run("true", { cwd: "/tmp", timeoutMs: 5000, maxOutputBytes: 0, keepTail: true });
  expect(result.exitCode).toBe(-1);
  expect(result.stderr).toContain("/no/such/bash");
});

// A check whose tool rejects a flag. Its
// error is on stderr, and a pipe into grep -q makes the pipeline's status
// grep's: exit 1, nothing on stdout, as "not yet" would be.
test("a real shell keeps a piped check's error on stderr, apart from its empty stdout", async () => {
  const result = await runner.run("sh -c 'echo \"Unknown flag: --jq\" >&2; exit 1' | grep -q success", { cwd: "/tmp", timeoutMs: 10_000 });
  expect([result.exitCode, result.stdout, result.stderr.trim()]).toEqual([1, "", "Unknown flag: --jq"]);
});
