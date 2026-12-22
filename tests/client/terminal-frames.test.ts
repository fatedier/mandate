import { expect, test } from "bun:test";
import {
  createTerminalFrameWriter, createTerminalWriteQueue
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

test("Blob frames are decoded like binary frames", async () => {
  const { log, write } = writer(false);
  await write(new Blob([new TextEncoder().encode("blob")]));
  expect(log).toStrictEqual(["frame", "write:blob"]);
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