import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

// Real-tmux Docker E2E test for offline `mandate tmux save / snapshots / restore`:
// verifies 3-pane split ordering (A/B/C), preserved window indices with gaps,
// dim passive banner rendering, SQLite metadata + restore hints, idempotency,
// and zero command execution in an isolated TMUX_TMPDIR.

const BINARY = process.env.MANDATE_BINARY ?? path.join(process.cwd(), "bin", "mandate");
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mandate-e2e-tmux-rec-"));

function isolatedEnv(tmuxTmp: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TMUX_TMPDIR: tmuxTmp };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

afterAll(() => {
  fs.rmSync(workRoot, { recursive: true, force: true });
});

test("mandate tmux save & restore preserves 3-pane order (A/B/C), window index gaps, banner, and never auto-executes", () => {
  const dataDir = path.join(workRoot, "data");
  const dirA = path.join(workRoot, "dir-a");
  const dirB = path.join(workRoot, "dir-b");
  const dirC = path.join(workRoot, "dir-c");
  const sentinel = path.join(workRoot, "must-not-run");
  const tmuxTmp = path.join(workRoot, "tmux-tmp");
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(dirC, { recursive: true });
  fs.mkdirSync(tmuxTmp, { recursive: true, mode: 0o700 });

  const env = isolatedEnv(tmuxTmp);
  const t = (...args: string[]) => {
    const res = spawnSync("tmux", args, { encoding: "utf8", timeout: 4000, env });
    if (res.status !== 0) throw new Error(`tmux ${args.join(" ")}: ${res.stderr}`);
    return res.stdout.trim();
  };
  const runMandate = (args: string[]) =>
    spawnSync(BINARY, args, { encoding: "utf8", timeout: 10_000, env });

  try {
    // Build a 3-pane window at index 3 (A/B/C) and a second window at index 6.
    t("new-session", "-d", "-x", "240", "-y", "80", "-s", "demo", "-n", "editor", "-c", dirA);
    t("move-window", "-s", "=demo:0", "-t", "=demo:3");
    t("split-window", "-d", "-h", "-t", "=demo:3", "-c", dirB);
    const secondPane = t("list-panes", "-t", "=demo:3", "-F", "#{pane_id}").split("\n")[1]!;
    t("split-window", "-d", "-h", "-t", secondPane, "-c", dirC);
    t("new-window", "-d", "-t", "=demo:6", "-n", "ops", "-c", dirC);

    const saveRes = runMandate(["tmux", "save", "--data-dir", dataDir]);
    expect(saveRes.status).toBe(0);
    expect(saveRes.stdout).toContain("Saved snapshot snap_");

    // Inject a shell-metacharacter command into pane 0 to verify passive-only display.
    const db = new Database(path.join(dataDir, "mandate.db"));
    const row = db.prepare(`select id, payload_json from tmux_snapshots order by created_at desc limit 1`).get() as { id: string; payload_json: string };
    const sessions = JSON.parse(row.payload_json) as Array<{ windows: Array<{ panes: Array<Record<string, unknown>> }> }>;
    const injectedCmd = `touch ${sentinel}; $(touch ${sentinel})`;
    sessions[0]!.windows[0]!.panes[0]!.lastCommand = injectedCmd;
    sessions[0]!.windows[0]!.panes[0]!.resumeCommand = injectedCmd;
    sessions[0]!.windows[0]!.panes[0]!.commandKind = "process";
    db.prepare(`update tmux_snapshots set payload_json = ? where id = ?`).run(JSON.stringify(sessions), row.id);
    db.close();

    // Crash tmux completely and wait until the old server finishes tearing down its socket.
    spawnSync("tmux", ["kill-server"], { timeout: 3000, env });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const check = spawnSync("tmux", ["list-sessions"], { encoding: "utf8", timeout: 1000, env });
      if (check.status !== 0 && /no server running|No such file/i.test(check.stderr)) break;
      Bun.sleepSync(50);
    }

    // Restore offline via compiled CLI.
    const restoreRes = runMandate(["tmux", "restore", "--data-dir", dataDir]);
    expect({ status: restoreRes.status, stdout: restoreRes.stdout, stderr: restoreRes.stderr }).toMatchObject({ status: 0 });
    expect(restoreRes.stdout).toContain("1 session(s), 2 window(s), 4 pane(s)");

    // Verify exact window indices (3 and 6).
    const winIndices = t("list-windows", "-t", "=demo", "-F", "#{window_index}:#{window_name}").split("\n");
    expect(winIndices).toEqual(["3:editor", "6:ops"]);

    // Verify exact 3-pane order (dirA, dirB, dirC).
    const paneRows = t("list-panes", "-t", "=demo:3", "-F", "#{pane_id}|#{pane_current_path}").split("\n");
    expect(paneRows.map((line) => line.split("|")[1])).toEqual([dirA, dirB, dirC]);

    // Verify zero execution and banner printed in pane 0.
    Bun.sleepSync(300);
    expect(fs.existsSync(sentinel)).toBe(false);
    const firstPaneId = paneRows[0]!.split("|")[0]!;
    const captured = t("capture-pane", "-t", firstPaneId, "-p", "-S", "-50").replace(/\n/g, "");
    expect(captured).toContain("[mandate] restored demo:3.");
    expect(captured).toContain(`[mandate] last cmd: ${injectedCmd}`);

    // Re-running restore is idempotent.
    const again = runMandate(["tmux", "restore", "--data-dir", dataDir]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("skipped 1 existing");
  } finally {
    spawnSync("tmux", ["kill-server"], { timeout: 3000, env });
  }
});
