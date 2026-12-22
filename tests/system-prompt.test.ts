import { expect, test } from "bun:test";
import {
  buildWorkerInitialContext, buildWorkerRuntimeContext
} from "../src/server/modules/agent/system-prompt.js";
/**
 * Asserted per segment, because the segments are the product.
 *
 * worker-scope calls these three at three different lifecycles: the system
 * prompt is immutable and takes no input, initial context is built once per
 * thread, and runtime context is rebuilt on every wake. Nothing ever
 * concatenates them, and the split is what lets the stable part stay a cache
 * prefix.
 *
 * These tests used to assert against a joined string, which passes whichever
 * segment a line lands in. Moving the canvas guidance out of the immutable
 * prompt and into the per-wake context would have kept every one of them
 * green while making the prefix change on every turn.
 */

const project = {
  id: "p1",
  name: "MyApp",
  workingDir: "/repo",
  isGit: true,
  gitRemote: "github.com/me/app",
  tmuxSessionName: "md-myapp"
};

const worker = {
  id: "f1",
  name: "auth",
  tmuxWindowName: "auth_wkr",
  mode: "shared-cwd",
  branch: null,
  baseRef: null,
  worktreePath: null
};

const baseInput = { project, worker, panes: [] };

test("buildWorkerInitialContext: substitutes project + worker fields", () => {
  const out = buildWorkerInitialContext(baseInput);
  expect(out).toMatch(/MyApp/);
  expect(out).toMatch(/auth_wkr/);
  expect(out).toMatch(/shared-cwd/);
  expect(out).toMatch(/github\.com\/me\/app/);
});

test("buildWorkerRuntimeContext: omits durable identity, preferences, and static turn-liveness rules; omits empty panes", () => {
  const empty = buildWorkerRuntimeContext({ panes: [] });
  expect(empty).toBe("");
  expect(empty).not.toMatch(/MyApp/);
  expect(empty).not.toMatch(/auth_wkr/);
  expect(empty).not.toMatch(/Agent preferences/);
  expect(empty).not.toMatch(/## Turn liveness/);
  expect(empty).not.toMatch(/task queue/i);

  const withPane = buildWorkerRuntimeContext({
    panes: [{ paneId: "%1", name: "dev", status: "running", summary: "vite server" }]
  });
  expect(withPane).toBe("## Current panes\n- dev (%1) [running] - vite server");
  expect(withPane).not.toMatch(/## Turn liveness/);
  expect(withPane).not.toMatch(/compact routing digest/);
});
