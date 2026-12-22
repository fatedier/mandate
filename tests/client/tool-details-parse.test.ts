import { expect, test } from "bun:test";
import {
  commandMonitorResult, editArgs, monitorArgs, parseBashResult, parseNumberedLines, parsePaneRead, readPaneArgs, sendKeysArgs
} from "@/routes/window/chat/tool-details/parse";
import { formatBashResult } from "../../src/server/modules/agent/tools/bash.js";
import { formatReadLines } from "../../src/server/modules/agent/tools/read-file.js";
import { idleNudge } from "../../src/server/modules/panes/tools/panes-tools.js";
import { collapseSeenPrefix } from "../../src/server/modules/panes/pane-read-collapse.js";

// Round-tripped through the server's own formatter, so a change to the
// transcript's shape breaks here rather than silently in the view.
test.each([
  ["stdout and stderr", { stdout: "3 pass\n0 fail", stderr: "warning: slow test", exitCode: 0 }],
  ["stdout only", { stdout: "main.ts\nutil.ts", stderr: "", exitCode: 0 }],
  ["stderr only", { stdout: "", stderr: "ls: /nope: No such file", exitCode: 2 }],
  ["neither", { stdout: "", stderr: "", exitCode: 0 }],
  ["killed, no code of its own", { stdout: "", stderr: "[bash: command timed out after 1000ms]", exitCode: -1 }]
])("a bash transcript comes apart as it was written: %s", (_name, parts) => {
  expect(parseBashResult(formatBashResult(parts))).toEqual(parts);
});

// Round-tripped through the server's own read_pane text, as bash's is.
const SEEN = new Set(["$ bun run dev", "ready in 612 ms"]);

test("a read with nothing new has no screen, only its notes", () => {
  const nothing = collapseSeenPrefix("$ bun run dev\nready in 612 ms", SEEN, { paneId: "%4" }).text;
  expect(parsePaneRead(nothing)).toEqual({ before: [nothing], screen: null, after: [] });
  const nudged = `${nothing}\n${idleNudge(3)}`;
  expect(parsePaneRead(nudged)).toEqual({ before: [nothing], screen: null, after: [idleNudge(3)] });
  // Anything after that is not the tool's own text: all of it is the screen.
  expect(parsePaneRead(`${nothing}\nsomething else`)).toEqual({ before: [], screen: `${nothing}\nsomething else`, after: [] });
});

test("a read result's lines come back with their numbers", () => {
  const file = "first\n\tindented\n42\tnot a number column\nlast";
  expect(parseNumberedLines(formatReadLines(file, 2, 2))).toEqual([
    { number: 2, text: "\tindented" },
    { number: 3, text: "42\tnot a number column" }
  ]);
  // A whole-file read cut to its first page says so first: the lines still read as lines.
  const long = Array.from({ length: 2100 }, (_, i) => `l${i}`).join("\n");
  const page = parseNumberedLines(formatReadLines(long, undefined, undefined))!;
  expect([page.length, page[0], page.at(-1)]).toEqual([2000, { number: 1, text: "l0" }, { number: 2000, text: "l1999" }]);
  expect(parseNumberedLines("[PARTIAL view: lines 1–2 of 9. Read more with offset and limit.]\nnot numbered")).toBe(null);
  // Not how the server writes them: unpadded, or not one after another.
  expect(parseNumberedLines("1\tfirst\n2\tsecond")).toBe(null);
  expect(parseNumberedLines("     1\tfirst\n    99\tlast")).toBe(null);
  expect(parseNumberedLines({ error: "x" })).toBe(null);
});

test("sendKeysArgs and readPaneArgs accept unified panes calls (with null sibling fields) and reject non-null unexpected siblings", () => {
  expect(sendKeysArgs({ action: "send_keys", paneId: "%4", args: ["Enter"], description: "Submit", lines: null, cwd: null, direction: null, targetPaneId: null, name: null }))
    .toEqual({ paneId: "%4", args: ["Enter"], description: "Submit" });
  expect(sendKeysArgs({ action: "read", paneId: "%4", args: ["Enter"] })).toBeNull();
  expect(sendKeysArgs({ action: "send_keys", paneId: "%4", args: ["Enter"], cwd: "/tmp" })).toBeNull();
  expect(sendKeysArgs({ paneId: "%4", args: ["Enter"] })).toEqual({ paneId: "%4", args: ["Enter"] });

  expect(readPaneArgs({ action: "read", paneId: "%4", lines: 120, args: null, description: null, cwd: null, direction: null, targetPaneId: null, name: null }))
    .toEqual({ paneId: "%4", lines: 120 });
  expect(readPaneArgs({ action: "status", paneId: "%4" })).toBeNull();
  expect(readPaneArgs({ action: "read", paneId: "%4", name: "Codex" })).toBeNull();
  expect(readPaneArgs({ paneId: "%4", lines: 50 })).toEqual({ paneId: "%4", lines: 50 });

  expect(monitorArgs({ action: "register", pane: { paneId: "%4" }, command: null, monitorId: null, note: "wait" }))
    .toEqual({ pane: { paneId: "%4" }, command: null, note: "wait" });
  expect(monitorArgs({ action: "register", command: { run: "gh pr checks 1", every: "5m" }, pane: null, monitorId: null, note: "ci" }))
    .toEqual({ pane: null, command: { run: "gh pr checks 1", every: "5m" }, note: "ci" });
  expect(monitorArgs({ action: "register", pane: { paneId: "%4" }, monitorId: "mon_1", note: "bad" })).toBeNull();
  expect(monitorArgs({ action: "list" })).toBeNull();
  expect(monitorArgs({ pane: { paneId: "%4" }, note: "legacy" }))
    .toEqual({ pane: { paneId: "%4" }, command: null, note: "legacy" });
});

test("editArgs accepts single-edit calls with edits: [] and batch calls with blank/null/false sibling fields while rejecting mixed calls", () => {
  expect(editArgs({ path: "/tmp/a.ts", oldString: "a", newString: "b", replaceAll: null, edits: [] })).toEqual({
    path: "/tmp/a.ts",
    edits: [{ oldString: "a", newString: "b", replaceAll: null }],
    isBatch: false
  });
  expect(editArgs({
    path: "/tmp/a.ts",
    oldString: "",
    newString: "",
    replaceAll: false,
    edits: [{ oldString: "a", newString: "b", replaceAll: null }]
  })).toEqual({
    path: "/tmp/a.ts",
    edits: [{ oldString: "a", newString: "b", replaceAll: null }],
    isBatch: true
  });
  expect(editArgs({ path: "/tmp/a.ts", edits: [] })).toBeNull();
  expect(editArgs({ path: "/tmp/a.ts", oldString: "", newString: "", replaceAll: false, edits: [] })).toBeNull();
  expect(editArgs({ path: "/tmp/a.ts", oldString: "a", edits: [{ oldString: "a", newString: "b" }] })).toBeNull();
  expect(editArgs({ path: "/tmp/a.ts", replaceAll: true, edits: [{ oldString: "a", newString: "b" }] })).toBeNull();
});

test("a command monitor registered at an adjusted interval still reads as registered", () => {
  const base = { status: "registered", monitorId: "mon_1", kind: "command", every: "1m", wakeWhen: "succeeds", timeoutAt: "2026-01-01T00:00:00.000Z", output: "pending", exitCode: 1 };
  expect(commandMonitorResult({ ...base, everyAdjusted: "every 30s is outside 1m..6h; runs every 1m" })).toEqual({ kind: "registered", output: "pending", exitCode: 1, stderr: null, every: "1m" });
  expect(commandMonitorResult({ status: "already_satisfied", kind: "command", exitCode: 0, output: "ok", everyAdjusted: "every 30s is outside 1m..6h; runs every 1m" })).toEqual({ kind: "satisfied", output: "ok", stderr: null });
});
