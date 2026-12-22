import { afterEach, expect, test } from "bun:test";
import { Activity, act } from "react";
import { MemoryRouter } from "react-router";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import { WorkerView } from "@/routes/window/WorkerView";
import type { Project, ProjectWorker } from "@/store/projects";
import {
  MAX_CACHED_SCOPES,
  newThreadState,
  pinChatScope,
  scopeKey,
  useAgentChatStore,
  type AgentMessage,
  type ThreadState
} from "@/store/agent-chat";
import { useBookmarksStore } from "@/store/bookmarks";
import { API_PATHS } from "@shared/api-contracts";
import type { BookmarkDto } from "@shared/api/bookmarks";
import { runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle } from "../helpers/mount.js";
import { stub } from "../helpers/typed.js";

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map(), dutyMarks: new Map(), wholeHeld: new Map() });
  useBookmarksStore.setState({ items: null, byKey: new Map(), details: new Map() });
});

const AT = "2026-12-21T12:00:00.000Z";

function assistantMessage(threadId: string, seq: number, text: string): AgentMessage {
  return {
    id: `${threadId}_m${seq}`,
    threadId,
    seq,
    role: "assistant",
    source: "self",
    sourceThreadId: null,
    wakeId: `w_${seq}`,
    createdAt: AT,
    content: { type: "assistant", text }
  };
}

test("ensureThreadLoaded fires a single page request for a bound thread when SSE stays steady", async () => {
  const urls: string[] = [];
  mockFetch((call) => {
    urls.push(call.url);
    return jsonResponse({
      thread: { id: "thr_single" },
      messages: [assistantMessage("thr_single", 1, "Hello")],
      hasMore: false,
      contextUsage: null,
      activeWake: null,
      monitors: null,
      monitorsRevision: null,
      readAt: AT
    });
  });

  await useAgentChatStore.getState().ensureThreadLoaded({ type: "manager", threadId: "thr_single" });
  await settle(20);

  expect(urls).toHaveLength(1);
  expect(urls[0]).not.toContain("since=");
});

test("ensureThreadLoaded evicts least-recently-used unpinned scopes beyond MAX_CACHED_SCOPES while preserving pinned scopes", async () => {
  mockFetch((call) => {
    const match = call.url.match(/\/threads\/([^/?]+)/);
    const id = match?.[1] ?? "thr_unknown";
    return jsonResponse({
      thread: { id },
      messages: [assistantMessage(id, 1, `Reply ${id}`)],
      hasMore: false,
      contextUsage: null,
      activeWake: null,
      monitors: null,
      monitorsRevision: null,
      readAt: AT
    });
  });

  const pinnedScope = { type: "manager" as const, threadId: "thr_0" };
  const unpin = pinChatScope(pinnedScope);
  try {
    const total = MAX_CACHED_SCOPES + 4;
    for (let i = 0; i < total; i += 1) {
      await useAgentChatStore.getState().ensureThreadLoaded({ type: "manager", threadId: `thr_${i}` });
    }
    const map = useAgentChatStore.getState().threadsByScope;
    expect(map.size).toBeLessThanOrEqual(MAX_CACHED_SCOPES);
    expect(map.has(scopeKey(pinnedScope))).toBe(true);
    expect(map.has(scopeKey({ type: "manager", threadId: "thr_1" }))).toBe(false);
    expect(map.has(scopeKey({ type: "manager", threadId: `thr_${total - 1}` }))).toBe(true);
  } finally {
    unpin();
  }
});

test("ChatMessageList memo skips re-rendering on contextUsage-only ThreadState updates", async () => {
  let messageReads = 0;
  const trackedMessages = new Proxy([assistantMessage("thr_memo", 1, "Working on it.")], {
    get(target, prop, receiver) {
      if (prop === "length" || prop === "map") messageReads += 1;
      return Reflect.get(target, prop, receiver);
    }
  });
  const baseThread: ThreadState = {
    ...newThreadState(),
    threadId: "thr_memo",
    loaded: true,
    messages: trackedMessages,
    oldestSeqLoaded: 1
  };
  const onLoadOlder = async () => {};
  const view = await mountAsync(
    <ChatMessageList thread={baseThread} onLoadOlder={onLoadOlder} />
  );
  await settle();
  expect(messageReads).toBeGreaterThan(0);
  const readsAfterMount = messageReads;

  // Replace ThreadState with only contextUsage changed (typical per-step SSE event).
  const updatedUsageThread: ThreadState = {
    ...baseThread,
    contextUsage: {
      inputTokens: 42_000,
      budgetTokens: 160_000,
      updatedAt: AT
    }
  };
  await act(async () => {
    view.rerender(<ChatMessageList thread={updatedUsageThread} onLoadOlder={onLoadOlder} />);
  });
  expect(messageReads).toBe(readsAfterMount);

  // Changing messages DOES re-render ChatMessageList.
  const nextMessages = [assistantMessage("thr_memo", 1, "Working on it."), assistantMessage("thr_memo", 2, "Done.")];
  await act(async () => {
    view.rerender(<ChatMessageList thread={{ ...updatedUsageThread, messages: nextMessages }} onLoadOlder={onLoadOlder} />);
  });
  expect(view.host.textContent).toContain("Done.");
});

test("useBookmarksStore coalesces rapid SSE refresh bursts into a single GET /api/bookmarks", async () => {
  let fetches = 0;
  const item = stub<BookmarkDto>({
    id: "bm_1",
    kind: "thread",
    targetId: "thr_bm",
    title: "Bookmark",
    threadId: "thr_bm",
    createdAt: AT
  });
  useBookmarksStore.getState().replaceAll([item]);
  mockFetch(() => {
    fetches += 1;
    return jsonResponse({ bookmarks: [item] });
  });

  for (let i = 0; i < 8; i += 1) {
    useBookmarksStore.getState().refreshIfAffected("thread", "thr_bm");
  }
  await settle(80);
  expect(fetches).toBe(1);
});

test("useBookmarksStore runs a trailing refresh when refreshIfAffected arrives during an in-flight load", async () => {
  const initial = stub<BookmarkDto>({
    id: "bm_inflight",
    kind: "thread",
    targetId: "thr_bm_2",
    title: "Old title",
    threadId: "thr_bm_2",
    createdAt: AT
  });
  const updated = { ...initial, title: "Updated title" };
  useBookmarksStore.getState().replaceAll([initial]);

  let calls = 0;
  let releaseFirst!: () => void;
  const firstResponse = new Promise<Response>((resolve) => {
    releaseFirst = () => resolve(jsonResponse({ bookmarks: [initial] }));
  });
  mockFetch(() => {
    calls += 1;
    if (calls === 1) return firstResponse;
    return jsonResponse({ bookmarks: [updated] });
  });

  const loadPromise = useBookmarksStore.getState().load();
  // Target changes while the first GET is still pending.
  useBookmarksStore.getState().refreshIfAffected("thread", "thr_bm_2");
  useBookmarksStore.getState().refreshIfAffected("thread", "thr_bm_2");

  releaseFirst();
  await loadPromise;
  await settle(20);

  expect(calls).toBe(2);
  expect(useBookmarksStore.getState().items?.[0]?.title).toBe("Updated title");
});

test("WorkerView mounted on a non-chat tab pins its worker scope against LRU eviction", async () => {
  const workerBase = API_PATHS.agentWorker("w_pinned");
  mockFetch((call) => {
    if (call.url.includes(workerBase)) {
      return jsonResponse({
        thread: { id: "thr_worker_pinned" },
        messages: [assistantMessage("thr_worker_pinned", 1, "Ready")],
        hasMore: false,
        contextUsage: { inputTokens: 12_000, budgetTokens: 100_000, updatedAt: AT },
        activeWake: null,
        monitors: null,
        monitorsRevision: null,
        readAt: AT
      });
    }
    if (call.url.includes("/threads/")) {
      const id = call.url.match(/\/threads\/([^/?]+)/)?.[1] ?? "thr_other";
      return jsonResponse({
        thread: { id },
        messages: [assistantMessage(id, 1, "Other")],
        hasMore: false,
        contextUsage: null,
        activeWake: null,
        monitors: null,
        monitorsRevision: null,
        readAt: AT
      });
    }
    return jsonResponse({ canvases: [], plan: null });
  });

  const project = stub<Project>({
    id: "proj_1",
    name: "Demo",
    tmuxSessionName: "demo",
    isGit: false,
    gitRemote: null
  });
  const worker = stub<ProjectWorker>({
    id: "w_pinned",
    name: "worker-1",
    tmuxWindowName: "worker-1",
    branch: null
  });

  await mountAsync(
    <MemoryRouter>
      <WorkerView project={project} worker={worker} tab="plan" onTabChange={() => {}} />
    </MemoryRouter>
  );
  await settle(20);

  const workerKey = scopeKey({ type: "worker", workerId: "w_pinned" });
  expect(useAgentChatStore.getState().threadsByScope.has(workerKey)).toBe(true);

  for (let i = 0; i < MAX_CACHED_SCOPES + 2; i += 1) {
    await useAgentChatStore.getState().ensureThreadLoaded({ type: "manager", threadId: `thr_overflow_${i}` });
  }

  const kept = useAgentChatStore.getState().threadsByScope.get(workerKey);
  expect(kept?.threadId).toBe("thr_worker_pinned");
  expect(kept?.contextUsage?.inputTokens).toBe(12_000);
});

test("ensureThreadLoaded preserves newer SSE contextUsage that arrives during initial page fetch", async () => {
  let resolvePage!: () => void;
  const pendingPage = new Promise<Response>((resolve) => {
    resolvePage = () => resolve(jsonResponse({
      thread: { id: "thr_usage_race" },
      messages: [assistantMessage("thr_usage_race", 1, "Working")],
      hasMore: false,
      contextUsage: { inputTokens: 10_000, budgetTokens: 100_000, updatedAt: "2026-12-21T12:00:00.000Z" },
      activeWake: null,
      monitors: null,
      monitorsRevision: null,
      readAt: AT
    }));
  });
  mockFetch(() => pendingPage);

  const loadPromise = useAgentChatStore.getState().ensureThreadLoaded({ type: "manager", threadId: "thr_usage_race" });
  // While the initial page request is in flight, SSE delivers the final wake usage.
  useAgentChatStore.getState().onWakeFinished("thr_usage_race", "wake_1", {
    inputTokens: 55_000,
    budgetTokens: 100_000,
    updatedAt: "2026-12-21T12:01:00.000Z"
  });

  resolvePage();
  await loadPromise;
  await settle(20);

  const thread = useAgentChatStore.getState().threadsByScope.get(scopeKey({ type: "manager", threadId: "thr_usage_race" }));
  expect(thread?.contextUsage?.inputTokens).toBe(55_000);
});

test("ChatConversation keeps its scope pinned across React Activity hides and releases once unmounted", async () => {
  mockFetch((call) => {
    const id = call.url.match(/\/threads\/([^/?]+)/)?.[1] ?? "thr_activity";
    return jsonResponse({
      thread: { id },
      messages: [assistantMessage(id, 1, `Reply for ${id}`)],
      hasMore: false,
      contextUsage: null,
      activeWake: null,
      monitors: null,
      monitorsRevision: null,
      readAt: AT
    });
  });

  const personalScope = { type: "personal" as const, threadId: "thr_kept_activity" };
  const personalKey = scopeKey(personalScope);
  const tree = (mode: "visible" | "hidden") => (
    <MemoryRouter>
      <Activity mode={mode}>
        <ChatConversation scope={personalScope} />
      </Activity>
    </MemoryRouter>
  );

  const view = await mountAsync(tree("visible"));
  await settle(20);
  const initialRow = view.host.querySelector('[data-slot="transcript-row"]');
  expect(initialRow !== null).toBe(true);
  expect(useAgentChatStore.getState().threadsByScope.has(personalKey)).toBe(true);

  // Hiding via Activity tears down effects without unmounting; LRU must not evict the kept scope.
  await act(async () => {
    view.rerender(tree("hidden"));
  });
  await settle(10);
  await act(async () => {
    for (let i = 0; i < MAX_CACHED_SCOPES + 2; i += 1) {
      await useAgentChatStore.getState().ensureThreadLoaded({ type: "manager", threadId: `thr_hidden_overflow_${i}` });
    }
  });
  expect(useAgentChatStore.getState().threadsByScope.has(personalKey)).toBe(true);

  // Revealing restores the exact same retained transcript DOM node without remounting.
  await act(async () => {
    view.rerender(tree("visible"));
  });
  await settle(10);
  expect(view.host.querySelector('[data-slot="transcript-row"]') === initialRow).toBe(true);

  // Unmounting while hidden must not leak the pin: subsequent overflow can evict it.
  await act(async () => {
    view.rerender(tree("hidden"));
  });
  await settle(10);
  await act(async () => {
    view.unmount();
  });
  await settle(10);
  await act(async () => {
    for (let i = 0; i < MAX_CACHED_SCOPES + 2; i += 1) {
      await useAgentChatStore.getState().ensureThreadLoaded({ type: "manager", threadId: `thr_after_unmount_${i}` });
    }
  });
  expect(useAgentChatStore.getState().threadsByScope.has(personalKey)).toBe(false);
});
