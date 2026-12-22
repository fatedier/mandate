import type { Link, Root } from "mdast";
import { findAndReplace, type FindAndReplaceTuple, type RegExpMatchObject } from "mdast-util-find-and-replace";

/** A canvas's path as the canvas tools return it: its id is `cnv_` and
 *  eleven letters, digits, `-` or `_` (newId), and nothing of the kind runs on
 *  after it. A path that names no canvas, such as a source file's
 *  (`modules/canvas/canvas-store.ts`), is not one. */
const CANVAS_PATH = /\/canvas\/cnv_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;

/** A task's path as the personal agent writes it: its id is `tsk_` and eleven
 *  letters, digits, `-` or `_` (newId), nothing of the kind after it. */
const TASK_PATH = /\/tasks\/tsk_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;
const TASK_PATH_WHOLE = /^\/tasks\/(tsk_[A-Za-z0-9_-]{11})$/;

/** A manager thread's path or bare id as agents write it: `thr_` and eleven
 *  letters, digits, `-` or `_` (newId), nothing of the kind after it. */
const THREAD_REF = /\/threads\/thr_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])|thr_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;
const THREAD_PATH_WHOLE = /^\/threads\/(thr_[A-Za-z0-9_-]{11})$/;
const THREAD_ID_WHOLE = /^(thr_[A-Za-z0-9_-]{11})$/;

/** A duty schedule's bare id as agents write it: `sch_` and eleven letters,
 *  digits, `-` or `_` (newId), nothing of the kind after it. */
const SCHEDULE_REF = /sch_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;
const SCHEDULE_PATH_WHOLE = /^\/duty\?schedule=(sch_[A-Za-z0-9_-]{11})$/;
const SCHEDULE_ID_WHOLE = /^(sch_[A-Za-z0-9_-]{11})$/;

/** What may stand right before a path or id that is part of something longer:
 *  a word (`docs/canvas/…`, `localhost:4175/canvas/…`), a path (`~/…`, `./…`,
 *  `x//…`), or a query assignment (`schedule=sch_…`). Other letters, such as
 *  Han, may: CJK text runs into the path without a space. */
const PART_OF_SOMETHING_BEFORE = /[A-Za-z0-9_/.~=-]/;

const IGNORE_LINK_NODES = { ignore: ["link", "linkReference"] as const };

/** The task a link's address names, or null. */
export function taskIdOfPath(href: string | undefined): string | null {
  return typeof href === "string" ? TASK_PATH_WHOLE.exec(href)?.[1] ?? null : null;
}

/** The thread a link's address names, or null. */
export function threadIdOfPath(href: string | undefined): string | null {
  return typeof href === "string" ? THREAD_PATH_WHOLE.exec(href)?.[1] ?? null : null;
}

/** The thread an inline-code span names (`/threads/thr_…` or `thr_…`), or null. */
export function threadIdOfCode(text: string): string | null {
  const trimmed = text.trim();
  return THREAD_PATH_WHOLE.exec(trimmed)?.[1] ?? THREAD_ID_WHOLE.exec(trimmed)?.[1] ?? null;
}

/** The schedule a link's address names (`/duty?schedule=sch_…`), or null. */
export function scheduleIdOfPath(href: string | undefined): string | null {
  return typeof href === "string" ? SCHEDULE_PATH_WHOLE.exec(href)?.[1] ?? null : null;
}

/** The schedule an inline-code span names (`sch_…`), or null. */
export function scheduleIdOfCode(text: string): string | null {
  return SCHEDULE_ID_WHOLE.exec(text.trim())?.[1] ?? null;
}

function isStandaloneRef(matched: string, match: RegExpMatchObject, stopQueryOrHash = false): boolean {
  const before = match.input.charAt(match.index - 1);
  const after = match.input.slice(match.index + matched.length, match.index + matched.length + 2);
  if (before && PART_OF_SOMETHING_BEFORE.test(before)) return false;
  // A sentence may end on it ("see /canvas/x."); a file name or deeper path may not.
  if (after.startsWith("/") || /^\.[A-Za-z0-9]/.test(after)) return false;
  if (stopQueryOrHash && (after.startsWith("?") || after.startsWith("#"))) return false;
  return true;
}

function linkPath(path: string, match: RegExpMatchObject): Link | false {
  if (!isStandaloneRef(path, match)) return false;
  return { type: "link", url: path, title: null, children: [{ type: "text", value: path }] };
}

function linkThread(matched: string, match: RegExpMatchObject): Link | false {
  if (!isStandaloneRef(matched, match, true)) return false;
  const id = matched.startsWith("/threads/") ? matched.slice("/threads/".length) : matched;
  return { type: "link", url: `/threads/${id}`, title: null, children: [{ type: "text", value: matched }] };
}

function linkSchedule(matched: string, match: RegExpMatchObject): Link | false {
  if (!isStandaloneRef(matched, match, true)) return false;
  return { type: "link", url: `/duty?schedule=${matched}`, title: null, children: [{ type: "text", value: matched }] };
}

const AGENT_PATH_RULES: FindAndReplaceTuple[] = [
  [CANVAS_PATH, linkPath],
  [TASK_PATH, linkPath],
  [THREAD_REF, linkThread],
  [SCHEDULE_REF, linkSchedule]
];

/**
 * A canvas's path written bare in text made into a link to that canvas. Text
 * only: code and existing links are left alone, and paths running into
 * something longer (`/canvas/x/embed`, `/canvas/x.md`, `docs/canvas/x`) are not.
 */
export function remarkCanvasPaths() {
  return (tree: Root) => {
    findAndReplace(tree, [CANVAS_PATH, linkPath], IGNORE_LINK_NODES);
  };
}

/**
 * Single-pass linkification for bare Mandate references written by agents:
 * canvas paths, task paths, manager thread paths/ids, and duty schedule ids.
 */
export function remarkAgentPaths() {
  return (tree: Root) => {
    findAndReplace(tree, AGENT_PATH_RULES, IGNORE_LINK_NODES);
  };
}
