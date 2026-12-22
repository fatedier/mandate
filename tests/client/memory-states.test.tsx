import { expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { MemoryEntryDto, MemoryStatsResponse } from "@shared/api-contracts";
import { BrowseView } from "@/routes/memory/BrowseView";
import { ActivityView } from "@/routes/memory/dream/ActivityView";
import { DEFAULT_FILTERS } from "@/routes/memory/memory-filters";
import { MemoryPage } from "@/routes/memory/MemoryPage";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { jsonResponse, mockFetch, type FetchHandler } from "../helpers/fetch.js";
import { mountAsync, settleRounds } from "../helpers/mount.js";

const STATS: MemoryStatsResponse = {
  totals: { available: 10, archived: 2, total: 12 },
  byScope: { user: 2, project: 8 },
  byType: { preference: 4, knowledge: 3 },
  byProject: [{ projectId: "p1", name: "project-3", count: 7 }],
  projectNames: {}
};

const entry = (id: string): MemoryEntryDto => ({
  id, scope: "user", projectId: null, workerId: null, type: "knowledge", status: "available",
  content: `memory ${id}`, source: "agent", userQuote: null,
  createdAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z", metadata: null
});

async function mountWith(handler: FetchHandler, node: React.ReactNode) {
  mockFetch(handler);
  const { host } = await mountAsync(<MemoryRouter>{node}</MemoryRouter>);
  // The views load on a zero timer; let it fire and the responses land.
  await settleRounds();
  return host;
}
const has = (host: ParentNode, selector: string) => host.querySelector(selector) !== null;
const retryIn = (el: Element) => [...el.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
const failure = (host: ParentNode) => host.querySelector('[data-slot="inline-error"]')!;

test("an Overview whose first read fails is the inline error, not a blank page; Retry reads again", async () => {
  let statsReads = 0;
  const host = await mountWith(({ url }) => {
    if (url.includes("/stats")) {
      statsReads += 1;
      return statsReads === 1 ? jsonResponse({ error: "database is locked" }, 500) : jsonResponse(STATS);
    }
    if (url.includes("/dream/runs")) return jsonResponse({ runs: [] });
    return jsonResponse({ entries: [], total: 0 });
  }, <PaneHeaderSlotsProvider><PaneHeaderActionsSlot /><MemoryPage /></PaneHeaderSlotsProvider>);
  expect(failure(host).textContent).toContain("Couldn't load memory.");
  expect(failure(host).querySelector("p")!.textContent).toBe("database is locked");
  await act(async () => { retryIn(failure(host)).click(); });
  await settleRounds();
  expect(statsReads).toBe(2);
  expect(has(host, '[data-slot="inline-error"]')).toBe(false);
  expect(host.textContent).toContain("10 live");
});

test("Browse whose next page fails keeps the rows and says so where Load more was; Retry asks for that page", async () => {
  const offsets: string[] = [];
  const first = Array.from({ length: 50 }, (_, i) => entry(`e${i}`));
  const host = await mountWith(({ url }) => {
    if (url.includes("/history")) return jsonResponse({ events: [], sourceThread: null });
    const offset = new URL(url, "http://x").searchParams.get("offset") ?? "0";
    offsets.push(offset);
    return offset === "0" ? jsonResponse({ entries: first, total: 80 }) : jsonResponse({ error: "database is locked" }, 500);
  }, <BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={STATS} />);
  const more = [...host.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Load ") && b.textContent.endsWith(" more"))!;
  expect(more === undefined).toBe(false);
  await act(async () => { more.click(); });
  await settleRounds();
  expect(failure(host).textContent).toContain("Couldn't load more memories.");
  expect(host.textContent).toContain("memory e0");
  await act(async () => { retryIn(failure(host)).click(); });
  await settleRounds();
  expect(offsets).toStrictEqual(["0", "50", "50"]);
});

test("Memory activity that fails to load says so alone, never \"Nothing has happened yet\"; Retry reads again", async () => {
  let fail = true;
  const host = await mountWith(({ url }) => {
    if (fail) return jsonResponse({ error: "database is locked" }, 500);
    return url.includes("/dream/runs") ? jsonResponse({ runs: [] }) : jsonResponse({ entries: [entry("a")] });
  }, <ActivityView stats={STATS} />);
  expect(failure(host).textContent).toContain("Couldn't load activity.");
  expect(failure(host).querySelector("p")!.textContent).toBe("database is locked");
  expect(host.textContent).not.toContain("Nothing has happened yet");
  fail = false;
  await act(async () => { retryIn(failure(host)).click(); });
  await settleRounds();
  expect(has(host, '[data-slot="inline-error"]')).toBe(false);
});

/** Answers held until the test releases them, in the order asked. */
function heldFetch() {
  const held: Array<{ url: string; answer: (response: Response) => void }> = [];
  mockFetch(({ url }) => new Promise<Response>((resolve) => { held.push({ url, answer: resolve }); }));
  return held;
}

test("Browse: a Retry still on its way when the filters change cannot undo the new list", async () => {
  const held = heldFetch();
  const view = await mountAsync(<MemoryRouter><BrowseView filters={DEFAULT_FILTERS} setFilters={() => {}} stats={STATS} /></MemoryRouter>);
  await settleRounds();
  await act(async () => { held[0]!.answer(jsonResponse({ error: "database is locked" }, 500)); });
  await settleRounds();
  await act(async () => { retryIn(failure(view.host)).click(); });
  view.rerender(<MemoryRouter><BrowseView filters={{ ...DEFAULT_FILTERS, q: "project-1" }} setFilters={() => {}} stats={STATS} /></MemoryRouter>);
  await settleRounds();
  expect(held.length).toBe(3);
  await act(async () => { held[2]!.answer(jsonResponse({ entries: [entry("f0")], total: 1 })); });
  await settleRounds();
  await act(async () => { held[1]!.answer(jsonResponse({ error: "database is locked" }, 500)); });
  await settleRounds();
  expect(has(view.host, '[data-slot="inline-error"]')).toBe(false);
  expect(view.host.textContent).toContain("memory f0");
});

// Both Run now buttons go through one handler: a dream the server refuses (it
// is off, or has no model) says so where the button is, and never that it
// finished.
test("Run now, refused by the server, says the dream is off or not set up, on Overview and on Activity", async () => {
  const handler: FetchHandler = ({ url, init }) => {
    if (url.includes("/stats")) return jsonResponse(STATS);
    if (url.includes("/dream/runs")) return init?.method === "POST"
      ? jsonResponse({ ok: false, error: "memory dream is disabled or not configured" }, 400)
      : jsonResponse({ runs: [] });
    if (url.includes("/briefs")) return jsonResponse({ briefs: [] });
    return jsonResponse({ entries: [], total: 0 });
  };
  const press = async (host: ParentNode) => {
    const run = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Run now"))!;
    await act(async () => { run.click(); });
    await settleRounds();
  };
  const overview = await mountWith(handler, <PaneHeaderSlotsProvider><PaneHeaderActionsSlot /><MemoryPage /></PaneHeaderSlotsProvider>);
  await press(overview);
  expect(overview.textContent).toContain("Memory dream is off or not set up.");
  const activity = await mountWith(handler, <ActivityView stats={STATS} />);
  await press(activity);
  expect(activity.textContent).toContain("Memory dream is off or not set up.");
  expect(activity.textContent).not.toContain("Dream finished.");
});

// A dream that started and then failed, or a proxy that gave up waiting, is
// not "off or not set up": the error says what the server said.
test("Run now that fails otherwise shows the server's error, not that the dream is off", async () => {
  const handler: FetchHandler = ({ url, init }) => {
    if (url.includes("/stats")) return jsonResponse(STATS);
    if (url.includes("/dream/runs")) return init?.method === "POST"
      ? jsonResponse({ error: "database is locked" }, 500)
      : jsonResponse({ runs: [] });
    if (url.includes("/briefs")) return jsonResponse({ briefs: [] });
    return jsonResponse({ entries: [], total: 0 });
  };
  const activity = await mountWith(handler, <ActivityView stats={STATS} />);
  const run = [...activity.querySelectorAll("button")].find((b) => b.textContent?.includes("Run now"))!;
  await act(async () => { run.click(); });
  await settleRounds();
  expect(activity.textContent).toContain("database is locked");
  expect(activity.textContent).not.toContain("Memory dream is off or not set up.");
  expect(activity.textContent).not.toContain("Dream finished.");
});
