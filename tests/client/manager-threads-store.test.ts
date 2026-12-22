import { afterEach, expect, test } from "bun:test";
import { useManagerThreadsStore } from "../../src/client/store/manager-threads.js";
import type { ManagerThreadDto } from "../../src/shared/api/agents.js";
import { mockFetch } from "../helpers/fetch.js";
import { managerThreadDto } from "../helpers/client-builders.js";

const t = (id: string, patch: Partial<ManagerThreadDto> = {}) =>
  managerThreadDto(id, { title: id, createdAt: "2026-09-27T00:00:00Z", lastActivityAt: "2026-09-27T00:00:00Z", ...patch });
afterEach(() => {
  useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
});

test("a failed seen response does not undo what the server already confirmed", async () => {
  let release!: (r: Response) => void;
  mockFetch(() => new Promise<Response>((resolve) => { release = resolve; }));
  const s = useManagerThreadsStore.getState();
  s.replaceAll([t("a", { lastVisibleSeq: 7, seenSeq: 2 })]);
  s.markSeen("a", 7);
  // The server applied it and published it; only the response was lost.
  s.upsert(t("a", { lastVisibleSeq: 7, seenSeq: 7 }));
  release(new Response("gateway timeout", { status: 504 }));
  await new Promise((r) => setTimeout(r, 0));
  expect(useManagerThreadsStore.getState().threads.get("a")?.seenSeq).toBe(7);
});

test("rename and archive report a lost connection as an error, not a throw", async () => {
  mockFetch(() => { throw new TypeError("Failed to fetch"); });
  const s = useManagerThreadsStore.getState();
  s.replaceAll([t("a")]);
  expect(await s.rename("a", "New name")).toEqual({ error: "Failed to fetch" });
  expect(await s.archive("a")).toEqual({ error: "Failed to fetch" });
  expect(useManagerThreadsStore.getState().threads.get("a")?.title).toBe("a");
});

test("a rename answer takes the title and keeps what arrived while it was in flight", async () => {
  let respond!: (r: Response) => void;
  mockFetch(() => new Promise<Response>((resolve) => { respond = resolve; }));
  const s = useManagerThreadsStore.getState();
  s.replaceAll([t("a", { lastVisibleSeq: 5 })]);
  const renaming = s.rename("a", "New name");
  // The manager replied meanwhile.
  s.upsert(t("a", { lastVisibleSeq: 9, running: true, lastActivityAt: "2026-09-27T03:00:00Z" }));
  respond(Response.json({ thread: t("a", { title: "New name", lastVisibleSeq: 5 }) }));
  await renaming;
  expect(useManagerThreadsStore.getState().threads.get("a")).toMatchObject({
    title: "New name", lastVisibleSeq: 9, running: true, lastActivityAt: "2026-09-27T03:00:00Z"
  });
});

test("a rename answer does not overwrite a newer title another tab set while it was in flight", async () => {
  let respond!: (r: Response) => void;
  mockFetch(() => new Promise<Response>((resolve) => { respond = resolve; }));
  const s = useManagerThreadsStore.getState();
  s.replaceAll([t("a", { title: "Old" })]);
  const renaming = s.rename("a", "Mine");
  s.upsert(t("a", { title: "From the other tab" }));
  respond(Response.json({ thread: t("a", { title: "Mine" }) }));
  await renaming;
  expect(useManagerThreadsStore.getState().threads.get("a")?.title).toBe("From the other tab");
});


test("a new thread's first message carries its mentions; one with no words carries none", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  mockFetch(({ init }) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return Response.json({ thread: t(`n${bodies.length}`), message: null });
  });
  const s = useManagerThreadsStore.getState();
  s.replaceAll([]);
  const general = { kind: "thread", id: "thr_general", label: "General" };
  await s.create({ content: "Continue @General", mentions: [general] });
  expect(bodies[0]).toMatchObject({ content: "Continue @General", mentions: [general] });
  await s.create({ title: "Empty", mentions: [general] });
  expect("mentions" in bodies[1]!).toBe(false);
  await s.create({ content: "plain" });
  expect("mentions" in bodies[2]!).toBe(false);
});

test("setLongLived patches the thread and updates the store without clobbering concurrent updates", async () => {
  let respond!: (r: Response) => void;
  const bodies: Array<Record<string, unknown>> = [];
  mockFetch(({ init }) => {
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Promise<Response>((resolve) => { respond = resolve; });
  });
  const s = useManagerThreadsStore.getState();
  s.replaceAll([t("a", { lastVisibleSeq: 3, longLived: false })]);
  const toggling = s.setLongLived("a", true);
  // Concurrent message activity arrives while the PATCH is in flight.
  s.upsert(t("a", { lastVisibleSeq: 7, longLived: false, running: true }));
  respond(Response.json({ thread: t("a", { lastVisibleSeq: 3, longLived: true }) }));
  expect(await toggling).toEqual({ ok: true });
  expect(bodies).toEqual([{ longLived: true }]);
  expect(useManagerThreadsStore.getState().threads.get("a")).toMatchObject({
    longLived: true,
    lastVisibleSeq: 7,
    running: true
  });
});

test("setLongLived does not overwrite newer state after an ABA toggle sequence (false -> true -> false)", async () => {
  let respond!: (r: Response) => void;
  mockFetch(() => new Promise<Response>((resolve) => { respond = resolve; }));
  const s = useManagerThreadsStore.getState();
  s.replaceAll([t("a", { longLived: false })]);
  const marking = s.setLongLived("a", true);
  // SSE echo of our PATCH arrives, then another tab removes long-lived before our HTTP response returns.
  s.upsert(t("a", { longLived: true }));
  s.upsert(t("a", { longLived: false }));
  respond(Response.json({ thread: t("a", { longLived: true }) }));
  await marking;
  expect(useManagerThreadsStore.getState().threads.get("a")?.longLived).toBe(false);
});
