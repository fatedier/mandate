import { expect, test } from "bun:test";
import { getRawTmuxState, listProcessesForTtys } from "../src/server/platform/tmux/tmux-state.js";
import { createPaneCaptureCache } from "../src/server/platform/tmux/pane-capture-cache.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";

// The poll captures a pane again only when tmux says its window had output
// since the last capture, or something about the pane itself changed; else
// it keeps what it captured. tmux sets a window's activity time (to the
// second) on every chunk of pane output. A minute at most passes between two
// captures of any pane, and a change found then that tmux did not report as
// activity makes the poll stop trusting it: every pane, every poll, again.

interface FakePane { id: string; windowId: string; width: number; height: number; command: string; path: string; pid: number; history: number; text: string; processes?: string[] }

function fakeTmux() {
  const activity = new Map<string, number>();
  const panes: FakePane[] = [];
  const captures = new Map<string, number>();
  let beforeCapture: ((paneId: string) => void) | null = null;
  const render = (format: string, vars: Record<string, string | number>) =>
    format.replace(/#\{([a-z_]+)\}/g, (_, name: string) => String(vars[name] ?? ""));
  const windowVars = (windowId: string) => ({
    session_name: "s", window_id: windowId, window_index: windowId.slice(1), window_name: `w${windowId.slice(1)}`, window_active: "1",
    window_panes: panes.filter((p) => p.windowId === windowId).length, window_layout: "", window_zoomed_flag: "0", window_activity: activity.get(windowId) ?? 0
  });
  const paneVars = (p: FakePane) => ({
    ...windowVars(p.windowId), pane_id: p.id, pane_index: 0, pane_active: "1", pane_current_path: p.path, pane_current_command: p.command,
    pane_title: "", pane_pid: p.pid, pane_tty: `/dev/tty_${p.id.slice(1)}`, pane_width: p.width, pane_height: p.height, history_size: p.history
  });
  const ok = (stdout: string) => ({ status: 0, signal: null, stdout, stderr: "" });
  const client: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_command: string, args: string[]) => {
        const format = args.includes("-F") ? args[args.indexOf("-F") + 1]! : args[args.length - 1]!;
        const target = args[args.indexOf("-t") + 1];
        switch (args[0]) {
          case "list-sessions": return ok(render(format, { session_name: "s", session_windows: activity.size, session_attached: 0, session_created_string: "" }));
          case "list-windows": return ok([...activity.keys()].map((id) => render(format, windowVars(id))).join("\n"));
          case "list-panes": return ok(panes.map((p) => render(format, paneVars(p))).join("\n"));
          case "capture-pane": {
            captures.set(target!, (captures.get(target!) ?? 0) + 1);
            beforeCapture?.(target!);
            return ok(panes.find((p) => p.id === target)!.text);
          }
          case "display-message": return ok(render(format, paneVars(panes.find((p) => p.id === target)!)));
          default: {
            // ps -t <tty>: the processes the test put on that pane's terminal.
            const tty = args[args.indexOf("-t") + 1];
            const pane = panes.find((p) => `tty_${p.id.slice(1)}` === tty);
            return ok((pane?.processes ?? []).join("\n"));
          }
        }
      }
    }
  } as unknown as TmuxClient;
  return { activity, panes, captures, client, onCapture: (fn: ((paneId: string) => void) | null) => { beforeCapture = fn; } };
}

/** A tmux with one window of one pane, quiet for a while; a cache on a clock of the test's. */
function scene() {
  const tmux = fakeTmux();
  let now = 1_800_000_000_000;
  const cache = createPaneCaptureCache({ now: () => now });
  tmux.activity.set("@1", Math.floor(now / 1000) - 120);
  tmux.panes.push({ id: "%1", windowId: "@1", width: 80, height: 24, command: "codex", path: "/work", pid: 101, history: 40, text: "ready\n" });
  const poll = (options: { forceWindowIds?: string[]; lines?: number } = {}) =>
    getRawTmuxState(options.lines ?? 20, { captureCache: cache, ...(options.forceWindowIds ? { forceWindowIds: options.forceWindowIds } : {}) }, tmux.client);
  return { ...tmux, cache, poll, pane: tmux.panes[0]!, advance: (ms: number) => { now += ms; }, second: () => Math.floor(now / 1000) };
}

test("a window asked for now is captured whatever its activity, and a new pane at once", async () => {
  const s = scene();
  await s.poll();
  s.advance(5000);
  await s.poll({ forceWindowIds: ["@1"] });
  expect(s.captures.get("%1")).toBe(2);
  s.panes.push({ id: "%2", windowId: "@1", width: 80, height: 24, command: "codex", path: "/work", pid: 102, history: 0, text: "second\n" });
  s.advance(5000);
  await s.poll();
  expect([s.captures.get("%1"), s.captures.get("%2")]).toEqual([2, 1]);
});

test("unexplained changes far apart are each let pass", async () => {
  const s = scene();
  await s.poll();
  for (let i = 0; i < 3; i++) {
    s.advance(11 * 60_000);
    s.pane.text = `odd change ${i}\n`;
    await s.poll();
    expect(s.cache.trustActivity).toBe(true);
  }
});

test("without a cache every pane is captured on every poll, and the state carries no new fields", async () => {
  const tmux = fakeTmux();
  tmux.activity.set("@1", 0);
  tmux.panes.push({ id: "%1", windowId: "@1", width: 80, height: 24, command: "codex", path: "/work", pid: 101, history: 40, text: "ready\n" });
  await getRawTmuxState(20, {}, tmux.client);
  const state = await getRawTmuxState(20, {}, tmux.client);
  expect(tmux.captures.get("%1")).toBe(2);
  expect(state.panes[0]).not.toHaveProperty("historySize");
  expect(state.windows[0]).not.toHaveProperty("windowActivity");
});

test("a kept pane's processes are still read on every poll: a child can end without output", async () => {
  const s = scene();
  s.pane.processes = ["101 1 Ss codex", "202 101 R+ cargo test"];
  expect((await s.poll()).panes[0]!.foregroundProcesses.map((p) => p.pid)).toEqual([202]);
  s.pane.processes = ["101 1 S+ codex"];
  s.advance(5000);
  const later = await s.poll();
  expect(s.captures.get("%1")).toBe(1);
  expect(later.panes[0]!.foregroundProcesses.map((p) => p.pid)).toEqual([101]);
});

test("listProcessesForTtys batches multiple ttys into one ps call and falls back per tty if a batch fails", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const client = {
    socketArgs: [],
    runner: {
      async run(command: string, args: string[]) {
        calls.push({ command, args });
        if (args[1] === "ttys001,pts/3") {
          return {
            status: 0,
            signal: null,
            stdout: [
              "s001 101 100 Ss+ -zsh",
              "pts/3 202 200 S+ vim file.ts"
            ].join("\n"),
            stderr: ""
          };
        }
        if (args[1] === "ttys001,ttys999") {
          return { status: 1, signal: null, stdout: "", stderr: "ps: /dev/ttys999: No such file or directory" };
        }
        if (args[1] === "ttys001") {
          return { status: 0, signal: null, stdout: "101 100 Ss+ -zsh\n", stderr: "" };
        }
        return { status: 1, signal: null, stdout: "", stderr: "missing" };
      }
    }
  };

  // Happy path: 1 batched ps call covers macOS BSD short tty (`s001`) and Linux `/dev/pts/3`.
  const batched = await listProcessesForTtys(["/dev/ttys001", "/dev/pts/3"], client);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({ command: "ps", args: ["-t", "ttys001,pts/3", "-o", "tty=,pid=,ppid=,stat=,command="] });
  expect(batched.get("ttys001")?.map((p) => p.command)).toEqual(["-zsh"]);
  expect(batched.get("pts/3")?.map((p) => p.command)).toEqual(["vim file.ts"]);

  // Fallback path: dead tty fails batch ps -> falls back per tty so live tty still reports processes.
  calls.length = 0;
  const fallback = await listProcessesForTtys(["/dev/ttys001", "/dev/ttys999"], client);
  expect(calls.length).toBe(3);
  expect(fallback.get("ttys001")?.map((p) => p.command)).toEqual(["-zsh"]);
  expect(fallback.get("ttys999")).toEqual([]);
});
