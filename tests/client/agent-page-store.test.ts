import { afterEach, expect, jest, test } from "bun:test";
import { resetAgentPageStore, useAgentPageStore, PAGE_DATA_DEBOUNCE_MS } from "@/store/agent-page";
import type { AgentPageSourceDto, AgentPageStateDto } from "@shared/api/agent-page";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { runCleanups } from "../helpers/cleanup.js";
import { fakeClock } from "../helpers/fake-clock.js";

afterEach(() => { runCleanups(); resetAgentPageStore(); });

const STATE = (revision: number | null): AgentPageStateDto => ({
  latest: revision === null ? null : { revision, writer: "agent", createdAt: "2026-10-20T10:06:00.000Z" },
  write: null
});
const SOURCE: AgentPageSourceDto = { name: "prom", run: "echo 1", everyMs: 300_000, cwd: null, paused: false, lastRunAt: null, lastError: null };

/** The server's page: its state, versions and sources; every URL asked for. */
function serve(over: { state?: AgentPageStateDto } = {}) {
  const urls: string[] = [];
  let state = over.state ?? STATE(2);
  mockFetch((call) => {
    const path = new URL(call.url, "http://x").pathname;
    urls.push(path);
    if (path === "/api/agent-page") return jsonResponse(state);
    const version = path.match(/^\/api\/agent-page\/versions\/(\d+)$/);
    if (version) return jsonResponse({ revision: Number(version[1]), html: `<p>v${version[1]}</p>`, writer: "agent", createdAt: "2026-10-20T10:06:00.000Z" });
    if (path === "/api/agent-page/sources") return jsonResponse({ sources: [SOURCE] });
    const data = path.match(/^\/api\/agent-page\/data\/(.+)$/);
    if (data) return jsonResponse({ name: decodeURIComponent(data[1]!), value: urls.length, at: null, error: null });
    return jsonResponse({}, 404);
  });
  return { urls, setState: (next: AgentPageStateDto) => { state = next; } };
}

const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

test("refresh reads state, version and sources; events replace them; a refresh refetches what is followed", async () => {
  const s = serve();
  await useAgentPageStore.getState().refresh();
  await settle();
  const store = useAgentPageStore.getState;
  expect(store().state).toEqual(STATE(2));
  expect(store().version).toMatchObject({ revision: 2, html: "<p>v2</p>" });
  expect(store().sources).toEqual([SOURCE]);
  // A new version published: read by its revision.
  store().applyState(STATE(3));
  await settle();
  expect(store().version).toMatchObject({ revision: 3, html: "<p>v3</p>" });
  // An older state arriving late never brings an older page back.
  store().applyState(STATE(2));
  await settle();
  expect(store().version?.revision).toBe(3);
  // A source ran; then it was removed.
  store().applySource({ name: "prom", source: { ...SOURCE, lastRunAt: "2026-10-20T10:05:00.000Z" }, data: { name: "prom", value: 7, at: "2026-10-20T10:05:00.000Z", error: null } });
  expect([store().sources[0]?.lastRunAt, store().data.get("prom")?.value]).toEqual(["2026-10-20T10:05:00.000Z", 7]);
  store().applySource({ name: "prom", source: null, data: null });
  expect([store().sources, store().data.has("prom")]).toEqual([[], false]);
  // A refresh (the stream came back) reads the followed data again.
  store().follow("threads");
  await settle();
  const before = s.urls.filter((u) => u === "/api/agent-page/data/threads").length;
  await store().refresh();
  expect(s.urls.filter((u) => u === "/api/agent-page/data/threads").length).toBe(before + 1);
});

test("the on_duty built-in is read again when work changes (a schedule's run publishes its thread)", async () => {
  fakeClock();
  const s = serve();
  const store = useAgentPageStore.getState;
  store().follow("on_duty");
  await Promise.resolve();
  const reads = () => s.urls.filter((u) => u === "/api/agent-page/data/on_duty").length;
  expect(reads()).toBe(1);
  store().onEvent("work");
  jest.advanceTimersByTime(PAGE_DATA_DEBOUNCE_MS.work);
  await Promise.resolve();
  expect(reads()).toBe(2);
});

/** A promise and its release. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

test("a sources read that a source's event overtakes keeps every other source it read", async () => {
  const listGate = gate();
  const paused = { ...SOURCE, name: "quiet", paused: true };
  mockFetch(async (call) => {
    const path = new URL(call.url, "http://x").pathname;
    if (path === "/api/agent-page") return jsonResponse(STATE(null));
    if (path === "/api/agent-page/sources") { await listGate.promise; return jsonResponse({ sources: [SOURCE, paused] }); }
    return jsonResponse({}, 404);
  });
  const store = useAgentPageStore.getState;
  const refresh = store().refresh();
  await settle();
  // prom ran while the list was read; a new one, ci, was listed.
  store().applySource({ name: "prom", source: { ...SOURCE, lastRunAt: "2026-10-20T10:10:00.000Z" }, data: null });
  store().applySource({ name: "ci", source: { ...SOURCE, name: "ci" }, data: null });
  listGate.open();
  await refresh;
  expect(store().sources.map((s) => [s.name, s.lastRunAt])).toEqual([["prom", "2026-10-20T10:10:00.000Z"], ["quiet", null], ["ci", null]]);
});
