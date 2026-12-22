import { expect, test } from "bun:test";
import { createKeyedExclusion } from "../src/server/platform/process/keyed-exclusion.js";

// What checks tmux or git and then changes it runs alone for its resource (a
// project, a pane, a window): two requests no longer interleave between the
// check and the change now that the commands run while the server goes on.

function held() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { gate, release };
}

test("a key nobody holds or waits for is forgotten", async () => {
  const exclusion = createKeyedExclusion();
  const first = held();
  const a = exclusion.run("win_1", () => first.gate);
  const b = exclusion.run("win_1", () => undefined);
  expect(exclusion.size()).toBe(1);
  first.release();
  await Promise.all([a, b]);
  expect(exclusion.size()).toBe(0);
});
