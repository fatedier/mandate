import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { PaneRowList, RECENT_OUTPUT_MS, paneChangedAtFromSnapshot, paneRowsFromWindow, shortenHome, type PaneRowData } from "@/routes/terminals/PaneRowList";
import { mount } from "../helpers/mount.js";

const PANES: PaneRowData[] = [
  { paneId: "%28", pid: 128, index: 1, name: "Build cache notes", command: "zsh", path: "/Users/user/code/all_projects/src/github.com/acmecorp/project-1", recentOutput: true },
  { paneId: "%29", pid: 129, index: 2, name: null, command: "codex", path: "/Users/user/x", recentOutput: false }
];

function render(props: Partial<React.ComponentProps<typeof PaneRowList>> = {}) {
  return mount(<MemoryRouter><PaneRowList panes={PANES} hrefFor={(p) => `/t/${encodeURIComponent(p.paneId)}`} {...props} /></MemoryRouter>).host;
}

test("shortenHome replaces the home prefix only", () => {
  expect(shortenHome("/Users/user/local/x")).toBe("~/local/x");
  expect(shortenHome("/home/user")).toBe("~");
  expect(shortenHome("/opt/app")).toBe("/opt/app");
});

test("each pane is a 56px row: index column, name or mono command, mono command · ~path, dot, link", () => {
  const el = render();
  const rows = Array.from(el.querySelectorAll('[data-slot="pane-row"]'));
  expect(rows.length).toBe(2);
  const first = rows[0]!;
  expect(first.querySelector("button[data-nav-to]")!.getAttribute("data-nav-to")).toBe("/t/%2528");
  expect(first.querySelector("button[data-nav-to]")!.className.split(/\s+/)).toContain("min-h-14");
  expect(first.querySelector('[data-slot="pane-index"]')!.textContent).toBe("[1]");
  const name = first.querySelector('[data-slot="pane-name"]')!;
  expect(name.textContent).toBe("Build cache notes");
  expect(name.className.split(/\s+/)).not.toContain("font-mono");
  const meta = first.querySelector('[data-slot="pane-meta"]')!;
  expect(meta.textContent).toBe("zsh · ~/code/all_projects/src/github.com/acmecorp/project-1");
  expect(meta.className.split(/\s+/)).toContain("font-mono");
  expect(first.querySelector('[data-slot="pane-dot"]')!.className.split(/\s+/)).toContain("bg-live");
  // aria-label is inert on a bare span; role="img" is what makes the dot speak.
  expect(first.querySelector('[data-slot="pane-dot"]')!.getAttribute("role")).toBe("img");
  const second = rows[1]!;
  const secondName = second.querySelector('[data-slot="pane-name"]')!;
  expect(secondName.textContent).toBe("codex");
  expect(secondName.className.split(/\s+/)).toContain("font-mono");
  expect(second.querySelector('[data-slot="pane-dot"]')!.className.split(/\s+/)).toContain("bg-faint");
});

test("the current pane is highlighted with --sel and aria-current", () => {
  const el = render({ currentPaneId: "%29" });
  const rows = Array.from(el.querySelectorAll('[data-slot="pane-row"]'));
  expect(rows[0]!.getAttribute("data-current")).toBe("false");
  expect(rows[1]!.getAttribute("data-current")).toBe("true");
  expect(rows[1]!.querySelector("button[data-nav-to]")!.getAttribute("aria-current")).toBe("true");
  expect(rows[1]!.className.split(/\s+/)).toContain("bg-sel");
});

test("dense rows print the prefix before the name and a relative time when `at` is set", () => {
  const el = render({ dense: true, panes: [{ ...PANES[1]!, prefix: "project1_issue_39", at: "2026-09-17T09:58:00Z" }] });
  const row = el.querySelector('[data-slot="pane-row"]')!;
  expect(row.querySelector('[data-slot="pane-prefix"]')!.textContent).toContain("project1_issue_39");
  expect(row.querySelector('[data-slot="pane-meta"]') === null).toBe(true);
  expect(row.querySelector("button[data-nav-to]")!.className.split(/\s+/)).toContain("min-h-11");
  // RelativeTime renders bare text, so the contract is the wrapper slot with non-empty text.
  const at = row.querySelector('[data-slot="pane-at"]');
  expect(at === null).toBe(false);
  expect((at!.textContent ?? "").trim().length > 0).toBe(true);
});

test("paneChangedAtFromSnapshot reads one session's panes and ignores the others", () => {
  const snap = { sessions: [
    { sessionName: "a", windows: [{ panes: [{ paneId: "%1", changedAt: "2026-09-17T09:00:00Z" }] }] },
    { sessionName: "b", windows: [{ panes: [{ paneId: "%2", changedAt: "2026-09-17T09:30:00Z" }] }] }
  ] } as unknown as import("@/lib/snapshot-types").TypedSnapshot;
  expect(paneChangedAtFromSnapshot(snap, "b")).toEqual({ "%2": "2026-09-17T09:30:00Z" });
  expect(paneChangedAtFromSnapshot(null, "b")).toEqual({});
});

test("paneRowsFromWindow maps a WindowDetailDto and marks recent output from changedAt within 5 minutes", () => {
  const now = Date.parse("2026-09-17T10:00:00Z");
  const rows = paneRowsFromWindow({
    sessionName: "s", name: "main", windowId: "@9", index: 2, active: true, windowLayout: "",
    panes: [
      { paneId: "%1", index: 1, active: true, currentCommand: "zsh", currentPath: "/home/user/a", title: null, pid: 101, preview: "", metadata: { name: "N", description: "", updatedAt: "" } },
      { paneId: "%2", index: 2, active: false, currentCommand: "codex", currentPath: "/home/user/b", title: null, pid: 102, preview: "" }
    ]
  }, { "%1": "2026-09-17T09:58:00Z", "%2": "2026-09-17T09:40:00Z" }, now);
  expect(rows.map((r) => [r.paneId, r.name, r.command, r.recentOutput])).toEqual([["%1", "N", "zsh", true], ["%2", null, "codex", false]]);
});

test("recent output is inclusive at exactly RECENT_OUTPUT_MS and false one millisecond older", () => {
  const now = Date.parse("2026-09-17T10:00:00Z");
  const detail = {
    sessionName: "s", name: "main", windowId: "@9", index: 2, active: true, windowLayout: "",
    panes: [
      { paneId: "%1", index: 1, active: true, currentCommand: "zsh", currentPath: "/a", title: null, pid: 101, preview: "" },
      { paneId: "%2", index: 2, active: false, currentCommand: "zsh", currentPath: "/b", title: null, pid: 102, preview: "" }
    ]
  };
  const rows = paneRowsFromWindow(detail, {
    "%1": new Date(now - RECENT_OUTPUT_MS).toISOString(),
    "%2": new Date(now - RECENT_OUTPUT_MS - 1).toISOString()
  }, now);
  expect(rows.map((r) => [r.paneId, r.recentOutput])).toEqual([["%1", true], ["%2", false]]);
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
