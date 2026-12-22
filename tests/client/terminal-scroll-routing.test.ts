import { expect, test } from "bun:test";
import {
  createProgramTracker, scrollRoute
} from "../../src/client/hooks/terminal/terminal-scroll-routing.js";

test("X10 mouse mode reports no wheel, so a scroll takes the path of no mouse at all", () => {
  const route = (mouseTracking: "none" | "x10" | "vt200" | "drag" | "any", alternate: boolean, readsWheel = false) =>
    scrollRoute({ alternate, mouseTracking, readsWheel });
  expect([route("x10", false), route("x10", true), route("x10", true, true), route("drag", false), route("any", true)])
    .toEqual(["history", "xterm", "wheel-report", "xterm", "xterm"]);
});

test("in the alternate screen the program read on entering it outranks the snapshot", async () => {
  const tracker = createProgramTracker();
  tracker.setSnapshot("zsh");
  expect(tracker.readsWheel()).toBe(false);
  tracker.enterAlternate(Promise.resolve("codex"));
  await Bun.sleep(0);
  expect(tracker.readsWheel()).toBe(true);
  // A snapshot behind the live read (the wrapper seen, its child not yet).
  tracker.setSnapshot("node");
  expect(tracker.readsWheel()).toBe(true);
});
