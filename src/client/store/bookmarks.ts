import { create } from "zustand";
import { api } from "@/lib/api-paths";
import type {
  BookmarkDetailDto,
  BookmarkDetailResponse,
  BookmarkDto,
  BookmarkKind,
  BookmarksListResponse,
  CreateBookmarkBody,
  UpdateBookmarkBody
} from "@shared/api/bookmarks";

export function bookmarkKey(kind: BookmarkKind, targetId: string): string {
  return `${kind}:${targetId}`;
}

function indexByKey(items: readonly BookmarkDto[]): Map<string, BookmarkDto> {
  return new Map(items.map((item) => [bookmarkKey(item.kind, item.targetId), item]));
}

function toListItem(detail: BookmarkDetailDto): BookmarkDto {
  const { body: _body, ...rest } = detail;
  return rest;
}

async function readJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

interface BookmarksState {
  /** Saved bookmarks, newest first; null until the first SSE push or fetch arrives. */
  items: BookmarkDto[] | null;
  /** O(1) lookup by `${kind}:${targetId}` for menus and indicators across the app. */
  byKey: Map<string, BookmarkDto>;
  /** Cached full details (including Markdown reply snapshots) by bookmark id. */
  details: Map<string, BookmarkDetailDto>;
  replaceAll(items: BookmarkDto[]): void;
  load(): Promise<BookmarkDto[]>;
  /** Refreshes metadata in the background if any saved bookmark references the changed target. */
  refreshIfAffected(kind: "canvas" | "thread" | "task", targetId: string): void;
  /** Refreshes metadata in the background if any saved bookmark has the given kind. */
  refreshIfHasKind(kind: BookmarkKind): void;
  /** Refreshes metadata in the background if any bookmarks are saved (e.g. cascading thread deletion). */
  refreshIfNonEmpty(): void;
  fetchDetail(id: string): Promise<BookmarkDetailDto>;
  save(body: CreateBookmarkBody): Promise<BookmarkDetailDto>;
  update(id: string, body: UpdateBookmarkBody): Promise<BookmarkDetailDto>;
  remove(id: string): Promise<void>;
}

// Separate counters:
// - `mutationRevision` / `loadSeq` / `appliedLoadSeq`: protect `load()` from overwriting newer mutations or newer loads.
// - `sseRevision` + per-target `keyRevisions`: prevent a delayed save/remove from stomping newer state for the same
//   bookmark while allowing concurrent saves/deletes of different bookmarks to both apply cleanly.
let mutationRevision = 0;
let sseRevision = 0;
let loadSeq = 0;
let appliedLoadSeq = 0;
let refreshScheduled = false;
let refreshVersion = 0;
let appliedRefreshVersion = 0;
let inFlightLoad: Promise<BookmarkDto[]> | null = null;
let inFlightLoadMutationRev = -1;
let inFlightLoadRefreshVersion = -1;
let lastAppliedJson: string | null = null;
const keyRevisions = new Map<string, number>();

export const useBookmarksStore = create<BookmarksState>()((set, get) => {
  const applyList = (items: BookmarkDto[]) => {
    const json = JSON.stringify(items);
    if (get().items !== null && json === lastAppliedJson) return;
    lastAppliedJson = json;
    set((state) => {
      const validIds = new Set(items.map((item) => item.id));
      const details = new Map<string, BookmarkDetailDto>();
      for (const [id, detail] of state.details) {
        if (!validIds.has(id)) continue;
        const fresh = items.find((item) => item.id === id);
        details.set(id, fresh ? { ...fresh, body: detail.body } : detail);
      }
      return { items, byKey: indexByKey(items), details };
    });
  };

  const queueRefresh = () => {
    if (inFlightLoad || refreshScheduled) return;
    refreshScheduled = true;
    queueMicrotask(() => {
      if (!refreshScheduled) return;
      refreshScheduled = false;
      if (inFlightLoad) return;
      void get().load().catch(() => {});
    });
  };

  const scheduleRefresh = () => {
    refreshVersion += 1;
    queueRefresh();
  };

  return {
    items: null,
    byKey: new Map(),
    details: new Map(),

    replaceAll: (items) => {
      refreshScheduled = false;
      appliedRefreshVersion = refreshVersion;
      mutationRevision += 1;
      sseRevision += 1;
      appliedLoadSeq = loadSeq;
      keyRevisions.clear();
      applyList(items);
    },

    load: async () => {
      if (
        inFlightLoad &&
        inFlightLoadMutationRev === mutationRevision &&
        inFlightLoadRefreshVersion >= refreshVersion
      ) {
        return inFlightLoad;
      }
      const startedMutationRev = mutationRevision;
      const startedRefreshVersion = refreshVersion;
      const myLoadSeq = ++loadSeq;
      const req = (async () => {
        const res = await fetch(api.bookmarks);
        const data = await readJson<BookmarksListResponse>(res);
        if (mutationRevision === startedMutationRev && myLoadSeq > appliedLoadSeq) {
          appliedLoadSeq = myLoadSeq;
          applyList(data.bookmarks);
        }
        return data.bookmarks;
      })();
      inFlightLoad = req;
      inFlightLoadMutationRev = startedMutationRev;
      inFlightLoadRefreshVersion = startedRefreshVersion;
      try {
        return await req;
      } finally {
        if (inFlightLoad === req) {
          inFlightLoad = null;
          if (refreshVersion > Math.max(startedRefreshVersion, appliedRefreshVersion)) {
            queueRefresh();
          }
        }
      }
    },

    refreshIfAffected: (kind, targetId) => {
      const state = get();
      if (!state.items || state.items.length === 0) return;
      const direct = state.byKey.has(bookmarkKey(kind, targetId));
      const replyInThread = kind === "thread" && state.items.some((item) => item.kind === "reply" && item.threadId === targetId);
      if (!direct && !replyInThread) return;
      scheduleRefresh();
    },

    refreshIfHasKind: (kind) => {
      const state = get();
      if (!state.items || state.items.length === 0) return;
      const matches = state.items.some((item) => item.kind === kind || (kind === "thread" && item.kind === "reply"));
      if (!matches) return;
      scheduleRefresh();
    },

    refreshIfNonEmpty: () => {
      const state = get();
      if (!state.items || state.items.length === 0) return;
      scheduleRefresh();
    },

    fetchDetail: async (id) => {
      const res = await fetch(api.bookmarkById(id));
      const data = await readJson<BookmarkDetailResponse>(res);
      set((state) => {
        const details = new Map(state.details);
        details.set(data.bookmark.id, data.bookmark);
        return { details };
      });
      return data.bookmark;
    },

    save: async (body) => {
      const key = bookmarkKey(body.kind, body.targetId);
      const startedSseRev = sseRevision;
      const startedKeyRev = keyRevisions.get(key) ?? 0;
      const res = await fetch(api.bookmarks, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const data = await readJson<BookmarkDetailResponse>(res);
      const saved = data.bookmark;
      if (sseRevision === startedSseRev && (keyRevisions.get(key) ?? 0) === startedKeyRev) {
        mutationRevision += 1;
        appliedLoadSeq = loadSeq;
        keyRevisions.set(key, startedKeyRev + 1);
        set((state) => {
          const listItem = toListItem(saved);
          const rest = (state.items ?? []).filter((item) => item.id !== saved.id);
          const items = [listItem, ...rest];
          lastAppliedJson = JSON.stringify(items);
          const details = new Map(state.details);
          details.set(saved.id, saved);
          return { items, byKey: indexByKey(items), details };
        });
      } else {
        // Newer SSE snapshot or same-target mutation arrived while POST was in flight;
        // never resurrect a removed bookmark, only populate the detail cache if still present.
        set((state) => {
          if (!state.items?.some((item) => item.id === saved.id)) return {};
          const details = new Map(state.details);
          details.set(saved.id, saved);
          return { details };
        });
      }
      return saved;
    },

    update: async (id, body) => {
      const existing = get().items?.find((item) => item.id === id) ?? null;
      const key = existing ? bookmarkKey(existing.kind, existing.targetId) : `id:${id}`;
      const startedSseRev = sseRevision;
      const startedKeyRev = keyRevisions.get(key) ?? 0;
      const res = await fetch(api.bookmarkById(id), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      });
      const data = await readJson<BookmarkDetailResponse>(res);
      const updated = data.bookmark;
      if (sseRevision === startedSseRev && (keyRevisions.get(key) ?? 0) === startedKeyRev) {
        mutationRevision += 1;
        appliedLoadSeq = loadSeq;
        keyRevisions.set(key, startedKeyRev + 1);
        set((state) => {
          const listItem = toListItem(updated);
          const items = (state.items ?? []).map((item) => (item.id === updated.id ? listItem : item));
          lastAppliedJson = JSON.stringify(items);
          const details = new Map(state.details);
          details.set(updated.id, updated);
          return { items, byKey: indexByKey(items), details };
        });
      } else {
        set((state) => {
          if (!state.items?.some((item) => item.id === updated.id)) return {};
          const details = new Map(state.details);
          details.set(updated.id, updated);
          return { details };
        });
      }
      return updated;
    },

    remove: async (id) => {
      const existing = get().items?.find((item) => item.id === id) ?? null;
      const key = existing ? bookmarkKey(existing.kind, existing.targetId) : `id:${id}`;
      const startedSseRev = sseRevision;
      const startedKeyRev = keyRevisions.get(key) ?? 0;
      const res = await fetch(api.bookmarkById(id), { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        await readJson<unknown>(res);
      }
      if (sseRevision === startedSseRev && (keyRevisions.get(key) ?? 0) === startedKeyRev) {
        mutationRevision += 1;
        appliedLoadSeq = loadSeq;
        keyRevisions.set(key, startedKeyRev + 1);
        set((state) => {
          const items = (state.items ?? []).filter((item) => item.id !== id);
          lastAppliedJson = JSON.stringify(items);
          const details = new Map(state.details);
          details.delete(id);
          return { items, byKey: indexByKey(items), details };
        });
      }
    }
  };
});

/** Reactive lookup for whether a given entity is currently bookmarked. */
export function useBookmarkFor(kind: BookmarkKind, targetId: string | null): BookmarkDto | null {
  return useBookmarksStore((state) => (targetId ? state.byKey.get(bookmarkKey(kind, targetId)) ?? null : null));
}
