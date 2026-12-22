import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { BookmarksPage } from "@/routes/bookmarks/BookmarksPage";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { RowFrame } from "@/routes/window/chat/TranscriptRowFrame";
import { ChatThreadIdContext } from "@/routes/window/chat/chat-thread-context";
import { useComposerMentionRequests } from "@/routes/window/chat/composer-mention-request";
import { useBookmarksStore } from "@/store/bookmarks";
import { resetCanvasTitles } from "@/store/canvas-titles";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { canvasTabId } from "@/lib/panel-tabs";
import { useTaskBoardStore } from "@/store/task-board";
import { useAgentChatStore } from "@/store/agent-chat";
import { useUIStore } from "@/store/ui";
import { DEFAULT_DESK_TAB } from "@/shell/sidebar-nav-config";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider, PaneHeaderTitleSlot } from "@/shell/pane-header-slots";
import { attachSnapshotSseListeners } from "@/lib/snapshot-sse-listeners";
import { SSE_EVENTS } from "@shared/api/sse";
import type { BookmarkDetailDto, BookmarkDto } from "@shared/api/bookmarks";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";

const SAMPLE_REPLY: BookmarkDto = {
  id: "bmk_reply_1",
  kind: "reply",
  targetId: "msg_1",
  threadId: "thr_1",
  title: "SQLite WAL backup rules",
  excerpt: "Always use .backup instead of copying the .db file directly.",
  sourceLabel: "Nova",
  targetExists: true,
  repliedAt: "2026-12-12T10:00:00.000Z",
  hasBody: true,
  meta: "personal",
  href: "/agent",
  createdAt: "2026-12-12T10:05:00.000Z"
};

const SAMPLE_REPLY_DETAIL: BookmarkDetailDto = {
  ...SAMPLE_REPLY,
  body: "## SQLite WAL backup rules\n\nAlways use `.backup` for consistent online copies."
};

const SAMPLE_REPORT: BookmarkDto = {
  id: "bmk_canvas_1",
  kind: "canvas",
  targetId: "cnv_1",
  threadId: null,
  title: "Latency Benchmark Report",
  excerpt: "",
  sourceLabel: "Report",
  targetExists: true,
  repliedAt: null,
  hasBody: false,
  meta: "report",
  href: "/canvas/cnv_1",
  createdAt: "2026-12-12T09:00:00.000Z"
};

const SAMPLE_TASK: BookmarkDto = {
  id: "bmk_task_1",
  kind: "task",
  targetId: "tsk_1",
  threadId: null,
  title: "Add Bookmarks support",
  excerpt: "Support replies, reports, threads, and tasks.",
  sourceLabel: "Task · In progress",
  targetExists: true,
  repliedAt: null,
  hasBody: false,
  meta: "in_progress",
  href: "/tasks/tsk_1",
  createdAt: "2026-12-12T08:00:00.000Z"
};

afterEach(() => {
  runCleanups();
  resetCanvasTitles();
  useBookmarksStore.setState({ items: null, byKey: new Map(), details: new Map() });
  useTaskBoardStore.setState({ tasks: null, deleted: new Map(), details: new Map() });
  useAgentChatStore.setState({ threadsByScope: new Map() });
  useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
  usePersonalAgentStore.setState({ agent: null });
  useComposerMentionRequests.setState({ byDraft: {}, available: {} });
  useUIStore.setState({ lastDeskTab: DEFAULT_DESK_TAB });
  window.sessionStorage.removeItem("mandate.lastNonCanvasPath");
});

type HappyWindow = { happyDOM: { setViewport: (size: { width: number }) => void } };
function setViewportWidth(width: number): () => void {
  const prev = window.innerWidth;
  (window as unknown as HappyWindow).happyDOM.setViewport({ width });
  return () => { (window as unknown as HappyWindow).happyDOM.setViewport({ width: prev }); };
}

test("BookmarksPage revalidates on entry, filters by kind, renders reply Markdown snapshot, and removes bookmarks", async () => {
  // Start with a stale cached title; mounting BookmarksPage must revalidate and pick up the fresh server title.
  useBookmarksStore.getState().replaceAll([
    SAMPLE_REPLY,
    { ...SAMPLE_REPORT, title: "Stale Report Title" },
    SAMPLE_TASK
  ]);
  let deletedUrl = "";
  mockFetch(({ url, method }) => {
    if (url.endsWith("/api/bookmarks") && method === "GET") {
      return jsonResponse({ bookmarks: [SAMPLE_REPLY, SAMPLE_REPORT, SAMPLE_TASK] });
    }
    if (url.endsWith(`/api/bookmarks/${SAMPLE_REPLY.id}`) && method === "GET") {
      return jsonResponse({ bookmark: SAMPLE_REPLY_DETAIL });
    }
    if (url.endsWith(`/api/bookmarks/${SAMPLE_REPORT.id}`) && method === "DELETE") {
      deletedUrl = url;
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ bookmarks: [] });
  });

  const restoreViewport = setViewportWidth(1280);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <BookmarksPage />
      </MemoryRouter>
    );
    await settle();

    // Wide desktop shows split reader and fetches the reply Markdown snapshot.
    expect(host.querySelector('[data-slot="bookmarks-page"]')?.getAttribute("data-layout")).toBe("split");
    expect(host.querySelectorAll('[data-slot="bookmark-row"]')).toHaveLength(3);
    expect(host.querySelector('[data-slot="bookmark-reader"]')?.textContent).toContain("Always use .backup for consistent online copies.");

    // Filter to Reports and verify revalidated live title replaced the stale cached title.
    const reportsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent?.includes("Reports"))!;
    await act(async () => { reportsTab.click(); });
    expect(host.querySelectorAll('[data-slot="bookmark-row"]')).toHaveLength(1);
    expect(host.querySelector('[data-slot="bookmark-row"]')?.textContent).toContain("Latency Benchmark Report");

    // Remove the report bookmark.
    const removeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Remove Latency Benchmark Report"]')!;
    await act(async () => { removeBtn.click(); });
    await settle();
    expect(deletedUrl).toContain(`/api/bookmarks/${SAMPLE_REPORT.id}`);
    expect(useBookmarksStore.getState().items).toHaveLength(2);
  } finally {
    restoreViewport();
  }
});

test("refreshIfAffected reloads metadata only when a bookmarked target or reply thread changes", async () => {
  useBookmarksStore.getState().replaceAll([SAMPLE_REPLY, SAMPLE_REPORT]);
  const calls = mockFetch(() => jsonResponse({
    bookmarks: [SAMPLE_REPLY, { ...SAMPLE_REPORT, title: "Updated Report" }]
  }));
  // Unrelated canvas does not trigger a network fetch.
  useBookmarksStore.getState().refreshIfAffected("canvas", "cnv_other");
  await settle();
  expect(calls).toHaveLength(0);
  // Bookmarked canvas triggers a background refresh.
  useBookmarksStore.getState().refreshIfAffected("canvas", SAMPLE_REPORT.targetId);
  await settle();
  expect(calls).toHaveLength(1);
  expect(useBookmarksStore.getState().items?.[1]?.title).toBe("Updated Report");
});

test("delayed save response does not resurrect a bookmark removed via SSE or another mutation", async () => {
  useBookmarksStore.getState().replaceAll([]);
  let resolvePost!: (res: Response) => void;
  mockFetch(({ method }) => {
    if (method === "POST") {
      return new Promise<Response>((resolve) => { resolvePost = resolve; });
    }
    return jsonResponse({ ok: true });
  });

  const pendingSave = useBookmarksStore.getState().save({
    kind: "reply",
    targetId: SAMPLE_REPLY.targetId,
    threadId: SAMPLE_REPLY.threadId!,
    text: SAMPLE_REPLY_DETAIL.body!
  });

  // SSE delivers the saved item first, then the user removes it before POST returns.
  useBookmarksStore.getState().replaceAll([SAMPLE_REPLY]);
  await useBookmarksStore.getState().remove(SAMPLE_REPLY.id);
  expect(useBookmarksStore.getState().items).toEqual([]);

  // Now the delayed POST response resolves; it must NOT resurrect the deleted bookmark.
  resolvePost(jsonResponse({ bookmark: SAMPLE_REPLY_DETAIL }));
  await pendingSave;
  expect(useBookmarksStore.getState().items).toEqual([]);
  expect(useBookmarksStore.getState().byKey.size).toBe(0);
  expect(useBookmarksStore.getState().details.size).toBe(0);
});

test("worker lifecycle SSE events refresh saved worker reply bookmarks", async () => {
  const workerReply: BookmarkDto = {
    ...SAMPLE_REPLY,
    id: "bmk_wkr_reply",
    threadId: "thr_worker",
    meta: "archived",
    href: "/threads/thr_old?worker=wkr_1&tab=chat"
  };
  useBookmarksStore.getState().replaceAll([workerReply]);
  const calls = mockFetch(() => jsonResponse({
    bookmarks: [{ ...workerReply, meta: "worker", href: "/threads/thr_new?worker=wkr_1&tab=chat" }]
  }));
  const source = new EventTarget();
  attachSnapshotSseListeners(source as unknown as EventSource, {
    cancelled: () => false,
    setConnection: () => {},
    onReconnect: () => {}
  });
  source.dispatchEvent(new MessageEvent(SSE_EVENTS.workerOwnerChanged, {
    data: JSON.stringify({ id: "wkr_1", ownerThreadId: "thr_new" })
  }));
  await settle();
  expect(calls).toHaveLength(1);
  expect(useBookmarksStore.getState().items?.[0]?.href).toBe("/threads/thr_new?worker=wkr_1&tab=chat");
});

test("chat reply overflow menu saves and removes a reply bookmark and shows the quiet Saved indicator", async () => {
  useBookmarksStore.getState().replaceAll([]);
  let postedBody: unknown = null;
  let removed = false;
  mockFetch(({ url, method, init }) => {
    if (url.endsWith("/api/bookmarks") && method === "POST") {
      postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({ bookmark: SAMPLE_REPLY_DETAIL });
    }
    if (url.endsWith(`/api/bookmarks/${SAMPLE_REPLY.id}`) && method === "DELETE") {
      removed = true;
      return jsonResponse({ ok: true });
    }
    return jsonResponse({ bookmarks: [] });
  });

  const { host } = await mountAsync(
    <ChatThreadIdContext.Provider value="thr_1">
      <RowFrame
        rowKey="msg_1"
        at={null}
        actions={{
          side: "start",
          copy: "## SQLite WAL backup rules\n\nAlways use `.backup`.",
          at: "2026-12-12T10:00:00.000Z",
          label: null,
          workedMs: null,
          latest: true,
          messageId: "msg_1",
          deleteId: null
        }}
      >
        <div>Reply body</div>
      </RowFrame>
    </ChatThreadIdContext.Provider>
  );

  // Open overflow menu and click Bookmark reply.
  const moreBtn = host.querySelector<HTMLButtonElement>('button[data-slot="reply-more-actions"]')!;
  act(() => {
    moreBtn.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    moreBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  });
  await settle();
  const bookmarkItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("Bookmark reply"))!;
  expect(bookmarkItem).toBeDefined();
  await act(async () => { bookmarkItem.click(); });
  await settle();

  expect(postedBody).toEqual({
    kind: "reply",
    targetId: "msg_1",
    threadId: "thr_1",
    text: "## SQLite WAL backup rules\n\nAlways use `.backup`."
  });
  const savedIndicator = host.querySelector<HTMLButtonElement>('[data-slot="reply-bookmarked"]')!;
  expect(savedIndicator).not.toBeNull();
  expect(savedIndicator.textContent).toContain("Saved");

  // Clicking the Saved indicator removes the bookmark cleanly.
  await act(async () => { savedIndicator.click(); });
  await settle();
  expect(removed).toBe(true);
  expect(host.querySelector('[data-slot="reply-bookmarked"]') === null).toBe(true);
});

test("BookmarksPage inline editor updates custom title and personal note and filters by note text", async () => {
  const patchedBodies: Array<Record<string, unknown>> = [];
  const updatedReply: BookmarkDetailDto = {
    ...SAMPLE_REPLY_DETAIL,
    title: "Production WAL Runbook",
    customTitle: true,
    note: "Always verify backup size before swap"
  };

  useBookmarksStore.getState().replaceAll([SAMPLE_REPLY, SAMPLE_REPORT]);
  useBookmarksStore.setState({
    details: new Map([[SAMPLE_REPLY.id, SAMPLE_REPLY_DETAIL]])
  });
  mockFetch(({ method, url, init }) => {
    if (method === "PATCH" && url.endsWith(`/api/bookmarks/${SAMPLE_REPLY.id}`)) {
      patchedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return jsonResponse({ bookmark: updatedReply });
    }
    return jsonResponse({ bookmarks: [SAMPLE_REPLY, SAMPLE_REPORT] });
  });

  const restoreWide = setViewportWidth(1280);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <BookmarksPage />
      </MemoryRouter>
    );
    await settle();

    const editBtn = host.querySelector<HTMLButtonElement>('[data-slot="bookmark-edit-button"]')!;
    await act(async () => { editBtn.click(); });
    await settle();

    const titleInput = host.querySelector<HTMLInputElement>('input[aria-label="Bookmark title"]')!;
    const noteInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Bookmark note"]')!;
    const setInputValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    const setTextareaValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;

    await act(async () => {
      setInputValue.call(titleInput, "Production WAL Runbook");
      titleInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      setTextareaValue.call(noteInput, "Always verify backup size before swap");
      noteInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    const form = host.querySelector<HTMLFormElement>('[data-slot="bookmark-editor"]')!;
    await act(async () => {
      form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();

    expect(patchedBodies).toEqual([{
      title: "Production WAL Runbook",
      note: "Always verify backup size before swap"
    }]);
    expect(host.querySelector('[data-slot="bookmark-note"]')?.textContent).toContain("Always verify backup size before swap");
    expect(host.querySelector('[data-slot="bookmark-row-note"]')?.textContent).toContain("Always verify backup size before swap");

    // Search box filters by personal note text.
    const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Search bookmarks"]')!;
    await act(async () => {
      setInputValue.call(searchInput, "backup size");
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await settle();
    expect(host.querySelectorAll('[data-slot="bookmark-row"]')).toHaveLength(1);
    expect(host.querySelector('[data-slot="bookmark-row"]')?.textContent).toContain("Production WAL Runbook");
  } finally {
    restoreWide();
  }
});

test("compact layout lets users edit live canvas/thread/task bookmarks from row edit button without breaking direct navigation", async () => {
  const patchedBodies: Array<Record<string, unknown>> = [];
  const updatedReport: BookmarkDetailDto = {
    ...SAMPLE_REPORT,
    title: "Renamed Architecture Report",
    customTitle: true,
    note: "Share with infra team",
    body: null
  };

  useBookmarksStore.getState().replaceAll([SAMPLE_REPORT]);
  mockFetch(({ method, url, init }) => {
    if (method === "PATCH" && url.endsWith(`/api/bookmarks/${SAMPLE_REPORT.id}`)) {
      patchedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return jsonResponse({ bookmark: updatedReport });
    }
    return jsonResponse({ bookmarks: [SAMPLE_REPORT] });
  });

  const restoreNarrow = setViewportWidth(480);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <BookmarksPage />
      </MemoryRouter>
    );
    await settle();

    // Tapping row Edit opens BookmarkReader directly in edit mode even for live canvas bookmarks.
    const rowEditBtn = host.querySelector<HTMLButtonElement>('[data-slot="bookmark-row-edit"]')!;
    expect(rowEditBtn).not.toBeNull();
    await act(async () => { rowEditBtn.click(); });
    await settle();

    const editor = host.querySelector<HTMLFormElement>('[data-slot="bookmark-editor"]')!;
    expect(editor).not.toBeNull();
    const titleInput = host.querySelector<HTMLInputElement>('input[aria-label="Bookmark title"]')!;
    const noteInput = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Bookmark note"]')!;
    const setInputValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    const setTextareaValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;

    await act(async () => {
      setInputValue.call(titleInput, "Renamed Architecture Report");
      titleInput.dispatchEvent(new window.Event("input", { bubbles: true }));
      setTextareaValue.call(noteInput, "Share with infra team");
      noteInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    await act(async () => {
      editor.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
    await settle();

    expect(patchedBodies).toEqual([{ title: "Renamed Architecture Report", note: "Share with infra team" }]);
    expect(host.querySelector('[data-slot="bookmark-note"]')?.textContent).toContain("Share with infra team");
  } finally {
    restoreNarrow();
  }
});

test("re-navigating to the same ?id= after filtering resets filters and shows the requested bookmark", async () => {
  useBookmarksStore.getState().replaceAll([SAMPLE_REPLY, SAMPLE_REPORT]);
  useBookmarksStore.setState({
    details: new Map([[SAMPLE_REPLY.id, SAMPLE_REPLY_DETAIL]])
  });
  mockFetch(() => jsonResponse({ bookmarks: [SAMPLE_REPLY, SAMPLE_REPORT] }));

  let triggerNav!: (to: string) => void;
  function NavHarness() {
    const navigate = useNavigate();
    triggerNav = (to) => { void navigate(to); };
    return <BookmarksPage />;
  }

  const restoreWide = setViewportWidth(1280);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={[`/bookmarks?id=${SAMPLE_REPLY.id}`]}>
        <NavHarness />
      </MemoryRouter>
    );
    await settle();
    expect(host.querySelector('[data-slot="bookmark-reader"]')?.textContent).toContain("SQLite WAL backup rules");

    // Switch filter to Reports so the reply is hidden.
    const reportsTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((tab) => tab.textContent?.includes("Reports"))!;
    await act(async () => { reportsTab.click(); });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-reader"]')?.textContent).toContain(SAMPLE_REPORT.title);

    // Navigate again to the SAME reply ?id= (as Cmd+K does): filter must reset and show the reply.
    await act(async () => { triggerNav(`/bookmarks?id=${SAMPLE_REPLY.id}`); });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-reader"]')?.textContent).toContain("SQLite WAL backup rules");

    // Open editor via row pencil, close it, then filter Reports -> All: editor must stay closed.
    const rowPencil = host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_REPLY.id}"] [data-slot="bookmark-row-edit"]`)!;
    await act(async () => { rowPencil.click(); });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-editor"]') !== null).toBe(true);

    const closeBtn = host.querySelector<HTMLButtonElement>('[data-slot="bookmark-edit-button"]')!;
    await act(async () => { closeBtn.click(); });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-editor"]') === null).toBe(true);

    await act(async () => { reportsTab.click(); });
    await settle();
    const allTab = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((tab) => tab.textContent?.includes("All"))!;
    await act(async () => { allTab.click(); });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-editor"]') === null).toBe(true);
  } finally {
    restoreWide();
  }
});

test("BookmarksPage renders live Report, Task, and Thread bookmarks inline without duplicate kind labels, and keeps deleted fallback", async () => {
  const SAMPLE_THREAD: BookmarkDto = {
    id: "bmk_thread_1",
    kind: "thread",
    targetId: "thr_release",
    threadId: null,
    title: "Release v2.4 Checklist",
    excerpt: "Check canary metrics before promotion.",
    sourceLabel: "Thread",
    targetExists: true,
    repliedAt: null,
    hasBody: false,
    meta: "active",
    href: "/threads/thr_release",
    createdAt: "2026-12-12T07:00:00.000Z"
  };
  const DELETED_REPORT: BookmarkDto = {
    ...SAMPLE_REPORT,
    id: "bmk_canvas_deleted",
    targetId: "cnv_deleted",
    title: "Removed Report",
    targetExists: false,
    href: null
  };
  const SAMPLE_REPORT_WITH_NOTE: BookmarkDto = {
    ...SAMPLE_REPORT,
    note: Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n")
  };
  const all = [SAMPLE_REPORT_WITH_NOTE, SAMPLE_TASK, SAMPLE_THREAD, DELETED_REPORT];
  useBookmarksStore.getState().replaceAll(all);

  mockFetch(({ url, method }) => {
    if (url.endsWith("/api/bookmarks") && method === "GET") {
      return jsonResponse({ bookmarks: all });
    }
    if (url.endsWith(`/api/canvas/${SAMPLE_REPORT.targetId}`) && method === "GET") {
      return jsonResponse({
        canvas: {
          id: SAMPLE_REPORT.targetId,
          kind: "report",
          title: SAMPLE_REPORT.title,
          html: "<h1>Latency Summary</h1><p>p99 is 180ms</p>",
          markdown: "# Latency Summary\n\np99 is 180ms",
          contentRevision: 2,
          workerId: null,
          workerName: null,
          projectId: null,
          projectName: null,
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z"
        }
      });
    }
    if (url.endsWith(`/api/task-board/tasks/${SAMPLE_TASK.targetId}`) && method === "GET") {
      return jsonResponse({
        task: {
          id: SAMPLE_TASK.targetId,
          title: SAMPLE_TASK.title,
          description: "Full inline task description for verification.",
          status: "in_progress",
          priority: "high",
          dueAt: null,
          labels: [],
          result: null,
          resultAt: null,
          threads: [],
          unreadForOwner: false,
          deletedAt: null,
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:30:00.000Z",
          entries: []
        }
      });
    }
    if (url.includes(`/api/task-board/tasks/${SAMPLE_TASK.targetId}/opened`) && method === "POST") {
      return jsonResponse({ ok: true });
    }
    if (url.includes(`/api/agents/threads/${SAMPLE_THREAD.targetId}`) && method === "GET") {
      return jsonResponse({
        thread: { id: SAMPLE_THREAD.targetId },
        messages: [
          {
            id: "m1",
            threadId: SAMPLE_THREAD.targetId,
            seq: 1,
            role: "user",
            source: "user",
            content: { type: "text", text: "Run the canary checklist before promoting v2.4." },
            createdAt: "2026-12-12T06:55:00.000Z"
          },
          {
            id: "m2",
            threadId: SAMPLE_THREAD.targetId,
            seq: 2,
            role: "assistant",
            source: "self",
            content: { type: "assistant", text: "Canary metrics are green and rollback guards are verified." },
            createdAt: "2026-12-12T06:56:00.000Z"
          },
          {
            id: "m3",
            threadId: SAMPLE_THREAD.targetId,
            seq: 3,
            role: "user",
            source: "user",
            content: { type: "text", text: "Unanswered follow-up should not expose Delete in read-only bookmark preview." },
            createdAt: "2026-12-12T06:57:00.000Z"
          }
        ],
        hasMore: false,
        contextUsage: null,
        activeWake: null,
        monitors: [],
        monitorsRevision: null,
        readAt: null
      });
    }
    return jsonResponse({ ok: true });
  });

  const restoreViewport = setViewportWidth(1280);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <BookmarksPage />
      </MemoryRouter>
    );
    await settle();

    // 1. Live Report bookmark renders inline CanvasView without placeholder text or duplicate "Report" sourceLabel,
    // and caps tall multiline notes with its own scroll so inline content remains visible.
    const reportReader = host.querySelector('[data-slot="bookmark-reader"]')!;
    expect(reportReader.querySelector('[data-slot="bookmark-inline-canvas"] [data-slot="canvas-view"]') !== null).toBe(true);
    expect(reportReader.textContent).not.toContain("Saved report bookmark.");
    const noteEl = reportReader.querySelector<HTMLElement>('[data-slot="bookmark-note"]')!;
    expect(noteEl.className).toContain("max-h-32");
    expect(noteEl.className).toContain("overflow-y-auto");
    const reportRow = host.querySelector(`[data-bookmark-id="${SAMPLE_REPORT.id}"]`)!;
    expect(reportRow.textContent?.match(/Report/g)?.length).toBe(2); // badge + title ("Latency Benchmark Report"), no extra sourceLabel

    // 2. Live Task bookmark renders interactive TaskDetail without a duplicate <header>, even on cold task store load.
    const taskBtn = host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_TASK.id}"] button`)!;
    await act(async () => { taskBtn.click(); });
    await settle();
    const taskInline = host.querySelector('[data-slot="bookmark-inline-task"]')!;
    expect(taskInline.querySelector('[data-slot="task-detail"]') !== null).toBe(true);
    expect(taskInline.querySelector('[data-slot="task-detail"] header') === null).toBe(true);
    expect(taskInline.textContent).toContain("Full inline task description for verification.");
    const taskRow = host.querySelector(`[data-bookmark-id="${SAMPLE_TASK.id}"]`)!;
    expect(taskRow.textContent).not.toContain("Task · In progress");
    expect(taskRow.textContent).toContain("In progress");

    // 3. Live Thread bookmark renders read-only ChatConversation without composer or delete-message action.
    const threadBtn = host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_THREAD.id}"] button`)!;
    await act(async () => { threadBtn.click(); });
    await settle();
    const threadInline = host.querySelector('[data-slot="bookmark-inline-thread"]')!;
    expect(threadInline.textContent).toContain("Canary metrics are green and rollback guards are verified.");
    expect(threadInline.textContent).toContain("Read-only bookmark preview — open the thread to reply.");
    expect(threadInline.querySelector("textarea") === null).toBe(true);
    expect(threadInline.querySelector('[aria-label="Delete message"]') === null).toBe(true);

    // 4. Deleted non-reply bookmark shows deleted notice instead of mounting inline target view.
    const deletedBtn = host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${DELETED_REPORT.id}"] button`)!;
    await act(async () => { deletedBtn.click(); });
    await settle();
    const deletedReader = host.querySelector('[data-slot="bookmark-reader"]')!;
    expect(deletedReader.querySelector('[data-slot="bookmark-inline-canvas"]') === null).toBe(true);
    expect(deletedReader.textContent).toContain("This report was deleted.");

    // 5. Positive control: the exact same unanswered user message DOES offer Delete in an editable conversation.
    const editable = await mountAsync(
      <MemoryRouter initialEntries={[`/threads/${SAMPLE_THREAD.targetId}`]}>
        <ChatConversation scope={{ type: "manager", threadId: SAMPLE_THREAD.targetId }} />
      </MemoryRouter>
    );
    await settle();
    expect(editable.host.querySelector('[aria-label="Delete message"]') !== null).toBe(true);
  } finally {
    restoreViewport();
  }
});

test("wide Bookmarks lifts filter tabs and search into PaneHeaderActions, shows split summary head, aligns Open as outline, and guards IME Escape", async () => {
  useBookmarksStore.getState().replaceAll([SAMPLE_REPLY, SAMPLE_REPORT, SAMPLE_TASK]);
  useBookmarksStore.setState({ details: new Map([[SAMPLE_REPLY.id, SAMPLE_REPLY_DETAIL]]) });
  mockFetch(({ url, method }) => {
    if (url.endsWith("/api/bookmarks") && method === "GET") {
      return jsonResponse({ bookmarks: [SAMPLE_REPLY, SAMPLE_REPORT, SAMPLE_TASK] });
    }
    return jsonResponse({ bookmark: SAMPLE_REPLY_DETAIL });
  });

  // Wide desktop (1440px -> 1200px estimated container >= 1160px):
  // kind tabs + search lift into PaneHeaderActions with no sub-toolbar.
  const restoreWide = setViewportWidth(1440);
  try {
    const wide = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <PaneHeaderSlotsProvider>
          <PaneHeaderTitleSlot />
          <PaneHeaderActionsSlot />
          <BookmarksPage />
        </PaneHeaderSlotsProvider>
      </MemoryRouter>
    );
    await settle();
    expect(wide.host.querySelector('[data-slot="bookmarks-toolbar"]') === null).toBe(true);
    expect(wide.host.querySelector('[data-slot="pane-actions"] [role="tablist"]') !== null).toBe(true);
    expect(wide.host.querySelector('[data-slot="pane-actions"] input[aria-label="Search bookmarks"]') !== null).toBe(true);
    expect(wide.host.querySelector('[data-slot="bookmarks-split-head"] [data-slot="bookmarks-summary"]')?.textContent).toBe("3 bookmarks");
    expect(wide.host.querySelector('[data-slot="bookmark-open-target"]')?.getAttribute("data-variant")).toBe("outline");

    // IME composing Escape preserves search text; normal Escape clears it.
    const search = wide.host.querySelector<HTMLInputElement>('input[aria-label="Search bookmarks"]')!;
    const setInputValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setInputValue.call(search, "backup");
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
    expect(search.value).toBe("backup");
    act(() => {
      search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(search.value).toBe("backup");
    act(() => {
      search.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(search.value).toBe("");
    wide.unmount();

    // Medium split desktop (1200px -> 960px estimated container: >= 896 split, < 1160 inline header):
    // keeps split layout while dropping filters to the compact sub-toolbar.
    const restoreMedium = setViewportWidth(1200);
    try {
      const medium = await mountAsync(
        <MemoryRouter initialEntries={["/bookmarks"]}>
          <PaneHeaderSlotsProvider>
            <PaneHeaderTitleSlot />
            <PaneHeaderActionsSlot />
            <BookmarksPage />
          </PaneHeaderSlotsProvider>
        </MemoryRouter>
      );
      await settle();
      expect(medium.host.querySelector('[data-slot="bookmarks-page"]')?.getAttribute("data-layout")).toBe("split");
      expect(medium.host.querySelector('[data-slot="bookmarks-toolbar"]') !== null).toBe(true);
      expect(medium.host.querySelector('[data-slot="pane-actions"] input[aria-label="Search bookmarks"]') === null).toBe(true);
      medium.unmount();
    } finally {
      restoreMedium();
    }
  } finally {
    restoreWide();
  }
});

test("BookmarkReader offers Mention for live report, task, and open manager thread bookmarks (not replies or archived threads) and routes to Personal agent", async () => {
  const OPEN_THREAD_BOOKMARK: BookmarkDto = {
    id: "bmk_thread_open",
    kind: "thread",
    targetId: "thr_open_1",
    threadId: "thr_open_1",
    title: "Release coordination",
    excerpt: "",
    sourceLabel: "Thread",
    targetExists: true,
    repliedAt: null,
    hasBody: false,
    meta: null,
    href: "/threads/thr_open_1",
    createdAt: "2026-12-12T07:00:00.000Z"
  };
  const ARCHIVED_THREAD_BOOKMARK: BookmarkDto = {
    ...OPEN_THREAD_BOOKMARK,
    id: "bmk_thread_archived",
    targetId: "thr_arch_1",
    threadId: "thr_arch_1",
    title: "Old thread",
    meta: "archived",
    href: "/threads/thr_arch_1"
  };
  usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Nova" } as never });
  useManagerThreadsStore.setState({
    threads: new Map([["thr_open_1", { id: "thr_open_1", title: "Release coordination", questions: [] } as never]]),
    archived: [{ id: "thr_arch_1", title: "Old thread", archivedAt: "2026-12-10T00:00:00.000Z" } as never]
  });
  // Stale lastNonCanvasPath pointing at an archived thread must NOT hijack Desk Bookmarks away from Personal agent.
  window.sessionStorage.setItem("mandate.lastNonCanvasPath", "/threads/thr_arch_1");

  mockFetch(({ url }) => {
    if (url.endsWith("/api/bookmarks")) {
      return jsonResponse({ bookmarks: [SAMPLE_REPORT, SAMPLE_TASK, OPEN_THREAD_BOOKMARK, ARCHIVED_THREAD_BOOKMARK, SAMPLE_REPLY] });
    }
    if (url.endsWith(`/api/bookmarks/${SAMPLE_REPLY.id}`)) {
      return jsonResponse({ bookmark: SAMPLE_REPLY_DETAIL });
    }
    if (url.includes("/api/agents/threads/")) {
      return jsonResponse({
        thread: { id: "thr_open_1" },
        messages: [],
        hasMore: false,
        contextUsage: null,
        activeWake: null,
        monitors: [],
        monitorsRevision: null,
        readAt: null
      });
    }
    if (url.includes("/api/canvases/cnv_1")) {
      return jsonResponse({
        canvas: {
          id: "cnv_1",
          title: "Latency Benchmark Report",
          kind: "report",
          html: "<p>Benchmark</p>",
          contentRevision: 1,
          scope: "personal",
          scopeId: "main",
          createdAt: "2026-12-12T09:00:00.000Z",
          updatedAt: "2026-12-12T09:00:00.000Z"
        }
      });
    }
    return jsonResponse({ ok: true });
  });

  let currentPath = "";
  function PathProbe() {
    currentPath = useLocation().pathname;
    return null;
  }

  const restoreWide = setViewportWidth(1280);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <BookmarksPage />
        <PathProbe />
      </MemoryRouter>
    );
    await settle();

    // Selected bookmark #1 is SAMPLE_REPORT -> Mention button is present.
    const reportMentionBtn = host.querySelector<HTMLButtonElement>('[data-slot="bookmark-mention-button"]');
    expect(reportMentionBtn !== null).toBe(true);
    expect(reportMentionBtn?.title).toBe("Mention in Nova");

    // Select reply -> no Mention button.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_REPLY.id}"] button`)!.click();
    });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-mention-button"]') === null).toBe(true);

    // Select archived thread -> no Mention button.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${ARCHIVED_THREAD_BOOKMARK.id}"] button`)!.click();
    });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-mention-button"]') === null).toBe(true);

    // Select open manager thread -> Mention button is present.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${OPEN_THREAD_BOOKMARK.id}"] button`)!.click();
    });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-mention-button"]') !== null).toBe(true);

    // Select report again and click Mention -> queues mention for Personal agent and navigates to /agent.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_REPORT.id}"] button`)!.click();
    });
    await settle();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-slot="bookmark-mention-button"]')!.click();
    });
    await settle();

    expect(currentPath).toBe("/agent");
    expect(useComposerMentionRequests.getState().byDraft["personal:thr_personal"]?.mention).toEqual({
      kind: "canvas",
      id: "cnv_1",
      label: "Latency Benchmark Report"
    });
  } finally {
    restoreWide();
  }
});

test("BookmarkReader offers Open in Nova for live canvas bookmarks only and opens the canvas tab on /agent", async () => {
  usePersonalAgentStore.setState({ agent: { threadId: "thr_personal", named: true, name: "Nova" } as never });
  useAgentPageUi.setState({ open: false, active: "page", tabs: [], narrow: false, narrowView: "chat" });
  const DELETED_REPORT: BookmarkDto = {
    ...SAMPLE_REPORT,
    id: "bmk_deleted_report",
    targetId: "cnv_gone",
    title: "Deleted Report",
    targetExists: false,
    href: null
  };
  useBookmarksStore.setState({ items: [SAMPLE_REPORT, SAMPLE_REPLY, DELETED_REPORT] });

  mockFetch((call) => {
    if (call.url.includes("/api/canvas/cnv_1")) {
      return jsonResponse({
        canvas: {
          id: "cnv_1",
          title: "Latency Benchmark Report",
          kind: "report",
          html: "<p>body</p>",
          contentRevision: 1,
          scope: "manager",
          scopeId: null,
          threadId: "thr_1",
          createdAt: "2026-12-12T08:00:00.000Z",
          updatedAt: "2026-12-12T08:00:00.000Z"
        }
      });
    }
    return jsonResponse({ ok: true });
  });

  let currentPath = "";
  function PathProbe() {
    currentPath = useLocation().pathname;
    return null;
  }

  const restoreWide = setViewportWidth(1280);
  try {
    const { host } = await mountAsync(
      <MemoryRouter initialEntries={["/bookmarks"]}>
        <BookmarksPage />
        <PathProbe />
      </MemoryRouter>
    );
    await settle();

    // Live canvas bookmark shows Open in Nova.
    const openBtn = host.querySelector<HTMLButtonElement>('[data-slot="bookmark-open-in-agent"]');
    expect(openBtn !== null).toBe(true);
    expect(openBtn?.textContent?.trim()).toBe("Open in Nova");

    // Reply bookmark hides it.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_REPLY.id}"] button`)!.click();
    });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-open-in-agent"]') === null).toBe(true);

    // Deleted canvas bookmark hides it.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${DELETED_REPORT.id}"] button`)!.click();
    });
    await settle();
    expect(host.querySelector('[data-slot="bookmark-open-in-agent"]') === null).toBe(true);

    // Back to live canvas bookmark and click Open in Nova.
    act(() => {
      host.querySelector<HTMLButtonElement>(`[data-bookmark-id="${SAMPLE_REPORT.id}"] button`)!.click();
    });
    await settle();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-slot="bookmark-open-in-agent"]')!.click();
    });
    await settle();

    expect(currentPath).toBe("/agent");
    const ui = useAgentPageUi.getState();
    expect(ui.open).toBe(true);
    expect(ui.active).toBe(canvasTabId("cnv_1"));
    expect(ui.narrowView).toBe("side");
  } finally {
    restoreWide();
  }
});
