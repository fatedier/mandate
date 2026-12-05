import type { Link, Root } from "mdast";
import { findAndReplace, type RegExpMatchObject } from "mdast-util-find-and-replace";

/** A manager thread's path or bare id as agents write it: `thr_` and eleven
 *  letters, digits, `-` or `_` (newId), nothing of the kind after it. */
export const THREAD_PATH = /\/threads\/thr_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;
const THREAD_REF = /\/threads\/thr_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])|thr_[A-Za-z0-9_-]{11}(?![A-Za-z0-9_-])/g;
const THREAD_PATH_WHOLE = /^\/threads\/(thr_[A-Za-z0-9_-]{11})$/;
const THREAD_ID_WHOLE = /^(thr_[A-Za-z0-9_-]{11})$/;

/** What may stand right before a thread path or id that is part of something longer. */
const PART_OF_SOMETHING_BEFORE = /[A-Za-z0-9_/.~-]/;

/** The thread a link's address names, or null. */
export function threadIdOfPath(href: string | undefined): string | null {
  return typeof href === "string" ? THREAD_PATH_WHOLE.exec(href)?.[1] ?? null : null;
}

/** The thread an inline-code span names (`/threads/thr_…` or `thr_…`), or null. */
export function threadIdOfCode(text: string): string | null {
  const trimmed = text.trim();
  return THREAD_PATH_WHOLE.exec(trimmed)?.[1] ?? THREAD_ID_WHOLE.exec(trimmed)?.[1] ?? null;
}

/**
 * A thread's path or bare id written in an agent's text made the link to that
 * thread, as remarkTaskPaths does for tasks: text only, never code or a link's
 * words, and not a token that runs on into something longer.
 */
export function remarkThreadPaths() {
  return (tree: Root) => {
    findAndReplace(tree, [THREAD_REF, linkThread], { ignore: ["link", "linkReference"] });
  };
}

function linkThread(matched: string, match: RegExpMatchObject): Link | false {
  const before = match.input.charAt(match.index - 1);
  const after = match.input.slice(match.index + matched.length, match.index + matched.length + 2);
  if (before && PART_OF_SOMETHING_BEFORE.test(before)) return false;
  if (after.startsWith("/") || after.startsWith("?") || after.startsWith("#") || /^\.[A-Za-z0-9]/.test(after)) return false;
  const id = matched.startsWith("/threads/") ? matched.slice("/threads/".length) : matched;
  return { type: "link", url: `/threads/${id}`, title: null, children: [{ type: "text", value: matched }] };
}
