import { afterEach, expect, setSystemTime, test } from "bun:test";
import { openTerminalViewer, PID_RECHECK_MS } from "../src/server/modules/panes/terminal-route.js";

const PARAMS = { cols: 80, rows: 24, fit: false, historyRows: 1000 };

function fakes(livePid: number | null) {
  const closed: Array<[number, string]> = [];
  const attached: string[] = [];
  const frames: unknown[] = [];
  let resolvePid!: (pid: number | null) => void;
  const ws = { close: (code: number, reason: string) => { closed.push([code, reason]); } } as never;
  const deps = {
    tmuxRuntime: {
      attachViewer: (paneId: string) => {
        attached.push(paneId);
        return { handleMessage: async (data: unknown) => { frames.push(data); }, detach: () => {} };
      }
    } as never,
    panePid: () => new Promise<number | null>((resolve) => { resolvePid = resolve; })
  };
  return { ws, deps, closed, attached, frames, answer: () => resolvePid(livePid) };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("a pid that matches attaches and frames sent before the attach arrive in order", async () => {
  const f = fakes(4242);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  viewer.handleMessage("a");
  viewer.handleMessage("b");
  f.answer();
  await settle();
  viewer.handleMessage("c");
  await settle();
  expect(f.attached).toEqual(["%7"]);
  expect(f.frames).toEqual(["a", "b", "c"]);
  expect(f.closed).toEqual([]);
});

test("a pid that does not match closes with 4404 and attaches nothing", async () => {
  const f = fakes(5000);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  viewer.handleMessage("typed");
  f.answer();
  await settle();
  expect(f.closed).toEqual([[4404, "pane closed"]]);
  expect(f.attached).toEqual([]);
  expect(f.frames).toEqual([]);
});

test("a pane that is gone closes with 4404", async () => {
  const f = fakes(null);
  openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  expect(f.closed).toEqual([[4404, "pane closed"]]);
});

test("no pid attaches as today", () => {
  const f = fakes(4242);
  openTerminalViewer({ paneId: "%7", expectPid: null, ...PARAMS }, f.ws, f.deps);
  expect(f.attached).toEqual(["%7"]);
});

/** A pane whose pid tmux gives, in turn, from `answers`; each lookup waits for `answer()`. */
function changing(answers: Array<number | null | Error>, options: { inputChecksPid?: boolean } = {}) {
  const closed: Array<[number, string]> = [];
  const frames: unknown[] = [];
  let detached = 0;
  let asked = 0;
  let onPipeEnded: (() => void) | undefined;
  let onPidMismatch: (() => void) | undefined;
  const pending: Array<() => void> = [];
  const ws = { close: (code: number, reason: string) => { closed.push([code, reason]); } } as never;
  const deps = {
    tmuxRuntime: {
      attachViewer: (
        _paneId: string,
        _ws: unknown,
        _size: unknown,
        opts?: { onPipeEnded?: () => void; onPidMismatch?: () => void }
      ) => {
        onPipeEnded = opts?.onPipeEnded;
        onPidMismatch = opts?.onPidMismatch;
        return {
          ...(options.inputChecksPid ? { inputChecksPid: true } : {}),
          handleMessage: async (data: unknown) => { frames.push(data); },
          detach: () => { detached += 1; }
        };
      }
    } as never,
    panePid: () => {
      const next = answers[asked++] ?? null;
      return new Promise<number | null>((resolve, reject) => {
        pending.push(() => {
          if (next instanceof Error) reject(next);
          else resolve(next);
        });
      });
    }
  };
  return {
    ws,
    deps,
    closed,
    frames,
    asked: () => asked,
    detached: () => detached,
    answer: () => pending.shift()!(),
    pipeEnded: () => onPipeEnded?.(),
    pidMismatch: () => onPidMismatch?.()
  };
}

afterEach(() => { setSystemTime(); });

test("an open terminal typed into after a pause asks tmux again on control frames; the same pid lets them through in order", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, 4242]);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  viewer.handleMessage("a");
  await settle();
  expect(f.asked()).toBe(1);
  setSystemTime(new Date(t0 + PID_RECHECK_MS + 1_000));
  viewer.handleMessage("b");
  viewer.handleMessage("c");
  await settle();
  expect(f.frames).toEqual(["a"]);
  expect(f.asked()).toBe(2);
  f.answer();
  await settle();
  expect(f.frames).toEqual(["a", "b", "c"]);
  expect(f.closed).toEqual([]);
});

test("with inputChecksPid, JSON input frames skip separate panePid rechecks while control frames still recheck and onPidMismatch closes 4404", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, 4242], { inputChecksPid: true });
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  // 60s pause: JSON input bypasses separate panePid because runtime verifies atomically in tmux.
  setSystemTime(new Date(t0 + 60_000));
  const typed = JSON.stringify({ type: "input", data: "echo hi\r" });
  viewer.handleMessage(typed);
  await settle();
  expect(f.asked()).toBe(1);
  expect(f.frames).toEqual([typed]);
  // Control frame after PID_RECHECK_MS still runs panePid; subsequent input waits in order.
  const fitMsg = JSON.stringify({ type: "fit", enabled: true, cols: 100, rows: 30 });
  const afterFit = JSON.stringify({ type: "input", data: "x" });
  viewer.handleMessage(fitMsg);
  viewer.handleMessage(afterFit);
  await settle();
  expect(f.asked()).toBe(2);
  expect(f.frames).toEqual([typed]);
  f.answer();
  await settle();
  expect(f.frames).toEqual([typed, fitMsg, afterFit]);
  // Atomic mismatch reported by runtime closes 4404 and detaches immediately.
  f.pidMismatch();
  expect(f.closed).toEqual([[4404, "pane closed"]]);
  expect(f.detached()).toBe(1);
});

test("an open terminal whose pane id another process took (tmux restarted) closes with 4404 before a key reaches it", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, 5000]);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  setSystemTime(new Date(t0 + PID_RECHECK_MS + 5_000));
  viewer.handleMessage("rm -rf build\r");
  await settle();
  f.answer();
  await settle();
  expect(f.frames).toEqual([]);
  expect(f.closed).toEqual([[4404, "pane closed"]]);
  expect(f.detached()).toBe(1);
  viewer.handleMessage("more");
  await settle();
  expect(f.frames).toEqual([]);
  expect(f.asked()).toBe(2);
});

test("keys waiting on a recheck when the viewer leaves still reach the pane once tmux says it is the same one", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, 4242]);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  setSystemTime(new Date(t0 + PID_RECHECK_MS + 3_000));
  viewer.handleMessage("make test");
  viewer.handleMessage("\r");
  viewer.detach();
  expect(f.detached()).toBe(1);
  f.answer();
  await settle();
  expect(f.frames).toEqual(["make test", "\r"]);
  expect(f.closed).toEqual([]);
});

test("keys waiting on a recheck when the viewer leaves are dropped if another process has the pane id", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, 5000]);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  setSystemTime(new Date(t0 + PID_RECHECK_MS + 3_000));
  viewer.handleMessage("make test\r");
  viewer.detach();
  f.answer();
  await settle();
  expect(f.frames).toEqual([]);
});

test("pipe EOF within PID_RECHECK_MS proactively rechecks pid and closes 4404 before any key is sent", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, null]);
  openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  setSystemTime(new Date(t0 + 2_000));
  f.pipeEnded();
  expect(f.asked()).toBe(2);
  f.answer();
  await settle();
  expect(f.closed).toEqual([[4404, "pane closed"]]);
  expect(f.detached()).toBe(1);
});

test("pipe EOF arriving while a pid check is in flight forces a fresh check before trusting or flushing keys", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, 4242, 5000]);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  // First EOF kicks off check #2; user types while check #2 is in flight.
  f.pipeEnded();
  viewer.handleMessage("danger\r");
  expect(f.asked()).toBe(2);
  // A second EOF arrives before check #2 answers (tmux restarted right after check #2 read 4242).
  f.pipeEnded();
  f.answer();
  await settle();
  // Stale matching answer must NOT flush keys; check #3 starts instead.
  expect(f.frames).toEqual([]);
  expect(f.closed).toEqual([]);
  expect(f.asked()).toBe(3);
  f.answer();
  await settle();
  expect(f.frames).toEqual([]);
  expect(f.closed).toEqual([[4404, "pane closed"]]);
});

test("a transient error on an idle proactive pipe-EOF check keeps the socket open and rechecks on the next message", async () => {
  const t0 = new Date("2026-11-13T10:00:00Z").getTime();
  setSystemTime(new Date(t0));
  const f = changing([4242, new Error("tmux busy"), 4242]);
  const viewer = openTerminalViewer({ paneId: "%7", expectPid: 4242, ...PARAMS }, f.ws, f.deps);
  f.answer();
  await settle();
  f.pipeEnded();
  f.answer();
  await settle();
  // Socket stays open, but confirmedAt was invalidated so the next key re-verifies.
  expect(f.closed).toEqual([]);
  viewer.handleMessage("ok");
  await settle();
  expect(f.frames).toEqual([]);
  expect(f.asked()).toBe(3);
  f.answer();
  await settle();
  expect(f.frames).toEqual(["ok"]);
  expect(f.closed).toEqual([]);
});

test("an Auto socket come back attaches with its resume, decided before the first paint", () => {
  const options: unknown[] = [];
  const deps = {
    tmuxRuntime: {
      attachViewer: (_paneId: string, _ws: unknown, _size: unknown, opts: unknown) => {
        options.push(opts);
        return { handleMessage: async () => {}, detach: () => {} };
      }
    } as never,
    panePid: async () => 4242
  };
  const ws = { close: () => {} } as never;
  openTerminalViewer({ paneId: "%7", expectPid: null, ...PARAMS, fit: true, auto: true, resume: true }, ws, deps);
  expect(options).toEqual([{ fit: true, auto: true, resume: true, historyRows: 1000 }]);
});
