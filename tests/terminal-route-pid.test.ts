import { afterEach, expect, setSystemTime, test } from "bun:test";
import { openTerminalViewer, PID_RECHECK_MS } from "../src/server/modules/panes/terminal-route.js";

const PARAMS = { cols: 80, rows: 24, fit: false, historyRows: 1000 };

const settle = () => new Promise((r) => setTimeout(r, 0));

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
