import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { useLocation } from "react-router";
import type { ArchivedThreadDto, CanvasMentionDto, ManagerThreadDto } from "@shared/api-contracts";
import type { BookmarkDto } from "@shared/api/bookmarks";
import type { StickyNoteDto } from "@shared/api/sticky-notes";
import type { TaskDto } from "@shared/api/task-board";
import { QuickSwitcher } from "@/shell/QuickSwitcher";
import { buildQuickSwitcherGroups } from "@/shell/quick-switcher-items";
import { DEFAULT_DESK_TAB, DEFAULT_SIDEBAR_ORDER, DEFAULT_SIDEBAR_PINNED } from "@/shell/sidebar-nav-config";
import { useBookmarksStore } from "@/store/bookmarks";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useQuickSwitcherStore } from "@/store/quick-switcher";
import { useStickyNotesStore } from "@/store/sticky-notes";
import { useTaskBoardStore } from "@/store/task-board";
import { useThreadStatusStore } from "@/store/thread-status";
import { useUIStore } from "@/store/ui";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, settleUntil, typeInto } from "../helpers/mount.js";

function makeThread(id: string, title: string, lastActivityAt: string, createdAt = lastActivityAt): ManagerThreadDto {
  return {
    id,
    title,
    named: true,
    createdAt,
    lastActivityAt,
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
  };
}

function makeArchivedThread(id: string, title: string, archivedAt: string): ArchivedThreadDto {
  return { id, title, archivedAt, workerCount: 0 } as unknown as ArchivedThreadDto;
}

function makeTask(
  id: string,
  title: string,
  status: TaskDto["status"],
  updatedAt: string,
  labels: TaskDto["labels"] = []
): TaskDto {
  return {
    id,
    title,
    status,
    labels,
    dueDate: null,
    dueTime: null,
    createdAt: updatedAt,
    updatedAt,
    marks: { needsYou: false }
  } as unknown as TaskDto;
}

function PathReadout() {
  const { pathname, search } = useLocation();
  return <div data-slot="test-path">{`${pathname}${search}`}</div>;
}

function makeBookmark(overrides: Partial<BookmarkDto> & Pick<BookmarkDto, "id" | "kind" | "targetId" | "title">): BookmarkDto {
  return {
    threadId: null,
    excerpt: "",
    sourceLabel: null,
    targetExists: true,
    repliedAt: null,
    hasBody: overrides.kind === "reply",
    meta: null,
    href: null,
    createdAt: "2026-12-13T04:00:00Z",
    ...overrides
  };
}

function makeNote(overrides: Partial<StickyNoteDto> & Pick<StickyNoteDto, "id" | "title">): StickyNoteDto {
  return {
    body: "Long sticky note body details that should not pollute quick switcher search.",
    kind: "fyi",
    about: null,
    createdAt: "2026-12-13T04:00:00Z",
    updatedAt: "2026-12-13T04:00:00Z",
    version: 1,
    seen: false,
    doneAt: null,
    doneBy: null,
    reason: null,
    ...overrides
  };
}

function makeCanvas(overrides: Partial<CanvasMentionDto> & Pick<CanvasMentionDto, "id" | "title">): CanvasMentionDto {
  return {
    kind: "report",
    updatedAt: "2026-12-13T05:00:00Z",
    origin: { kind: "agent" },
    ...overrides
  };
}

afterEach(() => {
  runCleanups();
  document.body.innerHTML = "";
  act(() => {
    useQuickSwitcherStore.setState({ open: false, returnFocusTo: null });
    useNewThreadDialogStore.setState({ open: false, returnFocusTo: null });
    useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
    useThreadStatusStore.setState({ states: new Map(), waiting: [] });
    useTaskBoardStore.setState({ tasks: null });
    useStickyNotesStore.setState({ open: null, done: new Map() });
    useBookmarksStore.setState({ items: null, byKey: new Map(), details: new Map() });
    usePersonalAgentStore.setState({ agent: null });
    useUIStore.setState({
      theme: "system",
      sidebarCollapsed: false,
      sidebarNavOrder: [...DEFAULT_SIDEBAR_ORDER],
      sidebarNavPinned: [...DEFAULT_SIDEBAR_PINNED],
      lastDeskTab: DEFAULT_DESK_TAB
    });
  });
});

describe("buildQuickSwitcherGroups", () => {
  const threads = [
    makeThread("thr_1", "Gateway retry timeout", "2026-12-13T03:00:00Z"),
    makeThread("thr_2", "部署监控告警", "2026-12-13T02:00:00Z")
  ];
  const archived = [
    makeArchivedThread("thr_old", "Legacy proxy cleanup", "2026-12-10T00:00:00Z")
  ];
  const tasks = [
    makeTask("tsk_1", "Expose bookmark tools", "todo", "2026-12-13T01:00:00Z", [
      { name: "bookmarks", by: "owner" },
      { name: "runtime", by: "auto" }
    ]),
    makeTask("tsk_2", "Closed task", "done", "2026-12-12T00:00:00Z"),
    makeTask("tsk_3", "Deferred backlog task", "backlog", "2026-12-12T02:00:00Z"),
    makeTask("tsk_4", "Dropped experiment", "cancelled", "2026-12-12T01:00:00Z")
  ];

  test("search includes archived threads, done tasks, bilingual keywords, and pinyin matches", () => {
    const fakePinyin = (text: string, letters: string) => (text.includes("部署") && letters === "bushu" ? [0, 1] : null);

    const archivedHit = buildQuickSwitcherGroups({
      query: "legacy proxy",
      pinyin: null,
      personalAgentName: "",
      threads,
      archivedThreads: archived,
      threadDots: new Map(),
      tasks,
      pinnedNavIds: new Set(DEFAULT_SIDEBAR_PINNED),
      resolvedTheme: "light",
      sidebarCollapsed: false,
      isMobile: true
    });
    expect(archivedHit[0]?.entries[0]).toMatchObject({ id: "thread:thr_old", badge: "Archived" });

    const chinesePageHit = buildQuickSwitcherGroups({
      query: "书签",
      pinyin: null,
      personalAgentName: "",
      threads,
      archivedThreads: [],
      threadDots: new Map(),
      tasks,
      pinnedNavIds: new Set(DEFAULT_SIDEBAR_PINNED),
      resolvedTheme: "light",
      sidebarCollapsed: false,
      isMobile: true
    });
    expect(chinesePageHit.flatMap((g) => g.entries).some((e) => e.id === "page:desk:bookmarks")).toBe(true);

    const pinyinHit = buildQuickSwitcherGroups({
      query: "bushu",
      pinyin: fakePinyin,
      personalAgentName: "",
      threads,
      archivedThreads: [],
      threadDots: new Map(),
      tasks,
      pinnedNavIds: new Set(DEFAULT_SIDEBAR_PINNED),
      resolvedTheme: "dark",
      sidebarCollapsed: false,
      isMobile: false
    });
    expect(pinyinHit[0]?.entries[0]?.id).toBe("thread:thr_2");
  });

});

describe("QuickSwitcher interaction", () => {
  test("New thread action hands off to NewThreadDialog", () => {
    mount(<QuickSwitcher />, { path: "/agent" });
    act(() => { useQuickSwitcherStore.getState().openDialog(); });

    const newThreadItem = [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
      .find((el) => el.textContent?.includes("New thread"))!;
    expect(newThreadItem !== undefined).toBe(true);

    act(() => { newThreadItem.click(); });
    expect(useQuickSwitcherStore.getState().open).toBe(false);
    expect(useNewThreadDialogStore.getState().open).toBe(true);
  });

  test("intercepts Ctrl+K in capture phase before a focused child (such as xterm) can consume it", () => {
    let childSawKey = false;
    const { host } = mount(
      <>
        <textarea
          data-slot="fake-xterm"
          onKeyDown={(event) => {
            childSawKey = true;
            event.stopPropagation();
          }}
        />
        <QuickSwitcher />
      </>,
      { path: "/terminals" }
    );
    const ta = host.querySelector<HTMLTextAreaElement>('[data-slot="fake-xterm"]')!;
    ta.focus();
    act(() => {
      ta.dispatchEvent(new window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(childSawKey).toBe(false);
    expect(useQuickSwitcherStore.getState().open).toBe(true);
  });

  test("pressing Enter on Clear search does not activate the selected result", async () => {
    const { host } = mount(
      <>
        <PathReadout />
        <QuickSwitcher />
      </>,
      { path: "/agent" }
    );
    act(() => { useQuickSwitcherStore.getState().openDialog(); });
    const input = document.querySelector<HTMLInputElement>('[data-slot="quick-switcher-input"]')!;
    await typeInto(input, "bookmarks");
    const clearBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]')!;
    expect(clearBtn !== null).toBe(true);

    const enterEvent = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      clearBtn.focus();
      clearBtn.dispatchEvent(enterEvent);
    });
    expect(enterEvent.defaultPrevented).toBe(false);
    expect(host.querySelector('[data-slot="test-path"]')?.textContent).toBe("/agent");
    expect(useQuickSwitcherStore.getState().open).toBe(true);
  });

  test("searching a saved bookmark jumps to /bookmarks?id= for replies and direct href for live canvases", async () => {
    act(() => {
      useBookmarksStore.getState().replaceAll([
        makeBookmark({
          id: "bmk_reply_nav",
          kind: "reply",
          targetId: "msg_99",
          threadId: "thr_99",
          title: "Qwen delegation summary",
          excerpt: "Prefer Server Responses on 4.0 preview.",
          sourceLabel: "Personal agent",
          href: "/agent",
          createdAt: "2026-12-13T06:00:00Z"
        }),
        makeBookmark({
          id: "bmk_canvas_nav",
          kind: "canvas",
          targetId: "cnv_nav_1",
          title: "Voice Architecture Canvas",
          sourceLabel: "Report",
          meta: "report",
          href: "/canvas/cnv_nav_1",
          createdAt: "2026-12-13T05:00:00Z"
        })
      ]);
    });

    const { host } = mount(
      <>
        <PathReadout />
        <QuickSwitcher />
      </>,
      { path: "/agent" }
    );

    act(() => { useQuickSwitcherStore.getState().openDialog(); });
    const input = document.querySelector<HTMLInputElement>('[data-slot="quick-switcher-input"]')!;
    await typeInto(input, "delegation summary");
    const replyItem = [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
      .find((el) => el.textContent?.includes("Qwen delegation summary"))!;
    expect(replyItem !== undefined).toBe(true);
    act(() => { replyItem.click(); });
    expect(host.querySelector('[data-slot="test-path"]')?.textContent).toBe("/bookmarks?id=bmk_reply_nav");
    expect(useUIStore.getState().lastDeskTab).toBe("bookmarks");

    act(() => { useQuickSwitcherStore.getState().openDialog(); });
    const input2 = document.querySelector<HTMLInputElement>('[data-slot="quick-switcher-input"]')!;
    await typeInto(input2, "Voice Architecture");
    const canvasItem = [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
      .find((el) => el.textContent?.includes("Voice Architecture Canvas"))!;
    expect(canvasItem !== undefined).toBe(true);
    act(() => { canvasItem.click(); });
    expect(host.querySelector('[data-slot="test-path"]')?.textContent).toBe("/canvas/cnv_nav_1");
  });

  test("searching fetches title-matched canvases via /api/canvases/mentions and navigates to /canvas/:id and /notes", async () => {
    const requestedUrls: string[] = [];
    mockFetch((call) => {
      requestedUrls.push(call.url);
      if (call.url.includes("/api/canvases/mentions")) {
        return jsonResponse({
          canvases: [makeCanvas({ id: "cnv_live_1", title: "Latency Deep Dive", kind: "report" })],
          total: 1
        });
      }
      if (call.url.includes("/api/sticky-notes")) {
        return jsonResponse({
          open: [makeNote({ id: "note_live_1", title: "Latency alert check", kind: "alert", version: 1 })],
          done: []
        });
      }
      if (call.url.includes("/api/bookmarks")) {
        return jsonResponse({ bookmarks: [] });
      }
      return jsonResponse({});
    });

    const { host } = mount(
      <>
        <PathReadout />
        <QuickSwitcher />
      </>,
      { path: "/agent" }
    );

    act(() => { useQuickSwitcherStore.getState().openDialog(); });
    const input = document.querySelector<HTMLInputElement>('[data-slot="quick-switcher-input"]')!;
    await typeInto(input, "Latency");

    await settleUntil(
      () => [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
        .some((el) => el.textContent?.includes("Latency Deep Dive")),
      "debounced canvas search result renders"
    );
    expect(requestedUrls.some((u) => u.includes("/api/canvases/mentions?q=Latency&limit=14"))).toBe(true);

    const noteItem = [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
      .find((el) => el.textContent?.includes("Latency alert check"))!;
    expect(noteItem !== undefined).toBe(true);
    act(() => { noteItem.click(); });
    expect(host.querySelector('[data-slot="test-path"]')?.textContent).toBe("/notes");
    expect(useUIStore.getState().lastDeskTab).toBe("notes");

    act(() => { useQuickSwitcherStore.getState().openDialog(); });
    const input2 = document.querySelector<HTMLInputElement>('[data-slot="quick-switcher-input"]')!;
    await typeInto(input2, "Latency");
    await settleUntil(
      () => [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
        .some((el) => el.textContent?.includes("Latency Deep Dive")),
      "canvas result renders on reopen"
    );
    const canvasItem = [...document.querySelectorAll<HTMLElement>('[data-slot="quick-switcher-item"]')]
      .find((el) => el.textContent?.includes("Latency Deep Dive"))!;
    act(() => { canvasItem.click(); });
    expect(host.querySelector('[data-slot="test-path"]')?.textContent).toBe("/canvas/cnv_live_1");
  });

  test("discards stale fallback sticky-notes GET if live SSE initializes the store first", async () => {
    let resolveNotes!: (res: Response) => void;
    mockFetch((call) => {
      if (call.url.includes("/api/sticky-notes")) {
        return new Promise<Response>((resolve) => { resolveNotes = resolve; });
      }
      if (call.url.includes("/api/bookmarks")) {
        return jsonResponse({ bookmarks: [] });
      }
      return jsonResponse({});
    });

    mount(<QuickSwitcher />, { path: "/agent" });
    act(() => { useQuickSwitcherStore.getState().openDialog(); });

    // Live SSE delivers a newer note before the fallback GET resolves.
    const sseNote = makeNote({ id: "note_sse_new", title: "Live SSE alert", kind: "alert", version: 5 });
    act(() => {
      useStickyNotesStore.getState().replaceAll({ open: [sseNote], done: [] });
    });

    // Now the older fallback GET resolves without sseNote: it must NOT drop sseNote.
    await act(async () => {
      resolveNotes(jsonResponse({ open: [], done: [] }));
      await Promise.resolve();
    });

    expect(useStickyNotesStore.getState().openList().map((n) => n.id)).toEqual(["note_sse_new"]);
  });

  test("pressing Escape once closes the switcher even when a search query is typed, except during IME composition", async () => {
    mount(<QuickSwitcher />, { path: "/agent" });
    act(() => { useQuickSwitcherStore.getState().openDialog(); });
    const input = document.querySelector<HTMLInputElement>('[data-slot="quick-switcher-input"]')!;
    await typeInto(input, "bookmarks");

    // IME composition Escape cancels composition without dismissing the dialog.
    act(() => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(useQuickSwitcherStore.getState().open).toBe(true);

    // Normal Escape closes immediately on the first press.
    act(() => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(useQuickSwitcherStore.getState().open).toBe(false);
  });
});
