import { afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import type { ReactNode } from "react";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderActions, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { useSnapshotStore } from "@/store/snapshot";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;

afterEach(() => {
  // Unmount before the connection the header reads is reset under it.
  runCleanups();
  useSnapshotStore.getState().setConnection("idle");
});

function render(pathname: string, page: ReactNode = null) {
  view = mount(
    <MemoryRouter initialEntries={[pathname]}>
      <PaneHeaderSlotsProvider>
        <PaneHeader />
        <Routes>
          <Route path="*" element={page} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  return view.host;
}

// The live stream's state is said in the header, after the page's title — as
// a document's title carries "Trying to connect" — covering nothing.

const note = (el: HTMLElement) => el.querySelector('[data-slot="connection-indicator"]');
// A header's children as drawn: its slots hide themselves while empty.
const drawn = (header: Element) => [...header.children]
  .filter((c) => !(c.matches('[data-slot="pane-title"], [data-slot="pane-actions"]') && c.childElementCount === 0))
  .map((c) => c.getAttribute("data-slot") ?? c.getAttribute("aria-label"));
const setConnection = (connection: "open" | "error") => act(() => { useSnapshotStore.getState().setConnection(connection); });
function dropStream(ms: number) {
  setConnection("error");
  act(() => { jest.advanceTimersByTime(ms); });
}

test("the header says Reconnecting… after its title once the stream has been down 2s, and stops when it is back", () => {
  jest.useFakeTimers();
  const el = render("/activity", <PaneHeaderActions><button type="button" aria-label="Do thing" /></PaneHeaderActions>);
  dropStream(1999);
  expect(note(el) === null).toBe(true);
  act(() => { jest.advanceTimersByTime(1); });
  const said = note(el)!;
  // Read out once (the screen reader's copy); the word on screen is hidden from it.
  expect(said.querySelector(".sr-only")?.textContent).toBe("Reconnecting…");
  expect(said.querySelector('[data-slot="connection-word"]')?.closest('[aria-hidden="true"]') === null).toBe(false);
  expect(said.querySelector('[data-slot="connection-word"]')?.textContent?.trim()).toBe("Reconnecting…");
  expect(said.getAttribute("role")).toBe("status");
  // In the header, straight after the title, which is all still there.
  const title = el.querySelector('[data-slot="pane-default-title"]')!;
  expect(title.textContent).toBe("Activity");
  expect(said.closest('[data-slot="pane-header"]') === null).toBe(false);
  const order = drawn(el.querySelector('[data-slot="pane-header"]')!);
  expect(order.indexOf("connection-indicator")).toBe(order.indexOf("pane-default-title") + 1);
  expect(el.querySelector('[data-slot="pane-actions"] [aria-label="Do thing"]') === null).toBe(false);
  setConnection("open");
  expect(note(el) === null).toBe(true);
  // Down again: it waits its 2s again, whatever it said last time.
  dropStream(1999);
  expect(note(el) === null).toBe(true);
  act(() => { jest.advanceTimersByTime(1); });
  expect(note(el) === null).toBe(false);
});

test("a retry that fails again during the outage does not restart its 2s", () => {
  jest.useFakeTimers();
  const el = render("/activity");
  dropStream(1500);
  setConnection("error");
  act(() => { jest.advanceTimersByTime(500); });
  expect(note(el) === null).toBe(false);
});
