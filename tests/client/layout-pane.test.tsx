import { expect, test } from "bun:test";
import { MemoryRouter } from "react-router";
import { TmuxLayoutBoard } from "@/routes/window/TmuxLayoutBoard";
import type { SnapshotPane, SnapshotWindow } from "@/lib/snapshot-types";
import { mount } from "../helpers/mount.js";

// Two side-by-side panes. Leaf ids 1 and 2 map to %1 and %2.
const WINDOW: SnapshotWindow = {
  windowId: "@1",
  windowName: "w",
  windowLayout: "abcd,80x24,0,0{40x24,0,0,1,40x24,40,0,2}",
  panes: [
    {
      paneId: "%1",
      paneIndex: 1,
      currentCommand: "zsh",
      changedAt: new Date().toISOString(),
      preview: Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n"),
      metadata: { name: "Build cache notes", description: "", updatedAt: "" }
    },
    { paneId: "%2", paneIndex: 2, currentCommand: "codex", preview: "" }
  ]
};

function render(window: SnapshotWindow = WINDOW): HTMLElement {
  return mount(
    <MemoryRouter>
      <TmuxLayoutBoard window={window} paneHref={(p) => `/t/${p.paneId}`} />
    </MemoryRouter>
  ).host;
}

/** Same layout, each pane overridden field-by-field. */
function withPanes(first: Partial<SnapshotPane>, second: Partial<SnapshotPane>): SnapshotWindow {
  return { ...WINDOW, panes: [{ ...WINDOW.panes![0]!, ...first }, { ...WINDOW.panes![1]!, ...second }] };
}

test("the header line looks through a node/npm/env wrapper to the real foreground process", () => {
  // `currentCommand` is what tmux reports — the wrapper. The display command
  // (getPaneDisplayCommand) reads the foreground process behind it.
  const el = render(withPanes(
    // Named pane: the sub-label is the display command, not the raw wrapper.
    { currentCommand: "node", foregroundProcesses: [{ command: "node /opt/homebrew/bin/codex" }] },
    // Unnamed pane: the name IS the display command.
    { currentCommand: "node", foregroundProcesses: [{ command: "node /opt/homebrew/bin/codex" }] }
  ));
  const [named, unnamed] = Array.from(el.querySelectorAll('[data-slot="pane-panel"]'));
  expect(named!.querySelector('[data-slot="pane-name"]')!.textContent).toBe("Build cache notes");
  expect(named!.querySelector('[data-slot="pane-name"]')!.getAttribute("title")).toBe("Build cache notes");
  const cmd = named!.querySelector('[data-slot="pane-command"]')!;
  expect(cmd.textContent).toBe("codex");
  expect(cmd.getAttribute("title")).toBe("codex");
  expect(cmd.className).toContain("truncate");
  expect(cmd.className).toContain("max-w-[40%]");
  expect(unnamed!.querySelector('[data-slot="pane-name"]')!.textContent).toBe("codex");
  expect(unnamed!.querySelector('[data-slot="pane-command"]') === null).toBe(true);
});
