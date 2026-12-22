import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { PaneSwitcherSheet } from "@/routes/terminal/PaneSwitcherSheet";
import { buildSwitcherModel } from "@/routes/terminal/pane-switcher-model";
import { useUIStore, type RecentPane } from "@/store/ui";
import type { SessionDto } from "@shared/api-contracts";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settle, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;

const pane = (paneId: string, index: number, command = "zsh", name?: string) =>
  ({ paneId, index, active: index === 1, currentCommand: command, currentPath: "/home/user/p", title: null, pid: 100 + index, ...(name ? { metadata: { name, description: "", updatedAt: "" } } : {}) });
const SESSION: SessionDto = {
  name: "md-project-1", ownership: "managed", projectId: "p", projectName: "project-1",
  windows: [
    { name: "zsh", windowId: "@1", index: 1, active: false, panes: [pane("%1", 1)] },
    { name: "main", windowId: "@2", index: 2, active: true, panes: [pane("%28", 1, "zsh", "Build cache notes"), pane("%29", 2), pane("%30", 3, "codex")] },
    { name: "project1_issue_39", windowId: "@8", index: 8, active: false, panes: [pane("%40", 1, "codex")] }
  ]
};
const OTHER: SessionDto = {
  name: "md-project-2", ownership: "managed", projectId: "p2", projectName: "project-2",
  windows: [{ name: "main", windowId: "@20", index: 1, active: true, panes: [pane("%200", 1, "codex")] }]
};
const r = (paneId: string): RecentPane => ({ sessionName: "md-project-1", paneId });
// Newest first, plus the current pane (%28), which the sheet must leave out.
const RECENT: RecentPane[] = [
  r("%40"),
  r("%30"),
  r("%28")
];

// ── the switcher's model ────────────────────────────────────────────

// Windows deliberately declared OUT of index order (2, 8, 3, 1): the sort
// assertion below is vacuous if the fixture already arrives sorted.
const UNSORTED: SessionDto = {
  name: "md-project-1", ownership: "managed", projectId: "p", projectName: "project-1",
  windows: [
    { name: "main", windowId: "@2", index: 2, active: true, panes: [pane("%28", 1, "zsh", "Build cache notes"), pane("%29", 2), pane("%30", 3, "codex")] },
    { name: "project1_issue_39", windowId: "@8", index: 8, active: false, panes: [pane("%40", 1, "codex")] },
    { name: "tests", windowId: "@3", index: 3, active: false, panes: [pane("%50", 1), pane("%51", 2, "bun")] },
    { name: "zsh", windowId: "@1", index: 1, active: false, panes: [pane("%1", 1)] }
  ]
};

test("recent entries from an unknown session are dropped; recentOutput comes from changedAt", () => {
  const m = buildSwitcherModel({
    sessions: [UNSORTED, OTHER], sessionName: "md-project-1",
    recent: [{ sessionName: "other", paneId: "%28" }],
    currentPaneId: "%1",
    changedAtById: { "%30": "2026-09-17T09:59:00Z" },
    now: Date.parse("2026-09-17T10:00:00Z")
  });
  expect(m.recent.length).toBe(0);
  expect(m.windows[1]!.panes[2]!.recentOutput).toBe(true);
  expect(m.windows[1]!.panes[1]!.recentOutput).toBe(false);
});

// ── the sheet ──────────────────────────────────────────────────────

let fetches: FetchCall[] = [];
function stubSessions(sessions: SessionDto[]) {
  fetches = mockFetch(() => jsonResponse({ sessions }));
}

beforeEach(() => {
  onCleanup(fakePhoneWidth(390));
  stubSessions([SESSION]);
  useUIStore.setState({ recentPanes: RECENT });
});
afterEach(() => {
  // Unmount before the recent panes the sheet reads are reset under it.
  runCleanups();
  view = null;
  // The sheet portals into document.body, outside its host.
  document.body.innerHTML = "";
  useUIStore.setState({ recentPanes: [] });
});

/** Mounts on first call; later calls re-render the same root with new props
 *  (the refetch test flips `open` on one mounted sheet). */
async function render(props: { open?: boolean; onOpenChange?: (open: boolean) => void } = {}) {
  const tree = (
    <MemoryRouter>
      <PaneSwitcherSheet
        open={props.open ?? true}
        onOpenChange={props.onOpenChange ?? (() => {})}
        sessionName="md-project-1"
        currentPaneId="%28"
        hrefFor={(sn, w, p, pid) => `/x/${encodeURIComponent(sn)}/${encodeURIComponent(w)}/${encodeURIComponent(p)}?pid=${pid}`}
      />
    </MemoryRouter>
  );
  if (view) view.rerender(tree);
  else view = await mountAsync(tree);
  await settle();
}

test("choosing a pane closes the sheet", async () => {
  let closed = 0;
  await render({ onOpenChange: (o: boolean) => { if (!o) closed += 1; } });
  const link = document.querySelector('[data-pane-id="%30"] button[data-nav-to]') as HTMLButtonElement;
  act(() => { link.click(); });
  expect(closed).toBe(1);
});

test("the session list is fetched on every open and never while closed", async () => {
  await render({ open: false });
  expect(fetches.length).toBe(0);
  await render({ open: true });
  expect(fetches.length).toBe(1);
  await render({ open: false });
  expect(fetches.length).toBe(1);
  await render({ open: true });
  expect(fetches.length).toBe(2);
});

test("× on a Recent row forgets that pane without closing the sheet; Clear empties the group", async () => {
  let closed = 0;
  await render({ onOpenChange: (o: boolean) => { if (!o) closed += 1; } });
  const sheet = document.querySelector('[data-slot="pane-switcher"]')!;
  const before = sheet.querySelectorAll('[data-group="recent"] [data-slot="pane-row"]').length;
  expect(before).toBe(2);
  const dismiss = sheet.querySelector<HTMLButtonElement>('[data-group="recent"] [data-pane-id="%40"] [data-slot="pane-dismiss"]')!;
  expect(dismiss === null).toBe(false);
  await act(async () => { dismiss.click(); });
  expect(useUIStore.getState().recentPanes.some((r) => r.paneId === "%40")).toBe(false);
  expect(document.querySelectorAll('[data-group="recent"] [data-slot="pane-row"]').length).toBe(1);
  expect(closed).toBe(0);
  const clear = document.querySelector<HTMLButtonElement>('[data-slot="switcher-clear"]')!;
  expect(clear === null).toBe(false);
  await act(async () => { clear.click(); });
  expect(useUIStore.getState().recentPanes).toEqual([]);
  expect(document.querySelector('[data-group="recent"]') === null).toBe(true);
  expect(document.querySelector('[data-slot="switcher-clear"]') === null).toBe(true);
});
