import { expect, test } from "bun:test";
import {
  createTerminalFrameWriter,
  createTerminalWriteQueue,
  MAX_IN_FLIGHT_WRITE_CHARS
} from "../../src/client/hooks/terminal/terminal-frames.js";

function writer(resetFirst: boolean) {
  const log: string[] = [];
  const write = createTerminalFrameWriter({
    resetFirst,
    reset: () => log.push("reset"),
    write: async (text) => { log.push(`write:${text}`); },
    onFrame: () => log.push("frame")
  });
  return { log, write };
}

test("a replacement socket resets the terminal once, right before its first frame", async () => {
  const { log, write } = writer(true);
  expect(log).toStrictEqual([]);
  await write("capture");
  await write(new TextEncoder().encode("live"));
  expect(log).toStrictEqual(["reset", "frame", "write:capture", "frame", "write:live"]);
});

test("the first connection never resets", async () => {
  const { log, write } = writer(false);
  await write("capture");
  expect(log).toStrictEqual(["frame", "write:capture"]);
});

test("an empty frame neither resets nor counts, so the old screen stays up", async () => {
  const { log, write } = writer(true);
  await write("");
  await write(new Uint8Array());
  expect(log).toStrictEqual([]);
  await write("capture");
  expect(log).toStrictEqual(["reset", "frame", "write:capture"]);
});

test("live bytes that arrive before any capture do not clear the old screen", async () => {
  // The server could not capture the pane and went straight to the pipe.
  // Clearing for a fragment would leave less on screen than the old view.
  const { log, write } = writer(true);
  await write(new TextEncoder().encode("live"));
  expect(log).toStrictEqual(["frame", "write:live"]);
  // A capture that does come later still replaces the screen, once.
  await write("capture");
  await write("refresh");
  expect(log).toStrictEqual(["frame", "write:live", "reset", "frame", "write:capture", "frame", "write:refresh"]);
});

test("a UTF-8 character split across binary frames is decoded whole", async () => {
  const { log, write } = writer(false);
  const bytes = new TextEncoder().encode("中");
  await write(bytes.slice(0, 1));
  await write(bytes.slice(1));
  expect(log.filter((l) => l.startsWith("write:"))).toStrictEqual(["write:中"]);
});

test("a text frame starts a fresh decoder, dropping a dangling partial sequence", async () => {
  const { log, write } = writer(false);
  await write(new TextEncoder().encode("中").slice(0, 1));
  await write("snapshot");
  await write(new TextEncoder().encode("ok"));
  expect(log.filter((l) => l.startsWith("write:"))).toStrictEqual(["write:snapshot", "write:ok"]);
});

test("Blob frames are decoded like binary frames", async () => {
  const { log, write } = writer(false);
  await write(new Blob([new TextEncoder().encode("blob")]));
  expect(log).toStrictEqual(["frame", "write:blob"]);
});

test("a control frame or a replacement socket's reset waits for in-flight writes before running, while data frames behind it wait for it", async () => {
  const log: string[] = [];
  const pending: Array<() => void> = [];
  const write = createTerminalFrameWriter({
    resetFirst: true,
    reset: () => log.push("reset"),
    onFrame: () => log.push("frame"),
    onControl: (msg) => log.push(`control:${JSON.stringify(msg)}`),
    write: (text) => {
      log.push(`write:${text}`);
      return new Promise<void>((resolve) => { pending.push(() => { log.push(`done:${text}`); resolve(); }); });
    }
  });

  // Binary frames before the first capture do not reset; both go straight to
  // `write` without waiting for the first write's callback.
  const p1 = write(new TextEncoder().encode("live-1"));
  const p2 = write(new TextEncoder().encode("live-2"));
  expect(log).toStrictEqual(["frame", "write:live-1", "frame", "write:live-2"]);

  // The capture frame needs `reset()`, which is synchronous in xterm: it waits
  // for `live-1` and `live-2` to finish parsing first, and holds `live-3` and
  // the control frame behind it.
  const p3 = write("capture");
  const p4 = write(new TextEncoder().encode("live-3"));
  const p5 = write(`\u0000${JSON.stringify({ type: "given-back", cols: 120, rows: 40 })}`);
  const p6 = write(new TextEncoder().encode("live-4"));
  await Promise.resolve();
  expect(log).toStrictEqual(["frame", "write:live-1", "frame", "write:live-2"]);

  pending.shift()!();
  await Promise.resolve();
  expect(log).toStrictEqual(["frame", "write:live-1", "frame", "write:live-2", "done:live-1"]);

  pending.shift()!();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  // Once `live-2` finishes, `reset` runs, then `capture` and `live-3` are both
  // handed to `write` without `live-3` waiting for `capture` to finish; the
  // control frame waits for `capture` and `live-3` before resizing.
  expect(log).toStrictEqual([
    "frame", "write:live-1", "frame", "write:live-2", "done:live-1", "done:live-2",
    "reset", "frame", "write:capture", "frame", "write:live-3"
  ]);

  pending.shift()!();
  pending.shift()!();
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
  expect(log).toStrictEqual([
    "frame", "write:live-1", "frame", "write:live-2", "done:live-1", "done:live-2",
    "reset", "frame", "write:capture", "frame", "write:live-3", "done:capture", "done:live-3",
    'control:{"type":"given-back","cols":120,"rows":40}', "frame", "write:live-4"
  ]);

  pending.shift()!();
  await Promise.all([p1, p2, p3, p4, p5, p6]);
  expect(log.at(-1)).toBe("done:live-4");
});

test("a replacement socket sharing the write queue waits for the previous socket's in-flight write before resetting", async () => {
  const log: string[] = [];
  const pending: Array<() => void> = [];
  const queue = createTerminalWriteQueue();
  const make = (resetFirst: boolean) => createTerminalFrameWriter({
    resetFirst,
    queue,
    reset: () => log.push("reset"),
    write: (text) => {
      log.push(`write:${text}`);
      return new Promise<void>((resolve) => { pending.push(() => { log.push(`done:${text}`); resolve(); }); });
    }
  });

  const first = make(false);
  const second = make(true);
  const p1 = first(new TextEncoder().encode("old-tail"));
  const p2 = second("new-capture");
  await Promise.resolve();
  expect(log).toStrictEqual(["write:old-tail"]);

  pending.shift()!();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  expect(log).toStrictEqual(["write:old-tail", "done:old-tail", "reset", "write:new-capture"]);

  pending.shift()!();
  await Promise.all([p1, p2]);
});

test("frames that would push xterm's unparsed write buffer past its high-water mark wait for earlier writes to drain", async () => {
  const written: number[] = [];
  const pending: Array<() => void> = [];
  const write = createTerminalFrameWriter({
    resetFirst: false,
    reset: () => {},
    write: (text) => {
      written.push(text.length);
      return new Promise<void>((resolve) => { pending.push(resolve); });
    }
  });

  const half = Math.floor(MAX_IN_FLIGHT_WRITE_CHARS / 2) + 1024;
  const chunk = "a".repeat(half);
  const p1 = write(chunk);
  const p2 = write(chunk);
  const p3 = write("overflow");
  await Promise.resolve();
  // The first goes straight in; the second exceeds MAX_IN_FLIGHT_WRITE_CHARS
  // alongside the first, so it and the third wait for the first to drain.
  expect(written).toStrictEqual([half]);

  pending.shift()!();
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  expect(written).toStrictEqual([half, half, 8]);

  pending.shift()!();
  pending.shift()!();
  await Promise.all([p1, p2, p3]);
});