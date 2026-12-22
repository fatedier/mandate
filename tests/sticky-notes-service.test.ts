import { afterEach, expect, test } from "bun:test";
import { freshStoresEnv, type StoresEnv } from "./helpers/fixtures.js";
import { StickyNoteRefusal, StickyNotesService } from "../src/server/modules/sticky-notes/sticky-notes-service.js";
let env: StoresEnv | null = null;
afterEach(() => { env?.cleanup(); env = null; });

function service(opts: { titles?: Record<string, string> } = {}) {
  env = freshStoresEnv("md-sticky-");
  let clock = Date.parse("2026-03-04T05:06:00Z");
  const emitted: Array<{ event: string; id: string; doneAt: string | null }> = [];
  const notes = new StickyNotesService({
    db: env.store.db,
    sse: { emit: (event: string, data: { note: { id: string; doneAt: string | null } }) => { emitted.push({ event, id: data.note.id, doneAt: data.note.doneAt }); } } as never,
    about: (ref) => opts.titles?.[ref.id] ?? null,
    now: () => clock
  });
  return { notes, emitted, tick: (ms = 60_000) => { clock += ms; } };
}

const sample = { title: "The spike rule fired", body: "40 failed orders in an hour.", kind: "alert" as const };

function refusal(run: () => unknown): { message: string; status: number } | null {
  try {
    run();
    return null;
  } catch (err) {
    return err instanceof StickyNoteRefusal ? { message: err.message, status: err.status } : null;
  }
}

test("the agent removes a note with a reason, and the user finishes and restores one", () => {
  const { notes } = service();
  const a = notes.add(sample);
  const b = notes.add({ ...sample, title: "Check the release notes", kind: "check" });
  const removed = notes.remove(a.id, "  They answered it in chat. ");
  expect([removed.doneBy, removed.reason, removed.doneAt !== null]).toEqual(["agent", "They answered it in chat.", true]);
  const done = notes.done(b.id);
  expect([done.doneBy, done.reason]).toEqual(["user", null]);
  expect(notes.open().length).toBe(0);
  expect(notes.list().done.map((n) => n.id).sort()).toEqual([a.id, b.id].sort());
  const back = notes.restore(a.id);
  expect([back.doneAt, back.doneBy, back.reason, back.seen]).toEqual([null, null, null, true]);
  expect(notes.open().map((n) => n.id)).toEqual([a.id]);
});

test("a note needs a title, a body and a kind, and long words are cut to the limits", () => {
  const { notes } = service();
  expect(refusal(() => notes.add({ ...sample, title: "  " }))).toEqual({ message: "A note needs a title, a body and a kind.", status: 400 });
  expect(refusal(() => notes.add({ ...sample, body: "" }))?.message).toBe("A note needs a title, a body and a kind.");
  expect(refusal(() => notes.add({ ...sample, kind: "urgent" as never }))?.message).toBe("A note needs a title, a body and a kind.");
  const long = notes.add({ title: "题".repeat(300), body: "文".repeat(2000), kind: "later" });
  expect([long.title.length, long.body.length]).toEqual([120, 800]);
  const removed = notes.remove(long.id, "因".repeat(500));
  expect(removed.reason!.length).toBe(200);
});

test("naming a thread that is gone again keeps the name it had; naming only no thread keeps the task", () => {
  const titles: Record<string, string> = { thr_gone: "Oven temperature watch", tsk_kept: "Rotate staging keys" };
  env = freshStoresEnv("md-sticky-about2-");
  const notes = new StickyNotesService({ db: env.store.db, sse: { emit: () => {} } as never, about: (ref) => titles[ref.id] ?? null });
  const a = notes.add({ ...sample, threadId: "thr_gone" });
  delete titles.thr_gone;
  expect(notes.update(a.id, { threadId: "thr_gone", body: "Again." }).about).toEqual({ kind: "thread", id: "thr_gone", title: "Oven temperature watch" });
  const b = notes.add({ ...sample, taskId: "tsk_kept" });
  expect(notes.update(b.id, { threadId: null, body: "Changed." }).about).toEqual({ kind: "task", id: "tsk_kept", title: "Rotate staging keys" });
});

test("versions rise with every change but a look, and the wall is ordered by them", () => {
  const { notes } = service();
  const a = notes.add(sample);
  const b = notes.add(sample);
  expect(b.version > a.version).toBe(true);
  notes.markSeen([b]);
  expect(notes.get(b.id)!.version).toBe(b.version);
  expect(notes.update(a.id, { body: "x" }).version > b.version).toBe(true);
});
