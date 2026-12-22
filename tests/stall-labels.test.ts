import { expect, spyOn, test } from "bun:test";
import { stallWatch } from "../src/server/platform/diagnostics/stall-watch.js";
import { capturePanePreview } from "../src/server/platform/tmux/tmux-state.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";
// The stall log names the work that held the server's thread. Work that ran
// unnamed showed as "nothing recorded ran then": the tmux poll's handling of
// what it captured, and a running command's output. These name it.

/** The labels `fn` timed through the stall watch, synchronous or under way. */
async function labelsOf(fn: () => Promise<unknown>): Promise<Set<string>> {
  const run = spyOn(stallWatch, "run");
  const watched = spyOn(stallWatch, "watched");
  try {
    await fn();
    return new Set([...run.mock.calls, ...watched.mock.calls].map((call) => call[0]));
  } finally {
    run.mockRestore();
    watched.mockRestore();
  }
}

test("a pane's captured text is named as it is cleaned", async () => {
  const client: TmuxClient = { socketArgs: [], runner: { run: async () => ({ status: 0, signal: null, stdout: "\x1b[32mready\x1b[0m\n", stderr: "" }) } };
  const labels = await labelsOf(() => capturePanePreview("%1", 10, client));
  expect(labels).toContain("tmux pane text");
});
