import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { TerminalRestoreHintBar } from "@/routes/terminal/TerminalRestoreHintBar";
import { AllTerminals } from "@/routes/terminals/AllTerminals";
import { TmuxRecoverySelector } from "@/routes/terminals/TmuxRecoveryPanel";
import { useTerminalsStore } from "@/store/terminals";
import type { SessionDto, TerminalRestoreHintDto, TmuxSnapshotDetailDto } from "@shared/api-contracts";
import { mount, typeInto } from "../helpers/mount.js";
import { onCleanup } from "../helpers/cleanup.js";

afterEach(() => {
  useTerminalsStore.setState({ sessions: null, pins: [], status: "idle", error: null, latest: 0, applied: 0, listApplied: 0 });
});

const SAMPLE_SNAPSHOT: TmuxSnapshotDetailDto = {
  id: "snap_demo1",
  createdAt: "2026-12-23T03:47:00.000Z",
  reason: "auto",
  sessionCount: 2,
  windowCount: 3,
  paneCount: 4,
  aiCount: 1,
  archivedIgnored: 2,
  sessions: [
    {
      name: "tt",
      ownership: "unmanaged",
      windows: [
        {
          windowIndex: 1,
          name: "mandate",
          active: true,
          layout: "",
          panes: [
            {
              paneIndex: 0,
              active: true,
              cwd: "/home/dev/mandate",
              currentCommand: "codex",
              title: null,
              lastCommand: "codex",
              resumeCommand: "codex resume 01a25f02 -p nova",
              summary: "Codex session (nova)",
              commandKind: "ai",
              lastSeenAt: "2026-12-23T03:47:00.000Z"
            },
            {
              paneIndex: 1,
              active: false,
              cwd: "/home/dev/mandate",
              currentCommand: "bun",
              title: null,
              lastCommand: "bun run dev",
              resumeCommand: "bun run dev",
              summary: "Running: bun",
              commandKind: "process",
              lastSeenAt: "2026-12-23T03:47:00.000Z"
            }
          ]
        },
        {
          windowIndex: 2,
          name: "ops",
          active: false,
          layout: "",
          panes: [
            {
              paneIndex: 0,
              active: true,
              cwd: "/home/dev",
              currentCommand: "ssh",
              title: null,
              lastCommand: "ssh ops@staging-01",
              resumeCommand: "ssh ops@staging-01",
              summary: "Running: ssh",
              commandKind: "process",
              lastSeenAt: "2026-12-23T03:45:00.000Z"
            }
          ]
        }
      ]
    },
    {
      name: "docs",
      ownership: "unmanaged",
      windows: [
        {
          windowIndex: 0,
          name: "notes",
          active: true,
          layout: "",
          panes: [
            {
              paneIndex: 0,
              active: true,
              cwd: "/home/dev/notes",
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
};

test("TmuxRecoverySelector starts collapsed by session, filters, selects AI-only, and passes selected sessionNames to restore", async () => {
  const calls: Array<{ snapshotId: string; sessionNames: string[]; banner: boolean }> = [];
  const view = mount(
    <TmuxRecoverySelector
      snapshot={SAMPLE_SNAPSHOT}
      frozen={true}
      restoring={false}
      existingSessions={new Set()}
      onRestore={async (opts) => { calls.push(opts); }}
    />
  );

  // Collapsed by default: window-level pane commands are hidden until expanded.
  expect(view.host.textContent).toContain("tt");
  expect(view.host.textContent).toContain("docs");
  expect(view.host.textContent).not.toContain("codex resume 01a25f02 -p nova");

  // Expand `tt` to inspect its windows and pane commands.
  const expandBtn = Array.from(view.host.querySelectorAll("button")).find((b) => b.textContent?.includes("tt"))!;
  await act(async () => { expandBtn.click(); });
  expect(view.host.textContent).toContain("codex resume 01a25f02 -p nova");

  // Filter sessions by command text.
  const filterInput = view.host.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => { typeInto(filterInput, "staging-01"); });
  expect(view.host.textContent).toContain("tt");
  expect(view.host.textContent).not.toContain("docs");
  await act(async () => { typeInto(filterInput, ""); });

  // Pick AI sessions preset and restore.
  const aiBtn = Array.from(view.host.querySelectorAll("button")).find((b) => b.textContent?.includes("AI sessions"))!;
  await act(async () => { aiBtn.click(); });

  const restoreBtn = Array.from(view.host.querySelectorAll("button")).find((b) => b.textContent?.startsWith("Restore "))!;
  await act(async () => { restoreBtn.click(); });

  expect(calls).toEqual([{
    snapshotId: "snap_demo1",
    sessionNames: ["tt"],
    banner: true
  }]);
});

test("TerminalRestoreHintBar supports Copy, Fill (no Enter), and Dismiss without ever auto-executing", async () => {
  const filled: string[] = [];
  let dismissed = 0;

  const hint: TerminalRestoreHintDto = {
    paneId: "%1",
    pid: 1001,
    sessionName: "tt",
    windowName: "mandate",
    cwd: "/home/dev/mandate",
    lastCommand: "codex",
    resumeCommand: "codex resume 01a25f02 -p nova",
    summary: "Codex session (nova)",
    commandKind: "ai",
    lastSeenAt: "2026-12-23T03:47:00.000Z",
    restoredAt: "2026-12-23T03:50:00.000Z"
  };

  const view = mount(
    <TerminalRestoreHintBar
      hint={hint}
      onFill={(cmd) => filled.push(cmd)}
      onDismiss={() => { dismissed += 1; }}
    />
  );

  expect(view.host.textContent).toContain("codex resume 01a25f02 -p nova");

  const buttons = Array.from(view.host.querySelectorAll("button"));
  const fillBtn = buttons.find((b) => b.textContent?.includes("Fill"))!;
  const dismissBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss last command hint"]')!;
  expect(buttons.some((b) => b.textContent?.includes("Run"))).toBe(false);

  await act(async () => { fillBtn.click(); });
  expect(filled).toEqual(["codex resume 01a25f02 -p nova"]);

  await act(async () => { dismissBtn.click(); });
  expect(dismissed).toBe(1);

  // Display-only generic `lastCommand` (`resumeCommand: null`) omits Fill to avoid inserting unquoted `ps` text.
  const displayOnlyView = mount(
    <TerminalRestoreHintBar
      hint={{ ...hint, resumeCommand: null, lastCommand: "python3 -c import time; time.sleep(60)", commandKind: "process" }}
      onFill={(cmd) => filled.push(cmd)}
      onDismiss={() => { dismissed += 1; }}
    />
  );
  const displayBtns = Array.from(displayOnlyView.host.querySelectorAll("button")).map((b) => b.textContent ?? "");
  expect(displayBtns.some((t) => t.includes("Copy"))).toBe(true);
  expect(displayBtns.some((t) => t.includes("Fill"))).toBe(false);

  // While terminal is not connected, Fill is disabled.
  const disconnectedView = mount(
    <TerminalRestoreHintBar
      hint={hint}
      canSendInput={false}
      onFill={(cmd) => filled.push(cmd)}
      onDismiss={() => { dismissed += 1; }}
    />
  );
  const discFill = Array.from(disconnectedView.host.querySelectorAll("button")).find((b) => b.textContent?.includes("Fill"))!;
  expect(discFill.disabled).toBe(true);
});

test("useTmuxSnapshots preserves a user-selected historical snapshot across passive visibility refreshes and discards superseded in-flight responses", async () => {
  const { useTmuxSnapshots } = await import("@/routes/terminals/use-tmux-snapshots");
  const originalFetch = globalThis.fetch;
  let releaseSlowInitial: (() => void) | null = null;
  let firstCall = true;
  globalThis.fetch = ((url: string) => {
    const u = String(url);
    const isOld = u.includes("id=snap_old");
    const makeRes = () => new Response(JSON.stringify({
      snapshots: [
        { id: "snap_latest", createdAt: "2026-12-23T04:00:00.000Z", reason: "auto", sessionCount: 1, windowCount: 1, paneCount: 1, aiCount: 0, archivedIgnored: 0 },
        { id: "snap_old", createdAt: "2026-12-23T03:00:00.000Z", reason: "manual", sessionCount: 1, windowCount: 1, paneCount: 1, aiCount: 0, archivedIgnored: 0 }
      ],
      selected: { ...SAMPLE_SNAPSHOT, id: isOld ? "snap_old" : "snap_latest" },
      frozen: false,
      lastCapturedAt: "2026-12-23T04:00:00.000Z"
    }), { status: 200 });
    if (firstCall) {
      firstCall = false;
      return new Promise<Response>((resolve) => {
        releaseSlowInitial = () => resolve(makeRes());
      });
    }
    return Promise.resolve(makeRes());
  }) as typeof fetch;
  onCleanup(() => { globalThis.fetch = originalFetch; });

  let snapState!: ReturnType<typeof useTmuxSnapshots>;
  function Probe() {
    snapState = useTmuxSnapshots();
    return null;
  }
  mount(<Probe />);

  // User selects `snap_old` while the initial passive fetch is still in flight.
  await act(async () => { await snapState.refresh("snap_old"); });
  expect(snapState.selected?.id).toBe("snap_old");

  // Slow initial passive response resolves later: must be discarded, keeping `snap_old`.
  await act(async () => {
    releaseSlowInitial?.();
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(snapState.selected?.id).toBe("snap_old");

  // Passive visibility refresh must preserve the pinned historical snapshot.
  await act(async () => {
    document.dispatchEvent(new window.Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(snapState.selected?.id).toBe("snap_old");
});

test("AllTerminals refreshes snapshot state when live sessions disappear so recovery appears without remounting", async () => {
  const originalFetch = globalThis.fetch;
  let snapshotFetches = 0;
  let serverHasSnapshot = false;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("/api/terminals/snapshots")) {
      snapshotFetches += 1;
      const body = serverHasSnapshot
        ? {
            snapshots: [{
              id: SAMPLE_SNAPSHOT.id,
              createdAt: SAMPLE_SNAPSHOT.createdAt,
              reason: SAMPLE_SNAPSHOT.reason,
              sessionCount: SAMPLE_SNAPSHOT.sessionCount,
              windowCount: SAMPLE_SNAPSHOT.windowCount,
              paneCount: SAMPLE_SNAPSHOT.paneCount,
              aiCount: SAMPLE_SNAPSHOT.aiCount,
              archivedIgnored: SAMPLE_SNAPSHOT.archivedIgnored
            }],
            selected: SAMPLE_SNAPSHOT,
            frozen: true,
            lastCapturedAt: SAMPLE_SNAPSHOT.createdAt
          }
        : { snapshots: [], selected: null, frozen: false, lastCapturedAt: null };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not stubbed" }), { status: 404 });
  }) as typeof fetch;
  onCleanup(() => { globalThis.fetch = originalFetch; });

  const initialSessions: SessionDto[] = [{
    name: "tt",
    ownership: "unmanaged",
    projectId: null,
    projectName: null,
    windows: [{
      name: "mandate",
      windowId: "@1",
      index: 1,
      active: true,
      panes: [{ paneId: "%1", index: 0, active: true, currentCommand: "zsh", currentPath: "/home/dev", title: null, pid: 101 }]
    }]
  }];
  useTerminalsStore.setState({ sessions: initialSessions, pins: [], status: "ready", error: null });

  const view = mount(
    <MemoryRouter>
      <AllTerminals />
    </MemoryRouter>
  );
  await act(async () => { await Promise.resolve(); });
  expect(snapshotFetches).toBe(1);

  // Server captures a snapshot, then tmux crashes (sessions -> []).
  serverHasSnapshot = true;
  await act(async () => {
    useTerminalsStore.setState({ sessions: [] });
    await new Promise((r) => setTimeout(r, 10));
  });

  expect(snapshotFetches).toBeGreaterThanOrEqual(2);
  expect(view.host.textContent).toContain("Restore tmux workspace from snapshot");
  expect(view.host.textContent).toContain("Frozen");
});
