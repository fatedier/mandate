import { expect, test } from "bun:test";
import { act } from "react";
import { TerminalControls, TerminalHeader, type TerminalControlProps } from "@/routes/terminal/TerminalHeader";
import { mount } from "../helpers/mount.js";

function render(
  switcher?: { windowName: string; paneIndex: number | null; open: boolean; onToggle: () => void },
  isMobile = true,
  status: TerminalControlProps["status"] = "connected"
) {
  return mount(<TerminalHeader isMobile={isMobile} titleText="Build cache notes" path="~/works/project-1" status={status}
    windowZoomed={false} display="auto" keysVisible={false}
    onDisplay={() => {}} onToggleKeysVisible={() => {}} onRefresh={() => {}} switcher={switcher} />).host;
}

test("mobile with a switcher: the title is a button naming window / [n] pane, expanded state mirrors the sheet", () => {
  let toggled = 0;
  const el = render({ windowName: "main", paneIndex: 1, open: false, onToggle: () => { toggled += 1; } });
  const btn = el.querySelector<HTMLButtonElement>('[aria-label="Switch window or pane"]')!;
  expect(btn === null).toBe(false);
  expect(btn.getAttribute("aria-expanded")).toBe("false");
  expect(btn.textContent).toContain("main");
  expect(btn.textContent).toContain("[1]");
  expect(btn.textContent).toContain("Build cache notes");
  expect(btn.className.split(/\s+/)).toContain("h-9");
  act(() => { btn.click(); });
  expect(toggled).toBe(1);
  expect(el.textContent).not.toContain("~/works/project-1");
  expect(el.querySelector('[aria-label="Terminal actions"]') === null).toBe(false);
  // Connected state is silent visually but exposed on the header for probes.
  expect(el.querySelector("header")?.getAttribute("data-terminal-status")).toBe("connected");
  expect(el.querySelector('[aria-label="connected"]') === null).toBe(true);
});

test("connection status pill shows only for connecting, reconnecting, and error states", () => {
  const switcher = { windowName: "main", paneIndex: 1, open: false, onToggle: () => {} };
  for (const visible of ["connecting", "reconnecting", "error"] as const) {
    const el = render(switcher, true, visible);
    expect(el.querySelector("header")?.getAttribute("data-terminal-status")).toBe(visible);
    expect(el.textContent).toContain(visible);
  }
  for (const silent of ["idle", "connected", "closed"] as const) {
    const el = mount(
      <TerminalControls
        isMobile={false}
        status={silent}
        windowZoomed={false}
        display="auto"
        keysVisible={false}
        onDisplay={() => {}}
        onToggleKeysVisible={() => {}}
        onRefresh={() => {}}
      />
    ).host;
    expect(el.querySelector(`[data-terminal-status="${silent}"]`) === null).toBe(false);
    expect(el.textContent).not.toContain(silent);
    expect(el.querySelector('[aria-label="connected"]') === null).toBe(true);
  }
});
