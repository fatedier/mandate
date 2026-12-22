import { expect, test } from "bun:test";
import { HeadTailBuffer } from "../src/server/platform/process/head-tail-buffer.js";

const fill = (buffer: HeadTailBuffer, text: string, chunk: number) => {
  for (let i = 0; i < text.length; i += chunk) buffer.push(Buffer.from(text.slice(i, i + chunk)));
  return buffer;
};

test("where the chunks fall does not change what is kept", () => {
  const text = Array.from({ length: 500 }, (_, i) => `line ${i}\n`).join("");
  const whole = fill(new HeadTailBuffer(64), text, text.length).toString();
  for (const size of [1, 3, 17, 64, 65, 1000]) expect([size, fill(new HeadTailBuffer(64), text, size).toString()]).toEqual([size, whole]);
});

test("memory stays at the cap however much is pushed", () => {
  const buffer = new HeadTailBuffer(1024);
  const chunk = Buffer.alloc(64 * 1024, 0x79);
  for (let i = 0; i < 2048; i++) buffer.push(chunk);
  expect(buffer.retainedBytes).toBe(1024);
  expect(buffer.omittedBytes).toBe(2048 * 64 * 1024 - 1024);
});
