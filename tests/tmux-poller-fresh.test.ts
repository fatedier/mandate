import { expect, test } from "bun:test";
import { TmuxPoller } from "../src/server/runtime/tmux-poller.js";
import { Analyzer } from "../src/server/modules/analysis/analyzer.js";
import type { TmuxClient } from "../src/server/platform/tmux/tmux.js";

/** A tmux whose first pane listing waits until released. */
function gatedTmux() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let listings = 0;
  const client: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_binary: string, args: string[]) => {
        if (args.includes("list-panes")) {
          listings += 1;
          if (listings === 1) await gate;
        }
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };
  return { client, release, listings: () => listings };
}

function poller(client: TmuxClient) {
  return new TmuxPoller({
    tmuxClient: client, analyzer: new Analyzer(), captureLines: 0,
    broadcaster: { emit: () => {}, broadcastSnapshot: () => {} },
    store: { listWorkerWindowKeys: () => new Set() }
  } as unknown as ConstructorParameters<typeof TmuxPoller>[0]);
}

test("a fresh poll with nothing in flight is one poll", async () => {
  const tmux = gatedTmux();
  tmux.release();
  const p = poller(tmux.client);
  await p.pollFresh();
  expect(tmux.listings()).toBe(1);
});

test("when tmux is missing (ENOENT), scheduled polls back off and recover once tmux is installed", async () => {
  let installed = false;
  let clock = 1000;
  const calls: string[][] = [];
  const enoent = Object.assign(new Error("spawn tmux ENOENT"), { code: "ENOENT" });
  const client: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_binary: string, args: string[]) => {
        calls.push(args);
        if (!installed) {
          return { status: null, signal: null, stdout: "", stderr: "", error: enoent };
        }
        if (args.includes("-V")) {
          return { status: 0, signal: null, stdout: "tmux 3.4\n", stderr: "" };
        }
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };
  const p = new TmuxPoller({
    tmuxClient: client,
    analyzer: new Analyzer(),
    captureLines: 0,
    broadcaster: { emit: () => {}, snapshot: () => {}, projectsState: async () => {} },
    store: { listWorkerWindowKeys: () => new Set() },
    now: () => clock,
    missingTmuxBackoffMs: 30_000
  } as unknown as ConstructorParameters<typeof TmuxPoller>[0]);

  // First poll detects ENOENT and arms backoff without raising an SSE error banner.
  await p.poll();
  expect(p.getLastError()).toBeNull();
  const afterFirst = calls.length;
  expect(afterFirst).toBe(3);

  // Subsequent scheduled polls within the backoff window spawn nothing.
  clock += 10_000;
  await p.poll();
  expect(calls.length).toBe(afterFirst);

  // Once backoff expires, a single `tmux -V` probe runs; if still missing, backoff extends.
  clock += 25_000;
  await p.poll();
  expect(calls.slice(afterFirst)).toEqual([["-V"]]);

  // Installing tmux and issuing an explicit window refresh bypasses backoff immediately.
  installed = true;
  const beforeRecover = calls.length;
  await p.poll({ forceWindowIds: ["@1"] });
  expect(calls[beforeRecover]).toEqual(["-V"]);
  expect(calls.length).toBe(beforeRecover + 4);
});
