import { expect, test } from "bun:test";
import { buildPanesTool } from "../src/server/modules/panes/tools/panes-tools.js";
import { PaneReadCursorStore } from "../src/server/modules/panes/pane-read-cursor.js";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../src/server/modules/agent/wake-message-adapter.js";
import type { StoredPaneMonitor } from "../src/server/modules/agent/pane-monitor-manager.js";
import type { WorkerRow } from "../src/server/modules/workers/workers-store.js";
import type { ProjectRow } from "../src/server/modules/projects/projects-store.js";
import type { Pane } from "../src/server/runtime/pane-runtime.js";
import type { TmuxRuntime } from "../src/server/runtime/runtimes/tmux-runtime.js";
import { stub, workerToolContext } from "./helpers/typed.js";

// A worker's read_pane on worker f, whose one pane %1 shows paneText
// (setScrollback changes it between reads). Given monitorOnPane, the tool also
// has a stubbed paneMonitorManager whose hasMonitorForPane returns a live monitor on %1
// for this thread, or null; without it the tool has no paneMonitorManager at all.
function harness(opts: { threadId?: string; paneText?: string; monitorOnPane?: boolean; cursors?: PaneReadCursorStore } = {}) {
  const threadId = opts.threadId ?? "t1";
  let paneText = opts.paneText ?? "";
  let lastReadOptions: unknown;
  const worker = stub<WorkerRow>({ id: "f", projectId: "p", worktreePath: "/tmp", tmuxWindowName: "w" });
  const project = stub<ProjectRow>({ id: "p", workingDir: "/tmp", tmuxSessionName: "s" });
  const ctx = workerToolContext("/tmp", {
    threadId,
    wakeId: "w1",
    worker,
    project,
    paneRuntime: stub<TmuxRuntime>({
      readScrollback: async (_paneId: string, options: unknown) => {
        lastReadOptions = options;
        return paneText;
      },
      listPanes: async () => [stub<Pane>({ id: "%1" })]
    })
  });

  const monitor: StoredPaneMonitor = {
    id: "mon_pane_1",
    targetKey: "s:w:%1",
    ownerThreadId: threadId,
    windowKey: "s:w",
    paneId: "%1",
    paneName: null,
    stableMs: 30_000,
    note: "",
    createdAtMs: Date.now() - 5_000,
    timeoutMs: 1_000_000,
    timeoutAtMs: Date.now() + 1_000_000,
    // Never actually scheduled — this fixture is never passed to a real
    // PaneMonitorManager, so a live timer here would just be a leak.
    timeoutTimer: 0 as unknown as ReturnType<typeof setTimeout>
  };

  const paneMonitorManager = {
    hasMonitorForPane: (askedThreadId: string, askedPaneId: string) =>
      opts.monitorOnPane && askedThreadId === threadId && askedPaneId === "%1" ? monitor : null
  };

  const cursors = opts.cursors ?? new PaneReadCursorStore();
  const tool = buildPanesTool(opts.monitorOnPane === undefined ? { cursors } : { cursors, paneMonitorManager });
  return {
    ctx,
    tool,
    cursors,
    monitor,
    setScrollback: (text: string) => {
      paneText = text;
    },
    lastReadOptions: () => lastReadOptions
  };
}

test("once the idle nudge fires (three unchanged reads), the note still appears", async () => {
  // The idle-nudge return (IDLE_NUDGE_AFTER reads in a row with no new
  // content) is a fourth, distinct return path from the plain "no new
  // content" one above — reached only after three identical reads. Neither
  // of the two tests above ever gets a streak that high, so a helper
  // dropped only on this branch would still pass all of them.
  const { ctx, tool } = harness({ monitorOnPane: true, paneText: "steady\n" });
  await tool.handler({ action: "read", paneId: "%1" }, ctx); // streak 0 (first read, always "new")
  await tool.handler({ action: "read", paneId: "%1" }, ctx); // streak 1
  await tool.handler({ action: "read", paneId: "%1" }, ctx); // streak 2
  const fourth = await tool.handler({ action: "read", paneId: "%1" }, ctx) as string; // streak 3, nudge fires
  expect(fourth).toContain("This pane has not changed across your last 3 reads.");
  expect(fourth).toContain("already have a monitor");
});

test("a capture at the inline limit with no note reaches the agent whole and is remembered whole", async () => {
  const lines = Array.from({ length: 300 }, (_, i) => `L${String(i).padStart(4, "0")} ${"x".repeat(93)}`);
  lines[299] = `${lines[299]}x`;
  const full = lines.join("\n");
  expect(full.length).toBe(MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS);

  const { ctx, tool, cursors } = harness({ paneText: `${full}\n` });
  expect(await tool.handler({ action: "read", paneId: "%1" }, ctx)).toBe(full);
  expect(cursors.get("t1", "%1")!.lines.has(lines[299]!)).toBe(true);
  expect(await tool.handler({ action: "read", paneId: "%1" }, ctx)).toBe("no new output in %1 since your last read (300 lines unchanged)");
});
