import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { createBashParser } from "../src/server/platform/shell/bash-parser.js";

// The fast path proves a command safe only from a tree the grammar read in
// full: a line it misreads must say so rather than look like clean commands.

// A load that failed once (a file read refused, say) is tried again later
// rather than turning parsing off for the life of the process.
test("a parser whose first load failed loads on a later try", async () => {
  let clock = 0;
  let refuse = true;
  const parser = createBashParser({
    readFile: (path) => {
      if (refuse && path.endsWith("tree-sitter-bash.wasm")) { refuse = false; throw new Error("EMFILE"); }
      return new Uint8Array(fs.readFileSync(path));
    },
    now: () => clock,
    retryAfterMs: 60_000
  });
  expect(await parser.withTree("ls", (tree) => tree.hasError)).toBeNull();
  expect(await parser.withTree("ls", (tree) => tree.hasError)).toBeNull();
  clock = 60_000;
  expect(await parser.withTree("ls", (tree) => tree.hasError)).toBe(false);
});
