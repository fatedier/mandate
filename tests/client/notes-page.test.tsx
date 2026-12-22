import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { NotesPage } from "@/routes/sticky-notes/NotesPage";
import { useStickyNotesStore } from "@/store/sticky-notes";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useUIStore } from "@/store/ui";
import { DEFAULT_DESK_TAB } from "@/shell/sidebar-nav-config";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider, PaneHeaderTitleSlot } from "@/shell/pane-header-slots";
import type { StickyNoteDto } from "@shared/api/sticky-notes";
import { resetStickyNotesStore } from "../helpers/sticky-notes.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mount, settleUntil } from "../helpers/mount.js";
import { stickyNoteDto } from "../helpers/client-builders.js";
// The Notes page: the agent's sticky notes as a wall of paper, finished and
// restored there, counted on the sidebar.

afterEach(() => {
  runCleanups();
  resetStickyNotesStore();
  act(() => {
    usePersonalAgentStore.setState({ agent: null });
    useUIStore.setState({ lastDeskTab: DEFAULT_DESK_TAB });
  });
});

/** Today (or `daysAgo` days back) at this local time, as the server writes it. */
function at(hour: number, minute: number, daysAgo = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

function render(open: StickyNoteDto[], done: StickyNoteDto[] = [], answer: (call: FetchCall) => Response = () => jsonResponse({ ok: true })) {
  const calls = mockFetch((call) => answer(call));
  act(() => {
    useStickyNotesStore.getState().replaceAll({ open, done });
    usePersonalAgentStore.setState({ agent: { threadId: "thr_g", name: "Juno", named: true } as never });
  });
  const host = mount(
    <MemoryRouter initialEntries={["/notes"]}>
      <Routes>
        <Route path="/notes" element={<NotesPage />} />
              </Routes>
    </MemoryRouter>
  ).host;
  return { host, calls };
}

const cards = (host: ParentNode) => [...host.querySelectorAll<HTMLElement>('[data-slot="sticky-note"]')];
const text = (el: ParentNode | null, slot: string) => el?.querySelector(`[data-slot="${slot}"]`)?.textContent?.trim() ?? null;
const named = (el: ParentNode, name: string) => [...el.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
/** The user's Done and Restore, not the looks the page tells of. */
const posts = (calls: FetchCall[]) => calls.filter((c) => c.method === "POST" && !c.url.endsWith("/seen")).map((c) => c.url);

const three = () => [
  stickyNoteDto("note_alert", { kind: "alert", title: "The frost alert fired", body: "Twelve readings below zero, **one** bed.", version: 3, createdAt: at(15, 6), updatedAt: at(15, 6), about: { kind: "thread", id: "thr_p", title: "Greenhouse frost watch" } }),
  stickyNoteDto("note_check", { kind: "check", title: "Keys rotated", version: 2, createdAt: at(9, 0), updatedAt: at(15, 40), about: { kind: "task", id: "tsk_k", title: "Rotate staging keys" } }),
  stickyNoteDto("note_fyi", { kind: "fyi", title: "Docs merged", version: 1, createdAt: at(4, 27, 1), updatedAt: at(4, 27, 1), seen: true })
];

test("Done takes a note off the wall; Show done lists it and the agent's removals, and Restore brings one back", async () => {
  const removed = stickyNoteDto("note_gone", { title: "Old alarm", version: 9, doneAt: at(15, 22), doneBy: "agent", reason: "you answered it in chat." });
  const { host, calls } = render(three(), [removed], (call) => {
    const id = call.url.split("/")[3]!;
    const note = three().find((n) => n.id === id) ?? removed;
    return call.url.endsWith("/done")
      ? jsonResponse({ note: { ...note, version: 10, doneAt: at(15, 20), doneBy: "user" } })
      : jsonResponse({ note: { ...note, version: 11, doneAt: null, doneBy: null, reason: null, seen: true } });
  });
  await act(async () => { named(cards(host)[0]!, "Done")!.click(); });
  await settleUntil(() => cards(host).length === 2, "the note taken off the wall");
  expect(posts(calls)).toEqual(["/api/sticky-notes/note_alert/done"]);
  act(() => { named(host, "Show done (2)")!.click(); });
  const clock = (iso: string) => new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(iso));
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-slot="sticky-note-done-row"]')];
  expect(rows().map((r) => [text(r, "sticky-note-done-title"), text(r, "sticky-note-done-when")])).toEqual([
    ["The frost alert fired", `Done ${clock(at(15, 20))}`],
    ["Old alarm", `Removed by Juno ${clock(at(15, 22))}: you answered it in chat.`]
  ]);
  expect(rows()[0]!.className.split(/\s+/)).toEqual(expect.arrayContaining(["pointer-coarse:min-h-11", "pointer-coarse:py-2.5"]));
  await act(async () => { named(rows()[1]!, "Restore")!.click(); });
  await settleUntil(() => cards(host).length === 3, "the note back on the wall");
  expect(posts(calls)[1]).toBe("/api/sticky-notes/note_gone/restore");
  expect(named(host, "Hide done") !== undefined).toBe(true);
  act(() => { named(host, "Hide done")!.click(); });
  expect([rows().length, named(host, "Show done (1)") !== undefined]).toEqual([0, true]);
});

test("desktop standalone NotesPage lifts count and Show done into PaneHeaderActions while phone keeps the sub-toolbar", () => {
  const removed = stickyNoteDto("note_gone", { title: "Old alarm", version: 9, doneAt: at(15, 22), doneBy: "user" });
  mockFetch(() => jsonResponse({ ok: true }));
  act(() => {
    useStickyNotesStore.getState().replaceAll({ open: three(), done: [removed] });
    usePersonalAgentStore.setState({ agent: { threadId: "thr_g", name: "Juno", named: true } as never });
  });

  const desktop = mount(
    <MemoryRouter initialEntries={["/notes"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderTitleSlot />
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/notes" element={<NotesPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  expect(desktop.host.querySelector('[data-slot="notes-toolbar"]') === null).toBe(true);
  expect(desktop.host.querySelector('[data-slot="pane-actions"] [data-slot="notes-count"]')?.textContent).toBe("3 notes");
  expect(desktop.host.querySelector('[data-slot="pane-actions"] [data-slot="notes-new"]')?.textContent).toBe("· 2 new");
  expect(named(desktop.host.querySelector('[data-slot="pane-actions"]')!, "Show done (1)") !== undefined).toBe(true);
  desktop.unmount();

  onCleanup(fakePhoneWidth());
  const mobile = mount(
    <MemoryRouter initialEntries={["/notes"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderTitleSlot />
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/notes" element={<NotesPage />} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  expect(mobile.host.querySelector('[data-slot="notes-toolbar"]') !== null).toBe(true);
  expect(mobile.host.querySelector('[data-slot="pane-actions"] [data-slot="notes-count"]') === null).toBe(true);
});
