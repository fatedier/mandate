import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { PaneRowList, paneChangedAtFromSnapshot, type PaneRowData } from "@/routes/terminals/PaneRowList";
import { mount } from "../helpers/mount.js";

const PANES: PaneRowData[] = [
  { paneId: "%28", pid: 128, index: 1, name: "Build cache notes", command: "zsh", path: "/Users/user/code/all_projects/src/github.com/acmecorp/project-1", recentOutput: true },
  { paneId: "%29", pid: 129, index: 2, name: null, command: "codex", path: "/Users/user/x", recentOutput: false }
];

function render(props: Partial<React.ComponentProps<typeof PaneRowList>> = {}) {
  return mount(<MemoryRouter><PaneRowList panes={PANES} hrefFor={(p) => `/t/${encodeURIComponent(p.paneId)}`} {...props} /></MemoryRouter>).host;
}

test("paneChangedAtFromSnapshot reads one session's panes and ignores the others", () => {
  const snap = { sessions: [
    { sessionName: "a", windows: [{ panes: [{ paneId: "%1", changedAt: "2026-09-17T09:00:00Z" }] }] },
    { sessionName: "b", windows: [{ panes: [{ paneId: "%2", changedAt: "2026-09-17T09:30:00Z" }] }] }
  ] } as unknown as import("@/lib/snapshot-types").TypedSnapshot;
  expect(paneChangedAtFromSnapshot(snap, "b")).toEqual({ "%2": "2026-09-17T09:30:00Z" });
  expect(paneChangedAtFromSnapshot(null, "b")).toEqual({});
});

test("dense rows with onDismiss carry a × that calls back and does not navigate; default rows never do", () => {
  let dismissed: string | null = null;
  const el = render({ dense: true, panes: [PANES[0]!], onDismiss: (p) => { dismissed = p.paneId; } });
  const btn = el.querySelector<HTMLButtonElement>('[data-slot="pane-dismiss"]')!;
  expect(btn === null).toBe(false);
  expect(btn.getAttribute("aria-label")).toBe("Remove from Recent");
  expect(btn.className.split(/\s+/)).toContain("before:-inset-2");
  // React handles clicks at the root container, so a listener on the <a>
  // itself would run BEFORE preventDefault; listen above the root instead.
  let navigated = false;
  document.addEventListener("click", (e) => { if (!e.defaultPrevented) navigated = true; }, { once: true });
  act(() => { btn.click(); });
  expect<string | null>(dismissed).toBe("%28");
  expect(navigated).toBe(false);
  const plain = render({ panes: [PANES[0]!], onDismiss: () => {} });
  expect(plain.querySelector('[data-slot="pane-dismiss"]') === null).toBe(true);
});
