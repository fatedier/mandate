import { expect, test } from "bun:test";
import { testShellRunner } from "./helpers/shell-runner.js";
import { tempDir } from "./helpers/temp.js";

test("a per-call env wins over the login environment", async () => {
  const home = tempDir("md-env-home-");
  const runner = testShellRunner(home);
  const run = await runner.run('printf "%s|%s" "$PATH" "$QUOTED"', { cwd: home, timeoutMs: 5000, env: { PATH: "/custom/bin:/usr/bin:/bin", QUOTED: "it's $HOME" } });
  expect(run.stdout).toBe("/custom/bin:/usr/bin:/bin|it's $HOME");
});

test("strips inherited host TMUX and TMUX_PANE across run, fallback, shellPath, and spawn while preserving TMUX_TMPDIR", async () => {
  const home = tempDir("md-env-tmux-");
  const prevHome = process.env.HOME;
  const prevTmux = process.env.TMUX;
  const prevPane = process.env.TMUX_PANE;
  const prevTmp = process.env.TMUX_TMPDIR;
  process.env.HOME = home;
  process.env.TMUX = "/tmp/tmux-host/default,999,0";
  process.env.TMUX_PANE = "%99";
  process.env.TMUX_TMPDIR = "/tmp/host-tmux-tmpdir";
  try {
    const cmd = 'printf "%s|%s|%s" "${TMUX-unset}" "${TMUX_PANE-unset}" "${TMUX_TMPDIR-unset}"';

    // 1. Snapshot mode (even if captureEnv contained TMUX/TMUX_PANE)
    const snapshotRunner = testShellRunner(home, {
      captureEnv: { HOME: home, PATH: "/usr/bin:/bin", TMUX: "/tmp/captured,1,0", TMUX_PANE: "%1", TMUX_TMPDIR: "/tmp/host-tmux-tmpdir" }
    });
    expect((await snapshotRunner.run(cmd, { cwd: home, timeoutMs: 5000 })).stdout)
      .toBe("unset|unset|/tmp/host-tmux-tmpdir");

    // 2. Login-shell fallback mode (capture fails)
    const fallbackRunner = testShellRunner(home, {
      shell: { path: "/usr/bin/false", type: "bash" },
      fallbackShell: { path: "/bin/bash", type: "bash" }
    });
    expect((await fallbackRunner.run(cmd, { cwd: home, timeoutMs: 5000 })).stdout)
      .toBe("unset|unset|/tmp/host-tmux-tmpdir");

    // 3. Explicit shellPath mode
    expect((await snapshotRunner.run(cmd, { cwd: home, timeoutMs: 5000, shellPath: "/bin/bash" })).stdout)
      .toBe("unset|unset|/tmp/host-tmux-tmpdir");

    // 4. Background spawn mode
    const proc = await snapshotRunner.spawn(cmd, { cwd: home });
    expect(proc).not.toBeNull();
    const chunks: Buffer[] = [];
    proc!.onOutput((b) => chunks.push(b));
    await proc!.exited;
    expect(Buffer.concat(chunks).toString("utf8")).toBe("unset|unset|/tmp/host-tmux-tmpdir");

    // 5. Per-call TMUX_TMPDIR override works cleanly without TMUX shadowing it
    expect((await snapshotRunner.run(cmd, { cwd: home, timeoutMs: 5000, env: { TMUX_TMPDIR: "/tmp/isolated-stage" } })).stdout)
      .toBe("unset|unset|/tmp/isolated-stage");
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevTmux === undefined) delete process.env.TMUX; else process.env.TMUX = prevTmux;
    if (prevPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = prevPane;
    if (prevTmp === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = prevTmp;
  }
});
