import { titleHit, type PinyinMatch } from "@shared/title-match";
import type { ArchivedThreadDto, CanvasMentionDto, ManagerThreadDto } from "@shared/api-contracts";
import type { BookmarkDto } from "@shared/api/bookmarks";
import type { StickyNoteDto, StickyNoteKind } from "@shared/api/sticky-notes";
import type { TaskDto, TaskStatus } from "@shared/api/task-board";
import type { ThreadDot } from "@shared/thread-dot";
import { threadHref } from "@/lib/worker-href";
import { taskHref } from "@/routes/task-board/task-links";
import { isOpen as isTaskOpen } from "@/routes/task-board/task-format";
import { DESK_TABS, SIDEBAR_NAV_META, type DeskTab, type SidebarNavId } from "@/shell/sidebar-nav-config";

export const EMPTY_QUICK_SWITCHER_SHORTCUT = "Ctrl+K";

export function quickSwitcherShortcutLabel(): string {
  if (typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)) {
    return "⌘K";
  }
  return EMPTY_QUICK_SWITCHER_SHORTCUT;
}

export type QuickSwitcherGroupId = "threads" | "pages" | "tasks" | "notes" | "bookmarks" | "canvases" | "actions";

export type QuickSwitcherIconKey =
  | "personal"
  | "tasks"
  | "notes"
  | "bookmarks"
  | "canvas"
  | "calendar"
  | "duty"
  | "threads"
  | "terminals"
  | "projects"
  | "activity"
  | "memory"
  | "settings"
  | "new-thread"
  | "theme"
  | "customize"
  | "sidebar";

export type QuickSwitcherAction =
  | { kind: "navigate"; to: string; deskTab?: DeskTab }
  | { kind: "new-thread" }
  | { kind: "toggle-theme" }
  | { kind: "customize-sidebar" }
  | { kind: "toggle-sidebar" };

export interface QuickSwitcherEntry {
  id: string;
  group: QuickSwitcherGroupId;
  title: string;
  subtitle?: string;
  badge?: string;
  keywords: string;
  threadDot?: ThreadDot;
  taskStatus?: TaskStatus;
  icon?: QuickSwitcherIconKey;
  action: QuickSwitcherAction;
}

export interface QuickSwitcherGroup {
  id: QuickSwitcherGroupId;
  heading: string;
  entries: QuickSwitcherEntry[];
}

export interface BuildQuickSwitcherInput {
  query: string;
  pinyin: PinyinMatch | null;
  personalAgentName: string;
  threads: readonly ManagerThreadDto[];
  archivedThreads: readonly ArchivedThreadDto[];
  threadDots: ReadonlyMap<string, ThreadDot>;
  tasks: readonly TaskDto[];
  notes?: readonly StickyNoteDto[];
  bookmarks?: readonly BookmarkDto[];
  /** Server-matched canvases for the current search query (title-only). */
  canvases?: readonly CanvasMentionDto[];
  pinnedNavIds: ReadonlySet<SidebarNavId>;
  resolvedTheme: "dark" | "light";
  sidebarCollapsed: boolean;
  isMobile: boolean;
}

const EMPTY_THREADS_CAP = 6;
const EMPTY_TASKS_CAP = 5;
const EMPTY_NOTES_CAP = 3;
const EMPTY_BOOKMARKS_CAP = 4;
const SEARCH_THREADS_CAP = 12;
const SEARCH_TASKS_CAP = 8;
const SEARCH_NOTES_CAP = 6;
export const SEARCH_BOOKMARKS_CAP = 8;
export const SEARCH_CANVASES_CAP = 6;

const GROUP_HEADINGS: Record<QuickSwitcherGroupId, string> = {
  threads: "Threads",
  pages: "Pages & Desk",
  tasks: "Tasks",
  notes: "Notes",
  bookmarks: "Bookmarks",
  canvases: "Canvases",
  actions: "Actions"
};

function dotLabel(dot: ThreadDot | undefined): string | undefined {
  switch (dot) {
    case "working": return "Running";
    case "needs_you": return "Needs you";
    case "failed": return "Failed";
    case "decision": return "Decision";
    case "result": return "Result ready";
    case "watching": return "Watching";
    default: return undefined;
  }
}

function taskStatusBadge(status: TaskStatus): string | undefined {
  switch (status) {
    case "backlog": return "Backlog";
    case "done": return "Done";
    case "cancelled": return "Cancelled";
    default: return undefined;
  }
}

function noteKindBadge(kind: StickyNoteKind): string {
  switch (kind) {
    case "alert": return "Alert";
    case "check": return "Check";
    case "fyi": return "FYI";
    case "later": return "Later";
  }
}

function canvasOriginLabel(origin: CanvasMentionDto["origin"], personalAgentName: string): string | undefined {
  if (!origin) return undefined;
  if (origin.kind === "agent") return personalAgentName.trim() || "Personal agent";
  return origin.name;
}

function bookmarkKindBadge(bookmark: BookmarkDto): string {
  switch (bookmark.kind) {
    case "reply": return "Reply";
    case "canvas": return bookmark.meta === "design" ? "Design" : "Report";
    case "thread": return "Thread";
    case "task": return "Task";
  }
}

function bookmarkDestination(bookmark: BookmarkDto): QuickSwitcherAction {
  if (bookmark.kind !== "reply" && bookmark.href) {
    return { kind: "navigate", to: bookmark.href };
  }
  return {
    kind: "navigate",
    to: `/bookmarks?id=${encodeURIComponent(bookmark.id)}`,
    deskTab: "bookmarks"
  };
}

function entryMatches(entry: QuickSwitcherEntry, tokens: readonly string[], pinyin: PinyinMatch | null): boolean {
  if (tokens.length === 0) return true;
  const fields = [entry.title, entry.subtitle ?? "", entry.badge ?? "", entry.keywords];
  return tokens.every((token) => fields.some((field) => field !== "" && titleHit(field, token, pinyin) !== null));
}

function byUpdatedDesc<T extends { lastActivityAt?: string; updatedAt?: string; archivedAt?: string | null; createdAt?: string }>(a: T, b: T): number {
  const ta = a.lastActivityAt ?? a.updatedAt ?? a.archivedAt ?? a.createdAt ?? "";
  const tb = b.lastActivityAt ?? b.updatedAt ?? b.archivedAt ?? b.createdAt ?? "";
  return tb.localeCompare(ta);
}

const PAGE_KEYWORDS: Record<SidebarNavId, string> = {
  tasks: "tasks board todo renwu 任务 看板",
  desk: "desk notes bookmarks calendar gongzuotai 工作台",
  duty: "on duty schedules cron zhiban 值班 定时",
  threads: "threads all archived conversations xiancheng duihua 线程 全部 归档",
  terminals: "terminals tmux shell console zhongduan 终端",
  projects: "projects repos workspaces xiangmu 项目",
  activity: "activity usage cost quota tokens huodong 活动 用量",
  memory: "memory knowledge dream jiyi 记忆"
};

const DESK_KEYWORDS: Record<DeskTab, string> = {
  notes: "desk notes sticky pad biji 笔记 便签",
  bookmarks: "desk bookmarks links reading shuqian 书签 收藏",
  canvases: "desk canvases canvas reports designs previews huabu baogao sheji 画布 报告 设计 预览",
  calendar: "desk calendar events schedule rili 日历 日程"
};

export function buildQuickSwitcherGroups(input: BuildQuickSwitcherInput): QuickSwitcherGroup[] {
  const tokens = input.query.trim().split(/\s+/).filter(Boolean);
  const searching = tokens.length > 0;

  // 1. Threads (active newest-first; include archived when searching)
  const sortedThreads = [...input.threads].sort(byUpdatedDesc);
  const threadEntries: QuickSwitcherEntry[] = sortedThreads.map((thread) => {
    const dot = input.threadDots.get(thread.id) ?? "idle";
    return {
      id: `thread:${thread.id}`,
      group: "threads",
      title: thread.title || "Untitled thread",
      subtitle: dotLabel(dot),
      keywords: `thread ${thread.id} 线程`,
      threadDot: dot,
      action: { kind: "navigate", to: threadHref(thread.id) }
    };
  });

  if (searching) {
    const sortedArchived = [...input.archivedThreads].sort(byUpdatedDesc);
    for (const thread of sortedArchived) {
      threadEntries.push({
        id: `thread:${thread.id}`,
        group: "threads",
        title: thread.title || "Untitled thread",
        badge: "Archived",
        keywords: `thread archived ${thread.id} 线程 归档`,
        threadDot: "idle",
        action: { kind: "navigate", to: threadHref(thread.id) }
      });
    }
  }

  const matchedThreads = threadEntries
    .filter((entry) => entryMatches(entry, tokens, input.pinyin))
    .slice(0, searching ? SEARCH_THREADS_CAP : EMPTY_THREADS_CAP);

  // 2. Pages & Desk (including Desk sub-tabs and destinations currently in More)
  const agentName = input.personalAgentName.trim();
  const pageEntries: QuickSwitcherEntry[] = [
    {
      id: "page:agent",
      group: "pages",
      title: agentName || "Personal agent",
      subtitle: agentName && agentName.toLowerCase() !== "personal agent" ? "Personal agent" : "/agent",
      keywords: "personal agent home chat assistant zhuye 主页 助手",
      icon: "personal",
      action: { kind: "navigate", to: "/agent" }
    }
  ];

  const orderedPageIds: readonly SidebarNavId[] = ["tasks", "duty", "threads", "terminals", "projects", "activity", "memory"];
  // Insert Desk's three sub-tabs right after Tasks so Notes / Bookmarks / Calendar are one keystroke away.
  for (const id of orderedPageIds) {
    const meta = SIDEBAR_NAV_META[id];
    const inMore = !input.pinnedNavIds.has(id);
    pageEntries.push({
      id: `page:${id}`,
      group: "pages",
      title: meta.label,
      subtitle: meta.to,
      badge: inMore ? "In More" : undefined,
      keywords: PAGE_KEYWORDS[id],
      icon: id === "desk" ? "notes" : id,
      action: { kind: "navigate", to: meta.to }
    });
    if (id === "tasks") {
      const deskInMore = !input.pinnedNavIds.has("desk");
      for (const tab of DESK_TABS) {
        pageEntries.push({
          id: `page:desk:${tab.id}`,
          group: "pages",
          title: `Desk · ${tab.label}`,
          subtitle: tab.to,
          badge: deskInMore ? "In More" : undefined,
          keywords: DESK_KEYWORDS[tab.id],
          icon: tab.id === "canvases" ? "canvas" : tab.id,
          action: { kind: "navigate", to: tab.to, deskTab: tab.id }
        });
      }
    }
  }

  pageEntries.push({
    id: "page:settings",
    group: "pages",
    title: "Settings",
    subtitle: "/settings",
    keywords: "settings preferences config models providers shezhi 设置 配置",
    icon: "settings",
    action: { kind: "navigate", to: "/settings" }
  });

  const matchedPages = pageEntries.filter((entry) => entryMatches(entry, tokens, input.pinyin));

  // 3. Tasks (open first, newest-first; backlog, done, and cancelled included when searching)
  const taskEntries: QuickSwitcherEntry[] = [...input.tasks]
    .filter((task) => searching || isTaskOpen(task))
    .sort((a, b) => {
      const openDiff = Number(isTaskOpen(b)) - Number(isTaskOpen(a));
      return openDiff !== 0 ? openDiff : byUpdatedDesc(a, b);
    })
    .map((task) => {
      const labelNames = task.labels.map((label) => label.name);
      return {
        id: `task:${task.id}`,
        group: "tasks",
        title: task.title,
        subtitle: labelNames.length > 0 ? labelNames.join(", ") : undefined,
        badge: taskStatusBadge(task.status),
        keywords: `task ${task.id} ${task.status} ${labelNames.join(" ")} 任务`,
        taskStatus: task.status,
        action: { kind: "navigate", to: taskHref(task.id) }
      };
    });

  const matchedTasks = taskEntries
    .filter((entry) => entryMatches(entry, tokens, input.pinyin))
    .slice(0, searching ? SEARCH_TASKS_CAP : EMPTY_TASKS_CAP);

  // 4. Open Notes (title + live linked subject only — never note body text)
  const liveThreadTitles = new Map<string, string>();
  for (const thread of input.threads) {
    if (thread.title) liveThreadTitles.set(thread.id, thread.title);
  }
  for (const thread of input.archivedThreads) {
    if (thread.title && !liveThreadTitles.has(thread.id)) liveThreadTitles.set(thread.id, thread.title);
  }
  const liveTaskTitles = new Map<string, string>();
  for (const task of input.tasks) {
    if (task.title) liveTaskTitles.set(task.id, task.title);
  }
  const noteEntries: QuickSwitcherEntry[] = [...(input.notes ?? [])]
    .filter((note) => !note.doneAt)
    .sort((a, b) => b.version - a.version)
    .map((note) => {
      const aboutTitle = note.about
        ? (note.about.kind === "thread"
          ? liveThreadTitles.get(note.about.id)
          : liveTaskTitles.get(note.about.id)) ?? (note.about.title || undefined)
        : undefined;
      return {
        id: `note:${note.id}`,
        group: "notes",
        title: note.title,
        subtitle: aboutTitle,
        badge: noteKindBadge(note.kind),
        keywords: `${note.id} ${note.kind} ${aboutTitle ?? ""}`,
        icon: "notes",
        action: { kind: "navigate", to: "/notes", deskTab: "notes" }
      };
    });

  const matchedNotes = noteEntries
    .filter((entry) => entryMatches(entry, tokens, input.pinyin))
    .slice(0, searching ? SEARCH_NOTES_CAP : EMPTY_NOTES_CAP);

  // 5. Bookmarks (title, personal note, and source only — never reply body/excerpt noise)
  const bookmarkEntries: QuickSwitcherEntry[] = [...(input.bookmarks ?? [])]
    .sort(byUpdatedDesc)
    .map((bookmark) => ({
      id: `bookmark:${bookmark.id}`,
      group: "bookmarks",
      title: bookmark.title,
      subtitle: bookmark.note?.trim() || bookmark.sourceLabel || undefined,
      badge: bookmarkKindBadge(bookmark),
      keywords: `${bookmark.kind} ${bookmark.id} ${bookmark.targetId} ${bookmark.note ?? ""} ${bookmark.sourceLabel ?? ""}`,
      icon: "bookmarks",
      action: bookmarkDestination(bookmark)
    }));

  const matchedBookmarks = bookmarkEntries
    .filter((entry) => entryMatches(entry, tokens, input.pinyin))
    .slice(0, searching ? SEARCH_BOOKMARKS_CAP : EMPTY_BOOKMARKS_CAP);

  // 6. Canvases (server-matched by title + pinyin only while searching; omit ones already shown as live canvas bookmarks)
  const shownCanvasTargets = new Set(
    matchedBookmarks
      .map((entry) => (entry.action.kind === "navigate" && entry.action.to.startsWith("/canvas/") ? entry.action.to : null))
      .filter((to): to is string => to !== null)
  );
  const matchedCanvases: QuickSwitcherEntry[] = searching
    ? (input.canvases ?? [])
      .filter((canvas) => !shownCanvasTargets.has(`/canvas/${encodeURIComponent(canvas.id)}`))
      .slice(0, SEARCH_CANVASES_CAP)
      .map((canvas) => ({
        id: `canvas:${canvas.id}`,
        group: "canvases",
        title: canvas.title,
        subtitle: canvasOriginLabel(canvas.origin, input.personalAgentName),
        badge: canvas.kind === "design" ? "Design" : "Report",
        keywords: `${canvas.id} ${canvas.kind}`,
        icon: "canvas",
        action: { kind: "navigate", to: `/canvas/${encodeURIComponent(canvas.id)}` }
      }))
    : [];

  // 7. Quick actions
  const actionEntries: QuickSwitcherEntry[] = [
    {
      id: "action:new-thread",
      group: "actions",
      title: "New thread",
      subtitle: "Start a new conversation",
      keywords: "new thread create start conversation xinjian 新建 线程",
      icon: "new-thread",
      action: { kind: "new-thread" }
    },
    {
      id: "action:toggle-theme",
      group: "actions",
      title: input.resolvedTheme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      subtitle: "Appearance",
      keywords: "theme dark light mode appearance zhuti 主题 深色 浅色",
      icon: "theme",
      action: { kind: "toggle-theme" }
    },
    {
      id: "action:customize-sidebar",
      group: "actions",
      title: "Customize sidebar…",
      subtitle: "Pin or move navigation items",
      keywords: "customize sidebar pin more navigation 侧边栏 自定义",
      icon: "customize",
      action: { kind: "customize-sidebar" }
    }
  ];

  if (!input.isMobile) {
    actionEntries.push({
      id: "action:toggle-sidebar",
      group: "actions",
      title: input.sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar",
      subtitle: "Navigation layout",
      keywords: "sidebar collapse expand toggle navigation 侧边栏 折叠 展开",
      icon: "sidebar",
      action: { kind: "toggle-sidebar" }
    });
  }

  const matchedActions = actionEntries.filter((entry) => entryMatches(entry, tokens, input.pinyin));

  const groups: QuickSwitcherGroup[] = [];
  const buckets: ReadonlyArray<readonly [QuickSwitcherGroupId, QuickSwitcherEntry[]]> = [
    ["threads", matchedThreads],
    ["pages", matchedPages],
    ["tasks", matchedTasks],
    ["notes", matchedNotes],
    ["bookmarks", matchedBookmarks],
    ["canvases", matchedCanvases],
    ["actions", matchedActions]
  ];
  for (const [id, entries] of buckets) {
    if (entries.length > 0) {
      groups.push({ id, heading: GROUP_HEADINGS[id], entries });
    }
  }
  return groups;
}
