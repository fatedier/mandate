import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { PassThrough } from "node:stream";
import { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { createTerminalFrameWriter } from "../src/client/hooks/terminal/terminal-frames.js";
import { TmuxPipeManager } from "../src/server/runtime/runtimes/tmux-pipe-manager.js";
import { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { TMUX_FIELD_SEP } from "../src/server/runtime/runtimes/tmux-runtime-constants.js";
import type { CommandResult } from "../src/server/platform/process/command-runner.js";
import { getLogLevel, setLogLevel } from "../src/server/platform/logger.js";
import { tempDir } from "./helpers/temp.js";

const done = (status: number): CommandResult => ({ status, signal: null, stdout: "", stderr: "" });


/** A re-arm tmux refuses is logged as one: with tmux's words, or its status
 *  when it says nothing, and the failure named once. */
test("a re-arm that tmux refuses without a word is logged once, with its status", async () => {
  const dir = tempDir("md-pipe-rearm-");
  // A plain file stands in for the fifo: its reader ends at once, as when
  // tmux stops the pipe, and a re-arm follows.
  const fifoRunner = { run: async (_binary: string, args: string[]) => { fs.writeFileSync(args[0]!, ""); return done(0); } };
  let arms = 0;
  const runner = { run: async (_binary: string, args: string[]) => done(args.includes("-O") && ++arms > 1 ? 1 : 0) };
  const lines: string[] = [];
  const logged = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  const oldLevel = getLogLevel();
  setLogLevel("error");
  const manager = new TmuxPipeManager({ tmuxClient: { socketArgs: [], runner }, pipeDir: dir, pipePrefix: "mandate-pipe-rearm", fifoRunner });
  try {
    await manager.attachTerminalClient("%1", { readyState: 1, send() {}, close() {} } as never);
    const deadline = Date.now() + 5000;
    while (arms < 2 && Date.now() < deadline) await Bun.sleep(10);
    await Bun.sleep(20);
    expect(lines.filter((line) => line.includes("terminal pipe %1"))).toEqual(["[mandate] terminal pipe %1: tmux pipe-pane rearm failed: status 1"]);
  } finally {
    await manager.disposeAll();
    logged.mockRestore();
    setLogLevel(oldLevel);
  }
});

test("synchronized output (DECSET 2026) split across pipe reads is held until its closing sequence and sent as one frame", async () => {
  const dir = tempDir("md-pipe-sync-");
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const fifoRunner = { run: async () => done(0) };
  const runner = { run: async () => done(0) };
  const sent: string[] = [];
  const ws = {
    readyState: 1,
    send(data: Uint8Array) { sent.push(Buffer.from(data).toString("utf8")); },
    close() {}
  };
  const manager = new TmuxPipeManager({ tmuxClient: { socketArgs: [], runner }, pipeDir: dir, pipePrefix: "mandate-pipe-sync", fifoRunner });
  try {
    await manager.attachTerminalClient("%1", ws as never);
    // Plain output and a self-contained synchronized block go out at once.
    stream.write(Buffer.from("plain"));
    stream.write(Buffer.from("\u001b[?2026hquick\u001b[?2026l"));
    expect(sent).toEqual(["plain", "\u001b[?2026hquick\u001b[?2026l"]);
    expect(manager.isPaneSyncing("%1")).toBe(false);

    // A multi-read synchronized rebuild (including an end marker split across
    // two reads) stays held until the closing \x1b[?2026l arrives, then goes
    // out as a single combined frame.
    stream.write(Buffer.from("\u001b[?2026h\u001b[2J\u001b[3J\u001b[Hline 1\r\n"));
    stream.write(Buffer.from("line 2\r\n"));
    stream.write(Buffer.from("line 3\u001b[?20"));
    expect(manager.isPaneSyncing("%1")).toBe(true);
    expect(sent).toHaveLength(2);

    stream.write(Buffer.from("26l"));
    expect(manager.isPaneSyncing("%1")).toBe(false);
    expect(sent).toEqual([
      "plain",
      "\u001b[?2026hquick\u001b[?2026l",
      "\u001b[?2026h\u001b[2J\u001b[3J\u001b[Hline 1\r\nline 2\r\nline 3\u001b[?2026l"
    ]);

    // Pausing or muting a live viewer mid-synchronized-block flushes the bytes
    // that arrived while the viewer was still live (so input-mode escapes such
    // as bracketed paste are not dropped), while suppressing bytes that arrive
    // after the pause/mute.
    stream.write(Buffer.from("\u001b[?2026h\u001b[?2004hlive-before-pause"));
    manager.pauseTerminalClientOutput("%1", ws as never);
    expect(sent.at(-1)).toBe("\u001b[?2026h\u001b[?2004hlive-before-pause");
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.write(Buffer.from("while-paused"));
    manager.resumeTerminalClientOutput("%1", ws as never);
    stream.write(Buffer.from("after-resume\u001b[?2026l"));
    expect(manager.isPaneSyncing("%1")).toBe(false);
    expect(sent.slice(-2)).toEqual(["\u001b[?2026h\u001b[?2004hlive-before-pause", "after-resume\u001b[?2026l"]);

    stream.write(Buffer.from("\u001b[?2026h\u001b[?2004hlive-before-mute"));
    manager.muteTerminalClient(ws as never);
    expect(sent.at(-1)).toBe("\u001b[?2026h\u001b[?2004hlive-before-mute");
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.write(Buffer.from("while-muted"));
    manager.unmuteTerminalClient(ws as never);
    stream.write(Buffer.from("after-unmute\u001b[?2026l"));
    expect(manager.isPaneSyncing("%1")).toBe(false);
    expect(sent.slice(-2)).toEqual(["\u001b[?2026h\u001b[?2004hlive-before-mute", "after-unmute\u001b[?2026l"]);

    // Holding a paused viewer's output for a snapshot flushes any earlier
    // synchronized bytes first (discarded while paused) so only bytes written
    // during the snapshot are released after it, while keeping the pane marked
    // as syncing until the closing \x1b[?2026l arrives.
    manager.pauseTerminalClientOutput("%1", ws as never);
    stream.write(Buffer.from("\u001b[?2026hbefore-snapshot"));
    manager.holdTerminalClientOutput("%1", ws as never);
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.write(Buffer.from("during-snapshot"));
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.write(Buffer.from("\u001b[?2026l"));
    expect(manager.isPaneSyncing("%1")).toBe(false);
    manager.releaseTerminalClientOutput("%1", ws as never);
    expect(sent.at(-1)).toBe("during-snapshot\u001b[?2026l");

    // A second viewer attaching mid-synchronized-block never receives the
    // bytes buffered before it joined ahead of its initial capture, while the
    // existing unpaused viewer still receives them, and `isPaneSyncing` stays
    // true until the closing \x1b[?2026l arrives.
    manager.resumeTerminalClientOutput("%1", ws as never);
    const sent2: string[] = [];
    const ws2 = {
      readyState: 1,
      send(data: Uint8Array) { sent2.push(Buffer.from(data).toString("utf8")); },
      close() {}
    };
    stream.write(Buffer.from("\u001b[?2026hbefore-second-viewer"));
    await manager.attachTerminalClient("%1", ws2 as never);
    expect(manager.isPaneSyncing("%1")).toBe(true);
    manager.holdTerminalClientOutput("%1", ws2 as never);
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.write(Buffer.from("after-second-viewer"));
    expect(sent2).toEqual([]);
    stream.write(Buffer.from("\u001b[?2026l"));
    expect(manager.isPaneSyncing("%1")).toBe(false);
    manager.releaseTerminalClientOutput("%1", ws2 as never);
    expect(sent2).toEqual(["after-second-viewer\u001b[?2026l"]);
    expect(sent.slice(-2)).toEqual(["\u001b[?2026hbefore-second-viewer", "after-second-viewer\u001b[?2026l"]);

    // Holding an already-attached unpaused viewer (Refresh) flushes pre-refresh
    // synchronized bytes to it before holding post-refresh bytes, so input-mode
    // escapes sent before the refresh are not lost.
    stream.write(Buffer.from("\u001b[?2026h\u001b[?2004hbefore-refresh"));
    manager.holdTerminalClientOutput("%1", ws2 as never);
    expect(sent2.at(-1)).toBe("\u001b[?2026h\u001b[?2004hbefore-refresh");
    stream.write(Buffer.from("during-refresh\u001b[?2026l"));
    manager.releaseTerminalClientOutput("%1", ws2 as never);
    expect(sent2.at(-1)).toBe("during-refresh\u001b[?2026l");

    // A single read that closes one synchronized block and opens the next
    // flushes the completed block immediately while holding the new one.
    const countBeforeBackToBack = sent2.length;
    stream.write(Buffer.from("\u001b[?2026hframe-1"));
    stream.write(Buffer.from("-end\u001b[?2026l\u001b[?2026hframe-2"));
    expect(sent2.slice(countBeforeBackToBack)).toEqual(["\u001b[?2026hframe-1-end\u001b[?2026l"]);
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.write(Buffer.from("-done\u001b[?2026l"));
    expect(sent2.slice(countBeforeBackToBack)).toEqual([
      "\u001b[?2026hframe-1-end\u001b[?2026l",
      "\u001b[?2026hframe-2-done\u001b[?2026l"
    ]);
    expect(manager.isPaneSyncing("%1")).toBe(false);

    // An unclosed synchronized block when the pipe stream ends is flushed on
    // EOF rather than dropped.
    stream.write(Buffer.from("\u001b[?2026htrailing"));
    expect(manager.isPaneSyncing("%1")).toBe(true);
    stream.end();
    await Bun.sleep(10);
    expect(manager.isPaneSyncing("%1")).toBe(false);
    expect(sent.at(-1)).toBe("\u001b[?2026htrailing");
  } finally {
    stream.destroy();
    await manager.disposeAll();
    readSpy.mockRestore();
  }
});

test("a fitted viewer arms the output pipe before resizing tmux so a DECSET 2026 redraw emitted on resize is not missed", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let pipeArmed = false;
  let screenBody = "before";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      let stdout = "";
      if (args[0] === "display-message") {
        stdout = args.at(-1)?.includes("window_layout")
          ? ["@1", "layout", "1", "80", "24"].join(TMUX_FIELD_SEP)
          : "0 0 0";
      } else if (args[0] === "list-panes") {
        stdout = ["%1", "1"].join(TMUX_FIELD_SEP);
      } else if (args[0] === "pipe-pane" && args.includes("-O")) {
        pipeArmed = true;
      } else if (args[0] === "resize-window") {
        // The TUI starts its synchronized clear immediately upon resize-window.
        screenBody = "";
        if (pipeArmed) stream.write(Buffer.from("\u001b[?2026h\u001b[2J\u001b[H"));
        setTimeout(() => {
          screenBody = "settled-after-sync";
          if (pipeArmed) stream.write(Buffer.from("settled-after-sync\u001b[?2026l"));
        }, 60);
      } else if (args[0] === "capture-pane") {
        stdout = `${screenBody}\n`;
      }
      return { status: 0, signal: null, stdout, stderr: "" };
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 10, sampleMs: 10 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const frames: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      frames.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 100, rows: 30 }, { fit: true });
    await handle.ready;
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain("settled-after-sync");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("a fitted viewer whose pipe hits EOF while the resize settles waits for the re-arm before taking its first paint", async () => {
  const streams = [new PassThrough(), new PassThrough()];
  let opened = 0;
  const readSpy = spyOn(fs, "createReadStream").mockImplementation(() => streams[opened++]! as unknown as fs.ReadStream);
  let arms = 0;
  let screenBody = "settled";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      let stdout = "";
      if (args[0] === "display-message") {
        stdout = args.at(-1)?.includes("window_layout")
          ? ["@1", "layout", "1", "80", "24"].join(TMUX_FIELD_SEP)
          : "0 0 0";
      } else if (args[0] === "list-panes") {
        stdout = ["%1", "1"].join(TMUX_FIELD_SEP);
      } else if (args[0] === "pipe-pane" && args.includes("-O")) {
        arms += 1;
        if (arms === 2) screenBody = "after-rearm";
      } else if (args[0] === "resize-window") {
        // The first pipe reader hits EOF while the resize is settling.
        setImmediate(() => streams[0]!.end());
      } else if (args[0] === "capture-pane") {
        stdout = `${screenBody}\n`;
      }
      return { status: 0, signal: null, stdout, stderr: "" };
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 5, sampleMs: 5 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const frames: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      frames.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 100, rows: 30 }, { fit: true });
    await handle.ready;
    expect(arms).toBe(2);
    expect(frames[0]).toContain("after-rearm");
    handle.detach();
  } finally {
    for (const s of streams) s.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("refitting an attached viewer pauses live pipe output before querying tmux window state", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let refitting = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      let stdout = "";
      if (args[0] === "display-message") {
        if (args.at(-1)?.includes("window_layout")) {
          if (refitting) stream.write(Buffer.from("stale-width-during-query"));
          stdout = ["@1", "layout", "1", "100", "24"].join(TMUX_FIELD_SEP);
        } else {
          stdout = "0 0 0";
        }
      } else if (args[0] === "list-panes") {
        stdout = ["%1", "1"].join(TMUX_FIELD_SEP);
      } else if (args[0] === "capture-pane") {
        stdout = refitting ? "fitted\n" : "initial\n";
      }
      return { status: 0, signal: null, stdout, stderr: "" };
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 5, sampleMs: 5 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 100, rows: 24 });
    await handle.ready;
    received.length = 0;
    refitting = true;
    await handle.handleMessage(JSON.stringify({ type: "fit", enabled: true, cols: 40, rows: 16 }));
    for (let i = 0; i < 30 && received.length === 0; i += 1) await Bun.sleep(5);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("fitted");
    expect(received.join("")).not.toContain("stale-width-during-query");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("high-volume output bursts are suppressed and coalesced into a single capturePaneRefresh with viewer historyRows", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const captureStarts: string[] = [];
  let screenBody = "initial-screen";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      let stdout = "";
      if (args[0] === "display-message") {
        stdout = "0 0 0";
      } else if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        captureStarts.push(sIdx >= 0 ? args[sIdx + 1]! : "none");
        stdout = `${screenBody}\n`;
      }
      return { status: 0, signal: null, stdout, stderr: "" };
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 75, rows: 40 }, { historyRows: 500 });
    await handle.ready;
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("initial-screen");

    // Normal output below threshold flows through immediately as raw bytes.
    stream.write(Buffer.from("small-update"));
    expect(received.at(-1)).toBe("small-update");

    // A massive burst (e.g. heavy TUI resize redraw) exceeds threshold:
    // raw flood chunks are dropped while tmux absorbs them locally, and a
    // single clean capturePaneRefresh with the viewer's 500-row history is
    // sent once the burst quiets down.
    received.length = 0;
    captureStarts.length = 0;
    screenBody = "after-10mb-redraw";
    stream.write(Buffer.from("X".repeat(200)));
    stream.write(Buffer.from("Y".repeat(200)));
    stream.write(Buffer.from("Z".repeat(200)));
    expect(received).toEqual([]);

    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("after-10mb-redraw");
    expect(received[0]).not.toContain("XXXX");
    expect(captureStarts).toEqual(["-500"]);

    // After recovery, normal live streaming resumes immediately.
    stream.write(Buffer.from("post-burst-live"));
    expect(received.at(-1)).toBe("post-burst-live");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("oversized DECSET 2026 synchronized redraw is coalesced to a snapshot after its closing marker", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let screenBody = "before-sync";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: `${screenBody}\n`, stderr: "" };
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 20, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 75, rows: 40 }, { historyRows: 500 });
    await handle.ready;
    received.length = 0;

    // Open a large DECSET 2026 frame: exceeds threshold, stays syncing until
    // closing \x1b[?2026l, never flushes raw megabytes to the viewer.
    stream.write(Buffer.from(`\u001b[?2026h${"A".repeat(180)}`));
    await Bun.sleep(40);
    // Still inside open sync block: quiet timer waits for \x1b[?2026l.
    expect(received).toEqual([]);

    screenBody = "after-sync-burst";
    stream.write(Buffer.from(`${"B".repeat(180)}\u001b[?2026l`));
    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("after-sync-burst");
    expect(received[0]).not.toContain("AAAA");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("sustained continuous flood sends periodic visible-only progress snapshots, then full history once quiet", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const captureStarts: string[] = [];
  let frameNum = 0;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        captureStarts.push(sIdx >= 0 ? args[sIdx + 1]! : "none");
        return { status: 0, signal: null, stdout: `progress-${++frameNum}\n`, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 100, quietMs: 40, maxWaitMs: 60 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 75, rows: 40 }, { historyRows: 500 });
    await handle.ready;
    received.length = 0;
    captureStarts.length = 0;

    // Continuously flood every 15ms for ~110ms (longer than maxWaitMs=60ms,
    // never quiet for quietMs=40ms).
    for (let i = 0; i < 8; i += 1) {
      stream.write(Buffer.from("F".repeat(150)));
      await Bun.sleep(15);
    }
    // Wait for final quiet snapshot after flood stops.
    const deadline = Date.now() + 2000;
    while (!captureStarts.includes("-500") && Date.now() < deadline) await Bun.sleep(10);

    // At least one visible-only progress snapshot ("0") during the flood,
    // followed by the final full-history snapshot ("-500") once quiet.
    expect(captureStarts[0]).toBe("0");
    expect(captureStarts.at(-1)).toBe("-500");
    expect(received.every((frame) => !frame.includes("FFFF"))).toBe(true);
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("a fitted viewer whose resize triggers a heavy output burst never receives raw flood bytes and paints after the burst settles", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let pipeArmed = false;
  let screenBody = "before-resize";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      let stdout = "";
      if (args[0] === "display-message") {
        stdout = args.at(-1)?.includes("window_layout")
          ? ["@1", "layout", "1", "173", "42"].join(TMUX_FIELD_SEP)
          : "0 0 0";
      } else if (args[0] === "list-panes") {
        stdout = ["%1", "1"].join(TMUX_FIELD_SEP);
      } else if (args[0] === "pipe-pane" && args.includes("-O")) {
        pipeArmed = true;
      } else if (args[0] === "resize-window") {
        // Simulate agy dumping a heavy resize redraw in chunks.
        screenBody = "mid-redraw-garbage";
        if (pipeArmed) stream.write(Buffer.from("R".repeat(250)));
        setTimeout(() => {
          if (pipeArmed) stream.write(Buffer.from("R".repeat(250)));
        }, 25);
        setTimeout(() => {
          screenBody = "settled-75-cols";
          if (pipeArmed) stream.write(Buffer.from("R".repeat(250)));
        }, 50);
      } else if (args[0] === "capture-pane") {
        stdout = `${screenBody}\n`;
      }
      return { status: 0, signal: null, stdout, stderr: "" };
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 10, sampleMs: 10 },
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 30, maxWaitMs: 400 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const frames: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      frames.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 75, rows: 41 }, { fit: true, historyRows: 500 });
    await handle.ready;
    expect(frames).toHaveLength(1);
    expect(frames[0]).toContain("settled-75-cols");
    expect(frames.every((f) => !f.includes("RRRR"))).toBe(true);
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("terminal input/protocol mode changes inside suppressed burst chunks (including split sequences) are replayed after recovery", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: "recovered-screen\n", stderr: "" };
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { historyRows: 500 });
    await handle.ready;
    // Enable bracketed paste and mouse tracking before the flood.
    stream.write(Buffer.from("\u001b[?2004h\u001b[?1000h"));
    received.length = 0;

    // Suppress a flood whose tail disables bracketed paste (split across chunks)
    // and switches keypad mode.
    stream.write(Buffer.from(`${"M".repeat(200)}\u001b[?1000l\u001b[?200`));
    stream.write(Buffer.from("4l\u001b>"));
    expect(received).toEqual([]);

    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("recovered-screen");
    expect(received[0]).toContain("\u001b[?2004l");
    expect(received[0]).toContain("\u001b[?1000l");
    expect(received[0]).toContain("\u001b>");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("low-rate spinner updates after a flood allow burst suppression to exit and resume live streaming", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const captureStarts: string[] = [];
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        captureStarts.push(sIdx >= 0 ? args[sIdx + 1]! : "none");
        return { status: 0, signal: null, stdout: "after-flood\n", stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 40, maxWaitMs: 400 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const rawFrames: string[] = [];
  const snapshots: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      if (typeof data === "string") snapshots.push(data);
      else rawFrames.push(Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { historyRows: 500 });
    await handle.ready;
    snapshots.length = 0;
    captureStarts.length = 0;

    // Trigger burst, then emit tiny 2-byte spinner ticks faster than quietMs (15ms < 40ms).
    stream.write(Buffer.from("B".repeat(300)));
    rawFrames.length = 0;
    for (let i = 0; i < 8; i += 1) {
      await Bun.sleep(15);
      stream.write(Buffer.from("\r|"));
    }
    expect(captureStarts).toContain("-500");
    expect(snapshots.some((s) => s.includes("after-flood"))).toBe(true);
    expect(rawFrames.length).toBeGreaterThan(0);
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("a viewer paused for refitting during a burst retains full history and mode recovery on its settled paint", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const captureStarts: string[] = [];
  let releaseResize!: () => void;
  const holdResize = new Promise<void>((resolve) => { releaseResize = resolve; });
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        const stdout = args.at(-1)?.includes("window_layout")
          ? ["@1", "layout", "1", "100", "24"].join(TMUX_FIELD_SEP)
          : "0 0 0";
        return { status: 0, signal: null, stdout, stderr: "" };
      }
      if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
      if (args[0] === "resize-window") {
        await holdResize;
        return done(0);
      }
      if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        captureStarts.push(sIdx >= 0 ? args[sIdx + 1]! : "rows");
        return { status: 0, signal: null, stdout: "refitted-with-history\n", stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 5, sampleMs: 5 },
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 20, maxWaitMs: 300 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 100, rows: 24 }, { historyRows: 500 });
    await handle.ready;
    received.length = 0;
    captureStarts.length = 0;

    // Start refitting (pauses viewer), then let a full burst start and settle
    // while the viewer is paused.
    const refitPromise = handle.handleMessage(JSON.stringify({ type: "fit", enabled: true, cols: 75, rows: 40 }));
    await Bun.sleep(15);
    stream.write(Buffer.from(`${"H".repeat(250)}\u001b[?2004l`));
    await Bun.sleep(50);
    // Burst settled while viewer was paused; now let resize-window finish.
    releaseResize();
    await refitPromise;

    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("refitted-with-history");
    expect(received[0]).toContain("\u001b[?2004l");
    expect(captureStarts).toContain("-500");
    handle.detach();
  } finally {
    releaseResize();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("a transient capturePaneRefresh failure during final burst recovery retries and still delivers the snapshot and modes", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let captureAttempts = 0;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") {
        captureAttempts += 1;
        // Initial paint succeeds (#1), first burst recovery fails (#2), retry succeeds (#3).
        if (captureAttempts === 2) return done(1);
        return { status: 0, signal: null, stdout: `capture-${captureAttempts}\n`, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 20, maxWaitMs: 300, retryWaitMs: 20 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { historyRows: 500 });
    await handle.ready;
    received.length = 0;

    stream.write(Buffer.from(`${"T".repeat(250)}\u001b[?2004l`));
    const deadline = Date.now() + 2000;
    while (received.length === 0 && Date.now() < deadline) await Bun.sleep(10);
    expect(captureAttempts).toBe(3);
    expect(received[0]).toContain("capture-3");
    expect(received[0]).toContain("\u001b[?2004l");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("mode sequences split across live->burst and burst->live boundaries, mutually exclusive mouse modes, and retry live updates stay accurate", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let captureAttempts = 0;
  let failNextCapture = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") {
        captureAttempts += 1;
        if (failNextCapture) {
          failNextCapture = false;
          return done(1);
        }
        return { status: 0, signal: null, stdout: `snap-${captureAttempts}\n`, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { historyRows: 500 });
    await handle.ready;
    // 1. Live->burst split: live chunk enables 2004 and ends with partial ESC[?200,
    //    then burst-crossing chunk completes 4l and cycles mutually exclusive mouse
    //    modes 1000h -> 1002h -> 1000h (must end in 1000h only, not 1002h).
    stream.write(Buffer.from("\u001b[?2004h\u001b[?200"));
    received.length = 0;
    stream.write(Buffer.from(`4l\u001b[?1000h\u001b[?1002h\u001b[?1000h${"X".repeat(200)}\u001b[?200`));
    const d1 = Date.now() + 2000;
    while (received.length === 0 && Date.now() < d1) await Bun.sleep(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("\u001b[?2004l");
    expect(received[0]).toContain("\u001b[?1000h");
    expect(received[0]).not.toContain("\u001b[?1002h");

    // 2. Burst->live split: suppressed burst ended with partial ESC[?200; first
    //    post-burst live chunk starts with 4h and must be prepended with ESC[?200.
    received.length = 0;
    stream.write(Buffer.from("4h-live"));
    expect(received).toEqual(["\u001b[?2004h-live"]);

    // 3. Retry recovery must not replay a stale mode over a newer live change:
    //    suppressed burst sends 2004l, final capture fails, live output sends 2004h,
    //    and the retry snapshot must replay 2004h (not stale 2004l).
    received.length = 0;
    failNextCapture = true;
    stream.write(Buffer.from(`${"Y".repeat(250)}\u001b[?2004l`));
    // Wait until the failed capture has run and burst mode has exited.
    const d2 = Date.now() + 2000;
    while ((rt as unknown as { pipeManager: { isPaneBursting: (id: string) => boolean } }).pipeManager.isPaneBursting("%1") && Date.now() < d2) {
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
    stream.write(Buffer.from("\u001b[?2004h"));
    const d3 = Date.now() + 2000;
    while (!received.some((f) => f.includes("snap-")) && Date.now() < d3) await Bun.sleep(10);
    const retrySnap = received.find((f) => f.includes("snap-"))!;
    expect(retrySnap).toContain("\u001b[?2004h");
    expect(retrySnap).not.toContain("\u001b[?2004l");
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

async function writeXterm(term: Terminal, data: string): Promise<void> {
  await new Promise<void>((resolve) => term.write(data, resolve));
}

function xtermMouseEncoding(term: Terminal): string {
  return (term as unknown as { _core: { coreMouseService: { activeEncoding: string } } })._core.coreMouseService.activeEncoding;
}

test("burst recovery matches xterm state for split non-mode CSI/OSC, RIS/DECSTR resets, mouse encodings (1005/1006/1015/1016), and drawing modes (DECAWM/DECOM)", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let captureBody = "";
  let captureCursor = "0 0 0";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: captureCursor, stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (received.length < minCount && Date.now() < deadline) await Bun.sleep(10);
  };
  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    for (const f of received) await writeXterm(term, f);
    received.length = 0;

    // 1. Non-mode CSI prefix (`ESC[31`) cut off at burst exit must be preserved
    //    so post-burst `mAFTER` applies SGR 31 and prints "AFTER", not "mAFTER".
    captureBody = "\n";
    captureCursor = "0 0 0";
    stream.write(Buffer.from(`${"A".repeat(220)}\u001b[31`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    stream.write(Buffer.from("mAFTER"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("AFTER");

    // 1b. Oversized (>512B) OSC cut off at burst exit must drop its orphaned
    //     tail rather than printing payload garbage into xterm.
    received.length = 0;
    stream.write(Buffer.from(`${"B".repeat(220)}\u001b]0;${"T".repeat(600)}`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    stream.write(Buffer.from("TAIL\u0007CLEAN"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("CLEAN");

    // 2a. Live `CSI ?2004h`, then live RIS (`ESC c`), then a burst: recovery
    //     must NOT re-enable bracketed paste from stale cached state.
    received.length = 0;
    stream.write(Buffer.from("\u001b[?2004h\u001bc"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.bracketedPasteMode).toBe(false);
    received.length = 0;
    stream.write(Buffer.from("R".repeat(220)));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.bracketedPasteMode).toBe(false);

    // 2b. Live `CSI ?2004h` + `CSI ?1002h`, then suppressed DECSTR (`CSI ! p`):
    //     resets bracketed paste while preserving mouse tracking (xterm softReset).
    received.length = 0;
    stream.write(Buffer.from("\u001b[?2004h\u001b[?1002h"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.bracketedPasteMode).toBe(true);
    expect(term.modes.mouseTrackingMode).toBe("drag");
    received.length = 0;
    stream.write(Buffer.from(`${"S".repeat(220)}\u001b[!p`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.bracketedPasteMode).toBe(false);
    expect(term.modes.mouseTrackingMode).toBe("drag");

    // 2c. Suppressed `CSI ?1006h` followed by unsupported `CSI ?1005l` and
    //     `CSI ?1015l` must leave SGR encoding active; `CSI ?1016h` switches to
    //     SGR_PIXELS; suppressed RIS (`ESC c`) resets mouse tracking & encoding.
    received.length = 0;
    stream.write(Buffer.from(`${"M".repeat(220)}\u001b[?1006h\u001b[?1005l\u001b[?1015l`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(xtermMouseEncoding(term)).toBe("SGR");

    received.length = 0;
    stream.write(Buffer.from(`${"P".repeat(220)}\u001b[?1016h`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(xtermMouseEncoding(term)).toBe("SGR_PIXELS");

    received.length = 0;
    stream.write(Buffer.from(`${"Z".repeat(220)}\u001bc`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.mouseTrackingMode).toBe("none");
    expect(xtermMouseEncoding(term)).toBe("DEFAULT");

    // 3. Suppressed drawing modes: DECAWM (`CSI ?7l`) must be restored so live
    //    text at the right margin overwrites column 10 instead of wrapping,
    //    while `capturePaneRefresh` still wraps joined lines cleanly beforehand.
    received.length = 0;
    captureBody = "0123456789\n";
    captureCursor = "0 9 0";
    stream.write(Buffer.from(`${"W".repeat(220)}\u001b[?7l`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.wraparoundMode).toBe(false);
    received.length = 0;
    stream.write(Buffer.from("XY"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("012345678Y");
    expect(term.buffer.active.getLine(1)?.translateToString(true)).toBe("");

    // 4. Suppressed DECOM (`CSI ?6h`): recovery restores originMode=true
    //    at cursor (4, 2) WITHOUT overwriting the application's saved cursor
    //    at (1, 1) (ESC 7 -> later ESC 8 returns to (1, 1)).
    received.length = 0;
    stream.write(Buffer.from("\u001b[2;2H\u001b7"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    captureBody = "row0\nrow1\nrow2\n";
    captureCursor = "0 4 2";
    stream.write(Buffer.from(`${"O".repeat(220)}\u001b[?7h\u001b[?6h`));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.modes.originMode).toBe(true);
    expect(term.buffer.active.cursorX).toBe(4);
    expect(term.buffer.active.cursorY).toBe(2);
    await writeXterm(term, "\u001b8");
    expect(term.buffer.active.cursorX).toBe(1);
    expect(term.buffer.active.cursorY).toBe(1);

    // 5. Scroll margins (`CSI 2;4 r` on a 5-row terminal): pre-paint resets
    //    margins so all 5 rows paint intact, then margins 2..4 and cursor are restored.
    received.length = 0;
    stream.write(Buffer.from("\u001b[?6l\u001b[2;4r"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    captureBody = "row0\nrow1\nrow2\nrow3\nrow4\n";
    captureCursor = "0 4 4";
    stream.write(Buffer.from("L".repeat(220)));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(Array.from({ length: 5 }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true))).toEqual([
      "row0",
      "row1",
      "row2",
      "row3",
      "row4"
    ]);
    expect(term.buffer.active.cursorX).toBe(4);
    expect(term.buffer.active.cursorY).toBe(4);
    // Reset scroll margins back to full screen for subsequent assertions.
    received.length = 0;
    stream.write(Buffer.from("\u001b[r"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);

    // 6. Active SGR attributes (`ESC[31m`) survive burst recovery so subsequent
    //    live output inherits red foreground instead of default.
    received.length = 0;
    stream.write(Buffer.from("\u001b[31m"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    captureBody = "\u001b[31mRED\n";
    captureCursor = "0 3 0";
    stream.write(Buffer.from("C".repeat(220)));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    stream.write(Buffer.from("X"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("REDX");
    expect(term.buffer.active.getLine(0)?.getCell(3)?.getFgColor()).toBe(1);

    // 7. Charset banks + shift state (`ESC ) 0` + SO `\x0e`): recovery paints
    //    ASCII cleanly then restores G1 + SO so live `q` renders as `─`.
    received.length = 0;
    stream.write(Buffer.from("\u001b[0m\u001b)0\u000e"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    captureBody = "\n";
    captureCursor = "0 0 0";
    stream.write(Buffer.from("G".repeat(220)));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;
    stream.write(Buffer.from("q"));
    await waitFrames(1);
    for (const f of received) await writeXterm(term, f);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("─");

    handle.detach();
  } finally {
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("recovery retry preserves an incomplete VT prefix emitted in live output before the retry", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let failNextCapture = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") {
        if (failNextCapture) {
          failNextCapture = false;
          return done(1);
        }
        return { status: 0, signal: null, stdout: "\n", stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 45 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const received: string[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      received.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
    },
    close() {}
  };
  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    for (const f of received) await writeXterm(term, f);
    received.length = 0;

    failNextCapture = true;
    stream.write(Buffer.from("F".repeat(220)));
    // Wait until the failed final capture exits burst mode and schedules retry.
    const d1 = Date.now() + 2000;
    while ((rt as unknown as { pipeManager: { isPaneBursting: (id: string) => boolean } }).pipeManager.isPaneBursting("%1") && Date.now() < d1) {
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
    // Live output before retry ends with incomplete SGR ESC[32.
    stream.write(Buffer.from("\u001b[32"));
    // Wait for retry snapshot (contains pre-paint CAN \x18).
    const d2 = Date.now() + 2000;
    while (!received.some((f) => f.includes("\u0018")) && Date.now() < d2) await Bun.sleep(10);
    for (const f of received) await writeXterm(term, f);
    received.length = 0;

    // Now the rest of the SGR sequence (`mB`) arrives after the retry paint.
    stream.write(Buffer.from("mB"));
    const d3 = Date.now() + 2000;
    while (received.length === 0 && Date.now() < d3) await Bun.sleep(10);
    for (const f of received) await writeXterm(term, f);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("B");
    expect(term.buffer.active.getLine(0)?.getCell(0)?.getFgColor()).toBe(2);
    handle.detach();
  } finally {
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery preserves suppressed saved-cursor updates, DECRC effective charset, alt-screen/resize margins, split UTF-8, and retry sync ordering", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "1 0 0";
  let captureBody = "\n";
  let failNextCapture = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        if (args.at(-1)?.includes("window_layout")) {
          return { status: 0, signal: null, stdout: ["@1", "layout", "1", "10", "6"].join(TMUX_FIELD_SEP), stderr: "" };
        }
        return { status: 0, signal: null, stdout: displayState, stderr: "" };
      }
      if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
      if (args[0] === "capture-pane") {
        if (failNextCapture) {
          failNextCapture = false;
          return done(1);
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const pendingWrites: Promise<void>[] = [];
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };
  const margins = () => {
    const buf = (term as unknown as { _core: { _bufferService: { buffer: { scrollTop: number; scrollBottom: number } } } })._core._bufferService.buffer;
    return [buf.scrollTop, buf.scrollBottom];
  };

  try {
    // 1. Attach to a pane ALREADY in alternate screen (`displayState = "1 0 0"`),
    //    set CSI 2;4r on alt screen, exit alt screen (`?1049l`), then burst:
    //    normal buffer must keep full-screen margins [0, 4], not stale [1, 3].
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);
    rawFrames.length = 0;

    stream.write(Buffer.from("\u001b[2;4r\u001b[?1049l"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0";
    captureBody = "\n";
    stream.write(Buffer.from("A".repeat(220)));
    await waitFrames(1);
    expect(margins()).toEqual([0, 4]);

    // 2. Suppressed saved-cursor update: live saves (1, 1); burst suppresses a
    //    new save at (3, 3) (`CSI 4;4H ESC 7 CSI 1;1H`); after recovery, a live
    //    `ESC 8` self-heals via tmux's authoritative cursor (3, 3) instead of
    //    jumping to stale (1, 1).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[2;2H\u001b7"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0";
    stream.write(Buffer.from(`${"B".repeat(220)}\u001b[4;4H\u001b7\u001b[1;1H`));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([0, 0]);
    rawFrames.length = 0;
    // Tmux executed the live ESC 8 and moved cursor to (3, 3).
    displayState = "0 3 3";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([3, 3]);

    // 3. DECRC effective charset: live `ESC ( 0`, `ESC 7`, `ESC ( B`, `ESC 8`
    //    restores DEC graphics; after a burst recovery, live `q` renders `─`.
    rawFrames.length = 0;
    displayState = "0 0 0";
    stream.write(Buffer.from("\u001b(0\u001b7\u001b(B\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "\n";
    stream.write(Buffer.from("C".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("q"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("─");
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b(B"));
    await waitFrames(1);

    // 4. Scroll margins invalidated on resize (both via resize message & tmux
    //    authoritative 6-field display-message): CSI 2;4r on 5 rows -> resize to
    //    6 rows -> recovery leaves full-screen margins [0, 5], not stale [1, 3].
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[2;4r"));
    await waitFrames(1);
    term.resize(10, 6);
    await handle.handleMessage(JSON.stringify({ type: "resize", cols: 10, rows: 6 }));
    rawFrames.length = 0;
    displayState = "0 0 0 0 5 6";
    stream.write(Buffer.from("R".repeat(220)));
    await waitFrames(1);
    expect(margins()).toEqual([0, 5]);

    // 5. Split UTF-8 across burst exit through the real createTerminalFrameWriter
    //    (whose TextDecoder resets on recovery text frames): suppressed trailing
    //    0xE2 followed by live 0x94 0x80 renders `─` instead of ``.
    rawFrames.length = 0;
    displayState = "0 0 0";
    captureBody = "\n";
    stream.write(Buffer.concat([Buffer.from("U".repeat(220)), Buffer.from([0xe2])]));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from([0x94, 0x80]));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("─");

    // 6. Retry recovery defers while a DECSET 2026 sync frame is open so pre-
    //    capture buffered bytes (`ABC`) are never replayed after the snapshot.
    rawFrames.length = 0;
    failNextCapture = true;
    stream.write(Buffer.from("S".repeat(220)));
    const d1 = Date.now() + 2000;
    while ((rt as unknown as { pipeManager: { isPaneBursting: (id: string) => boolean } }).pipeManager.isPaneBursting("%1") && Date.now() < d1) {
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
    // Open a DECSET 2026 sync frame before the retry timer fires.
    stream.write(Buffer.from("\u001b[?2026hABC"));
    await Bun.sleep(55);
    // Close the sync frame; tmux now has "ABC" at cursor (3, 0).
    displayState = "0 3 0";
    captureBody = "ABC\n";
    stream.write(Buffer.from("\u001b[?2026l"));
    const d2 = Date.now() + 2000;
    while (!rawFrames.some((f) => typeof f === "string" && f.includes("\u0018")) && Date.now() < d2) {
      await Bun.sleep(10);
    }
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("ABC");

    handle.detach();
  } finally {
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery handles scrollback-rebuilt saved cursors, discarded held saves, self-contained sync saves, provisional alt saved state, charset-bank preservation, and RIS reset defaults", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "1 0 0 0 4 5";
  let captureBody = "\n";
  let captureCount = 0;
  let holdNextCapture = false;
  let releaseCapture: (() => void) | null = null;
  const releaseHeldCapture = () => {
    const fn = releaseCapture;
    releaseCapture = null;
    fn?.();
  };
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: displayState, stderr: "" };
      if (args[0] === "capture-pane") {
        captureCount += 1;
        if (holdNextCapture) {
          holdNextCapture = false;
          await new Promise<void>((resolve) => { releaseCapture = resolve; });
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    // 1. Provisional saved SGR transferred when attaching to existing alt screen:
    //    red ESC 7 arrives before capturePaneInitial finishes with altOn=1.
    holdNextCapture = true;
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await Bun.sleep(15);
    stream.write(Buffer.from("\u001b[31m\u001b7"));
    releaseHeldCapture();
    await handle.ready;
    await waitFrames(1);

    // Blue + ESC 8 + burst on alt screen: recovery must preserve red SGR (fg=1).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[34m\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "\n";
    displayState = "1 0 0 0 4 5";
    stream.write(Buffer.from("P".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("R"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.getCell(0)?.getFgColor()).toBe(1);

    // 2. Self-contained DECSET 2026 sync frame with ESC 7 on alt screen must
    //    retire its sync-save marker so later unrelated bursts + live ESC 8 do
    //    NOT trigger extra recovery captures.
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?2026h\u001b[2;2H\u001b7\u001b[?2026l"));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Q".repeat(220)));
    await waitFrames(1);
    const capturesBeforeRestores = captureCount;
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b8"));
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(2);
    expect(captureCount).toBe(capturesBeforeRestores);

    // 3. Preserve G0 bank when restoring DECRC effective charset:
    //    ESC(0, ESC 7, ESC(B, ESC 8 -> burst -> `q` prints `─`, then SI + `q` prints `q`.
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[0m\u001b[?1049l\u001b(0\u001b7\u001b(B\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    captureBody = "\n";
    stream.write(Buffer.from("G".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("q\u000fq"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("─q");

    // 4. Suppressed RIS (`ESC c`) initializes saved SGR & charset to defaults:
    //    burst with `ESC c`, `CSI 31m`, `ESC ( 0`, `ESC 8` -> live `q` is default `q`.
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    captureBody = "\n";
    stream.write(Buffer.from(`${"Z".repeat(220)}\u001bc\u001b[31m\u001b(0\u001b8`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("q"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("q");
    expect(term.buffer.active.getLine(0)?.getCell(0)?.getFgColor()).toBe(-1);

    // 5. Scrollback rebuild invalidates pre-burst normal saved cursor:
    //    build extra scrollback lines, save at (1, 1), burst rebuilds history,
    //    then live ESC 8 self-heals to tmux's (1, 1) instead of shifted row.
    rawFrames.length = 0;
    stream.write(Buffer.from(`${"L\r\n".repeat(12)}\u001b[2;2H\u001b7`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    captureBody = "top\n";
    stream.write(Buffer.from("H".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 1 1 0 4 5";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([1, 1]);

    // 6. Discarded held output containing ESC 7 invalidates saved cursor:
    //    live saves (1, 1), refresh holds output while ESC 7 at (3, 3) arrives,
    //    burst discards held output -> after recovery, live ESC 8 self-heals to (3, 3).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[2;2H\u001b7"));
    await waitFrames(1);
    rawFrames.length = 0;
    holdNextCapture = true;
    const refreshPromise = handle.handleMessage(JSON.stringify({ type: "refresh" }));
    await Bun.sleep(15);
    stream.write(Buffer.from("\u001b[4;4H\u001b7\u001b[1;1H"));
    stream.write(Buffer.from("D".repeat(220)));
    releaseHeldCapture();
    await refreshPromise;
    await waitFrames(1);
    // Wait for burst to settle & paint.
    await Bun.sleep(60);
    await Promise.all(pendingWrites.splice(0));
    rawFrames.length = 0;
    displayState = "0 3 3 0 4 5";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([3, 3]);

    handle.detach();
  } finally {
    releaseHeldCapture();
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery handles split sync-frame saves, active GL charset designation after alias, unpainted buffer RIS resets, and pending history upgrade on visible-only self-heal", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "1 0 0 0 4 5";
  let captureBody = "\n";
  let failNextCapture = false;
  const captureStarts: string[] = [];
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: displayState, stderr: "" };
      if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        captureStarts.push(sIdx >= 0 ? args[sIdx + 1]! : "rows");
        if (failNextCapture) {
          failNextCapture = false;
          return done(1);
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 80 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. One read closes sync frame A and opens sync frame B with ESC 7 at (3,3),
    //    then B overflows burst threshold: B's save must stay stale so live ESC 8
    //    self-heals to (3,3) instead of old (1,1).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[2;2H\u001b7\u001b[?2026hA"));
    await waitFrames(0);
    // Close frame A and open frame B with ESC 7 in the same read.
    stream.write(Buffer.from("\u001b[?2026l\u001b[?2026h\u001b[4;4H\u001b7\u001b[1;1H"));
    await Bun.sleep(10);
    rawFrames.length = 0;
    // Overflow frame B into burst suppression and close it.
    displayState = "1 0 0 0 4 5";
    stream.write(Buffer.from(`${"B".repeat(220)}\u001b[?2026l`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "1 3 3 0 4 5";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([3, 3]);

    // 2. Active GL bank designation after substitute-bank charset recovery:
    //    ESC(0, ESC 7, ESC(B, ESC 8 -> burst -> live ESC(B + q must print `q`.
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?1049l\u001b(0\u001b7\u001b(B\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    captureBody = "\n";
    stream.write(Buffer.from("C".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "q\n";
    displayState = "0 1 0 0 4 5";
    stream.write(Buffer.from("\u001b(Bq"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("q");

    // 3. Suppressed RIS followed by ?1047h (recovery paints alt buffer only):
    //    normal buffer's stale reset flag stays active so live ?1047l + ESC 8
    //    self-heals to (0, 0) instead of old (3, 3).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[4;4H\u001b7\u001b[1;1H"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "1 0 0 0 4 5";
    captureBody = "\n";
    stream.write(Buffer.from(`${"R".repeat(220)}\u001bc\u001b[?1047h`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    stream.write(Buffer.from("\u001b[?1047l\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([0, 0]);

    // 4. Failed full-history burst capture followed by live DECRC self-heal
    //    before retry must upgrade to full history (-500), not visible-only (0).
    rawFrames.length = 0;
    captureStarts.length = 0;
    failNextCapture = true;
    displayState = "0 0 0 0 4 5";
    stream.write(Buffer.from(`${"H".repeat(220)}\u001b[2;2H\u001b7`));
    const d1 = Date.now() + 2000;
    while ((rt as unknown as { pipeManager: { isPaneBursting: (id: string) => boolean } }).pipeManager.isPaneBursting("%1") && Date.now() < d1) {
      await Bun.sleep(5);
    }
    await Bun.sleep(5);
    expect(captureStarts).toEqual(["-500"]);
    rawFrames.length = 0;
    displayState = "0 1 1 0 4 5";
    captureBody = "hist-ok\n";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect(captureStarts).toEqual(["-500", "-500"]);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("hist-ok");

    handle.detach();
  } finally {
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery handles scrolling DECRC self-heal, unpainted buffer re-entry, multi-viewer reset retry, RIS+DECRC bank preservation, and substitute-bank designation", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "0 0 0 0 4 5";
  let captureBody = "\n";
  let failOnStart: string | null = null;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: displayState, stderr: "" };
      if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        const start = sIdx >= 0 ? args[sIdx + 1]! : "rows";
        if (failOnStart !== null && start === failOnStart) {
          failOnStart = null;
          return done(1);
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const makeViewer = () => {
    const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
    const rawFrames: Array<string | Uint8Array> = [];
    const pendingWrites: Promise<void>[] = [];
    const writeFrame = createTerminalFrameWriter({
      write: (text) => writeXterm(term, text),
      reset: () => term.reset(),
      resetFirst: false
    });
    const ws = {
      readyState: 1,
      send(data: string | Uint8Array) {
        const frame = typeof data === "string" ? data : new Uint8Array(data);
        rawFrames.push(frame);
        pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
      },
      close() {}
    };
    const waitFrames = async (minCount: number) => {
      const deadline = Date.now() + 2000;
      while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
      await Promise.all(pendingWrites.splice(0));
      await writeXterm(term, "");
    };
    return { term, rawFrames, ws, waitFrames };
  };

  const v1 = makeViewer();
  const v2 = makeViewer();
  try {
    const h1 = rt.attachViewer("%1", v1.ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await h1.ready;
    await v1.waitFrames(1);

    // 1. Scrolling output followed by live DECRC after a normal-screen burst
    //    must recover full history so the newly scrolled lines are kept.
    v1.rawFrames.length = 0;
    stream.write(Buffer.from("OLD\r\n\u001b[2;2H\u001b7"));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    captureBody = "OLD\n";
    stream.write(Buffer.from("A".repeat(220)));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    // Live chunk scrolls 10 lines then runs ESC 8 (self-heal captures full history).
    captureBody = `${Array.from({ length: 11 }, (_, i) => `L${i}`).join("\n")}\n`;
    displayState = "0 1 1 0 4 5";
    stream.write(Buffer.from(`${Array.from({ length: 10 }, (_, i) => `L${i}\r\n`).join("")}\u001b8`));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.baseY).toBeGreaterThan(0);

    // 2. Suppressed RIS + ?1047h paints alt buffer only; live ?1047l WITHOUT
    //    DECRC must still repaint the cleared normal buffer so old text vanishes.
    v1.rawFrames.length = 0;
    displayState = "1 0 0 0 4 5";
    captureBody = "ALT\n";
    stream.write(Buffer.from(`${"B".repeat(220)}\u001bc\u001b[?1047h`));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    captureBody = "\n";
    stream.write(Buffer.from("\u001b[?1047l"));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(0)?.translateToString(true)).toBe("");

    // 3. After RIS sets all 4 banks to B, ESC(0 + ESC 7 + ESC(B + ESC 8 + burst:
    //    recovery must preserve G0=B (so `q`, SI, `q` prints `─q`), and live
    //    designation of the substitute bank (`ESC + Bq`) must still print `─`.
    v1.rawFrames.length = 0;
    stream.write(Buffer.from("\u001bc\u001b(0\u001b7\u001b(B\u001b8"));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    captureBody = "\n";
    displayState = "0 0 0 0 4 5";
    stream.write(Buffer.from("C".repeat(220)));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    stream.write(Buffer.from("q\u000fq"));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(0)?.translateToString(true)).toBe("─q");

    // Re-enter divergent state and designate the substitute bank (G3: ESC + B) + q.
    v1.rawFrames.length = 0;
    stream.write(Buffer.from("\u001bc\u001b(0\u001b7\u001b(B\u001b8"));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    captureBody = "\n";
    stream.write(Buffer.from("D".repeat(220)));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    captureBody = "─\n";
    displayState = "0 1 0 0 4 5";
    stream.write(Buffer.from("\u001b+Bq"));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(0)?.translateToString(true)).toBe("─");

    // 4. Multi-viewer reset retry: v1 (500 rows) succeeds while v2 (1000 rows)
    //    fails on first recovery capture after suppressed DECSTR; v2's retry
    //    must still emit the saved-cursor reset so live ESC 8 restores (0, 0).
    const h2 = rt.attachViewer("%1", v2.ws as never, { cols: 10, rows: 5 }, { historyRows: 1000 });
    await h2.ready;
    await v2.waitFrames(1);
    v1.rawFrames.length = 0;
    v2.rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[4;4H\u001b7\u001b[1;1H"));
    await v1.waitFrames(1);
    await v2.waitFrames(1);
    v1.rawFrames.length = 0;
    v2.rawFrames.length = 0;
    displayState = "0 2 2 0 4 5";
    captureBody = "\n";
    failOnStart = "-1000";
    stream.write(Buffer.from(`${"E".repeat(220)}\u001b[!p`));
    await v1.waitFrames(1);
    // Wait for v2's retry capture to succeed.
    await v2.waitFrames(1);
    v2.rawFrames.length = 0;
    displayState = "0 0 0 0 4 5";
    stream.write(Buffer.from("\u001b8"));
    await v2.waitFrames(1);
    expect([v2.term.buffer.active.cursorX, v2.term.buffer.active.cursorY]).toEqual([0, 0]);

    h2.detach();
    h1.detach();
  } finally {
    v1.term.dispose();
    v2.term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery handles concurrent-burst dirty generation, discarded sync-frame normal dirty, retained overwritten charset bank, pending wrap, and OSC 8 hyperlinks", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "0 0 0 0 4 5 10";
  let captureBody = "\n";
  let holdNextCapture = false;
  let releaseCapture: (() => void) | null = null;
  const releaseHeldCapture = () => {
    const fn = releaseCapture;
    releaseCapture = null;
    fn?.();
  };
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: displayState, stderr: "" };
      if (args[0] === "capture-pane") {
        if (holdNextCapture) {
          holdNextCapture = false;
          await new Promise<void>((resolve) => { releaseCapture = resolve; });
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };
  const cellUrlId = (row: number, col: number): number => {
    const cell = term.buffer.active.getLine(row)?.getCell(col) as unknown as { extended?: { urlId?: number } } | undefined;
    return cell?.extended?.urlId ?? 0;
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. Pending wrap at right margin (cursor_x === 10 on 10-col terminal):
    //    recovery of "0123456789" followed by live "Z" wraps Z onto row 1.
    rawFrames.length = 0;
    captureBody = "0123456789\n";
    displayState = "0 10 0 0 4 5 10";
    stream.write(Buffer.from("W".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["0123456789", "Z"]);

    // 2. OSC 8 hyperlink normalization & restoration: live opener + suppressed
    //    closer leaves recovered & subsequent plain text with no hyperlink;
    //    suppressed opener restores hyperlink on subsequent live text.
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b]8;;https://example.com\u001b\\"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "PLAIN\n";
    displayState = "0 5 0 0 4 5 10";
    stream.write(Buffer.from(`${"L".repeat(220)}\u001b]8;;\u001b\\`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("X"));
    await waitFrames(1);
    expect(cellUrlId(0, 0)).toBe(0);
    expect(cellUrlId(0, 5)).toBe(0);

    rawFrames.length = 0;
    captureBody = "LINK\n";
    displayState = "0 4 0 0 4 5 10";
    stream.write(Buffer.from(`${"K".repeat(220)}\u001b]8;;https://example.org\u001b\\`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Y"));
    await waitFrames(1);
    expect(cellUrlId(0, 4)).toBeGreaterThan(0);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b]8;;\u001b\\"));
    await waitFrames(1);

    // 3. Retained overwritten charset bank across SI: recovery aliases G3 for
    //    divergent G0, live SI returns to G0, then live ESC o + q must trigger
    //    recovery and render `q` (not overwritten DEC graphics `─`).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001bc\u001b(0\u001b7\u001b(B\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "\n";
    displayState = "0 0 0 0 4 5 10";
    stream.write(Buffer.from("C".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u000f"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "q\n";
    displayState = "0 1 0 0 4 5 10";
    stream.write(Buffer.from("\u001boq"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("q");

    // 4. Buffered DECSET 2026 frame mutating normal screen ("NEW") then switching
    //    to ?1047h before burst threshold: discarding syncChunks marks normal
    //    dirty so live ?1047l after alt recovery repaints "NEW" (not "OLD").
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001bcOLD"));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?2026h\u001b[HNEW\u001b[?1047h"));
    await Bun.sleep(10);
    displayState = "1 0 0 0 4 5 10";
    captureBody = "ALT\n";
    stream.write(Buffer.from(`${"S".repeat(220)}\u001b[?2026l`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 3 0 0 4 5 10";
    captureBody = "NEW\n";
    stream.write(Buffer.from("\u001b[?1047l"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("NEW");

    // 5. Concurrent newer burst while an earlier normal-screen recovery capture
    //    is awaiting tmux: older capture must NOT clear newer normalBufferDirty,
    //    so live ?1047l after the alt recovery repaints "FRESH" (not "STALE").
    rawFrames.length = 0;
    holdNextCapture = true;
    captureBody = "STALE\n";
    displayState = "0 5 0 0 4 5 10";
    stream.write(Buffer.from("F".repeat(220)));
    // Wait until the first recovery capture is actually held inside runner.run.
    const dHold = Date.now() + 2000;
    while (releaseCapture === null && Date.now() < dHold) await Bun.sleep(5);
    // While first capture is in flight, a newer burst mutates normal and enters alt.
    displayState = "1 0 0 0 4 5 10";
    captureBody = "ALT2\n";
    stream.write(Buffer.from(`${"N".repeat(220)}\u001b[?1047h`));
    releaseHeldCapture();
    // Stale burst-1 capture is superseded; wait for burst-2's alt-screen recovery.
    await waitFrames(1);
    // Live exit back to normal screen must still see normalBufferDirty=true.
    rawFrames.length = 0;
    displayState = "0 5 0 0 4 5 10";
    captureBody = "FRESH\n";
    stream.write(Buffer.from("\u001b[?1047l"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("FRESH");

    handle.detach();
  } finally {
    releaseHeldCapture();
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery handles reset-vs-save generation race, self-heal multi-buffer dirtying, undesignated alias bank repair, wrapped/combining/wide pending wrap, and DECRC hyperlink preservation", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "0 0 0 0 4 5 10";
  let captureBody = "\n";
  let holdNextCapture = false;
  let releaseCapture: (() => void) | null = null;
  const releaseHeldCapture = () => {
    const fn = releaseCapture;
    releaseCapture = null;
    fn?.();
  };
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: displayState, stderr: "" };
      if (args[0] === "capture-pane") {
        if (holdNextCapture) {
          holdNextCapture = false;
          await new Promise<void>((resolve) => { releaseCapture = resolve; });
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };
  const cellUrlId = (row: number, col: number): number => {
    const cell = term.buffer.active.getLine(row)?.getCell(col) as unknown as { extended?: { urlId?: number } } | undefined;
    return cell?.extended?.urlId ?? 0;
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. Undesignated alias bank (G3 starts null): ESC(0, ESC 7, ESC(B, ESC 8,
    //    burst -> live SI -> live ESC o + q -> then another live q must render "qq",
    //    proving recovery emitted G3=B restoration instead of leaving G3=0.
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b(0\u001b7\u001b(B\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "\n";
    displayState = "0 0 0 0 4 5 10";
    stream.write(Buffer.from("A".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u000f"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "q\n";
    displayState = "0 1 0 0 4 5 10";
    stream.write(Buffer.from("\u001boq"));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("q"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("qq");

    // 2. Pending wrap on physical row 1 of a joined 20-char line, plus combining
    //    character row and wide-CJK final glyph row.
    rawFrames.length = 0;
    captureBody = "0123456789abcdefghij\n";
    displayState = "0 10 1 0 4 5 10";
    stream.write(Buffer.from(`\u001b[?7h${"W".repeat(220)}`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([0, 1, 2].map((i) => term.buffer.active.getLine(i)?.translateToString(true))).toEqual([
      "0123456789",
      "abcdefghij",
      "Z"
    ]);

    rawFrames.length = 0;
    captureBody = "e\u0301123456789\n";
    displayState = "0 10 0 0 4 5 10";
    stream.write(Buffer.from("M".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([0, 1].map((i) => term.buffer.active.getLine(i)?.translateToString(true))).toEqual([
      "e\u0301123456789",
      "Z"
    ]);

    rawFrames.length = 0;
    captureBody = "12345678界\n";
    displayState = "0 10 0 0 4 5 10";
    stream.write(Buffer.from("K".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([0, 1].map((i) => term.buffer.active.getLine(i)?.translateToString(true))).toEqual([
      "12345678界",
      "Z"
    ]);

    // 3. OSC 8 hyperlink across DECSC/DECRC: open link, ESC 7, close link, ESC 8,
    //    then burst -> subsequent live text must stay unlinked (urlId === 0).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b]8;;https://example.com\u001b\\\u001b7\u001b]8;;\u001b\\\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "PLAIN\n";
    displayState = "0 5 0 0 4 5 10";
    stream.write(Buffer.from("H".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("X"));
    await waitFrames(1);
    expect(cellUrlId(0, 5)).toBe(0);

    // 4. Below-threshold self-healing chunk mutating normal screen then entering
    //    alt screen (`\x1b[HNEW\x1b8\x1b[?1047h`): normalBufferDirty must be set
    //    so live `?1047l` after alt recovery repaints "NEW" instead of "OLD".
    rawFrames.length = 0;
    captureBody = "OLD\n";
    displayState = "0 3 0 0 4 5 10";
    stream.write(Buffer.from("N".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "1 0 0 0 4 5 10";
    captureBody = "ALT\n";
    stream.write(Buffer.from("\u001b[HNEW\u001b8\u001b[?1047h"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 3 0 0 4 5 10";
    captureBody = "NEW\n";
    stream.write(Buffer.from("\u001b[?1047l"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("NEW");

    // 5. Alt-screen reset capture completing after a newer suppressed ESC 7 at
    //    (3, 3): newer altResetGen keeps savedAltCursorStale=true so live ESC 8
    //    self-heals to (3, 3) instead of old reset (0, 0).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?1047h"));
    await waitFrames(1);
    rawFrames.length = 0;
    holdNextCapture = true;
    displayState = "1 0 0 0 4 5 10";
    captureBody = "\n";
    stream.write(Buffer.from(`${"R".repeat(220)}\u001b[!p`));
    const dHold = Date.now() + 2000;
    while (releaseCapture === null && Date.now() < dHold) await Bun.sleep(5);
    // Newer suppressed burst saves alt cursor at (3, 3) while old reset capture is in flight.
    stream.write(Buffer.from(`${"S".repeat(220)}\u001b[4;4H\u001b7\u001b[1;1H`));
    releaseHeldCapture();
    // Stale reset capture is superseded; wait for the post-save burst recovery.
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "1 3 3 0 4 5 10";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([3, 3]);

    handle.detach();
  } finally {
    releaseHeldCapture();
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery handles pre-desync saves in discarded chunks, retry preservation of undesignated charset-bank repair, and single-cell text pictograph pending wrap", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "0 0 0 0 4 5 10";
  let captureBody = "\n";
  let failNextCapture = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: displayState, stderr: "" };
      if (args[0] === "capture-pane") {
        if (failNextCapture) {
          failNextCapture = false;
          return done(1);
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. Single-cell text pictograph (`♥`) at col 10 preserves pending wrap.
    rawFrames.length = 0;
    captureBody = "123456789♥\n";
    displayState = "0 10 0 0 4 5 10";
    stream.write(Buffer.from("P".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["123456789♥", "Z"]);

    // 2. Retry after a failed undesignated alias-bank repair capture still
    //    emits ESC + B so subsequent live `q` prints `qq` (not `q─`).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b(0\u001b7\u001b(B\u001b8"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "\n";
    displayState = "0 0 0 0 4 5 10";
    stream.write(Buffer.from("C".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u000f"));
    await waitFrames(1);
    rawFrames.length = 0;
    captureBody = "q\n";
    displayState = "0 1 0 0 4 5 10";
    failNextCapture = true;
    stream.write(Buffer.from("\u001boq"));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("q"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("qq");

    // 3. Alt-buffer save preceding a desynchronizing `?1049l` in the same
    //    discarded chunk must still mark alt saved cursor stale so a later alt
    //    `ESC 8` self-heals to (3, 3) instead of old (1, 1).
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?1049h\u001b[2;2H\u001b7"));
    await waitFrames(1);
    rawFrames.length = 0;
    // Trigger a normal-screen burst first so normal saved cursor becomes stale,
    // then re-enter alt, save alt at (3, 3) + ?1049l in ONE chunk.
    displayState = "0 0 0 0 4 5 10";
    captureBody = "\n";
    stream.write(Buffer.from(`\u001b[?1047l${"N".repeat(220)}`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?1047h\u001b[2;2H\u001b7"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5 10";
    captureBody = "\n";
    stream.write(Buffer.from("\u001b[4;4H\u001b7\u001b[?1049l"));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?1047h\u001b[1;1H"));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "1 3 3 0 4 5 10";
    captureBody = "\n";
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([3, 3]);

    handle.detach();
  } finally {
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery scopes saved-cursor reset to the captured buffer and matches xterm Unicode 11 cell widths on pending wrap", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "0 0 0 0 4 5 10";
  let captureBody = "\n";
  let holdNextDisplay = false;
  let releaseDisplay: (() => void) | null = null;
  const releaseHeldDisplay = () => {
    const fn = releaseDisplay;
    releaseDisplay = null;
    fn?.();
  };
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        if (holdNextDisplay) {
          holdNextDisplay = false;
          await new Promise<void>((resolve) => { releaseDisplay = resolve; });
        }
        return { status: 0, signal: null, stdout: displayState, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 10, rows: 5, allowProposedApi: true });
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 10, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. Live saves alt cursor at (3, 3), returns to normal, then a normal
    //    burst runs DECSTR (`\x1b[!p`) and the pane enters alt (`?1047h`) while
    //    `display-message` is in flight. Recovery paints alt (altOn=1) and must
    //    NOT apply normal's saved-cursor reset onto alt's saved cursor.
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b[?1047h\u001b[4;4H\u001b7\u001b[?1047l"));
    await waitFrames(1);
    rawFrames.length = 0;
    holdNextDisplay = true;
    stream.write(Buffer.from(`${"D".repeat(220)}\u001b[!p`));
    const dHold = Date.now() + 2000;
    while (releaseDisplay === null && Date.now() < dHold) await Bun.sleep(5);
    displayState = "1 0 0 0 4 5 10";
    captureBody = "\n";
    stream.write(Buffer.from("\u001b[?1047h"));
    releaseHeldDisplay();
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\u001b8"));
    await waitFrames(1);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([3, 3]);

    // 2. Pending wrap with U+00AD (width 1 in Unicode 11), U+1734 (width 0 in
    //    Unicode 11), and wide Unicode 11 emoji `⚡`/`🔍` (width 2 in Unicode 11,
    //    unlike Unicode 6's width 1): all preserve pending wrap so `Z` wraps
    //    onto row 1.
    rawFrames.length = 0;
    displayState = "0 10 0 0 4 5 10";
    captureBody = "12345678\u00adX\n";
    stream.write(Buffer.from(`\u001b[?1047l${"W".repeat(220)}`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["12345678\u00adX", "Z"]);

    rawFrames.length = 0;
    displayState = "0 10 0 0 4 5 10";
    captureBody = "123456789\u1734X\n";
    stream.write(Buffer.from("V".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["123456789\u1734X", "Z"]);

    rawFrames.length = 0;
    displayState = "0 10 0 0 4 5 10";
    captureBody = "12345678⚡\n";
    stream.write(Buffer.from("E".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["12345678⚡", "Z"]);

    rawFrames.length = 0;
    displayState = "0 10 0 0 4 5 10";
    captureBody = "12345678🔍\n";
    stream.write(Buffer.from("F".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["12345678🔍", "Z"]);

    // 3. Cross-newline SGR carried into pending-wrap cell rewrite: tmux omits
    //    redundant SGR after `\n`, so `\x1b[31mLINE1\n123456789X` keeps `X` red
    //    (fg=1) and preserves pending wrap so live `Z` wraps onto row 2.
    rawFrames.length = 0;
    displayState = "0 10 1 0 4 5 10 tabs=8";
    captureBody = "\u001b[31mLINE1\n123456789X\n";
    stream.write(Buffer.from("S".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(1)?.translateToString(true)).toBe("123456789X");
    expect(term.buffer.active.getLine(1)?.getCell(9)?.getFgColor()).toBe(1);
    expect(term.buffer.active.getLine(2)?.translateToString(true)).toBe("Z");

    // 4. Suppressed tab-stop changes (`CSI 3g`, `CSI 5G`, `ESC H`) are restored
    //    both via fallback tracking (when `tabs=` is omitted) and via tmux's
    //    authoritative `tabs=#{pane_tabs}` (including cross-buffer alt->normal).
    term.resize(16, 5);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5 16";
    captureBody = "\n";
    stream.write(Buffer.from(`${"T".repeat(220)}\u001b[3g\u001b[5G\u001bH\u001b[H`));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\tX"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("    X");

    // Authoritative `tabs=3` from tmux on alt screen, followed by live `?1047l`
    // back to normal screen: normal buffer's separate xterm tab table also
    // self-heals to stop at col 3 (1-based col 4).
    rawFrames.length = 0;
    displayState = "1 0 0 0 4 5 16 tabs=3";
    captureBody = "\n";
    stream.write(Buffer.from(`\u001b[?1047h${"U".repeat(220)}abc\u001bH\u001b[H`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 0 0 0 4 5 16 tabs=3";
    captureBody = "\n";
    stream.write(Buffer.from("\u001b[?1047l"));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("\tY"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("   Y");

    handle.detach();
  } finally {
    releaseHeldDisplay();
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery avoids duplicate held-output replay, paints captured tabs with restored stops, parses OSC 8 and HT on pending wrap, and self-heals combining/REP continuations", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let displayState = "0 0 0 0 4 5 16 tabs=8";
  let captureBody = "\n";
  let holdNextDisplay = false;
  let releaseDisplay: (() => void) | null = null;
  const releaseHeldDisplay = () => {
    const fn = releaseDisplay;
    releaseDisplay = null;
    fn?.();
  };
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        if (holdNextDisplay) {
          holdNextDisplay = false;
          await new Promise<void>((resolve) => { releaseDisplay = resolve; });
        }
        return { status: 0, signal: null, stdout: displayState, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 16, rows: 5 });
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 16, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. Intervening output `X` arriving while `display-message` is held must
    //    NOT be duplicated as `XX` when recovery finishes.
    rawFrames.length = 0;
    holdNextDisplay = true;
    stream.write(Buffer.from("A".repeat(220)));
    const dHold = Date.now() + 2000;
    while (releaseDisplay === null && Date.now() < dHold) await Bun.sleep(5);
    displayState = "0 1 0 0 4 5 16 tabs=8";
    captureBody = "X\n";
    stream.write(Buffer.from("X"));
    releaseHeldDisplay();
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("X");
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([1, 0]);

    // 2. Captured literal HT (`\tX`) paints using restored `tabs=4` (col 5,
    //    not old default col 9) because `tabsSeq` runs before `pane.body`.
    rawFrames.length = 0;
    displayState = "0 5 0 0 4 5 16 tabs=4";
    captureBody = "\tX\n";
    stream.write(Buffer.from(`${"B".repeat(220)}\u001b[3g\u001b[5G\u001bH\u001b[H\tX`));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("    X");
    expect(term.buffer.active.cursorX).toBe(5);

    // 3. Captured HT (`\tABCDEFGH`) with pending wrap on a 16-col pane:
    //    extractPendingWrapCell accounts for tab advance so live `Z` wraps.
    rawFrames.length = 0;
    displayState = "0 16 0 0 4 5 16 tabs=8";
    captureBody = "\tABCDEFGH\n";
    stream.write(Buffer.from("C".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["        ABCDEFGH", "Z"]);

    // 4. OSC 8 hyperlink payload is skipped during pending-wrap cell extraction:
    //    final cell `F` is rewritten as `F` (not `m` from `https://example.com`).
    rawFrames.length = 0;
    displayState = "0 16 0 0 4 5 16 tabs=8";
    captureBody = "\u001b]8;;https://example.com\u001b\\1234567890ABCDEF\u001b]8;;\u001b\\\n";
    stream.write(Buffer.from("D".repeat(220)));
    await waitFrames(1);
    rawFrames.length = 0;
    stream.write(Buffer.from("Z"));
    await waitFrames(1);
    expect([
      term.buffer.active.getLine(0)?.translateToString(true),
      term.buffer.active.getLine(1)?.translateToString(true)
    ]).toEqual(["1234567890ABCDEF", "Z"]);

    // 5. Preceding-character continuations immediately after recovery:
    //    (a) combining mark U+0301 + `X` after `e` self-heals to `e\u0301X` at col 2;
    //    (b) CSI 3b (REP) + `X` after `A` self-heals to `AAAAX` at col 5.
    rawFrames.length = 0;
    displayState = "0 1 0 0 4 5 16 tabs=8";
    captureBody = "e\n";
    stream.write(Buffer.from(`${"E".repeat(220)}e`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 2 0 0 4 5 16 tabs=8";
    captureBody = "e\u0301X\n";
    stream.write(Buffer.from("\u0301X"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("e\u0301X");
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([2, 0]);

    rawFrames.length = 0;
    displayState = "0 1 0 0 4 5 16 tabs=8";
    captureBody = "A\n";
    stream.write(Buffer.from(`${"F".repeat(220)}A`));
    await waitFrames(1);
    rawFrames.length = 0;
    displayState = "0 5 0 0 4 5 16 tabs=8";
    captureBody = "AAAAX\n";
    stream.write(Buffer.from("\u001b[3bX"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("AAAAX");
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([5, 0]);

    handle.detach();
  } finally {
    releaseHeldDisplay();
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery rotates pipe FIFO to eliminate delayed-buffer duplicates, retries failed pending-client refreshes, and preserves OSC palette/default colors", async () => {
  const streamsByPath = new Map<string, PassThrough>();
  let activeStream: PassThrough | null = null;
  const readSpy = spyOn(fs, "createReadStream").mockImplementation((fifoPath: fs.PathLike) => {
    const key = String(fifoPath);
    const pt = new PassThrough();
    streamsByPath.set(key, pt);
    activeStream = pt;
    return pt as unknown as fs.ReadStream;
  });

  let displayState = "0 0 0 0 4 5 16 tabs=8";
  let captureBody = "\n";
  let failNextCapture = false;
  let onRotatePipe: ((prev: PassThrough | null) => void) | null = null;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        return { status: 0, signal: null, stdout: displayState, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        if (failNextCapture) {
          failNextCapture = false;
          return done(1);
        }
        const prev = activeStream;
        const cb = onRotatePipe;
        onRotatePipe = null;
        if (args.includes("pipe-pane")) {
          // Simulate tmux atomically closing the old pipe writer right after
          // capture-pane, flushing any pre-capture buffered bytes before EOF.
          cb?.(prev);
          prev?.end();
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 16, rows: 5 });
  const colorEvents: Array<Array<{ type: number; index?: number; color?: number[] }>> = [];
  (term as unknown as { _core: { _inputHandler: { onColor: (cb: (e: Array<{ type: number; index?: number; color?: number[] }>) => void) => void } } })
    ._core._inputHandler.onColor((e) => colorEvents.push(e));
  const rawFrames: Array<string | Uint8Array> = [];
  const pendingWrites: Promise<void>[] = [];
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      rawFrames.push(frame);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const waitFrames = async (minCount: number) => {
    const deadline = Date.now() + 2000;
    while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
    await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 16, rows: 5 }, { historyRows: 500 });
    await handle.ready;
    await waitFrames(1);

    // 1. Atomic FIFO rotation: snapshot captures `X` (col 1) while old pipe
    //    still flushes buffered `X` + OSC 11 background `#ffffff` before EOF.
    //    `X` must NOT duplicate as `XX`, `#ffffff` must still apply, and new
    //    FIFO post-capture `Y` produces `XY` at col 2.
    rawFrames.length = 0;
    colorEvents.length = 0;
    displayState = "0 1 0 0 4 5 16 tabs=8";
    captureBody = "X\n";
    onRotatePipe = (prev) => {
      prev?.write(Buffer.from("X\u001b]11;#ffffff\u0007"));
    };
    activeStream!.write(Buffer.from("A".repeat(220)));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("X");
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([1, 0]);
    expect(colorEvents.flat()).toContainEqual({ type: 1, index: 257, color: [255, 255, 255] });

    rawFrames.length = 0;
    activeStream!.write(Buffer.from("Y"));
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("XY");
    expect(term.buffer.active.cursorX).toBe(2);

    // 2. Suppressed OSC 4/10/11/12/104/111 color updates (ignoring `?` queries)
    //    are preserved and replayed after burst recovery.
    rawFrames.length = 0;
    colorEvents.length = 0;
    displayState = "0 0 0 0 4 5 16 tabs=8";
    captureBody = "\n";
    activeStream!.write(Buffer.from(
      `${"C".repeat(220)}\u001b]4;1;#ff0000;2;?\u0007\u001b]10;#112233;?\u0007\u001b]111\u0007`
    ));
    await waitFrames(1);
    const flatColors = colorEvents.flat();
    expect(flatColors).toContainEqual({ type: 1, index: 1, color: [255, 0, 0] });
    expect(flatColors).toContainEqual({ type: 1, index: 256, color: [0x11, 0x22, 0x33] });
    expect(flatColors).toContainEqual({ type: 2, index: 257 });
    expect(flatColors.some((e) => e.type === 0)).toBe(false);

    // 3. Paused viewer misses final recovery, then its `refresh` fails once:
    //    capturePendingClientRecovery must schedule an automatic retry that
    //    delivers the recovery frame once captures succeed again.
    const pipeMgr = (rt as unknown as { pipeManager: { pauseTerminalClientOutput: (p: string, w: unknown) => void } }).pipeManager;
    pipeMgr.pauseTerminalClientOutput("%1", ws);
    rawFrames.length = 0;
    displayState = "0 7 0 0 4 5 16 tabs=8";
    captureBody = "RETRIED\n";
    activeStream!.write(Buffer.from("P".repeat(220)));
    const dPending = Date.now() + 2000;
    while (!(rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.has(ws) && Date.now() < dPending) {
      await Bun.sleep(10);
    }
    expect((rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.has(ws)).toBe(true);

    failNextCapture = true;
    await handle.handleMessage(JSON.stringify({ type: "refresh" }));
    // Automatic retry should deliver "RETRIED" within the retry window.
    await waitFrames(1);
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("RETRIED");
    expect((rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.has(ws)).toBe(false);

    handle.detach();
  } finally {
    for (const s of streamsByPath.values()) s.destroy();
    term.dispose();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery preserves sentinel blank rows, quotes rotated FIFO paths, clears pre-rotation held bytes, validates multi-depth batches, rejects timed-out drains, and reconciles tmux modes", async () => {
  const streamsByPath = new Map<string, PassThrough>();
  let activeStream: PassThrough | null = null;
  const readSpy = spyOn(fs, "createReadStream").mockImplementation((fifoPath: fs.PathLike) => {
    const pt = new PassThrough();
    streamsByPath.set(String(fifoPath), pt);
    activeStream = pt;
    return pt as unknown as fs.ReadStream;
  });

  let displayState = "0 0 0 0 2 3 16 tabs=8";
  let captureBody = "\n";
  let sentinelSuffix = "";
  let endPrevOnRotate = true;
  let lastRotateCmd = "";
  let onBeforeCaptureStart: ((startArg: string, prev: PassThrough | null) => void) | null = null;
  let holdNextMkfifo = false;
  let releaseMkfifo: (() => void) | null = null;
  const releaseHeldMkfifo = () => {
    const fn = releaseMkfifo;
    releaseMkfifo = null;
    fn?.();
  };

  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        return { status: 0, signal: null, stdout: displayState, stderr: "" };
      }
      if (args[0] === "capture-pane") {
        const sIdx = args.indexOf("-S");
        const startArg = sIdx !== -1 ? (args[sIdx + 1] ?? "") : "";
        const prev = activeStream;
        onBeforeCaptureStart?.(startArg, prev);
        let stdout = captureBody;
        const pipeIdx = args.indexOf("pipe-pane");
        if (pipeIdx !== -1) {
          lastRotateCmd = args[pipeIdx + 3] ?? "";
          if (endPrevOnRotate) prev?.end();
        }
        const dmIdx = args.indexOf("display-message");
        if (dmIdx !== -1 && sentinelSuffix) {
          const fmt = args[dmIdx + 4] ?? "";
          const sentinel = fmt.split(" ")[0] ?? "";
          stdout = `${captureBody}${sentinel} ${sentinelSuffix}\n`;
        }
        return { status: 0, signal: null, stdout, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => {
      if (holdNextMkfifo) {
        holdNextMkfifo = false;
        await new Promise<void>((resolve) => { releaseMkfifo = resolve; });
      }
      return done(0);
    }
  });

  const makeViewer = () => {
    const term = new Terminal({ cols: 16, rows: 3 });
    const colorEvents: Array<Array<{ type: number; index?: number; color?: number[] }>> = [];
    (term as unknown as { _core: { _inputHandler: { onColor: (cb: (e: Array<{ type: number; index?: number; color?: number[] }>) => void) => void } } })
      ._core._inputHandler.onColor((e) => colorEvents.push(e));
    const rawFrames: Array<string | Uint8Array> = [];
    const pendingWrites: Promise<void>[] = [];
    const writeFrame = createTerminalFrameWriter({
      write: (text) => writeXterm(term, text),
      reset: () => term.reset(),
      resetFirst: false
    });
    const ws = {
      readyState: 1,
      send(data: string | Uint8Array) {
        const frame = typeof data === "string" ? data : new Uint8Array(data);
        rawFrames.push(frame);
        pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
      },
      close() {}
    };
    const waitFrames = async (minCount: number) => {
      const deadline = Date.now() + 2000;
      while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
      await Promise.all(pendingWrites.splice(0));
      await writeXterm(term, "");
    };
    return { term, colorEvents, rawFrames, ws, waitFrames };
  };

  const v1 = makeViewer();
  const v2 = makeViewer();
  try {
    const h1 = rt.attachViewer("%1", v1.ws as never, { cols: 16, rows: 3 }, { historyRows: 500 });
    await h1.ready;
    await v1.waitFrames(1);

    // 1. Sentinel removal preserves a trailing blank screen row (3-row viewport
    //    with 1 history line stays ["line1", "line2", ""], NOT shifted up),
    //    rotated pipe-pane command quotes the FIFO path, and authoritative tmux
    //    mode/fg/bg flags reconcile even when bytes never arrived on the FIFO.
    v1.rawFrames.length = 0;
    v1.colorEvents.length = 0;
    displayState = "0 0 2 0 2 3 16 tabs=8";
    captureBody = "history\nline1\nline2\n\n";
    sentinelSuffix = "0 0 2 0 2 3 16 tabs=8 modes=1,1,0,0,1,0,0,0,1,0,1,0 fg=#223344 bg=#eef0f2";
    activeStream!.write(Buffer.from("A".repeat(220)));
    await v1.waitFrames(1);
    const buf = v1.term.buffer.active;
    const viewport = [0, 1, 2].map((r) => buf.getLine(buf.baseY + r)?.translateToString(true));
    expect(viewport).toEqual(["line1", "line2", ""]);
    expect(lastRotateCmd).toMatch(/^\[ -p '.*' \] && exec cat > '.*'$/);
    expect(v1.term.modes.bracketedPasteMode).toBe(true);
    expect(v1.term.modes.mouseTrackingMode).toBe("drag");
    expect(v1.colorEvents.flat()).toContainEqual({ type: 1, index: 256, color: [0x22, 0x33, 0x44] });
    expect(v1.colorEvents.flat()).toContainEqual({ type: 1, index: 257, color: [0xee, 0xf0, 0xf2] });

    // 2. Output `X` arriving into heldOutput while prepareRecoveryPipeRotation
    //    awaits mkfifo is discarded upon rotation completion (renders "X", not "XX").
    v1.rawFrames.length = 0;
    sentinelSuffix = "";
    displayState = "0 1 0 0 2 3 16 tabs=8";
    captureBody = "X\n";
    holdNextMkfifo = true;
    activeStream!.write(Buffer.from("B".repeat(220)));
    const dMkfifo = Date.now() + 2000;
    while (releaseMkfifo === null && Date.now() < dMkfifo) await Bun.sleep(5);
    activeStream!.write(Buffer.from("X"));
    releaseHeldMkfifo();
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("X");
    expect(v1.term.buffer.active.cursorX).toBe(1);

    // 3. Multi-depth batch (500 + 1000 rows): `Y` arriving between the -500
    //    capture and the -1000 rotating capture invalidates the pass so BOTH
    //    viewers receive identical "XY" instead of v1 staying at "X".
    const h2 = rt.attachViewer("%1", v2.ws as never, { cols: 16, rows: 3 }, { historyRows: 1000 });
    await h2.ready;
    await v2.waitFrames(1);
    v1.rawFrames.length = 0;
    v2.rawFrames.length = 0;
    let injectedBetweenDepths = false;
    displayState = "0 1 0 0 2 3 16 tabs=8";
    captureBody = "X\n";
    onBeforeCaptureStart = (startArg, prev) => {
      if (startArg === "-1000" && !injectedBetweenDepths) {
        injectedBetweenDepths = true;
        displayState = "0 2 0 0 2 3 16 tabs=8";
        captureBody = "XY\n";
        prev?.write(Buffer.from("Y"));
      }
    };
    activeStream!.write(Buffer.from("M".repeat(220)));
    await v1.waitFrames(1);
    await v2.waitFrames(1);
    onBeforeCaptureStart = null;
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("XY");
    expect(v2.term.buffer.active.getLine(v2.term.buffer.active.baseY)?.translateToString(true)).toBe("XY");

    // 4. Expired drain deadline (old FIFO never reaches EOF): recovery rejects
    //    the unverified pass and retries cleanly once EOF works again.
    h2.detach();
    v1.rawFrames.length = 0;
    endPrevOnRotate = false;
    displayState = "0 8 0 0 2 3 16 tabs=8";
    captureBody = "VERIFIED\n";
    activeStream!.write(Buffer.from("T".repeat(220)));
    await Bun.sleep(320);
    expect(v1.rawFrames.length).toBe(0);
    endPrevOnRotate = true;
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("VERIFIED");

    h1.detach();
  } finally {
    releaseHeldMkfifo();
    for (const s of streamsByPath.values()) s.destroy();
    v1.term.dispose();
    v2.term.dispose();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("burst recovery preserves paused primary queued output, keeps verified SGR resets, drops truncated backpressured VT prefixes, and stops late rotated pipe on teardown", async () => {
  const streamsByPath = new Map<string, PassThrough>();
  let activeStream: PassThrough | null = null;
  const readSpy = spyOn(fs, "createReadStream").mockImplementation((fifoPath: fs.PathLike) => {
    const pt = new PassThrough();
    streamsByPath.set(String(fifoPath), pt);
    activeStream = pt;
    return pt as unknown as fs.ReadStream;
  });

  let displayState = "0 0 0 0 2 3 16 tabs=8";
  let captureBody = "\n";
  let onRotatePipe: ((prev: PassThrough | null) => void) | null = null;
  let holdNextCapture = false;
  let releaseCapture: (() => void) | null = null;
  const releaseHeldCapture = () => {
    const fn = releaseCapture;
    releaseCapture = null;
    fn?.();
  };
  let stopPipeCalls = 0;

  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "pipe-pane" && args.length === 3) {
        stopPipeCalls += 1;
        return done(0);
      }
      if (args[0] === "display-message") {
        if (args.at(-1)?.includes("window_layout")) {
          return { status: 0, signal: null, stdout: ["@1", "layout", "1", "16", "3"].join(TMUX_FIELD_SEP), stderr: "" };
        }
        return { status: 0, signal: null, stdout: displayState, stderr: "" };
      }
      if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
      if (args[0] === "capture-pane") {
        if (holdNextCapture) {
          holdNextCapture = false;
          await new Promise<void>((resolve) => { releaseCapture = resolve; });
        }
        const prev = activeStream;
        if (args.includes("pipe-pane")) {
          const cb = onRotatePipe;
          onRotatePipe = null;
          cb?.(prev);
          prev?.end();
        }
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return done(0);
    }
  };

  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 10, sampleMs: 10 },
    terminalBurst: { windowMs: 200, thresholdBytes: 128, quietMs: 25, maxWaitMs: 300, retryWaitMs: 35 }
  });
  (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const makeViewer = () => {
    const term = new Terminal({ cols: 16, rows: 3 });
    const rawFrames: Array<string | Uint8Array> = [];
    const pendingWrites: Promise<void>[] = [];
    const writeFrame = createTerminalFrameWriter({
      write: (text) => writeXterm(term, text),
      reset: () => term.reset(),
      resetFirst: false
    });
    const ws = {
      readyState: 1,
      send(data: string | Uint8Array) {
        const frame = typeof data === "string" ? data : new Uint8Array(data);
        rawFrames.push(frame);
        pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
      },
      close() {}
    };
    const waitFrames = async (minCount: number) => {
      const deadline = Date.now() + 2000;
      while (rawFrames.length < minCount && Date.now() < deadline) await Bun.sleep(10);
      await Promise.all(pendingWrites.splice(0));
      await writeXterm(term, "");
    };
    return { term, rawFrames, ws, waitFrames };
  };

  const v1 = makeViewer();
  const v2 = makeViewer();
  try {
    const h1 = rt.attachViewer("%1", v1.ws as never, { cols: 16, rows: 3 }, { historyRows: 500 });
    await h1.ready;
    await v1.waitFrames(1);

    // 1a. Backpressured FIFO draining >= 4096 bytes ending in an explicit SGR
    //     reset (`\x1b[31mEND\x1b[0m`) preserves default SGR even though the
    //     rendered cell before the cursor is red: next live `Z` stays default.
    v1.rawFrames.length = 0;
    displayState = "0 3 0 0 2 3 16 tabs=8";
    captureBody = "\u001b[31mEND\u001b[39m\n";
    onRotatePipe = (prev) => {
      prev?.write(Buffer.from(`${"A".repeat(8192)}\u001b[31mEND\u001b[0m`));
    };
    activeStream!.write(Buffer.from("B".repeat(220)));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    activeStream!.write(Buffer.from("Z"));
    await v1.waitFrames(1);
    const row0 = v1.term.buffer.active.getLine(v1.term.buffer.active.baseY);
    expect(row0?.translateToString(true)).toBe("ENDZ");
    expect(row0?.getCell(3)?.getFgColor()).toBe(-1);

    // 1b. Backpressured FIFO truncated mid-escape (`A*8192 + ESC [`) discards
    //     the truncated prefix so next live `Z` renders printable `Z`, not `ESC [ Z`.
    v1.rawFrames.length = 0;
    displayState = "0 3 0 0 2 3 16 tabs=8";
    captureBody = "END\n";
    onRotatePipe = (prev) => {
      prev?.write(Buffer.from(`${"A".repeat(8192)}\u001b[`));
    };
    activeStream!.write(Buffer.from("C".repeat(220)));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    activeStream!.write(Buffer.from("Z"));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("ENDZ");

    // 1c. Draining >= 4096 bytes ending in genuine partial UTF-8 (`E2 82`)
    //     preserves the UTF-8 prefix across recovery so post-capture `AC` renders `€`.
    v1.rawFrames.length = 0;
    displayState = "0 0 0 0 2 3 16 tabs=8";
    captureBody = "\n";
    onRotatePipe = (prev) => {
      prev?.write(Buffer.concat([Buffer.from("A".repeat(8192)), Buffer.from([0xe2, 0x82])]));
    };
    activeStream!.write(Buffer.from("U".repeat(220)));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    activeStream!.write(Buffer.from([0xac]));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("€");

    // 1d. Failed pending recovery capture after live partial UTF-8 (`E2 82`)
    //     must NOT stage a duplicate prefix; subsequent live `AC` renders `€` (not `€` with U+FFFD).
    v1.rawFrames.length = 0;
    displayState = "0 0 0 0 2 3 16 tabs=8";
    captureBody = "\n";
    activeStream!.write(Buffer.from("\u001b[2J\u001b[H"));
    await v1.waitFrames(1);
    v1.rawFrames.length = 0;
    activeStream!.write(Buffer.from([0xe2, 0x82]));
    await v1.waitFrames(1);
    (rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.add(v1.ws);
    const savedRun = runner.run;
    runner.run = async (bin: string, args: string[]) => {
      if (args[0] === "capture-pane") return done(1);
      return savedRun(bin, args);
    };
    try {
      await (rt as unknown as {
        burstRecovery: { capturePendingClient: (p: string, w: unknown, r: number, ok: () => boolean) => Promise<boolean> };
      }).burstRecovery.capturePendingClient("%1", v1.ws, 500, () => true);
    } finally {
      runner.run = savedRun;
    }
    (rt as unknown as { burstRecovery: { clearRetryTimer: (p: string) => void } }).burstRecovery.clearRetryTimer("%1");
    (rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.delete(v1.ws);
    v1.rawFrames.length = 0;
    activeStream!.write(Buffer.from([0xac]));
    await v1.waitFrames(1);
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("€");

    // 2. Two viewers: v2 is paused+held for refitting while a burst settles (v1 is
    //    live and receives the burst recovery). When v2's settled capture runs
    //    via capturePendingClientRecovery with v1 as extraLiveClient, paused v2
    //    is painted AND keeps its caller-owned hold across rotation replay so
    //    post-capture `Z` arrives on BOTH v1 and v2 ("REPAIRZ") after release.
    const h2 = rt.attachViewer("%1", v2.ws as never, { cols: 16, rows: 3 }, { historyRows: 500 });
    await h2.ready;
    await v2.waitFrames(1);
    const pipeMgr = (rt as unknown as {
      pipeManager: {
        pauseTerminalClientOutput: (p: string, w: unknown) => void;
        holdTerminalClientOutput: (p: string, w: unknown) => void;
        releaseTerminalClientOutput: (p: string, w: unknown) => void;
      };
    }).pipeManager;
    pipeMgr.pauseTerminalClientOutput("%1", v2.ws);
    v1.rawFrames.length = 0;
    v2.rawFrames.length = 0;
    displayState = "0 6 0 0 2 3 16 tabs=8";
    captureBody = "REPAIR\n";
    activeStream!.write(Buffer.from("P".repeat(220)));
    await v1.waitFrames(1);
    expect((rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.has(v2.ws)).toBe(true);
    // Hold v2 just like scheduleSettledFrame/handOver does, and queue `Z` on the
    // new FIFO while the old FIFO is finishing its drain.
    v1.rawFrames.length = 0;
    v2.rawFrames.length = 0;
    pipeMgr.holdTerminalClientOutput("%1", v2.ws);
    let endOldLater: PassThrough | null = null;
    onRotatePipe = (prev) => {
      endOldLater = prev;
    };
    const origRun = runner.run;
    runner.run = async (bin: string, args: string[]) => {
      if (args[0] === "capture-pane" && args.includes("pipe-pane") && onRotatePipe) {
        const prev = activeStream;
        const cb = onRotatePipe;
        onRotatePipe = null;
        cb(prev);
        // Delay prev.end() slightly so nextSource is opened and receives `Z`
        // into `queuedNext` before prev finishes draining.
        setTimeout(() => {
          activeStream?.write(Buffer.from("Z"));
          prev?.end();
        }, 15);
        return { status: 0, signal: null, stdout: captureBody, stderr: "" };
      }
      return origRun(bin, args);
    };
    try {
      await (rt as unknown as {
        burstRecovery: { capturePendingClient: (p: string, w: unknown, r: number, ok: () => boolean) => Promise<boolean> };
      }).burstRecovery.capturePendingClient("%1", v2.ws, 500, () => true);
    } finally {
      runner.run = origRun;
      if (endOldLater && !(endOldLater as PassThrough).writableEnded) (endOldLater as PassThrough).end();
      pipeMgr.releaseTerminalClientOutput("%1", v2.ws);
    }
    await v1.waitFrames(2);
    await v2.waitFrames(2);
    expect(v1.term.buffer.active.getLine(v1.term.buffer.active.baseY)?.translateToString(true)).toBe("REPAIRZ");
    expect(v2.term.buffer.active.getLine(v2.term.buffer.active.baseY)?.translateToString(true)).toBe("REPAIRZ");
    expect((rt as unknown as { burstRecovery: { pendingClients: Set<unknown> } }).burstRecovery.pendingClients.has(v2.ws)).toBe(false);
    h2.detach();

    // 3. Teardown overtaking an in-flight atomic rotation must invoke
    //    compensating `pipe-pane -t %1` stop so no replacement pipe lingers.
    holdNextCapture = true;
    displayState = "0 0 0 0 2 3 16 tabs=8";
    captureBody = "\n";
    activeStream!.write(Buffer.from("D".repeat(220)));
    const dHold = Date.now() + 2000;
    while (releaseCapture === null && Date.now() < dHold) await Bun.sleep(5);
    const stopsBefore = stopPipeCalls;
    h1.detach();
    await Bun.sleep(20);
    const stopsAfterDetach = stopPipeCalls;
    releaseHeldCapture();
    const dStop = Date.now() + 2000;
    while (stopPipeCalls <= stopsAfterDetach && Date.now() < dStop) await Bun.sleep(10);
    expect(stopPipeCalls).toBeGreaterThan(Math.max(stopsBefore, stopsAfterDetach));
  } finally {
    releaseHeldCapture();
    for (const s of streamsByPath.values()) s.destroy();
    v1.term.dispose();
    v2.term.dispose();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("refresh repaints full screen and preserves active DECSTBM scroll region and saved cursor", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const rows = Array.from({ length: 8 }, (_, i) => `ROW_${i + 1}`);
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        // altOn=1, cursorX=5, cursorY=7, scrollUpper=1, scrollLower=6 (CSI 2;7r), paneHeight=8, paneWidth=20
        return { status: 0, signal: null, stdout: "1 5 7 1 6 8 20", stderr: "" };
      }
      if (args[0] === "capture-pane") {
        return { status: 0, signal: null, stdout: `${rows.join("\n")}\n`, stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 20, rows: 8 });
  const pendingWrites: Promise<void>[] = [];
  let frames = 0;
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      frames += 1;
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const drain = async () => {
    while (pendingWrites.length > 0) {
      await Promise.all(pendingWrites.splice(0));
    }
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 20, rows: 8 }, { historyRows: 0 });
    await handle.ready;
    await drain();

    // Enter alt screen, save cursor at (3, 4), set DECSTBM scroll region 2..7, paint 8 rows.
    const beforeInit = frames;
    const setup = "\u001b[?1049h\u001b[4;3H\u001b7\u001b[2;7r"
      + rows.map((text, idx) => `\u001b[${idx + 1};1H${text}`).join("")
      + "\u001b[8;6H";
    stream.write(Buffer.from(setup));
    const deadline = Date.now() + 2000;
    while (frames === beforeInit && Date.now() < deadline) await Bun.sleep(5);
    await drain();

    // Trigger normal refresh: must repaint all 8 rows without scrolling row 2 away.
    const beforeRefresh = frames;
    await handle.handleMessage(JSON.stringify({ type: "refresh" }));
    while (frames === beforeRefresh && Date.now() < deadline) await Bun.sleep(5);
    await drain();

    const visible = Array.from({ length: 8 }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true));
    expect(visible).toEqual(rows);
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([5, 7]);

    // Verify DECSTBM 2..7 is still active: a newline at row 7 scrolls rows 2..7 only,
    // leaving ROW_1 and ROW_8 untouched.
    const beforeScroll = frames;
    stream.write(Buffer.from("\u001b[7;1H\nINSIDE"));
    while (frames === beforeScroll && Date.now() < deadline) await Bun.sleep(5);
    await drain();
    const afterScroll = Array.from({ length: 8 }, (_, i) => term.buffer.active.getLine(i)?.translateToString(true));
    expect(afterScroll[0]).toBe("ROW_1");
    expect(afterScroll[1]).toBe("ROW_3");
    expect(afterScroll[6]).toBe("INSIDE");
    expect(afterScroll[7]).toBe("ROW_8");

    // Verify saved cursor from ESC 7 was preserved across refresh.
    const beforeRestore = frames;
    stream.write(Buffer.from("\u001b8"));
    while (frames === beforeRestore && Date.now() < deadline) await Bun.sleep(5);
    await drain();
    expect([term.buffer.active.cursorX, term.buffer.active.cursorY]).toEqual([2, 3]);

    handle.detach();
  } finally {
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("refresh does not duplicate held partial UTF-8 bytes and preserves pre-hold split UTF-8 characters", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  let holdCapture = false;
  let releaseCapture: (() => void) | null = null;
  let captureStarted: (() => void) | null = null;
  const releaseHeld = () => {
    const fn = releaseCapture;
    releaseCapture = null;
    fn?.();
  };
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        return { status: 0, signal: null, stdout: "0 0 0 0 4 5 20", stderr: "" };
      }
      if (args[0] === "capture-pane") {
        if (holdCapture) {
          holdCapture = false;
          captureStarted?.();
          await new Promise<void>((resolve) => { releaseCapture = resolve; });
        }
        return { status: 0, signal: null, stdout: "\n", stderr: "" };
      }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });

  const term = new Terminal({ cols: 20, rows: 5 });
  const pendingWrites: Promise<void>[] = [];
  let frames = 0;
  const writeFrame = createTerminalFrameWriter({
    write: (text) => writeXterm(term, text),
    reset: () => term.reset(),
    resetFirst: false
  });
  const ws = {
    readyState: 1,
    send(data: string | Uint8Array) {
      frames += 1;
      const frame = typeof data === "string" ? data : new Uint8Array(data);
      pendingWrites.push(writeFrame(typeof frame === "string" ? frame : frame.buffer));
    },
    close() {}
  };
  const drain = async () => {
    while (pendingWrites.length > 0) await Promise.all(pendingWrites.splice(0));
    await writeXterm(term, "");
  };

  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 20, rows: 5 }, { historyRows: 0 });
    await handle.ready;
    await drain();

    // 1. Partial UTF-8 (0xe4 0xb8) arrives DURING capture-pane (enters heldOutput),
    //    followed by 0xad AFTER refresh finishes: must decode as "中", not "中".
    holdCapture = true;
    const started1 = new Promise<void>((resolve) => { captureStarted = resolve; });
    const refresh1 = handle.handleMessage(JSON.stringify({ type: "refresh" }));
    await started1;
    stream.write(Buffer.from([0xe4, 0xb8]));
    await Bun.sleep(15);
    releaseHeld();
    await refresh1;
    const beforeTail1 = frames;
    stream.write(Buffer.from([0xad]));
    const deadline1 = Date.now() + 2000;
    while (frames === beforeTail1 && Date.now() < deadline1) await Bun.sleep(5);
    await drain();
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("中");

    // 2. Partial UTF-8 (0xe4 0xb8) arrives BEFORE refresh starts, and 0xad arrives
    //    DURING capture-pane (enters heldOutput): pre-hold boundary restores "中".
    const beforeLead2 = frames;
    stream.write(Buffer.from([0xe4, 0xb8]));
    const deadline2 = Date.now() + 2000;
    while (frames === beforeLead2 && Date.now() < deadline2) await Bun.sleep(5);
    await drain();

    holdCapture = true;
    const started2 = new Promise<void>((resolve) => { captureStarted = resolve; });
    const refresh2 = handle.handleMessage(JSON.stringify({ type: "refresh" }));
    await started2;
    stream.write(Buffer.from([0xad]));
    await Bun.sleep(15);
    releaseHeld();
    await refresh2;
    await drain();
    expect(term.buffer.active.getLine(0)?.translateToString(true)).toBe("中");

    handle.detach();
  } finally {
    releaseHeld();
    term.dispose();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("fitted attach paints immediately on unchanged pane, cancels initial settle when superseded, and skips capturePaneRows during DECSET 2026 sync", async () => {
  // 1. Unchanged single-pane window already at 80x24: skips the 5s settle timer and paints immediately with 0 capture-pane -p polls.
  {
    const stream = new PassThrough();
    const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
    let plainCaptures = 0;
    const runner = {
      run: async (_binary: string, args: string[]): Promise<CommandResult> => {
        if (args[0] === "display-message") {
          if (args.at(-1)?.includes("window_layout")) {
            return { status: 0, signal: null, stdout: ["@1", "layout", "0", "80", "24", "1", "80", "24"].join(TMUX_FIELD_SEP), stderr: "" };
          }
          return { status: 0, signal: null, stdout: "0 0 0 0 23 24 80", stderr: "" };
        }
        if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
        if (args[0] === "capture-pane") {
          if (!args.includes("-e")) plainCaptures += 1;
          return { status: 0, signal: null, stdout: "FAST_PAINT\n", stderr: "" };
        }
        return done(0);
      }
    };
    const rt = new TmuxRuntime({
      tmuxClient: { socketArgs: [], runner },
      projectsStore: {} as never,
      workersStore: {} as never,
      fitSettleIntervals: { firstSampleMs: 5_000, sampleMs: 5_000 }
    });
    (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
    (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
      run: async () => done(0)
    });
    const frames: string[] = [];
    const ws = { readyState: 1, send(d: string | Uint8Array) { frames.push(typeof d === "string" ? d : Buffer.from(d).toString("utf8")); }, close() {} };
    try {
      const started = Date.now();
      const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { fit: true });
      await handle.ready;
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(plainCaptures).toBe(0);
      expect(frames.some((f) => f.includes("FAST_PAINT"))).toBe(true);
      handle.detach();
    } finally {
      stream.destroy();
      await rt.dispose();
      readSpy.mockRestore();
    }
  }

  // 2. Initial fit settle is cancelled cleanly when superseded by refresh/fit:false (ready resolves, no stale second settle).
  {
    const stream = new PassThrough();
    const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
    let plainCaptures = 0;
    const runner = {
      run: async (_binary: string, args: string[]): Promise<CommandResult> => {
        if (args[0] === "display-message") {
          if (args.at(-1)?.includes("window_layout")) {
            return { status: 0, signal: null, stdout: ["@1", "layout", "0", "160", "44", "2", "80", "44"].join(TMUX_FIELD_SEP), stderr: "" };
          }
          return { status: 0, signal: null, stdout: "0 0 0 0 23 24 80", stderr: "" };
        }
        if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
        if (args[0] === "capture-pane") {
          if (!args.includes("-e")) plainCaptures += 1;
          return { status: 0, signal: null, stdout: "AFTER_REFRESH\n", stderr: "" };
        }
        return done(0);
      }
    };
    const rt = new TmuxRuntime({
      tmuxClient: { socketArgs: [], runner },
      projectsStore: {} as never,
      workersStore: {} as never,
      fitSettleIntervals: { firstSampleMs: 40, sampleMs: 40 }
    });
    (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
    (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
      run: async () => done(0)
    });
    const frames: string[] = [];
    const ws = { readyState: 1, send(d: string | Uint8Array) { frames.push(typeof d === "string" ? d : Buffer.from(d).toString("utf8")); }, close() {} };
    try {
      const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { fit: true });
      await handle.handleMessage(JSON.stringify({ type: "refresh" }));
      await handle.ready;
      await Bun.sleep(100);
      expect(plainCaptures).toBe(0);
      expect(frames.filter((f) => f.includes("AFTER_REFRESH"))).toHaveLength(1);
      handle.detach();
    } finally {
      stream.destroy();
      await rt.dispose();
      readSpy.mockRestore();
    }
  }

  // 3. During an open DECSET 2026 synchronized output frame, FitSettle skips spawning capture-pane -p until sync closes.
  {
    const stream = new PassThrough();
    const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
    let plainCaptures = 0;
    const runner = {
      run: async (_binary: string, args: string[]): Promise<CommandResult> => {
        if (args[0] === "display-message") {
          if (args.at(-1)?.includes("window_layout")) {
            return { status: 0, signal: null, stdout: ["@1", "layout", "0", "160", "44", "2", "80", "44"].join(TMUX_FIELD_SEP), stderr: "" };
          }
          return { status: 0, signal: null, stdout: "0 0 0 0 23 24 80", stderr: "" };
        }
        if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
        if (args[0] === "resize-window") {
          // Open a DECSET 2026 synchronized redraw right after resize.
          setImmediate(() => stream.write(Buffer.from("\u001b[?2026hSYNCING")));
        }
        if (args[0] === "capture-pane") {
          if (!args.includes("-e")) plainCaptures += 1;
          return { status: 0, signal: null, stdout: "SYNCED_DONE\n", stderr: "" };
        }
        return done(0);
      }
    };
    const rt = new TmuxRuntime({
      tmuxClient: { socketArgs: [], runner },
      projectsStore: {} as never,
      workersStore: {} as never,
      fitSettleIntervals: { firstSampleMs: 15, sampleMs: 15 }
    });
    (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
    (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
      run: async () => done(0)
    });
    const frames: string[] = [];
    const ws = { readyState: 1, send(d: string | Uint8Array) { frames.push(typeof d === "string" ? d : Buffer.from(d).toString("utf8")); }, close() {} };
    try {
      const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { fit: true });
      await Bun.sleep(90);
      // Several sample intervals elapsed while DECSET 2026 was open: zero capture-pane -p forks spawned.
      expect(plainCaptures).toBe(0);
      stream.write(Buffer.from("\u001b[?2026l"));
      await handle.ready;
      expect(plainCaptures).toBeGreaterThanOrEqual(1);
      expect(frames.some((f) => f.includes("SYNCED_DONE"))).toBe(true);
      handle.detach();
    } finally {
      stream.destroy();
      await rt.dispose();
      readSpy.mockRestore();
    }
  }
});

test("superseding an unsettled initial fit preserves initial historyRows on the replacement paint, and a settle timeout unpauses live output", async () => {
  // 1. Early replacement fit:true before initial paint still captures requested historyRows (500),
  //    then a subsequent refresh captures visible screen only (-S 0).
  {
    const stream = new PassThrough();
    const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
    const captureStarts: string[] = [];
    const runner = {
      run: async (_binary: string, args: string[]): Promise<CommandResult> => {
        if (args[0] === "display-message") {
          if (args.at(-1)?.includes("window_layout")) {
            return { status: 0, signal: null, stdout: ["@1", "layout", "0", "160", "44", "2", "80", "44"].join(TMUX_FIELD_SEP), stderr: "" };
          }
          return { status: 0, signal: null, stdout: "0 0 0 0 23 24 80", stderr: "" };
        }
        if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
        if (args[0] === "capture-pane") {
          if (args.includes("-e")) {
            const sIdx = args.indexOf("-S");
            if (sIdx >= 0) captureStarts.push(args[sIdx + 1]!);
          }
          return { status: 0, signal: null, stdout: "HISTORY_LINE\n", stderr: "" };
        }
        return done(0);
      }
    };
    const rt = new TmuxRuntime({
      tmuxClient: { socketArgs: [], runner },
      projectsStore: {} as never,
      workersStore: {} as never,
      fitSettleIntervals: { firstSampleMs: 15, sampleMs: 15 }
    });
    (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
    (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
      run: async () => done(0)
    });
    const frames: string[] = [];
    const ws = { readyState: 1, send(d: string | Uint8Array) { frames.push(typeof d === "string" ? d : Buffer.from(d).toString("utf8")); }, close() {} };
    try {
      const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { fit: true, historyRows: 500 });
      await handle.handleMessage(JSON.stringify({ type: "fit", enabled: true, cols: 100, rows: 30 }));
      await handle.ready;
      const deadline = Date.now() + 2000;
      while (captureStarts.length < 1 && Date.now() < deadline) await Bun.sleep(10);
      expect(captureStarts[0]).toBe("-500");

      await handle.handleMessage(JSON.stringify({ type: "refresh" }));
      expect(captureStarts[1]).toBe("0");
      handle.detach();
    } finally {
      stream.destroy();
      await rt.dispose();
      readSpy.mockRestore();
    }
  }

  // 2. If capturePaneRows fails after the 1.4s settle cap, initial attach must still hand over
  //    and unpause live output rather than stranding the viewer paused.
  {
    const stream = new PassThrough();
    const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
    const runner = {
      run: async (_binary: string, args: string[]): Promise<CommandResult> => {
        if (args[0] === "display-message") {
          if (args.at(-1)?.includes("window_layout")) {
            return { status: 0, signal: null, stdout: ["@1", "layout", "0", "160", "44", "2", "80", "44"].join(TMUX_FIELD_SEP), stderr: "" };
          }
          return { status: 0, signal: null, stdout: "0 0 0 0 23 24 80", stderr: "" };
        }
        if (args[0] === "list-panes") return { status: 0, signal: null, stdout: ["%1", "1"].join(TMUX_FIELD_SEP), stderr: "" };
        if (args[0] === "capture-pane" && !args.includes("-e")) {
          // Simulate a slow tmux capture-pane -p that fails past INITIAL_FIT_SETTLE_MAX_MS.
          return { status: 1, signal: null, stdout: "", stderr: "timed out" };
        }
        if (args[0] === "capture-pane") {
          return { status: 0, signal: null, stdout: "RECOVERED\n", stderr: "" };
        }
        return done(0);
      }
    };
    const rt = new TmuxRuntime({
      tmuxClient: { socketArgs: [], runner },
      projectsStore: {} as never,
      workersStore: {} as never,
      fitSettleIntervals: { firstSampleMs: 1_450, sampleMs: 10 }
    });
    (rt as unknown as { fitManager: { persistFitLease: () => void } }).fitManager.persistFitLease = () => {};
    (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
      run: async () => done(0)
    });
    const frames: string[] = [];
    const ws = { readyState: 1, send(d: string | Uint8Array) { frames.push(typeof d === "string" ? d : Buffer.from(d).toString("utf8")); }, close() {} };
    try {
      const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { fit: true });
      await handle.ready;
      stream.write(Buffer.from("LIVE_AFTER_TIMEOUT"));
      const deadline = Date.now() + 2000;
      while (!frames.some((f) => f.includes("LIVE_AFTER_TIMEOUT")) && Date.now() < deadline) await Bun.sleep(10);
      expect(frames.some((f) => f.includes("LIVE_AFTER_TIMEOUT"))).toBe(true);
      handle.detach();
    } finally {
      stream.destroy();
      await rt.dispose();
      readSpy.mockRestore();
    }
  }
});

test("input chunks use 1024-byte send-keys batches and coalesce consecutive queued viewer inputs without reordering across sendKeys", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const sendKeysCalls: string[][] = [];
  let releaseFirstSend!: () => void;
  let firstSendStarted!: () => void;
  const firstStarted = new Promise<void>((resolve) => { firstSendStarted = resolve; });
  const firstGate = new Promise<void>((resolve) => { releaseFirstSend = resolve; });
  let gatedFirst = true;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "send-keys") {
        sendKeysCalls.push(args);
        if (gatedFirst) {
          gatedFirst = false;
          firstSendStarted();
          await firstGate;
        }
        return done(0);
      }
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: "\n", stderr: "" };
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });
  const ws = { readyState: 1, send() {}, close() {} };
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, { historyRows: 0 });
    await handle.ready;

    // 1. Large 2000-byte input splits into 2 chunks (1024 + 976), not 8.
    gatedFirst = false;
    await handle.handleMessage(JSON.stringify({ type: "input", data: "a".repeat(2000) }));
    expect(sendKeysCalls).toHaveLength(2);
    expect(sendKeysCalls[0]!.length - 4).toBe(1024);
    expect(sendKeysCalls[1]!.length - 4).toBe(976);

    // 2. While first input is in-flight, consecutive inputs from the same viewer coalesce into one
    //    send-keys turn, while an interleaved sendKeys preserves strict FIFO ordering.
    sendKeysCalls.length = 0;
    gatedFirst = true;
    const p1 = handle.handleMessage(JSON.stringify({ type: "input", data: "A" }));
    await firstStarted;
    const p2 = handle.handleMessage(JSON.stringify({ type: "input", data: "B" }));
    const p3 = handle.handleMessage(JSON.stringify({ type: "input", data: "C" }));
    const pMid = rt.sendKeys("%1", ["Enter"]);
    const p4 = handle.handleMessage(JSON.stringify({ type: "input", data: "D" }));
    releaseFirstSend();
    await Promise.all([p1, p2, p3, pMid, p4]);

    // Expect: "A" (1st), "BC" coalesced (2nd), Enter (3rd), "D" (4th).
    expect(sendKeysCalls).toEqual([
      ["send-keys", "-H", "-t", "%1", "41"],
      ["send-keys", "-H", "-t", "%1", "42", "43"],
      ["send-keys", "-t", "%1", "Enter"],
      ["send-keys", "-H", "-t", "%1", "44"]
    ]);
    handle.detach();
  } finally {
    releaseFirstSend();
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("TmuxRuntime notifies attachViewer onPipeEnded on unexpected FIFO EOF and unregisters on detach", async () => {
  const streams: PassThrough[] = [];
  const readSpy = spyOn(fs, "createReadStream").mockImplementation(() => {
    const pt = new PassThrough();
    streams.push(pt);
    return pt as unknown as fs.ReadStream;
  });
  let pipePaneCalls = 0;
  let failNextPipePane = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "pipe-pane" && args.includes("-O")) {
        pipePaneCalls += 1;
        if (failNextPipePane) return { status: 1, signal: null, stdout: "", stderr: "can't find pane: %1" };
        return done(0);
      }
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: "\n", stderr: "" };
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });
  const ws1 = { readyState: 1, send() {}, close() {} };
  const ws2 = { readyState: 1, send() {}, close() {} };
  let ended1 = 0;
  let ended2 = 0;
  try {
    const h1 = rt.attachViewer("%1", ws1 as never, { cols: 80, rows: 24 }, { historyRows: 0, onPipeEnded: () => { ended1 += 1; } });
    const h2 = rt.attachViewer("%1", ws2 as never, { cols: 80, rows: 24 }, { historyRows: 0, onPipeEnded: () => { ended2 += 1; } });
    await Promise.all([h1.ready, h2.ready]);
    expect(pipePaneCalls).toBe(1);

    // Unexpected FIFO EOF notifies both live viewers; failed re-arm notifies again.
    failNextPipePane = true;
    streams[0]!.end();
    await Bun.sleep(10);
    expect([ended1, ended2]).toEqual([1, 1]);

    // Detaching ws2 unregisters its listener before the 100ms re-arm failure fires.
    h2.detach();
    await Bun.sleep(160);
    expect(ended1).toBe(2);
    expect(ended2).toBe(1);

    // Detaching the last viewer tears down the pipe cleanly without firing onPipeEnded.
    h1.detach();
    await Bun.sleep(20);
    expect(ended1).toBe(2);
  } finally {
    for (const s of streams) s.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("TmuxRuntime with expectPid checks pane pid atomically via if-shell -F and invokes onPidMismatch without sending later chunks", async () => {
  const stream = new PassThrough();
  const readSpy = spyOn(fs, "createReadStream").mockReturnValue(stream as unknown as fs.ReadStream);
  const ifShellCalls: string[][] = [];
  let mismatchNext = false;
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "if-shell") {
        ifShellCalls.push(args);
        if (mismatchNext) return { status: 0, signal: null, stdout: "__MANDATE_PID_MISMATCH__\n", stderr: "" };
        return done(0);
      }
      if (args[0] === "display-message") return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: "\n", stderr: "" };
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });
  const ws = { readyState: 1, send() {}, close() {} };
  let mismatches = 0;
  try {
    const handle = rt.attachViewer("%1", ws as never, { cols: 80, rows: 24 }, {
      historyRows: 0,
      expectPid: 4242,
      onPidMismatch: () => { mismatches += 1; }
    });
    expect(handle.inputChecksPid).toBe(true);
    await handle.ready;

    await handle.handleMessage(JSON.stringify({ type: "input", data: "hi" }));
    expect(ifShellCalls).toEqual([[
      "if-shell",
      "-F",
      "-t",
      "%1",
      "#{&&:#{==:#{pane_id},%1},#{==:#{pane_pid},4242}}",
      "send-keys -H -t %1 68 69",
      "display-message -p __MANDATE_PID_MISMATCH__"
    ]]);
    expect(mismatches).toBe(0);

    // On mismatch, multi-chunk paste stops after chunk 1, notifies once, and drops later input.
    ifShellCalls.length = 0;
    mismatchNext = true;
    await handle.handleMessage(JSON.stringify({ type: "input", data: "a".repeat(2000) }));
    await handle.handleMessage(JSON.stringify({ type: "input", data: "more" }));
    expect(ifShellCalls).toHaveLength(1);
    expect(mismatches).toBe(1);
    handle.detach();
  } finally {
    stream.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});

test("passive input from a muted hidden This-screen viewer forwards bytes without stealing the visible viewer's fit lease", async () => {
  const streams: PassThrough[] = [];
  const readSpy = spyOn(fs, "createReadStream").mockImplementation(() => {
    const pt = new PassThrough();
    streams.push(pt);
    return pt as unknown as fs.ReadStream;
  });
  const zoomCalls: string[][] = [];
  const sendKeysCalls: string[][] = [];
  let activePane = "%1";
  const runner = {
    run: async (_binary: string, args: string[]): Promise<CommandResult> => {
      if (args[0] === "display-message") {
        if (args.some((a) => a.includes("#{window_id}"))) {
          return { status: 0, signal: null, stdout: `@1${TMUX_FIELD_SEP}layout${TMUX_FIELD_SEP}1${TMUX_FIELD_SEP}80${TMUX_FIELD_SEP}24${TMUX_FIELD_SEP}2${TMUX_FIELD_SEP}80${TMUX_FIELD_SEP}24`, stderr: "" };
        }
        return { status: 0, signal: null, stdout: "0 0 0", stderr: "" };
      }
      if (args[0] === "list-panes") return { status: 0, signal: null, stdout: `%1${TMUX_FIELD_SEP}${activePane === "%1" ? 1 : 0}\n%2${TMUX_FIELD_SEP}${activePane === "%2" ? 1 : 0}\n`, stderr: "" };
      if (args[0] === "show-options") return { status: 0, signal: null, stdout: "", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, signal: null, stdout: "\n", stderr: "" };
      if (args[0] === "select-pane") {
        activePane = args[args.indexOf("-t") + 1] ?? activePane;
        zoomCalls.push(args);
        return done(0);
      }
      if (args[0] === "resize-pane") { zoomCalls.push(args); return done(0); }
      if (args[0] === "send-keys") { sendKeysCalls.push(args); return done(0); }
      return done(0);
    }
  };
  const rt = new TmuxRuntime({
    tmuxClient: { socketArgs: [], runner },
    projectsStore: {} as never,
    workersStore: {} as never,
    fitSettleIntervals: { firstSampleMs: 5, sampleMs: 5 }
  });
  (rt as unknown as { pipeManager: { fifoRunner: () => { run: () => Promise<CommandResult> } } }).pipeManager.fifoRunner = () => ({
    run: async () => done(0)
  });
  const ws1 = { readyState: 1, send() {}, close() {} };
  const ws2 = { readyState: 1, send() {}, close() {} };
  try {
    // v1 fits %1 on This screen (non-Auto); v2 then takes @1 for %2, muting v1.
    const h1 = rt.attachViewer("%1", ws1 as never, { cols: 80, rows: 24 }, { fit: true, auto: false, historyRows: 0 });
    await h1.ready;
    const h2 = rt.attachViewer("%2", ws2 as never, { cols: 80, rows: 24 }, { fit: true, auto: false, historyRows: 0 });
    await h2.ready;

    // A passive CPR reply from muted hidden v1 must NOT reclaim @1 from v2.
    zoomCalls.length = 0;
    sendKeysCalls.length = 0;
    await h1.handleMessage(JSON.stringify({ type: "input", data: "\u001b[1;1R", passive: true }));
    expect(zoomCalls).toEqual([]);
    expect(sendKeysCalls).toHaveLength(1);

    // Non-passive user input from v1 DOES reclaim @1.
    await h1.handleMessage(JSON.stringify({ type: "input", data: "a" }));
    expect(zoomCalls.some((c) => c[0] === "select-pane" && c.includes("%1"))).toBe(true);
    h1.detach();
    h2.detach();
  } finally {
    for (const s of streams) s.destroy();
    await rt.dispose();
    readSpy.mockRestore();
  }
});
