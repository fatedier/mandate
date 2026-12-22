import {
  Activity,
  Bookmark,
  Brain,
  CalendarClock,
  CalendarDays,
  FolderKanban,
  LayoutGrid,
  MessagesSquare,
  Presentation,
  SquareCheckBig,
  SquareTerminal,
  StickyNote
} from "lucide-react";
import type { ComponentType } from "react";

export type SidebarNavId =
  | "tasks"
  | "desk"
  | "duty"
  | "threads"
  | "terminals"
  | "projects"
  | "activity"
  | "memory";

export type DeskTab = "notes" | "bookmarks" | "canvases" | "calendar";

export interface DeskTabSpec {
  id: DeskTab;
  label: string;
  to: `/${DeskTab}`;
  icon: ComponentType<{ className?: string }>;
}

export const DESK_TABS: readonly DeskTabSpec[] = [
  { id: "notes", label: "Notes", to: "/notes", icon: StickyNote },
  { id: "bookmarks", label: "Bookmarks", to: "/bookmarks", icon: Bookmark },
  { id: "canvases", label: "Canvases", to: "/canvases", icon: Presentation },
  { id: "calendar", label: "Calendar", to: "/calendar", icon: CalendarDays }
];

export const DEFAULT_DESK_TAB: DeskTab = "notes";

export function isDeskTab(value: unknown): value is DeskTab {
  return value === "notes" || value === "bookmarks" || value === "canvases" || value === "calendar";
}

export function deskTabFromPath(pathname: string): DeskTab | null {
  if (pathname === "/notes") return "notes";
  if (pathname === "/bookmarks") return "bookmarks";
  if (pathname === "/canvases") return "canvases";
  if (pathname === "/calendar") return "calendar";
  return null;
}

export function isDeskPath(pathname: string): boolean {
  return deskTabFromPath(pathname) !== null || pathname === "/desk";
}

export interface SidebarNavMeta {
  id: SidebarNavId;
  label: string;
  description?: string;
  to: string;
  slot: string;
  icon: ComponentType<{ className?: string }>;
}

/** All customizable top-level sidebar destinations (Personal agent is pinned at
 *  top and Settings stays anchored at the bottom footer). */
export const SIDEBAR_NAV_META: Record<SidebarNavId, SidebarNavMeta> = {
  tasks: {
    id: "tasks",
    label: "Tasks",
    to: "/tasks",
    slot: "tasks-nav",
    icon: SquareCheckBig
  },
  desk: {
    id: "desk",
    label: "Desk",
    description: "Notes, Bookmarks, Canvases, Calendar",
    to: "/notes",
    slot: "desk-nav",
    icon: LayoutGrid
  },
  duty: {
    id: "duty",
    label: "On duty",
    to: "/duty",
    slot: "on-duty-nav",
    icon: CalendarClock
  },
  threads: {
    id: "threads",
    label: "Threads",
    to: "/threads",
    slot: "threads-nav",
    icon: MessagesSquare
  },
  terminals: {
    id: "terminals",
    label: "Terminals",
    to: "/terminals",
    slot: "terminals-nav",
    icon: SquareTerminal
  },
  projects: {
    id: "projects",
    label: "Projects",
    to: "/projects",
    slot: "projects-nav",
    icon: FolderKanban
  },
  activity: {
    id: "activity",
    label: "Activity",
    to: "/activity",
    slot: "activity-nav",
    icon: Activity
  },
  memory: {
    id: "memory",
    label: "Memory",
    to: "/memory",
    slot: "memory-nav",
    icon: Brain
  }
};

export const DEFAULT_SIDEBAR_ORDER: readonly SidebarNavId[] = [
  "tasks",
  "desk",
  "duty",
  "threads",
  "terminals",
  "projects",
  "activity",
  "memory"
];

/** Default destinations kept directly in the sidebar; the remaining items live
 *  under More until pinned by the user. */
export const DEFAULT_SIDEBAR_PINNED: readonly SidebarNavId[] = [
  "tasks",
  "desk",
  "duty"
];

const KNOWN_IDS = new Set<string>(DEFAULT_SIDEBAR_ORDER);

function isSidebarNavId(value: unknown): value is SidebarNavId {
  return typeof value === "string" && KNOWN_IDS.has(value);
}

/** Keep valid unique ids in their saved order, appending any newly introduced
 *  destinations at the end so upgrades never drop an entry. */
export function sanitizeSidebarNavOrder(raw: unknown): SidebarNavId[] {
  const seen = new Set<SidebarNavId>();
  const result: SidebarNavId[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (isSidebarNavId(item) && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
  }
  for (const id of DEFAULT_SIDEBAR_ORDER) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/** Validate a persisted pinned set. An explicitly saved empty array is valid
 *  (everything moved to More); missing or malformed input falls back to defaults. */
export function sanitizeSidebarNavPinned(raw: unknown): SidebarNavId[] {
  if (!Array.isArray(raw)) return [...DEFAULT_SIDEBAR_PINNED];
  const seen = new Set<SidebarNavId>();
  const result: SidebarNavId[] = [];
  for (const item of raw) {
    if (isSidebarNavId(item) && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

/** Whether the current saved order and pinned set match the defaults. */
export function isDefaultSidebarNav(order: readonly SidebarNavId[], pinned: readonly SidebarNavId[]): boolean {
  if (order.length !== DEFAULT_SIDEBAR_ORDER.length || pinned.length !== DEFAULT_SIDEBAR_PINNED.length) {
    return false;
  }
  for (let i = 0; i < order.length; i += 1) {
    if (order[i] !== DEFAULT_SIDEBAR_ORDER[i]) return false;
  }
  const pinnedSet = new Set(pinned);
  for (const id of DEFAULT_SIDEBAR_PINNED) {
    if (!pinnedSet.has(id)) return false;
  }
  return true;
}
