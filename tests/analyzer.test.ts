import { expect, test } from "bun:test";
import { Analyzer } from "../src/server/modules/analysis/analyzer.js";
import { screenForAnalysis } from "../src/server/modules/analysis/analyzer-utils.js";
import { extractWindowFacts } from "../src/server/modules/analysis/analyzer-window-facts.js";
import type { AnalyzerWindowSnapshot } from "../src/server/modules/analysis/analyzer-contracts.js";
import { analyseWindow } from "./helpers/analysis.js";
import type { WindowStatus } from "../src/server/platform/tmux/tmux-types.js";

test("screenForAnalysis separates dim Codex suggestions from semantic text", () => {
  const screen = [
    "  Sample build completed successfully.",
    "",
    "\x1B[48;2;75;75;75m",
    "\x1B[1m›\x1B[0m\x1B[48;2;75;75;75m \x1B[2mFind and fix a bug in @filename\x1B[0m\x1B[48;2;75;75;75m",
    "",
    "\x1B[2m\x1B[49m  gpt-5.5 xhigh · new · Context 47% used\x1B[0m"
  ].join("\n");

  const result = screenForAnalysis(screen);

  expect(result.semanticText).toContain("Sample build completed successfully.");
  expect(result.semanticText).not.toMatch(/Find and fix a bug/);
  expect(result.semanticText).not.toMatch(/Context 47% used/);
  expect(result.promptVisible).toBe(true);
});

test("screenForAnalysis keeps non-dim chevron output as semantic text", () => {
  const result = screenForAnalysis("build output\n› real terminal output\nplain footer");

  expect(result.semanticText).toMatch(/› real terminal output/);
  expect(result.promptVisible).toBe(false);
});

const FAINT = "\x1b[2m";
const RESET = "\x1b[0m";

test("getCachedAnalysis reads the window a pane is in now, and its latest changedAt, when that window's analysis came from the cache", () => {
  const analyzer = new Analyzer();
  const shell = (capture: string, changedAt: string) => ({ paneId: "%1", currentCommand: "zsh", foreground: ["-zsh"], capture, changedAt });
  analyseWindow(analyzer, [shell("host % ", "2026-05-01T00:00:00.000Z")], 0);
  analyseWindow(analyzer, [shell("Do you want to proceed? [y/N] ", "2026-05-02T00:00:00.000Z")], 7);
  // Moved back to index 0 with its first screen: the same hash, so the
  // window's analysis is the cached one.
  analyseWindow(analyzer, [shell("host % ", "2026-05-03T00:00:00.000Z")], 0);
  expect(analyzer.getCachedAnalysis("%1")).toMatchObject({ status: "idle_shell", changedAt: "2026-05-03T00:00:00.000Z" });
});

// A codex pane mid-task with its composer visible: the timer chrome redraws
// every second, so changedAt stays fresh while it works and freezes when it
// stops. The verb wording is deliberately one the old vocabulary never knew.
function codexPane(overrides: { changedAt: string; capture?: string }): AnalyzerWindowSnapshot["panes"][number] {
  return {
    paneId: "%9",
    paneIndex: 0,
    sessionName: "md-project-2",
    windowIndex: 1,
    windowName: "cache_expiry",
    currentPath: "/work/project-2",
    currentCommand: "codex",
    paneActive: true,
    paneWidth: 120,
    paneHeight: 40,
    changedAt: overrides.changedAt,
    captureHash: "h1",
    preview: "",
    processes: [],
    foregroundProcesses: [{ pid: 100, ppid: 1, command: "codex", state: "S+" }],
    capture: "",
    styledCapture:
      overrides.capture ??
      [
        "• Waiting for background terminal (2m 14s • esc to interrupt) · 1 background terminal running",
        "",
        `${FAINT}› Use /skills to list available skills${RESET}`,
        ""
      ].join("\n")
  } as AnalyzerWindowSnapshot["panes"][number];
}

function windowWith(pane: AnalyzerWindowSnapshot["panes"][number]): AnalyzerWindowSnapshot {
  return {
    windowId: "@1",
    windowKey: "md-project-2:cache_expiry",
    sessionName: "md-project-2",
    windowIndex: 1,
    windowName: "cache_expiry",
    windowActive: true,
    windowPanes: 1,
    windowLayout: "",
    windowZoomed: false,
    panes: [pane]
  } as AnalyzerWindowSnapshot;
}

// agoMs is how long ago the output last changed; the time is computed when
// the row runs, not when the table is built.
const composerCases: { name: string; agoMs: number; capture?: string; status: WindowStatus }[] = [
  { name: "agent with visible composer and fresh output classifies as working", agoMs: 2000, status: "working" },
  { name: "agent with visible composer and frozen output classifies as done", agoMs: 5 * 60_000, status: "done" },
  { name: "an approval prompt outranks output recency", agoMs: 2000,
    capture: "This command requires approval\nDo you want to proceed?", status: "waiting_user" }
];

test.each(composerCases)("$name", ({ agoMs, capture, status }) => {
  const facts = extractWindowFacts(
    windowWith(codexPane({ changedAt: new Date(Date.now() - agoMs).toISOString(), capture }))
  );
  expect(facts.status).toBe(status);
});
