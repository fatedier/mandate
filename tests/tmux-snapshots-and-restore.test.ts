import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { initializePanesSchema } from "../src/server/modules/panes/schema.js";
import { PaneMetadataStore } from "../src/server/modules/panes/pane-metadata-store.js";
import { ProjectsStore } from "../src/server/modules/projects/projects-store.js";
import { initializeSessionsSchema } from "../src/server/modules/sessions/schema.js";
import { SessionService } from "../src/server/modules/sessions/session-service.js";
import { TerminalPinStore } from "../src/server/modules/sessions/terminal-pins-store.js";
import { mountTerminalRoutes } from "../src/server/modules/sessions/terminal-routes.js";
import { TmuxCommandInspector } from "../src/server/modules/sessions/tmux-command-inspector.js";
import { buildPaneBannerText, TmuxRestoreService } from "../src/server/modules/sessions/tmux-restore-service.js";
import { TmuxSnapshotCollector } from "../src/server/modules/sessions/tmux-snapshot-collector.js";
import { TmuxSnapshotStore } from "../src/server/modules/sessions/tmux-snapshot-store.js";
import { runTmuxCli } from "../src/server/modules/sessions/tmux-cli.js";
import { MandateStore } from "../src/server/app/store.js";
import { DEFAULT_TMUX, type TmuxClient } from "../src/server/platform/tmux/tmux-commands.js";
import { FIELD_SEP } from "../src/server/platform/text/text.js";
import type { RawTmuxPane, RawTmuxState } from "../src/server/platform/tmux/tmux-types.js";
import { tempDir } from "./helpers/temp.js";
import { getJson, postJson } from "./helpers/test-app.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()!();
  }
});

function freshDb(): Database {
  const dir = tempDir("md-tmux-snap-");
  const db = new Database(path.join(dir, "mandate.db"));
  initializeSessionsSchema(db);
  initializePanesSchema(db);
  cleanups.push(() => db.close());
  return db;
}

function makePane(over: Partial<RawTmuxPane> = {}): RawTmuxPane {
  return {
    sessionName: "work",
    windowId: "@1",
    paneId: "%1",
    windowIndex: 0,
    windowName: "main",
    paneIndex: 0,
    paneActive: true,
    windowActive: true,
    currentPath: "/home/dev/project",
    currentCommand: "zsh",
    paneTitle: "",
    panePid: 1001,
    paneTty: "/dev/ttys001",
    paneWidth: 120,
    paneHeight: 40,
    captureHash: "",
    changedAt: "",
    preview: "",
    processes: [],
    foregroundProcesses: [],
    ...over
  };
}

function makeRawState(panes: RawTmuxPane[]): RawTmuxState {
  const sessionsMap = new Map<string, number>();
  const windowsMap = new Map<string, {
    sessionName: string;
    windowId: string;
    windowIndex: number;
    windowName: string;
    windowActive: boolean;
    windowPanes: number;
    windowLayout: string;
    windowZoomed: boolean;
  }>();

  for (const p of panes) {
    const winKey = `${p.sessionName}\0${p.windowId}`;
    const existing = windowsMap.get(winKey);
    if (existing) {
      existing.windowPanes += 1;
    } else {
      windowsMap.set(winKey, {
        sessionName: p.sessionName,
        windowId: p.windowId,
        windowIndex: p.windowIndex,
        windowName: p.windowName,
        windowActive: p.windowActive,
        windowPanes: 1,
        windowLayout: "bb62,120x40,0,0,1",
        windowZoomed: false
      });
      sessionsMap.set(p.sessionName, (sessionsMap.get(p.sessionName) ?? 0) + 1);
    }
  }

  return {
    sessions: [...sessionsMap.entries()].map(([sessionName, sessionWindows]) => ({
      sessionName,
      sessionWindows,
      sessionAttached: 1,
      created: "2026-12-23"
    })),
    windows: [...windowsMap.values()],
    panes,
    windowsAnswered: true
  };
}

test("TmuxCommandInspector resolves Codex rollout profile, retries unresolved discovery, and caches confirmed PIDs", async () => {
  const home = tempDir("md-inspector-home-");
  const rolloutDir = path.join(home, ".codex", "sessions", "2026", "12", "23");
  fs.mkdirSync(rolloutDir, { recursive: true });
  const rolloutFile = path.join(rolloutDir, "rollout-test.jsonl");
  // Include >8 KB payload padding on line 1 to verify full-line header parsing (beyond 4 KB).
  fs.writeFileSync(
    rolloutFile,
    `${JSON.stringify({
      type: "session_meta",
      payload: {
        id: "01a25f02-test-id",
        model_provider: "custom-gw",
        base_instructions: "x".repeat(9000)
      }
    })}\n`
  );
  fs.writeFileSync(
    path.join(home, ".codex", "config.toml"),
    `[profiles.alt]\nmodel_provider = "custom-gw"\n`
  );

  let lsofCalls = 0;
  let rolloutReady = false;
  const inspector = new TmuxCommandInspector(DEFAULT_TMUX, {
    homeDir: home,
    listProcesses: async () => new Map([
      // Codex launched via a Node wrapper whose native child (2011) holds the rollout file.
      ["ttys001", [
        { pid: 2001, ppid: 1001, state: "S+", command: "node /usr/local/bin/codex" },
        { pid: 2011, ppid: 2001, state: "S+", command: "/usr/local/lib/codex/codex-darwin" }
      ]],
      ["ttys002", [{ pid: 2002, ppid: 1002, state: "S+", command: "claude --resume claude-sess-42" }]],
      ["ttys003", [{ pid: 2003, ppid: 1003, state: "S+", command: "python3 -c import time; time.sleep(60)" }]],
      // Direct non-shell pane root (panePid === 1005).
      ["ttys005", [{ pid: 1005, ppid: 900, state: "S+", command: "codex" }]]
    ]),
    listOpenFilesForPid: async (pid) => {
      lsofCalls += 1;
      return (pid === 2011 || pid === 1005) && rolloutReady ? [rolloutFile] : [];
    }
  });

  const panes = [
    makePane({ paneId: "%1", panePid: 1001, paneTty: "/dev/ttys001", currentCommand: "codex" }),
    makePane({ paneId: "%2", panePid: 1002, paneTty: "/dev/ttys002", currentCommand: "claude" }),
    makePane({ paneId: "%3", panePid: 1003, paneTty: "/dev/ttys003", currentCommand: "python3" }),
    makePane({ paneId: "%4", panePid: 1004, paneTty: "/dev/ttys004", currentCommand: "zsh" }),
    makePane({ paneId: "%5", panePid: 1005, paneTty: "/dev/ttys005", currentCommand: "codex" })
  ];

  // Before rollout file opens, returns fallback WITHOUT caching it permanently.
  const unresolved = await inspector.inspectPanes(panes);
  expect(unresolved.get("%1")).toEqual({
    commandKind: "ai",
    lastCommand: "node /usr/local/bin/codex",
    resumeCommand: "codex resume --last",
    summary: "Codex session"
  });
  const callsAfterUnresolved = lsofCalls;
  expect(callsAfterUnresolved).toBeGreaterThan(0);

  // Once the rollout file becomes open, next poll retries and discovers exact session + profile
  // both for the wrapped native child (%1) and the direct non-shell pane root (%5).
  rolloutReady = true;
  const confirmed = await inspector.inspectPanes(panes);
  expect(confirmed.get("%1")).toEqual({
    commandKind: "ai",
    lastCommand: "node /usr/local/bin/codex",
    resumeCommand: "codex resume 01a25f02-test-id -p alt",
    summary: "Codex session (alt)"
  });
  expect(confirmed.get("%5")).toEqual({
    commandKind: "ai",
    lastCommand: "codex",
    resumeCommand: "codex resume 01a25f02-test-id -p alt",
    summary: "Codex session (alt)"
  });
  expect(confirmed.get("%2")).toEqual({
    commandKind: "ai",
    lastCommand: "claude --resume claude-sess-42",
    resumeCommand: "claude --resume claude-sess-42",
    summary: "Claude Code session"
  });
  // Generic `ps` output is kept display-only (`resumeCommand: null`) so unquoted
  // shell metacharacters are never replayed as an executable command.
  expect(confirmed.get("%3")).toEqual({
    commandKind: "process",
    lastCommand: "python3 -c import time; time.sleep(60)",
    resumeCommand: null,
    summary: "Running: python3"
  });
  expect(confirmed.has("%4")).toBe(false);
  const callsAfterConfirmed = lsofCalls;
  expect(callsAfterConfirmed).toBeGreaterThan(callsAfterUnresolved);

  // Subsequent poll for confirmed PIDs uses cache without re-running lsof.
  await inspector.inspectPanes(panes);
  expect(lsofCalls).toBe(callsAfterConfirmed);

  // Replacement AI CLI inside the same parent shell (same panePid 1001, new child PID 2099)
  // must NOT inherit the exited session's cached identity.
  let inspectorClock = 1_000_000;
  let currentChildPid = 2050;
  let currentChildCmd = "codex -p fast";
  const rolloutTwo = path.join(rolloutDir, "rollout-two.jsonl");
  fs.writeFileSync(
    rolloutTwo,
    `${JSON.stringify({ type: "session_meta", payload: { id: "session-two", model_provider: "openai" } })}\n`
  );
  let activeRollout = rolloutFile;
  const inspector2 = new TmuxCommandInspector(DEFAULT_TMUX, {
    homeDir: home,
    now: () => inspectorClock,
    aiCacheTtlMs: 30_000,
    listProcesses: async () => new Map([
      ["ttys001", [{ pid: currentChildPid, ppid: 1001, state: "S+", command: currentChildCmd }]],
      ["ttys009", [{ pid: 2090, ppid: 1009, state: "S+", command: "tail -f /tmp/codex" }]]
    ]),
    listOpenFilesForPid: async (pid) => (pid === currentChildPid ? [activeRollout] : [])
  });
  const singlePane = [
    makePane({ paneId: "%1", panePid: 1001, paneTty: "/dev/ttys001", currentCommand: "codex" }),
    makePane({ paneId: "%9", panePid: 1009, paneTty: "/dev/ttys009", currentCommand: "tail" })
  ];
  // Explicit `-p fast` is preserved even without `resume` in argv; `tail -f /tmp/codex` is NOT classified as Codex.
  const r1 = await inspector2.inspectPanes(singlePane);
  expect(r1.get("%1")?.resumeCommand).toBe("codex resume 01a25f02-test-id -p fast");
  expect(r1.get("%9")).toEqual({
    commandKind: "process",
    lastCommand: "tail -f /tmp/codex",
    resumeCommand: null,
    summary: "Running: tail"
  });

  // Same PID switches rollout via `/new` or `/resume`: after TTL expires, inspector revalidates and picks up new ID.
  activeRollout = rolloutTwo;
  inspectorClock += 31_000;
  const r2 = await inspector2.inspectPanes(singlePane);
  expect(r2.get("%1")?.resumeCommand).toBe("codex resume session-two -p fast");

  // Transient lsof failure after TTL expiry retains previously observed identity
  // even when startup argv carried an older `resume <id>` argument.
  currentChildCmd = "codex resume stale-startup-id -p fast";
  activeRollout = "";
  inspectorClock += 31_000;
  const rTransient = await inspector2.inspectPanes(singlePane);
  expect(rTransient.get("%1")?.resumeCommand).toBe("codex resume session-two -p fast");

  // New child PID inside same parent shell immediately resolves new identity.
  currentChildPid = 2099;
  currentChildCmd = "codex resume session-three";
  activeRollout = "";
  expect((await inspector2.inspectPanes(singlePane)).get("%1")?.resumeCommand).toBe("codex resume session-three");

  // Nushell is treated as a shell (not an overwritten command), Claude prefers open transcript over startup argv,
  // and foreground command selection ignores background jobs even when `+` is absent.
  const claudeTranscript = path.join(home, ".claude", "projects", "demo", "claude-live-99.jsonl");
  const inspector3 = new TmuxCommandInspector(DEFAULT_TMUX, {
    homeDir: home,
    listProcesses: async () => new Map([
      ["ttys010", [{ pid: 3010, ppid: 1010, state: "S+", command: "claude --resume claude-old-1" }]],
      ["ttys012", [
        { pid: 3012, ppid: 1012, state: "S", command: "sleep 120" },
        { pid: 3013, ppid: 1012, state: "S", command: "tail -f /dev/null" }
      ]]
    ]),
    listOpenFilesForPid: async (pid) => (pid === 3010 ? [claudeTranscript] : [])
  });
  const res3 = await inspector3.inspectPanes([
    makePane({ paneId: "%10", panePid: 1010, paneTty: "/dev/ttys010", currentCommand: "claude" }),
    makePane({ paneId: "%11", panePid: 1011, paneTty: "/dev/ttys011", currentCommand: "nu" }),
    makePane({ paneId: "%12", panePid: 1012, paneTty: "/dev/ttys012", currentCommand: "tail" })
  ]);
  expect(res3.get("%10")?.resumeCommand).toBe("claude --resume claude-live-99");
  expect(res3.has("%11")).toBe(false);
  expect(res3.get("%12")?.lastCommand).toBe("tail -f /dev/null");

  // Custom CODEX_HOME rollout path & config.toml are discovered without reading env vars.
  const customCodexHome = tempDir("md-custom-codex-");
  const customRolloutDir = path.join(customCodexHome, "sessions", "2026", "12", "23");
  fs.mkdirSync(customRolloutDir, { recursive: true });
  const customRollout = path.join(customRolloutDir, "rollout-2026-12-23T01-02-03-custom.jsonl");
  fs.writeFileSync(
    customRollout,
    `${JSON.stringify({ type: "session_meta", payload: { id: "custom-codex-id", model_provider: "gw-2" } })}\n`
  );
  fs.writeFileSync(
    path.join(customCodexHome, "config.toml"),
    `[profiles.work2]\nmodel_provider = "gw-2"\n`
  );
  const inspectorCustom = new TmuxCommandInspector(DEFAULT_TMUX, {
    homeDir: home,
    listProcesses: async () => new Map([["ttys020", [{ pid: 4020, ppid: 1020, state: "S+", command: "codex" }]]]),
    listOpenFilesForPid: async () => [customRollout]
  });
  const resCustom = await inspectorCustom.inspectPanes([
    makePane({ paneId: "%20", panePid: 1020, paneTty: "/dev/ttys020", currentCommand: "codex" })
  ]);
  expect(resCustom.get("%20")?.resumeCommand).toBe(
    `CODEX_HOME=${customCodexHome} codex resume custom-codex-id -p work2`
  );
});

test("TmuxSnapshotCollector scopes linked windows per session, filters archived md-*, remembers last commands, freezes on crash, and auto-dismisses hints", async () => {
  const db = freshDb();
  const store = new TmuxSnapshotStore(db, 5);
  let clock = 1_766_460_000_000;

  const inspector = new TmuxCommandInspector(DEFAULT_TMUX, {
    listProcesses: async () => new Map([
      ["ttys001", [{ pid: 3001, ppid: 1001, state: "S+", command: "bun run dev" }]]
    ]),
    listOpenFilesForPid: async () => []
  });

  let hintBroadcasts = 0;
  const collector = new TmuxSnapshotCollector({
    store,
    inspector,
    getActiveProjectSessions: () => new Set(["md-active-123"]),
    getArchivedWorkerWindowKeys: () => new Set(["md-active-123:old-worker"]),
    onHintsChanged: () => { hintBroadcasts += 1; },
    now: () => clock,
    debounceMs: 1000,
    inspectMinIntervalMs: 0
  });

  // Two sessions linked to the same windowId `@5` must each keep only their own single pane.
  const linkedRaw = makeRawState([
    makePane({ sessionName: "alpha", windowId: "@5", paneId: "%50", paneIndex: 0, panePid: 5001 }),
    makePane({ sessionName: "beta", windowId: "@5", paneId: "%50", paneIndex: 0, panePid: 5001 })
  ]);
  await collector.observeRawState(linkedRaw);
  const linkedSnap = store.getLatest()!;
  expect(linkedSnap.sessions.map((s) => ({ name: s.name, panes: s.windows[0]!.panes.length }))).toEqual([
    { name: "alpha", panes: 1 },
    { name: "beta", panes: 1 }
  ]);

  clock += 6000;
  const initial = makeRawState([
    makePane({ sessionName: "work", windowId: "@1", paneId: "%1", paneIndex: 0, panePid: 1001, paneTty: "/dev/ttys001", currentCommand: "bun" }),
    makePane({ sessionName: "work", windowId: "@1", paneId: "%2", paneIndex: 1, panePid: 1002, paneTty: "/dev/ttys002", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@2", windowIndex: 1, windowName: "ops", paneId: "%3", paneIndex: 0, panePid: 1003, paneTty: "/dev/ttys003", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@2", windowIndex: 1, windowName: "ops", paneId: "%4", paneIndex: 1, panePid: 1004, paneTty: "/dev/ttys004", currentCommand: "zsh" }),
    // Archived project session & archived worker window must be excluded.
    makePane({ sessionName: "md-archived-999", windowId: "@9", paneId: "%9", panePid: 1009, currentCommand: "zsh" }),
    makePane({ sessionName: "md-active-123", windowId: "@10", windowName: "old-worker", paneId: "%10", panePid: 1010, currentCommand: "zsh" })
  ]);

  await collector.observeRawState(initial);
  const snap1 = store.getLatest();
  expect(snap1).not.toBeNull();
  expect(snap1!.sessionCount).toBe(1);
  expect(snap1!.paneCount).toBe(4);
  expect(snap1!.archivedIgnored).toBe(2);
  expect(snap1!.sessions[0]!.windows[0]!.panes[0]!.lastCommand).toBe("bun run dev");
  expect(snap1!.sessions[0]!.windows[0]!.panes[0]!.resumeCommand).toBeNull();

  // Pane %1 exits back to zsh: collector should still remember `bun run dev`.
  clock += 6000;
  const afterExit = makeRawState([
    makePane({ sessionName: "work", windowId: "@1", paneId: "%1", paneIndex: 0, panePid: 1001, paneTty: "/dev/ttys001", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@1", paneId: "%2", paneIndex: 1, panePid: 1002, paneTty: "/dev/ttys002", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@2", windowIndex: 1, windowName: "ops", paneId: "%3", paneIndex: 0, panePid: 1003, paneTty: "/dev/ttys003", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@2", windowIndex: 1, windowName: "ops", paneId: "%4", paneIndex: 1, panePid: 1004, paneTty: "/dev/ttys004", currentCommand: "zsh" })
  ]);
  await collector.observeRawState(afterExit);
  const snap2 = store.getLatest()!;
  expect(snap2.sessions[0]!.windows[0]!.panes[0]!.commandKind).toBe("last");
  expect(snap2.sessions[0]!.windows[0]!.panes[0]!.lastCommand).toBe("bun run dev");
  expect(snap2.sessions[0]!.windows[0]!.panes[0]!.resumeCommand).toBeNull();

  // Sudden collapse to 0 sessions freezes instead of wiping snapshot.
  clock += 6000;
  await collector.observeRawState({ sessions: [], windows: [], panes: [], windowsAnswered: true });
  expect(collector.isFrozen()).toBe(true);
  expect(store.getLatest()!.id).toBe(snap2.id);

  // Sudden collapse from 4 panes to 1 fresh empty shell also freezes, yet if that
  // single restored pane starts running a non-shell command, its hint is still dismissed.
  store.upsertRestoreHint({
    paneId: "%99",
    pid: 9999,
    sessionName: "fresh",
    windowName: "main",
    cwd: "/home/dev/project",
    lastCommand: "codex",
    resumeCommand: "codex resume old-id",
    summary: "Codex session",
    commandKind: "ai",
    lastSeenAt: new Date(clock).toISOString(),
    restoredAt: new Date(clock).toISOString()
  });
  const broadcastsBefore = hintBroadcasts;
  clock += 6000;
  await collector.observeRawState(makeRawState([makePane({ sessionName: "fresh", paneId: "%99", panePid: 9999, currentCommand: "vim" })]));
  expect(collector.isFrozen()).toBe(true);
  expect(store.getLatest()!.id).toBe(snap2.id);
  expect(store.getActiveRestoreHint("%99", 9999)).toBeNull();
  expect(hintBroadcasts).toBe(broadcastsBefore + 1);

  // Failed list-panes (`panesAnswered: false`, empty panes while sessions exist) must
  // NOT prune remembered commands or active restore hints.
  store.upsertRestoreHint({
    paneId: "%1",
    pid: 1001,
    sessionName: "work",
    windowName: "main",
    cwd: "/home/dev/project",
    lastCommand: "bun run dev",
    resumeCommand: null,
    summary: "Running: bun",
    commandKind: "process",
    lastSeenAt: new Date(clock).toISOString(),
    restoredAt: new Date(clock).toISOString()
  });
  clock += 6000;
  await collector.observeRawState({
    sessions: [{ sessionName: "work", sessionWindows: 1, sessionAttached: 1, created: "2026-12-23" }],
    windows: [],
    panes: [],
    windowsAnswered: true,
    panesAnswered: false
  });
  expect(store.listActiveRestoreHints()).toHaveLength(1);
  expect(store.loadRememberedCommands().size).toBeGreaterThan(0);

  // Active restore hint is auto-dismissed once pane runs a non-shell command.
  clock += 6000;
  await collector.observeRawState(initial);
  expect(store.listActiveRestoreHints()).toHaveLength(0);

  // Closing pane %1 (index 0) so idle pane %2 shifts to index 0 must NOT
  // transfer %1's remembered command onto %2.
  clock += 6000;
  const afterClosePane0 = makeRawState([
    makePane({ sessionName: "work", windowId: "@1", paneId: "%2", paneIndex: 0, panePid: 1002, paneTty: "/dev/ttys002", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@2", windowIndex: 1, windowName: "ops", paneId: "%3", paneIndex: 0, panePid: 1003, paneTty: "/dev/ttys003", currentCommand: "zsh" }),
    makePane({ sessionName: "work", windowId: "@2", windowIndex: 1, windowName: "ops", paneId: "%4", paneIndex: 1, panePid: 1004, paneTty: "/dev/ttys004", currentCommand: "zsh" })
  ]);
  await collector.observeRawState(afterClosePane0);
  const reindexedSnap = store.getLatest()!;
  expect(reindexedSnap.sessions[0]!.windows[0]!.panes[0]!.lastCommand).toBeNull();
  expect(reindexedSnap.sessions[0]!.windows[0]!.panes[0]!.resumeCommand).toBeNull();

  // An older in-flight poll (enumeratedAt earlier than restore) must NOT prune
  // freshly restored hints or remembered commands even when other sessions exist.
  const beforeRestoreIso = new Date(clock - 1000).toISOString();
  const restoredAtIso = new Date(clock + 1000).toISOString();
  store.upsertRestoreHint({
    paneId: "%77",
    pid: 7777,
    sessionName: "restored",
    windowName: "main",
    cwd: "/home/dev/restored",
    lastCommand: "codex",
    resumeCommand: "codex resume fresh-77",
    summary: "Codex session",
    commandKind: "ai",
    lastSeenAt: restoredAtIso,
    restoredAt: restoredAtIso
  });
  store.upsertRememberedCommand({
    paneId: "%77",
    panePid: 7777,
    sessionName: "restored",
    windowIndex: 0,
    paneIndex: 0,
    cwd: "/home/dev/restored",
    lastCommand: "codex",
    resumeCommand: "codex resume fresh-77",
    summary: "Codex session",
    commandKind: "ai",
    lastSeenAt: restoredAtIso,
    updatedAt: restoredAtIso
  });
  clock += 6000;
  await collector.observeRawState({ ...afterClosePane0, enumeratedAt: beforeRestoreIso });
  expect(store.getActiveRestoreHint("%77", 7777)?.resumeCommand).toBe("codex resume fresh-77");
  expect([...store.loadRememberedCommands().values()].some((r) => r.resumeCommand === "codex resume fresh-77")).toBe(true);
});

test("buildPaneBannerText sanitizes control characters and formats passive hints cleanly", () => {
  const text = buildPaneBannerText(
    "tt",
    2,
    {
      paneIndex: 1,
      active: true,
      cwd: "/Users/dev/project",
      currentCommand: "codex",
      title: null,
      lastCommand: "codex\u001b[31m\nrm -rf /",
      resumeCommand: "codex resume abc-123 -p nova",
      summary: "Codex session (nova)",
      commandKind: "ai",
      lastSeenAt: "2026-12-23T03:47:00.000Z"
    },
    "/Users/dev/project",
    "/Users/dev"
  );
  expect(text).toContain("[mandate] restored tt:2.1 · ~/project");
  expect(text).toContain("[mandate] last cmd: codex resume abc-123 -p nova");
  expect(text).toContain("[mandate] context:  Codex session (nova)");
  expect(text).not.toContain("\u001b");
});

test("TmuxRestoreService & offline CLI preserve 3-pane split order (A/B/C), saved window indices with gaps, metadata, hints, and idempotency", async () => {
  const dataDir = tempDir("md-cli-restore-");
  const dirA = tempDir("md-dir-a-");
  const dirB = tempDir("md-dir-b-");
  const dirC = tempDir("md-dir-c-");

  const db = new Database(path.join(dataDir, "mandate.db"));
  initializeSessionsSchema(db);
  initializePanesSchema(db);
  // Seed stale metadata on %10 (with unrelated workerId) and %11 (unlabeled restored pane)
  // to confirm restore clears prior ownership and stale labels before applying snapshot metadata.
  const seedMeta = new PaneMetadataStore(db);
  seedMeta.upsert({
    paneId: "%10",
    workerId: "wrk_old_unrelated",
    sessionName: "old",
    windowName: "old",
    name: "Old Worker Pane",
    description: "stale owner"
  });
  seedMeta.upsert({
    paneId: "%11",
    sessionName: "demo",
    windowName: "editor",
    name: "Stale Label",
    description: "from previous tmux server"
  });
  const store = new TmuxSnapshotStore(db);
  const saved = store.saveSnapshot({
    reason: "manual",
    fingerprint: "fp-gap",
    archivedIgnored: 1,
    sessions: [
      {
        name: "demo",
        ownership: "unmanaged",
        windows: [
          {
            windowIndex: 3,
            name: "editor",
            active: true,
            layout: "dead,240x80,0,0{80x80,0,0,1,80x80,81,0,2,78x80,162,0,3}",
            panes: [
              {
                paneIndex: 0,
                active: false,
                cwd: dirA,
                currentCommand: "codex",
                title: null,
                metadata: { name: "Pane A", description: "first" },
                lastCommand: "codex",
                resumeCommand: "codex resume id-a -p nova",
                summary: "Codex session (nova)",
                commandKind: "ai",
                lastSeenAt: "2026-12-23T03:47:00.000Z"
              },
              {
                paneIndex: 1,
                active: true,
                cwd: dirB,
                currentCommand: "bun",
                title: null,
                lastCommand: "bun run dev",
                resumeCommand: "bun run dev",
                summary: "Running: bun",
                commandKind: "process",
                lastSeenAt: "2026-12-23T03:47:00.000Z"
              },
              {
                paneIndex: 2,
                active: false,
                cwd: dirC,
                currentCommand: "ssh",
                title: null,
                lastCommand: "ssh ops@host",
                resumeCommand: "ssh ops@host",
                summary: "Running: ssh",
                commandKind: "process",
                lastSeenAt: "2026-12-23T03:47:00.000Z"
              }
            ]
          },
          {
            windowIndex: 7,
            name: "logs",
            active: false,
            layout: "",
            panes: [
              {
                paneIndex: 0,
                active: true,
                cwd: dirC,
                currentCommand: "zsh",
                title: null,
                lastCommand: null,
                resumeCommand: null,
                summary: null,
                commandKind: "idle",
                lastSeenAt: null
              }
            ]
          }
        ]
      }
    ]
  });
  db.close();

  const calls: string[][] = [];
  const existingSessions = new Set<string>();
  let nextPane = 10;
  let nextWin = 1;

  const client: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_cmd, args) => {
        calls.push(args);
        if (args[0] === "list-sessions") {
          return { status: 0, signal: null, stdout: [...existingSessions].join("\n"), stderr: "" };
        }
        if (args[0] === "new-session") {
          const sName = args[args.indexOf("-s") + 1]!;
          existingSessions.add(sName);
          const wId = `@${nextWin++}`;
          const pId = `%${nextPane++}`;
          // Simulate tmux allocating window index 0 initially so move-window must run.
          return { status: 0, signal: null, stdout: `${wId} 0 ${pId} ${2000 + nextPane}\n`, stderr: "" };
        }
        if (args[0] === "new-window") {
          const target = args[args.indexOf("-t") + 1] ?? "";
          const idx = Number(target.split(":")[1] ?? "1");
          const wId = `@${nextWin++}`;
          const pId = `%${nextPane++}`;
          return { status: 0, signal: null, stdout: `${wId} ${idx} ${pId} ${2000 + nextPane}\n`, stderr: "" };
        }
        if (args[0] === "split-window") {
          const pId = `%${nextPane++}`;
          return { status: 0, signal: null, stdout: `@1 3 ${pId} ${2000 + nextPane}\n`, stderr: "" };
        }
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };

  // Dry run inspects without creating sessions.
  const dryOut: string[] = [];
  expect(await runTmuxCli(["restore", "--dry-run", "-v", "--data-dir", dataDir], {
    tmuxClient: client,
    stdout: (l) => dryOut.push(l)
  })).toBe(0);
  expect(dryOut.join("\n")).toContain("demo  [would restore]");
  expect(dryOut.join("\n")).toContain("codex resume id-a -p nova");
  expect(existingSessions.size).toBe(0);

  // Restore via CLI.
  const restoreOut: string[] = [];
  expect(await runTmuxCli(["restore", "--data-dir", dataDir], {
    tmuxClient: client,
    stdout: (l) => restoreOut.push(l),
    userShellPath: "/bin/zsh"
  })).toBe(0);
  expect(restoreOut.join("\n")).toContain("1 session(s), 2 window(s), 4 pane(s)");

  // Verify saved window index preservation (move-window to =demo:3, new-window at =demo:7).
  const moveCall = calls.find((c) => c[0] === "move-window");
  expect(moveCall).toEqual(["move-window", "-s", "@1", "-t", "=demo:3"]);
  const newWinCall = calls.find((c) => c[0] === "new-window");
  expect(newWinCall?.[newWinCall.indexOf("-t") + 1]).toBe("=demo:7");

  // Verify 3-pane split order targets previously created pane (%10 -> creates %11, %11 -> creates %12).
  const splitCalls = calls.filter((c) => c[0] === "split-window");
  expect(splitCalls).toHaveLength(2);
  expect(splitCalls[0]![splitCalls[0]!.indexOf("-t") + 1]).toBe("%10");
  expect(splitCalls[0]![splitCalls[0]!.indexOf("-c") + 1]).toBe(dirB);
  expect(splitCalls[1]![splitCalls[1]!.indexOf("-t") + 1]).toBe("%11");
  expect(splitCalls[1]![splitCalls[1]!.indexOf("-c") + 1]).toBe(dirC);

  // Verify passive banner passes command strictly as data arg ($1) to printf, never eval.
  const newSessCall = calls.find((c) => c[0] === "new-session")!;
  const shIdx = newSessCall.indexOf("/bin/sh");
  expect(shIdx).toBeGreaterThan(0);
  expect(newSessCall[shIdx + 3]).toBe("mandate-restore");
  expect(newSessCall[shIdx + 4]).toContain("codex resume id-a -p nova");
  expect(newSessCall[shIdx + 5]).toBe("/bin/zsh");

  // Verify SQLite metadata, hints, AND remembered commands are synchronized for restored panes.
  const verifyDb = new Database(path.join(dataDir, "mandate.db"), { readonly: true });
  const verifyStore = new TmuxSnapshotStore(verifyDb);
  const hints = verifyStore.listActiveRestoreHints();
  const remembered = verifyStore.loadRememberedCommands();
  const metaStore = new PaneMetadataStore(verifyDb);
  const meta = metaStore.get("%10");
  const staleMeta = metaStore.get("%11");
  verifyDb.close();
  expect(hints).toHaveLength(3);
  expect(hints.find((h) => h.paneId === "%10")?.resumeCommand).toBe("codex resume id-a -p nova");
  expect([...remembered.values()].some((r) => r.resumeCommand === "codex resume id-a -p nova")).toBe(true);
  expect(meta?.name).toBe("Pane A");
  expect(meta?.workerId).toBeNull();
  expect(staleMeta).toBeNull();

  // Second restore is idempotent and skips already-existing session.
  const secondOut: string[] = [];
  expect(await runTmuxCli(["restore", "--snapshot", saved.id, "--data-dir", dataDir], {
    tmuxClient: client,
    stdout: (l) => secondOut.push(l)
  })).toBe(0);
  expect(secondOut.join("\n")).toContain("skipped 1 existing");

  // Partial split failure cleans up the half-created session and exits nonzero in both text and JSON modes.
  const failedCalls: string[][] = [];
  const failingClient: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_cmd, args) => {
        failedCalls.push(args);
        if (args[0] === "list-sessions") return { status: 0, signal: null, stdout: "", stderr: "" };
        if (args[0] === "new-session") return { status: 0, signal: null, stdout: "@1 3 %10 2010\n", stderr: "" };
        if (args[0] === "split-window") return { status: 1, signal: null, stdout: "", stderr: "no space for new pane" };
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };
  const failTextOut: string[] = [];
  expect(await runTmuxCli(["restore", "--snapshot", saved.id, "--data-dir", dataDir], {
    tmuxClient: failingClient,
    stdout: (l) => failTextOut.push(l)
  })).toBe(1);
  expect(failTextOut.join("\n")).toContain("! demo (failed:");
  expect(failedCalls.some((c) => c[0] === "kill-session" && c[2] === "=demo")).toBe(true);

  const failJsonOut: string[] = [];
  expect(await runTmuxCli(["restore", "--snapshot", saved.id, "--json", "--data-dir", dataDir], {
    tmuxClient: failingClient,
    stdout: (l) => failJsonOut.push(l)
  })).toBe(1);
  expect(JSON.parse(failJsonOut.join("\n")).sessions[0].status).toBe("failed");

  // Restoring with --no-banner still launches an explicit login shell (`[shell, "-l"]`)
  // so a user's tmux `default-command` is never auto-executed.
  const noBannerCalls: string[][] = [];
  const noBannerClient: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_cmd, args) => {
        noBannerCalls.push(args);
        if (args[0] === "list-sessions") return { status: 0, signal: null, stdout: "", stderr: "" };
        if (args[0] === "new-session") return { status: 0, signal: null, stdout: "@1 3 %30 3030\n", stderr: "" };
        if (args[0] === "new-window") return { status: 0, signal: null, stdout: "@2 7 %33 3033\n", stderr: "" };
        if (args[0] === "split-window") return { status: 0, signal: null, stdout: "@1 3 %31 3031\n", stderr: "" };
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };
  expect(await runTmuxCli(["restore", "--no-banner", "--snapshot", saved.id, "--data-dir", dataDir], {
    tmuxClient: noBannerClient,
    userShellPath: "/bin/zsh",
    stdout: () => {}
  })).toBe(0);
  const noBannerNewSess = noBannerCalls.find((c) => c[0] === "new-session")!;
  expect(noBannerNewSess.slice(-2)).toEqual(["/bin/zsh", "-l"]);
});

test("terminal snapshot HTTP routes list, restore, attach hints to GET /api/terminals, and dismiss hints", async () => {
  const dir = tempDir("md-routes-snap-");
  const mandateStore = new MandateStore(dir);
  cleanups.push(() => mandateStore.db.close());

  const snapshotStore = new TmuxSnapshotStore(mandateStore.db);
  const inspector = new TmuxCommandInspector(DEFAULT_TMUX, { listProcesses: async () => new Map() });
  const collector = new TmuxSnapshotCollector({
    store: snapshotStore,
    inspector,
    getActiveProjectSessions: () => new Set()
  });
  const saved = snapshotStore.saveSnapshot({
    reason: "manual",
    fingerprint: "fp-1",
    archivedIgnored: 0,
    sessions: [
      {
        name: "work",
        ownership: "unmanaged",
        windows: [
          {
            windowIndex: 0,
            name: "main",
            active: true,
            layout: "",
            panes: [
              {
                paneIndex: 0,
                active: true,
                cwd: "/home/dev/app",
                currentCommand: "codex",
                title: null,
                lastCommand: "codex",
                resumeCommand: "codex resume 01-test -p nova",
                summary: "Codex session (nova)",
                commandKind: "ai",
                lastSeenAt: "2026-12-23T03:47:00.000Z"
              }
            ]
          }
        ]
      }
    ]
  });
  snapshotStore.upsertRestoreHint({
    paneId: "%1",
    pid: 1001,
    sessionName: "work",
    windowName: "main",
    cwd: "/home/dev/app",
    lastCommand: "codex",
    resumeCommand: "codex resume 01-test -p nova",
    summary: "Codex session (nova)",
    commandKind: "ai",
    lastSeenAt: "2026-12-23T03:47:00.000Z",
    restoredAt: "2026-12-23T03:50:00.000Z"
  });

  const raw = makeRawState([makePane({ sessionName: "work", paneId: "%1", panePid: 1001 })]);
  const fakeClient: TmuxClient = {
    socketArgs: [],
    runner: {
      run: async (_cmd, args) => {
        if (args.includes("list-sessions")) return { status: 0, signal: null, stdout: "work\n", stderr: "" };
        if (args.includes("list-windows")) return { status: 0, signal: null, stdout: `work${FIELD_SEP}main\n`, stderr: "" };
        if (args.includes("list-panes")) return { status: 0, signal: null, stdout: "%1 1001\n", stderr: "" };
        return { status: 0, signal: null, stdout: "", stderr: "" };
      }
    }
  };

  const app = new Hono();
  mountTerminalRoutes(app, {
    sessions: new SessionService({
      projects: new ProjectsStore(mandateStore.db),
      tmuxClient: fakeClient,
      getRawState: () => raw
    }),
    pins: new TerminalPinStore(mandateStore.db),
    sse: { emit: () => {} },
    tmuxClient: fakeClient,
    getRawState: () => raw,
    openShell: async () => ({ paneId: "%2", pid: 2002 }),
    refreshState: async () => {},
    snapshots: {
      store: snapshotStore,
      collector,
      restoreService: new TmuxRestoreService({ store: snapshotStore, tmuxClient: fakeClient })
    }
  });

  const list = await getJson(app, "/api/terminals/snapshots");
  const listBody = list.body as { snapshots: Array<{ id: string }>; selected: { id: string } | null };
  expect(list.status).toBe(200);
  expect(listBody.snapshots.map((s) => s.id)).toEqual([saved.id]);
  expect(listBody.selected?.id).toBe(saved.id);

  // GET /api/terminals enriches matching (paneId, pid) with its active restore hint.
  const terms = await getJson(app, "/api/terminals");
  const termsBody = terms.body as { sessions: Array<{ windows: Array<{ panes: Array<{ restoreHint?: { resumeCommand: string | null } }> }> }> };
  expect(terms.status).toBe(200);
  expect(termsBody.sessions[0]!.windows[0]!.panes[0]!.restoreHint?.resumeCommand).toBe("codex resume 01-test -p nova");

  // Restore endpoint skips already-running session safely.
  const restored = await postJson(
    app,
    "/api/terminals/snapshots/restore",
    { snapshotId: saved.id }
  );
  const restoredBody = restored.body as { result: { skippedSessions: number; restoredSessions: number } };
  expect(restored.status).toBe(200);
  expect(restoredBody.result.skippedSessions).toBe(1);
  expect(restoredBody.result.restoredSessions).toBe(0);

  // DELETE /api/terminals/hints/%1?pid=1001 dismisses the hint.
  const delRes = await app.request("/api/terminals/hints/%251?pid=1001", { method: "DELETE" });
  expect(delRes.status).toBe(200);
  expect(snapshotStore.listActiveRestoreHints()).toHaveLength(0);
});

test("TmuxSnapshotCollector ignores animated paneTitle changes for deduplication and inspection cadence", async () => {
  const dir = tempDir("md-snap-title-");
  const mandateStore = new MandateStore(dir);
  cleanups.push(() => mandateStore.db.close());
  const store = new TmuxSnapshotStore(mandateStore.db);
  let now = Date.parse("2026-12-23T09:00:00.000Z");
  let inspectCalls = 0;
  const inspector = new TmuxCommandInspector(DEFAULT_TMUX, {
    listProcesses: async () => {
      inspectCalls += 1;
      return new Map();
    }
  });
  const collector = new TmuxSnapshotCollector({
    store,
    inspector,
    getActiveProjectSessions: () => new Set(),
    getArchivedWorkerWindowKeys: () => new Set(),
    now: () => now,
    debounceMs: 0,
    inspectMinIntervalMs: 30_000
  });

  await collector.observeRawState(
    makeRawState([makePane({ sessionName: "tt", paneId: "%1", panePid: 1001, currentCommand: "codex", paneTitle: "⠹ Working | app" })])
  );
  const s1 = store.getLatest();
  expect(s1).not.toBeNull();
  expect(s1!.sessions[0]!.windows[0]!.panes[0]!.title).toBe("⠹ Working | app");
  const initialInspectCalls = inspectCalls;

  // 5 seconds later, only the animated Braille spinner in paneTitle changed.
  now += 5_000;
  await collector.observeRawState(
    makeRawState([makePane({ sessionName: "tt", paneId: "%1", panePid: 1001, currentCommand: "codex", paneTitle: "⠇ Working | app" })])
  );
  expect(store.listSummaries()).toHaveLength(1);
  expect(inspectCalls).toBe(initialInspectCalls);
});
