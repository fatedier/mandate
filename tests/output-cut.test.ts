import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { cutKeepingWhole, maybeSpoolToolResult } from "../src/server/modules/agent/tool-output-spool.js";
import { formatReadLines } from "../src/server/modules/agent/tools/read-file.js";
import { toolOutputDir } from "../src/server/platform/fs/resources.js";
import { withTempDataDir } from "./helpers/fixtures.js";
import { parseCut } from "./helpers/cut-line.js";

// One way to cut a message body: each place keeps its own length; what is
// cut off is saved whole, and one line says so and where.

test("a whole left half-written by a failed write is never named: the next cut writes it whole", () => {
  const { restore } = withTempDataDir();
  const text = "g".repeat(5000);
  const write = spyOn(fs, "writeFileSync").mockImplementationOnce(((file: fs.PathOrFileDescriptor) => {
    fs.appendFileSync(file as string, "g".repeat(100));
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  }) as typeof fs.writeFileSync);
  try {
    expect(cutKeepingWhole(text, 4000, { threadId: "thr_full" })).toBe(`[Cut: the first 4,000 of 5,000 characters.]\n\n${"g".repeat(4000)}`);
    const dir = toolOutputDir({ owner: { kind: "global" }, threadId: "thr_full" });
    expect(fs.readdirSync(dir)).toStrictEqual([]);
    write.mockRestore();
    expect(parseCut(cutKeepingWhole(text, 4000, { threadId: "thr_full" }))!.whole).toBe(text);
  } finally { write.mockRestore(); restore(); }
});

// Read shows a line's first 2,000 characters only. A long thread-reading
// result saved to a file keeps each text on one line of its JSON, so a line
// after the text would be lost there; first, it is not.
test("each cut's path survives a reading result saved to a file and read back with read", () => {
  const { dataDir, restore } = withTempDataDir();
  try {
    const messages = Array.from({ length: 10 }, (_, i) => ({ seq: i, text: cutKeepingWhole(`${i} ${"t".repeat(6000)}`, 4000, { threadId: "thr_reader" }) }));
    const block = maybeSpoolToolResult({ result: { messages }, toolName: "read_thread", toolCallId: "c1", threadId: "thr_reader", wakeId: "w1" }) as string;
    const saved = block.split("\n").find((line) => line.startsWith(dataDir))!;
    const read = formatReadLines(fs.readFileSync(saved, "utf8"), 1, 2000);
    const paths = [...read.matchAll(/The whole text: ([^\]\\]+)\]/g)].map((m) => m[1]!);
    expect(paths).toHaveLength(10);
    expect(paths.map((file) => fs.readFileSync(file, "utf8").slice(0, 2))).toEqual(messages.map((_, i) => `${i} `));
  } finally { restore(); }
});
