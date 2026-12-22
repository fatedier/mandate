import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { SSE_EVENTS } from "@shared/api-contracts";
import { attachSnapshotSseListeners } from "@/lib/snapshot-sse-listeners";
import { useStickyNotesStore } from "@/store/sticky-notes";
import { resetStickyNotesStore } from "../helpers/sticky-notes.js";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { stickyNoteDto } from "../helpers/client-builders.js";

// The client's copy of the agent's sticky notes: filled and kept by the
// stream, finished and restored through the user's routes.

afterEach(() => {
  runCleanups();
  resetStickyNotesStore();
});

function stream(): EventSource {
  const source = new EventTarget() as EventSource;
  attachSnapshotSseListeners(source, { cancelled: () => false, setConnection() {}, onReconnect() {} });
  return source;
}
const send = (source: EventSource, type: string, data: unknown) => source.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
const openIds = () => useStickyNotesStore.getState().openList().map((n) => n.id);
const doneIds = () => useStickyNotesStore.getState().doneList().map((n) => n.id);

test("the Done list keeps the newest 50", () => {
  const source = stream();
  const done = Array.from({ length: 50 }, (_, n) => stickyNoteDto(`note_${n}`, { version: n + 1, doneAt: "2026-11-01T10:00:00.000Z", doneBy: "user" }));
  send(source, SSE_EVENTS.stickyNotes, { open: [stickyNoteDto("note_x", { version: 100 })], done });
  send(source, SSE_EVENTS.stickyNoteUpdated, { note: stickyNoteDto("note_x", { version: 101, doneAt: "2026-11-01T12:00:00.000Z", doneBy: "user" }) });
  expect([doneIds().length, doneIds()[0], doneIds().includes("note_0")]).toEqual([50, "note_x", false]);
});

test("a note restored out of a full Done list has the list filled again from the server", async () => {
  const source = stream();
  const done = Array.from({ length: 51 }, (_, n) => stickyNoteDto(`note_${n}`, { version: n + 1, doneAt: "2026-11-01T10:00:00.000Z", doneBy: "user" }));
  send(source, SSE_EVENTS.stickyNotes, { open: [], done: done.slice(1).reverse() });
  const calls = mockFetch(() => jsonResponse({ open: [stickyNoteDto("note_50", { version: 60, seen: true })], done: done.slice(0, 50).reverse() }));
  await act(async () => {
    send(source, SSE_EVENTS.stickyNoteUpdated, { note: stickyNoteDto("note_50", { version: 60, seen: true }) });
    await new Promise((r) => setTimeout(r, 10));
  });
  expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(["GET /api/sticky-notes"]);
  expect([doneIds().length, doneIds().includes("note_0"), openIds()]).toEqual([50, true, ["note_50"]]);
});
