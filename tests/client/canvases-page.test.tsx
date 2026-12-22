import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { CANVASES_LIST_DEFAULT_LIMIT, type CanvasBrowseItemDto, type CanvasesListResponse } from "@shared/api-contracts";
import { ConfirmHost } from "@/components/ConfirmDialog";
import { CanvasesPage } from "@/routes/canvas/CanvasesPage";
import { useComposerMentionRequests } from "@/routes/window/chat/composer-mention-request";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider, PaneHeaderTitleSlot } from "@/shell/pane-header-slots";
import { DEFAULT_DESK_TAB } from "@/shell/sidebar-nav-config";
import { useBookmarksStore } from "@/store/bookmarks";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { canvasTabId } from "@/lib/panel-tabs";
import { useSideChatsStore } from "@/store/side-chats";
import { useUIStore } from "@/store/ui";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, settle, settleUntil, typeInto } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
  useBookmarksStore.setState({ items: null, details: new Map() });
  useManagerThreadsStore.setState({ threads: new Map(), loaded: false, archived: [], archivedLoaded: false, archivedReadFailed: false });
  usePersonalAgentStore.setState({ agent: null });
  useComposerMentionRequests.setState({ byDraft: {}, available: {} });
  useSideChatsStore.setState({ sideChats: null });
  useUIStore.setState({ lastDeskTab: DEFAULT_DESK_TAB });
  window.sessionStorage.removeItem("mandate.lastNonCanvasPath");
});

type HappyWindow = { happyDOM: { setViewport: (size: { width: number }) => void } };
function setViewportWidth(width: number): void {
  const prev = window.innerWidth;
  (window as unknown as HappyWindow).happyDOM.setViewport({ width });
  onCleanup(() => { (window as unknown as HappyWindow).happyDOM.setViewport({ width: prev }); });
}

function canvasItem(id: string, over: Partial<CanvasBrowseItemDto> = {}): CanvasBrowseItemDto {
  return {
    id,
    title: `Canvas ${id}`,
    kind: "report",
    scope: "manager",
    scopeId: null,
    threadId: "thr_1",
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-13T10:00:00.000Z",
    projectId: "prj_1",
    projectName: "Mandate",
    projectSlug: "mandate",
    workerId: null,
    workerName: null,
    workerSlug: null,
    origin: { kind: "thread", name: "Release Plan" },
    originPath: "/threads/thr_1",
    ...over
  };
}

const ITEMS: CanvasBrowseItemDto[] = [
  canvasItem("cnv_report00001", {
    title: "Q4 Cache Analysis Report",
    kind: "report",
    projectId: "prj_1",
    projectName: "Mandate",
    origin: { kind: "worker", name: "cost-audit" },
    originPath: "/threads/thr_1?worker=wkr_1&tab=canvases"
  }),
  canvasItem("cnv_design00002", {
    title: "Desk Canvases UI Preview",
    kind: "design",
    projectId: "prj_2",
    projectName: "Docs Site",
    origin: { kind: "agent" },
    originPath: "/agent"
  }),
  canvasItem("cnv_report00003", {
    title: "Weekly Incident Digest",
    kind: "report",
    projectId: null,
    projectName: null,
    projectSlug: null,
    origin: { kind: "thread", name: "On duty" },
    originPath: "/threads/thr_2"
  })
];

let lastLocation: { pathname: string; state: unknown } = { pathname: "", state: null };
function LocationSpy() {
  const loc = useLocation();
  lastLocation = { pathname: loc.pathname, state: loc.state };
  return null;
}

function stubServer(handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const prev = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, "http://localhost");
    requests.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    if (url.pathname === "/api/bookmarks" && (init?.method ?? "GET") === "GET") {
      return new Response(JSON.stringify({ bookmarks: [] }), { status: 200 });
    }
    return handler(url, init);
  }) as typeof fetch;
  onCleanup(() => { globalThis.fetch = prev; });
  return { requests };
}

function mountPage() {
  return mount(
    <MemoryRouter initialEntries={["/canvases"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderTitleSlot />
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/canvases" element={<><CanvasesPage /><LocationSpy /></>} />
          <Route path="/agent" element={<><div data-slot="agent-dest" /><LocationSpy /></>} />
          <Route path="/canvas/:canvasId" element={<><div data-slot="canvas-dest" /><LocationSpy /></>} />
          <Route path="/threads/:threadId" element={<><div data-slot="thread-dest" /><LocationSpy /></>} />
          <Route path="/agent" element={<><div data-slot="agent-dest" /><LocationSpy /></>} />
        </Routes>
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
}

test("CanvasesPage renders Desk tab, lists canvases, filters by kind and search, opens canvas modal route, and refreshes on events", async () => {
  let activeItems = [...ITEMS];
  const { requests } = stubServer((url) => {
    if (url.pathname !== "/api/canvases") return new Response("not found", { status: 404 });
    const q = (url.searchParams.get("q") ?? "").toLowerCase();
    const kind = url.searchParams.get("kind");
    const base = activeItems.filter((item) => !q || `${item.title} ${item.projectName ?? ""}`.toLowerCase().includes(q));
    const counts = {
      all: base.length,
      report: base.filter((i) => i.kind === "report").length,
      design: base.filter((i) => i.kind === "design").length
    };
    const filtered = kind ? base.filter((i) => i.kind === kind) : base;
    const body: CanvasesListResponse = {
      canvases: filtered,
      total: filtered.length,
      counts,
      projects: [
        { id: "prj_2", name: "Docs Site", count: 1 },
        { id: "prj_1", name: "Mandate", count: 1 }
      ],
      unscopedCount: 1
    };
    return new Response(JSON.stringify(body), { status: 200 });
  });

  const { host } = mountPage();
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 3, "initial canvases");

  expect(useUIStore.getState().lastDeskTab).toBe("canvases");
  expect(host.querySelector('[data-slot="desk-tab-canvases"]')?.getAttribute("aria-current")).toBe("page");
  expect(host.querySelector('[data-slot="canvases-filter-all"]')?.textContent).toContain("3");
  expect(host.querySelector('[data-slot="canvases-filter-report"]')?.textContent).toContain("2");
  expect(host.querySelector('[data-slot="canvases-filter-design"]')?.textContent).toContain("1");

  // Filter to Designs.
  act(() => {
    host.querySelector<HTMLButtonElement>('[data-slot="canvases-filter-design"]')!.click();
  });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 1, "designs filter");
  expect(host.querySelector('[data-slot="canvas-title"]')?.textContent).toBe("Desk Canvases UI Preview");

  // Switch back to All and search with no matches -> empty filtered state + Clear filters.
  act(() => {
    host.querySelector<HTMLButtonElement>('[data-slot="canvases-filter-all"]')!.click();
  });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 3, "all restored");

  const search = host.querySelector<HTMLInputElement>('[data-slot="canvases-search"]')!;
  act(() => { typeInto(search, "nonexistent-xyz"); });
  await settleUntil(() => host.querySelector('[data-slot="canvases-empty-filtered"]') !== null, "empty filtered");

  act(() => {
    host.querySelector<HTMLButtonElement>('[data-slot="canvases-empty-filtered"] button')!.click();
  });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 3, "cleared filters");

  // Live refresh on mandate:canvas-updated picks up a newly published canvas.
  activeItems = [canvasItem("cnv_new00000004", { title: "Fresh Report" }), ...activeItems];
  act(() => { window.dispatchEvent(new CustomEvent("mandate:canvas-updated", { detail: { canvasId: "cnv_new00000004", workerId: null } })); });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 4, "sse refresh");

  // Clicking a canvas row navigates to /canvas/:id with backgroundLocation for modal overlay.
  act(() => {
    host.querySelector<HTMLButtonElement>('[data-open-canvas="cnv_design00002"]')!.click();
  });
  await settle();
  expect(lastLocation.pathname).toBe("/canvas/cnv_design00002");
  expect((lastLocation.state as { backgroundLocation?: { pathname?: string } } | null)?.backgroundLocation?.pathname).toBe("/canvases");
  expect(requests.some((r) => r.startsWith("GET /api/canvases"))).toBe(true);
});

test("CanvasesPage paginates with Load more and recovers from initial load error via Retry", async () => {
  let failFirst = true;
  stubServer((url) => {
    if (url.pathname !== "/api/canvases") return new Response("not found", { status: 404 });
    if (failFirst) {
      failFirst = false;
      return new Response(JSON.stringify({ error: "database busy" }), { status: 500 });
    }
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const page = offset === 0 ? ITEMS.slice(0, 2) : ITEMS.slice(2, 3);
    const body: CanvasesListResponse = {
      canvases: page,
      total: 3,
      counts: { all: 3, report: 2, design: 1 },
      projects: [],
      unscopedCount: 3
    };
    return new Response(JSON.stringify(body), { status: 200 });
  });

  const { host } = mountPage();
  await settleUntil(() => host.textContent?.includes("Couldn't load canvases") === true, "error state");
  expect(host.textContent).toContain("database busy");

  // Retry loads first page (2 of 3).
  act(() => {
    [...host.querySelectorAll("button")].find((b) => b.textContent === "Retry")!.click();
  });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 2, "page 1");
  expect(host.querySelector('[data-slot="canvas-load-more"]')?.textContent).toContain("1 left");

  // Load more appends page 2 (3 of 3) and hides Load more.
  act(() => {
    host.querySelector<HTMLButtonElement>('[data-slot="canvas-load-more"]')!.click();
  });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 3, "page 2");
  expect(host.querySelector('[data-slot="canvas-load-more"]') === null).toBe(true);
});

test("CanvasesPage serializes Load more with in-flight background refreshes and refreshes when a source thread is renamed", async () => {
  const many = Array.from({ length: 120 }, (_, i) =>
    canvasItem(`cnv_ser_${String(i + 1).padStart(4, "0")}`, {
      title: `Canvas ${i + 1}`,
      origin: { kind: "thread", name: "Release Plan" },
      originPath: "/threads/thr_1"
    })
  );
  let threadTitle = "Release Plan";
  let releaseBgRefresh: (() => void) | null = null;
  let bgRefreshPending = false;
  let page0Calls = 0;

  stubServer((url) => {
    if (url.pathname !== "/api/canvases") return new Response("not found", { status: 404 });
    const limit = Math.min(100, Number(url.searchParams.get("limit") ?? String(CANVASES_LIST_DEFAULT_LIMIT)));
    const offset = Number(url.searchParams.get("offset") ?? "0");
    const slice = many.slice(offset, offset + limit).map((item) => ({
      ...item,
      origin: { kind: "thread" as const, name: threadTitle }
    }));
    const payload: CanvasesListResponse = {
      canvases: slice,
      total: many.length,
      counts: { all: many.length, report: many.length, design: 0 },
      projects: [],
      unscopedCount: many.length
    };
    if (offset === 0) {
      page0Calls += 1;
      if (page0Calls === 2) {
        bgRefreshPending = true;
        return new Promise<Response>((resolve) => {
          releaseBgRefresh = () => {
            bgRefreshPending = false;
            resolve(new Response(JSON.stringify(payload), { status: 200 }));
          };
        });
      }
    }
    return new Response(JSON.stringify(payload), { status: 200 });
  });

  const { host } = mountPage();
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === CANVASES_LIST_DEFAULT_LIMIT, "initial page");

  // Trigger a background SSE refresh and click Load more while that refresh is still in flight.
  act(() => { window.dispatchEvent(new CustomEvent("mandate:canvas-updated", { detail: { canvasId: "cnv_ser_0001", workerId: null } })); });
  await settleUntil(() => bgRefreshPending, "bg refresh in flight");

  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="canvas-load-more"]')!.click(); });
  // Release the background refresh; Load more must run after it and preserve both pages (40 rows).
  act(() => { releaseBgRefresh?.(); });
  const twoPages = CANVASES_LIST_DEFAULT_LIMIT * 2;
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === twoPages, "serialized 40 rows");

  // Renaming a source manager thread in the store triggers a live refresh of origin labels.
  useManagerThreadsStore.getState().upsert({
    id: "thr_1",
    title: "Release Plan",
    named: true,
    createdAt: "2026-12-10T10:00:00.000Z",
    lastActivityAt: "2026-12-10T10:00:00.000Z",
    lastVisibleSeq: 1,
    seenSeq: 1,
    running: false,
    failed: false,
    stopReason: null,
    questions: [],
    archivedAt: null,
    duty: null,
    longLived: false,
    labels: [],
    projects: []
  });
  await settle();
  threadTitle = "Renamed Release Plan";
  act(() => {
    useManagerThreadsStore.getState().upsert({
      id: "thr_1",
      title: "Renamed Release Plan",
      named: true,
      createdAt: "2026-12-10T10:00:00.000Z",
      lastActivityAt: "2026-12-10T10:00:00.000Z",
      lastVisibleSeq: 1,
      seenSeq: 1,
      running: false,
      failed: false,
      stopReason: null,
      questions: [],
      archivedAt: null,
      duty: null,
      longLived: false,
      labels: [],
      projects: []
    });
  });
  await settleUntil(
    () => host.querySelector('[data-slot="canvas-origin"]')?.textContent === "Renamed Release Plan",
    "renamed source thread reflected"
  );
  expect(host.querySelectorAll('[data-slot="canvas-row"]').length).toBe(twoPages);
});

test("CanvasesPage rows expose title tooltips and an overflow menu for source navigation and deletion on narrow/touch viewports", async () => {
  stubServer((url) => {
    if (url.pathname !== "/api/canvases") return new Response("not found", { status: 404 });
    const payload: CanvasesListResponse = {
      canvases: [ITEMS[0]!],
      total: 1,
      counts: { all: 1, report: 1, design: 0 },
      projects: [{ id: "prj_1", name: "Mandate", count: 1 }],
      unscopedCount: 0
    };
    return new Response(JSON.stringify(payload), { status: 200 });
  });

  const { host } = mountPage();
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 1, "canvas row mounted");
  const row = host.querySelector<HTMLElement>('[data-slot="canvas-row"]')!;
  expect(row.querySelector('[data-slot="canvas-title"]')?.getAttribute("title")).toBe("Q4 Cache Analysis Report");
  const projEl = row.querySelector('[data-slot="canvas-project"]')!;
  expect(projEl.getAttribute("title")).toBe("Mandate");
  expect(projEl.className).toContain("min-w-0");
  expect(projEl.className.split(/\s+/)).not.toContain("shrink-0");
  expect(row.querySelector('[data-slot="canvas-origin"]')?.getAttribute("title")).toBe("Worker · cost-audit");

  const moreBtn = row.querySelector<HTMLButtonElement>('[data-slot="canvas-more-btn"]')!;
  expect(moreBtn.className).toContain("pointer-fine:sm:hidden");
  await act(async () => {
    moreBtn.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  const menuItems = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
  expect(menuItems.map((el) => el.textContent?.trim())).toEqual(["Open source conversation", "Delete canvas"]);
  await act(async () => {
    menuItems[0]!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(lastLocation.pathname).toBe("/threads/thr_1");
});

test("CanvasesPage renders a master-detail split reader on wide screens with arrow-key selection and full-screen Open", async () => {
  setViewportWidth(1440);

  stubServer((url) => {
    if (url.pathname === "/api/canvases") {
      const payload: CanvasesListResponse = {
        canvases: ITEMS,
        total: ITEMS.length,
        counts: { all: 3, report: 2, design: 1 },
        projects: [
          { id: "prj_1", name: "Mandate", count: 1 },
          { id: "prj_2", name: "Docs Site", count: 1 }
        ],
        unscopedCount: 1
      };
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    if (url.pathname.startsWith("/api/canvas/")) {
      const id = url.pathname.slice("/api/canvas/".length);
      const item = ITEMS.find((c) => c.id === id) ?? ITEMS[0]!;
      return new Response(JSON.stringify({
        canvas: {
          id: item.id,
          title: item.title,
          kind: item.kind,
          html: `<!doctype html><html><body><h1>${item.title}</h1></body></html>`,
          updatedAt: item.updatedAt,
          contentRevision: 1
        }
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const { host } = mountPage();
  await settleUntil(() => host.querySelector('[data-slot="canvas-reader"]') !== null, "canvas reader mounted");
  // Defaults to the first canvas without navigating away.
  expect(host.querySelector('[data-slot="canvas-reader"] h2')?.textContent).toBe("Q4 Cache Analysis Report");
  expect(lastLocation.pathname).toBe("/canvases");

  // Clicking another row updates the inline reader instead of leaving /canvases.
  act(() => {
    host.querySelector<HTMLButtonElement>('[data-open-canvas="cnv_design00002"]')!.click();
  });
  await settleUntil(() => host.querySelector('[data-slot="canvas-reader"] h2')?.textContent === "Desk Canvases UI Preview", "reader switched");
  expect(lastLocation.pathname).toBe("/canvases");

  // ArrowDown advances selection to the third canvas.
  const list = host.querySelector<HTMLUListElement>('[data-slot="canvases-list"]')!;
  act(() => {
    list.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settleUntil(() => host.querySelector('[data-slot="canvas-reader"] h2')?.textContent === "Weekly Incident Digest", "arrow down switched");

  // Full-screen Open button navigates to /canvas/:id with backgroundLocation.
  act(() => {
    host.querySelector<HTMLButtonElement>('[data-slot="canvas-open-fullscreen"]')!.click();
  });
  await settle();
  expect(lastLocation.pathname).toBe("/canvas/cnv_report00003");
  expect((lastLocation.state as { backgroundLocation?: { pathname?: string } } | null)?.backgroundLocation?.pathname).toBe("/canvases");
});

test("delayed canvas deletion preserves a newer selection made while DELETE is in flight", async () => {
  setViewportWidth(1440);

  let activeItems = [...ITEMS];
  let releaseDelete: (() => void) | null = null;
  stubServer((url, init) => {
    if (url.pathname === "/api/canvases") {
      const payload: CanvasesListResponse = {
        canvases: activeItems,
        total: activeItems.length,
        counts: {
          all: activeItems.length,
          report: activeItems.filter((c) => c.kind === "report").length,
          design: activeItems.filter((c) => c.kind === "design").length
        },
        projects: [],
        unscopedCount: activeItems.length
      };
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    if (url.pathname === "/api/canvas/cnv_report00001" && init?.method === "DELETE") {
      return new Promise<Response>((resolve) => {
        releaseDelete = () => {
          activeItems = activeItems.filter((c) => c.id !== "cnv_report00001");
          resolve(new Response(JSON.stringify({ deleted: true }), { status: 200 }));
        };
      });
    }
    if (url.pathname.startsWith("/api/canvas/")) {
      const id = url.pathname.slice("/api/canvas/".length);
      const item = activeItems.find((c) => c.id === id) ?? ITEMS[0]!;
      return new Response(JSON.stringify({
        canvas: {
          id: item.id,
          title: item.title,
          kind: item.kind,
          html: "<!doctype html><html><body>ok</body></html>",
          updatedAt: item.updatedAt,
          contentRevision: 1
        }
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  const { host } = mount(
    <MemoryRouter initialEntries={["/canvases"]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderTitleSlot />
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/canvases" element={<CanvasesPage />} />
        </Routes>
        <ConfirmHost />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settleUntil(() => host.querySelector('[data-slot="canvas-reader"] h2')?.textContent === "Q4 Cache Analysis Report", "first canvas loaded");

  // Start deleting canvas 1, confirm dialog, then switch to canvas 3 before DELETE settles.
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="canvas-reader-delete"]')!.click(); });
  await settleUntil(() => document.querySelector('[role="alertdialog"], [role="dialog"]') !== null, "confirm dialog opened");
  const confirmBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === "Delete")!;
  act(() => { confirmBtn.click(); });
  await settleUntil(() => releaseDelete !== null, "DELETE in flight");

  act(() => { host.querySelector<HTMLButtonElement>('[data-open-canvas="cnv_report00003"]')!.click(); });
  await settleUntil(() => host.querySelector('[data-slot="canvas-reader"] h2')?.textContent === "Weekly Incident Digest", "selected canvas 3");

  // Finish deleting canvas 1 -> canvas 3 must stay selected instead of jumping to canvas 2.
  act(() => { releaseDelete!(); });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 2, "canvas 1 removed");
  expect(host.querySelector('[data-slot="canvas-reader"] h2')?.textContent).toBe("Weekly Incident Digest");
});

test("wide Canvases lifts filters into PaneHeaderActions, shows split summary head, aligns Open as outline, and falls back to sub-toolbar on medium panes", async () => {
  stubServer((url) => {
    if (url.pathname === "/api/canvases") {
      const payload: CanvasesListResponse = {
        canvases: ITEMS,
        total: ITEMS.length,
        counts: { all: 3, report: 2, design: 1 },
        projects: [
          { id: "prj_1", name: "Mandate", count: 1 },
          { id: "prj_2", name: "Docs Site", count: 1 }
        ],
        unscopedCount: 1
      };
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    if (url.pathname.startsWith("/api/canvas/")) {
      const id = url.pathname.slice("/api/canvas/".length);
      const item = ITEMS.find((c) => c.id === id) ?? ITEMS[0]!;
      return new Response(JSON.stringify({
        canvas: {
          id: item.id,
          title: item.title,
          kind: item.kind,
          html: "<!doctype html><html><body>ok</body></html>",
          updatedAt: item.updatedAt,
          contentRevision: 1
        }
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });

  // Wide desktop (1440px window -> 1200px estimated container >= 1160px):
  // filters and search lift into PaneHeaderActions with no sub-toolbar.
  setViewportWidth(1440);
  const wide = mountPage();
  await settleUntil(() => wide.host.querySelector('[data-slot="canvas-reader"]') !== null, "wide reader mounted");
  expect(wide.host.querySelector('[data-slot="canvases-toolbar"]') === null).toBe(true);
  expect(wide.host.querySelector('[data-slot="pane-actions"] [data-slot="canvases-kind-filters"]') !== null).toBe(true);
  expect(wide.host.querySelector('[data-slot="pane-actions"] [data-slot="canvases-search"]') !== null).toBe(true);
  expect(wide.host.querySelector('[data-slot="canvases-split-head"] [data-slot="canvases-summary"]')?.textContent).toBe("3 canvases");
  expect(wide.host.querySelector('[data-slot="canvas-open-fullscreen"]')?.getAttribute("data-variant")).toBe("outline");
  expect(wide.host.querySelector('[data-slot="canvas-reader-origin"]')?.getAttribute("data-variant")).toBe("ghost");

  // Escape preserves the query during IME composition and clears it otherwise.
  const search = wide.host.querySelector<HTMLInputElement>('[data-slot="canvases-search"]')!;
  await typeInto(search, "cache");
  expect(search.value).toBe("cache");
  act(() => {
    search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
  });
  expect(search.value).toBe("cache");
  act(() => {
    search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(search.value).toBe("");
  wide.unmount();

  // Medium split desktop (1200px window -> 960px estimated container: >= 896 split, < 1160 inline header):
  // keeps split reader while dropping filters to the compact sub-toolbar.
  setViewportWidth(1200);
  const medium = mountPage();
  await settleUntil(() => medium.host.querySelector('[data-slot="canvas-reader"]') !== null, "medium reader mounted");
  expect(medium.host.querySelector('[data-slot="canvases-toolbar"]') !== null).toBe(true);
  expect(medium.host.querySelector('[data-slot="pane-actions"] [data-slot="canvases-search"]') === null).toBe(true);
});

test("CanvasesPage auto-loads the next page when the bottom sentinel intersects, pauses on error, and stops on empty pages", async () => {
  const prevIO = globalThis.IntersectionObserver;
  type IoRecord = {
    callback: IntersectionObserverCallback;
    options?: IntersectionObserverInit;
    observed: Element[];
    disconnected: boolean;
  };
  const observers: IoRecord[] = [];
  class FakeIntersectionObserver {
    record: IoRecord;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.record = { callback, options, observed: [], disconnected: false };
      observers.push(this.record);
    }
    observe(el: Element) { this.record.observed.push(el); }
    unobserve(el: Element) { this.record.observed = this.record.observed.filter((x) => x !== el); }
    disconnect() { this.record.disconnected = true; }
    takeRecords() { return []; }
    root = null;
    rootMargin = "";
    thresholds = [];
  }
  globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
  onCleanup(() => { globalThis.IntersectionObserver = prevIO; });

  const page1 = [ITEMS[0]!, ITEMS[1]!];
  const page2 = [ITEMS[2]!];
  let failNextPage = false;
  let emptyAfterPage2 = false;
  const offsets: string[] = [];

  stubServer((url) => {
    if (url.pathname !== "/api/canvases") return new Response("not found", { status: 404 });
    const offset = url.searchParams.get("offset") ?? "0";
    offsets.push(offset);
    if (failNextPage && offset !== "0") {
      return new Response(JSON.stringify({ error: "temporary timeout" }), { status: 500 });
    }
    if (offset === "0") {
      return new Response(JSON.stringify({
        canvases: page1,
        total: 5,
        counts: { all: 5, report: 4, design: 1 },
        projects: [],
        unscopedCount: 0
      }), { status: 200 });
    }
    if (offset === "2") {
      return new Response(JSON.stringify({
        canvases: page2,
        total: 5,
        counts: { all: 5, report: 4, design: 1 },
        projects: [],
        unscopedCount: 0
      }), { status: 200 });
    }
    // Empty page despite stale total > items.length: must mark exhausted and disconnect observer.
    emptyAfterPage2 = true;
    return new Response(JSON.stringify({
      canvases: [],
      total: 5,
      counts: { all: 5, report: 4, design: 1 },
      projects: [],
      unscopedCount: 0
    }), { status: 200 });
  });

  const triggerActiveIntersection = () => {
    const active = [...observers].reverse().find((o) => !o.disconnected && o.observed.length > 0);
    expect(active).toBeDefined();
    act(() => {
      active!.callback(
        [{ isIntersecting: true, target: active!.observed[0]! } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    });
  };

  setViewportWidth(700);
  const { host } = mountPage();
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 2, "page 1 loaded");

  // 1. Failing auto-load pauses observation until the user retries.
  failNextPage = true;
  triggerActiveIntersection();
  await settleUntil(() => host.textContent?.includes("temporary timeout") ?? false, "error shown");
  expect(observers.every((o) => o.disconnected)).toBe(true);

  // 2. Retry succeeds and appends page 2.
  failNextPage = false;
  act(() => {
    const retryBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Retry")!;
    retryBtn.click();
  });
  await settleUntil(() => host.querySelectorAll('[data-slot="canvas-row"]').length === 3, "page 2 appended");

  // 3. Scrolling again hits an empty page despite total=5 -> marks exhausted and stops observing.
  triggerActiveIntersection();
  await settleUntil(() => emptyAfterPage2 && host.querySelector('[data-slot="canvas-load-more"]') === null, "exhausted cleanly");
  expect(observers.every((o) => o.disconnected)).toBe(true);
  expect(offsets).toEqual(["0", "2", "2", "3"]);
});

test("CanvasesPage offers Mention in split reader header and list rows and routes to Personal agent", async () => {
  usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Nova" } as never });
  const item = canvasItem("cnv_mention_1", {
    title: "Stream Buffer Design",
    kind: "report",
    origin: { kind: "agent" },
    originPath: "/agent"
  });

  stubServer((url) => {
    if (url.pathname === "/api/canvases") {
      return new Response(JSON.stringify({
        canvases: [item],
        total: 1,
        counts: { all: 1, report: 1, design: 0 },
        projects: [],
        unscopedCount: 0
      }), { status: 200 });
    }
    if (url.pathname === `/api/canvases/${item.id}`) {
      return new Response(JSON.stringify({
        canvas: {
          id: item.id,
          title: item.title,
          kind: "report",
          html: "<p>Design body</p>",
          contentRevision: 1,
          scope: "manager",
          scopeId: null,
          threadId: "thr_1",
          createdAt: item.createdAt,
          updatedAt: item.updatedAt
        }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  // 1. Wide desktop split view: CanvasReader header exposes Mention button.
  setViewportWidth(1280);

  const split = mountPage();
  await settleUntil(() => split.host.querySelector('[data-slot="canvas-reader-mention"]') !== null, "reader mention button");
  act(() => {
    split.host.querySelector<HTMLButtonElement>('[data-slot="canvas-reader-mention"]')!.click();
  });
  await settle();
  expect(lastLocation.pathname).toBe("/agent");
  expect(useComposerMentionRequests.getState().byDraft["personal:thr_personal"]?.mention).toEqual({
    kind: "canvas",
    id: item.id,
    label: item.title
  });
  split.unmount();

  // 2. Narrow list view: CanvasListRow exposes Mention button.
  useComposerMentionRequests.setState({ byDraft: {}, available: {} });
  lastLocation = { pathname: "", state: null };
  setViewportWidth(700);
  const narrow = mountPage();
  await settleUntil(() => narrow.host.querySelector('[data-slot="canvas-mention-btn"]') !== null, "row mention button");
  act(() => {
    narrow.host.querySelector<HTMLButtonElement>('[data-slot="canvas-mention-btn"]')!.click();
  });
  await settle();
  expect(lastLocation.pathname).toBe("/agent");
  expect(useComposerMentionRequests.getState().byDraft["personal:thr_personal"]?.mention).toEqual({
    kind: "canvas",
    id: item.id,
    label: item.title
  });
});

test("CanvasesPage split reader opens canvas in personal agent side pane and navigates to /agent", async () => {
  usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Nova" } as never });
  useAgentPageUi.setState({ open: false, active: "page", tabs: [], narrow: false, narrowView: "chat" });
  const item = canvasItem("cnv_side_pane_1", {
    title: "Side Pane Report",
    kind: "report",
    origin: { kind: "agent" },
    originPath: "/agent"
  });

  stubServer((url) => {
    if (url.pathname === "/api/canvases") {
      return new Response(JSON.stringify({
        canvases: [item],
        total: 1,
        counts: { all: 1, report: 1, design: 0 },
        projects: [],
        unscopedCount: 0
      }), { status: 200 });
    }
    if (url.pathname === `/api/canvas/${item.id}`) {
      return new Response(JSON.stringify({
        canvas: {
          id: item.id,
          title: item.title,
          kind: "report",
          html: "<p>Body</p>",
          contentRevision: 1,
          scope: "manager",
          scopeId: null,
          threadId: "thr_1",
          createdAt: item.createdAt,
          updatedAt: item.updatedAt
        }
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  setViewportWidth(1280);
  const split = mountPage();
  await settleUntil(() => split.host.querySelector('[data-slot="canvas-reader-open-in-agent"]') !== null, "open in agent button");
  const btn = split.host.querySelector<HTMLButtonElement>('[data-slot="canvas-reader-open-in-agent"]')!;
  expect(btn.textContent?.trim()).toBe("Open in Nova");
  act(() => { btn.click(); });
  await settle();

  expect(lastLocation.pathname).toBe("/agent");
  const ui = useAgentPageUi.getState();
  expect(ui.open).toBe(true);
  expect(ui.active).toBe(canvasTabId(item.id));
  expect(ui.narrowView).toBe("side");
});
