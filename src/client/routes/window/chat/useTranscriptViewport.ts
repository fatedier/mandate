import { createContext, startTransition, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import type { TouchEvent, WheelEvent } from "react";
import { flushSync } from "react-dom";
import { errorText } from "@shared/error-text";
import { useOlderLoadsStore, type OlderLoad } from "@/store/older-loads";
import {
  AT_END_PX,
  distanceFromEnd,
  movedUpByReader,
  followAfterScroll,
  scrollTopAfterPrepend,
  shouldLoadOlder,
  type ScrollBox
} from "./transcript-scroll";

/** Writes an older page into the conversation. The page's owner (the store,
 *  or an archived worker's view) passes its write to this, and the viewport
 *  runs it between measuring the reader's place and restoring it, in one
 *  task: nothing is painted in between.
 *
 *  The owner's loadOlder, resolved, has either added older messages or
 *  reached the start (hasMoreOlder false); a page it cannot take, it rejects.
 *  Only the owner knows which happened, so the viewport never judges it: a
 *  load that resolved with neither would be asked for again. */
export type ApplyOlder = (write: () => void) => void;

/** Where a reader is: the row at the top of the view (its key, a message
 *  id) and how far its top sits from the view's top. */
export type TranscriptPlace = { messageId: string; offset: number };

/** Items rendered on mount before the rest is released. Roughly two
 *  screenfuls, so the reader can scroll a little before the full list
 *  arrives; grown before the first paint when they do not fill one. */
const INITIAL_RENDER_WINDOW = 24;
/** Message rows measured when an older page lands (see rowTops). */
const ANCHOR_ROWS = 8;

function boxOf(el: HTMLElement): ScrollBox {
  return { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight };
}

/** Whether the content overflows a view that has a height: a hidden pane
 *  measures nothing, so its content does not count as filling it. */
function overflows(el: HTMLElement): boolean {
  return el.clientHeight > 0 && el.scrollHeight > el.clientHeight;
}

/** A row's top in content coordinates: where it is whatever the scroll. */
function contentTop(el: HTMLElement, node: Element): number {
  return node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

/** The message rows from the first one the reader can see down, with their
 *  content tops: an older page landing is measured by how far they move.
 *  Several, as the first can be redrawn as another node by the page (a tool
 *  run the page boundary cut joins the steps before it); the first still
 *  drawn counts. Date dividers are not rows: the day's divider moves to its
 *  new first row. */
function rowTops(el: HTMLElement): Array<{ node: Element; top: number }> {
  const viewTop = el.getBoundingClientRect().top;
  const column = el.querySelector('[data-slot="transcript-column"]');
  const rows: Array<{ node: Element; top: number }> = [];
  for (const child of Array.from(column?.children ?? [])) {
    if (!child.matches('[data-slot="transcript-row"]')) continue;
    const rect = child.getBoundingClientRect();
    if (rect.bottom <= viewTop) continue;
    rows.push({ node: child, top: rect.top - viewTop + el.scrollTop });
    if (rows.length === ANCHOR_ROWS) break;
  }
  return rows;
}

/** A shown transcript's part in an older page landing: measured before the
 *  write, put back after it. */
interface ShownTranscript {
  prepare(): { finish(): void; cancel(): void };
}

/** The transcripts showing each conversation now (the chat, and History
 *  beside it). A page on its way lands through all of them, whichever asked
 *  for the page: each is measured before the one write, and each keeps its
 *  reader's place after it. A conversation no transcript shows takes its
 *  page as written. */
const shownTranscripts = new Map<string, Set<ShownTranscript>>();

function applyToShown(threadId: string, write: () => void): void {
  const views = [...(shownTranscripts.get(threadId) ?? [])];
  if (views.length === 0) {
    write();
    return;
  }
  const prepared: Array<{ finish(): void; cancel(): void }> = [];
  try {
    flushSync(() => {
      for (const view of views) prepared.push(view.prepare());
      write();
    });
  } catch (error) {
    for (const view of prepared) view.cancel();
    throw error;
  }
  for (const view of prepared) view.finish();
}

/** The row at the top of the view, and its top's distance from the view's.
 *  Uses binary search over the vertically ordered rows so scrolling long
 *  transcripts avoids O(N) `getBoundingClientRect()` scans. */
function placeOf(el: HTMLElement): TranscriptPlace | null {
  const viewTop = el.getBoundingClientRect().top;
  const column = el.querySelector('[data-slot="transcript-column"]');
  if (!column) return null;
  const rows: Element[] = [];
  for (let i = 0; i < column.children.length; i++) {
    const child = column.children[i]!;
    if (child.matches('[data-slot="transcript-row"]')) rows.push(child);
  }
  if (rows.length === 0) return null;
  let lo = 0;
  let hi = rows.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.getBoundingClientRect().bottom <= viewTop) lo = mid + 1;
    else hi = mid;
  }
  const hit = rows[lo]!;
  const rect = hit.getBoundingClientRect();
  if (rect.bottom <= viewTop) return null;
  const messageId = hit.getAttribute("data-row-key");
  return messageId ? { messageId, offset: rect.top - viewTop } : null;
}

/** The row drawn for a message: its own, else the one that holds it folded
 *  (`data-row-holds`: a run of notices this list folds where another list
 *  showed the notice on its own). */
function rowByKey(el: HTMLElement, key: string): Element | null {
  const column = el.querySelector('[data-slot="transcript-column"]');
  const rows = Array.from(column?.children ?? []).filter((child) => child.matches('[data-slot="transcript-row"]'));
  return rows.find((row) => row.getAttribute("data-row-key") === key)
    ?? rows.find((row) => (row.getAttribute("data-row-holds") ?? "").split(" ").includes(key))
    ?? null;
}

/** Whether a box between the gesture's target and the scroller can scroll
 *  up itself (a capped tool output): the gesture is that box's, not the
 *  transcript's. A box that does not scroll always reads scrollTop 0. */
function innerScrollsUp(target: EventTarget, scroller: HTMLElement): boolean {
  for (let node = target instanceof Element ? target : null; node && node !== scroller; node = node.parentElement) {
    if (node.scrollTop > 0) return true;
  }
  return false;
}

/** The transcript scroller: which rows are drawn, following the end, and
 *  older messages loading as the reader nears the top, the reader keeping
 *  their place as they land. The decisions are plain functions
 *  in transcript-scroll.ts; this reads the scroller and writes it.
 *
 *  Inserting content leaves scrollTop alone: the scroller has
 *  `overflow-anchor: none` (see ChatMessageList for why), so every place
 *  that grows the content above the reader restores their place by hand. */
/** Reveals an inline disclosure (such as a newly expanded ToolRun) inside the
 *  transcript scroller without scrolling its top edge out of view. */
export const RevealExpandedContext = createContext<((target: HTMLElement) => void) | null>(null);

/** A fold inside the transcript actively running a close animation. Pass
 *  `includePending = true` inside a commit's layout effect, before the browser
 *  has started the CSS animation for that frame; afterward check running
 *  animations directly so a finished animation never reads as still closing. */
function hasClosingFold(el: HTMLElement, includePending = false): boolean {
  const closing = el.querySelectorAll<HTMLElement>('[data-slot="fold"][data-state="closed"]:not([hidden])');
  for (const fold of closing) {
    if (typeof fold.getAnimations === "function" && fold.getAnimations().some((a) => a.playState === "running")) {
      return true;
    }
    if (includePending && typeof getComputedStyle === "function") {
      const name = getComputedStyle(fold).animationName;
      if (name && name !== "none") return true;
    }
  }
  return false;
}

/** Safety ceiling for tracking a fold's open animation while revealing it. */
const REVEAL_MAX_MS = 320;
/** Breathing room left below a newly expanded block when bringing it into view. */
const REVEAL_BOTTOM_MARGIN_PX = 12;
/** Keep an expanded block's header at least this far below the scroller's top. */
const REVEAL_TOP_MARGIN_PX = 8;

/** How long after a wheel turned up sideways a move up is still its scroll:
 *  an input's scroll comes a frame or two later, more on a busy machine. */
const SIDEWAYS_INTENT_MS = 1_000;

export function useTranscriptViewport({
  threadId,
  itemCount,
  hasMoreOlder,
  loadOlder,
  followPaused,
  sentAt = null,
  growthKey,
  startAt = null,
  onPlace
}: {
  threadId: string | null;
  /** Transcript items loaded: the render window counts them. */
  itemCount: number;
  hasMoreOlder: boolean;
  loadOlder: (apply: ApplyOlder) => Promise<void>;
  /** Holds following while true (a run open in the transcript, so what is
   *  open is not scrolled away). */
  followPaused: boolean;
  /** When the newest message the reader sent from this page was written
   *  (ISO time, null with none): a newer one takes them to the end, from
   *  wherever they were reading. */
  sentAt?: string | null;
  /** Changes whenever the end can have grown without the item count
   *  moving: a newest row in place of a trimmed oldest, a streaming reply,
   *  the working line, a voice line. */
  growthKey: string;
  /** Opens at this row (History opened by Read beside, or shown again)
   *  rather than at the end. Read once, when the conversation first opens. */
  startAt?: TranscriptPlace | null;
  /** Told where the reader is as they scroll: null at the end. */
  onPlace?: (place: TranscriptPlace | null) => void;
}) {
  const key = threadId ?? "";
  const startAtRef = useRef(startAt);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The box as last read or written here: each reading is taken against it
  // (followAfterScroll), and one that finds scrollTop where a write left it
  // is that write's echo, not the reader.
  const lastBoxRef = useRef<ScrollBox | null>(null);
  // The conversation the reader left the end of. Any other one follows, so
  // a conversation opened or switched to starts at its end.
  const detachedRef = useRef<string | null>(null);
  const openedRef = useRef<string | undefined>(undefined);
  const touchYRef = useRef<number | null>(null);
  /** Whether the reader followed when the finger came down, and whether the
   *  finger has scrolled the transcript since (a hold let go by a scroll the
   *  page did not make). */
  const followedAtTouchRef = useRef(false);
  const touchScrolledRef = useRef(false);
  /** When a wheel was last turned up sideways (Shift, a trackpad across a
   *  wide table): within SIDEWAYS_INTENT_MS, a move up the layout does not
   *  explain is the reader's, however small. Reads at the end keep it; the
   *  reader going back to the end themselves (Latest, a send, a
   *  conversation opened) clears it. */
  const sidewaysAtRef = useRef<number | null>(null);
  /** Where the scroller was when a wheel or finger stopped following: until
   *  a scroll moves it from there, a read that finds the end follows nothing. */
  const heldAtRef = useRef<number | null>(null);
  // This commit's values, for code resuming after an await or inside a
  // write's commit. Set by the first layout effect, before any other runs.
  const live = useRef({ key, followPaused });
  // True while an older page is written: the layout inside that commit is
  // half done (the top slot gone, the browser clamping scrollTop to a shorter
  // end) and decides nothing; the page's own reading before it does.
  const writingOlderRef = useRef(false);
  // Tracks transitions of followPaused so collapsing a disclosure never jumps
  // scrollTop down before its close animation shrinks upward.
  const prevFollowPausedRef = useRef(followPaused);
  const revealRafRef = useRef<number | null>(null);
  const revealExpectedTopRef = useRef<number | null>(null);

  const [detached, setDetached] = useState<string | null>(null);
  const [endHidden, setEndHidden] = useState(false);
  // Opening at a place, everything is drawn at once: rows released later
  // would land above the place and move it.
  const [windowState, setWindowState] = useState({ thread: key, size: startAt ? Number.POSITIVE_INFINITY : INITIAL_RENDER_WINDOW });
  // Each conversation's older load, kept with the conversation (see the store).
  const olderLoad = useOlderLoadsStore((state) => state.byThread.get(key));
  // A first page that does not fill the pane, with older messages to come,
  // is kept out of sight until older pages fill it or the start is reached:
  // shown at once, its rows sat near the top and jumped to the
  // bottom when the older page landed. Per conversation.
  const [filledThread, setFilledThread] = useState<string | null>(null);

  const renderWindow = windowState.thread === key ? windowState.size : INITIAL_RENDER_WINDOW;
  const windowed = itemCount > renderWindow;
  const olderError = olderLoad?.status === "failed" ? olderLoad.error : null;
  const filling = filledThread !== key && hasMoreOlder && olderError === null;
  const following = detached !== key;

  useLayoutEffect(() => {
    live.current = { key, followPaused };
  });

  const isFollowing = () => detachedRef.current !== live.current.key;
  const follow = (next: boolean) => {
    const id = next ? null : live.current.key;
    detachedRef.current = id;
    if (next) heldAtRef.current = null;
    setDetached(id);
  };
  const noteEnd = (el: HTMLElement) => setEndHidden(distanceFromEnd(boxOf(el)) > AT_END_PX);
  const pin = (el: HTMLElement) => {
    el.scrollTop = el.scrollHeight;
    lastBoxRef.current = boxOf(el);
    setEndHidden(false);
  };
  /** Reads the scroller as its scroll event will, and decides following by
   *  it. Every decision reads it first: a scroll's event comes with the next
   *  frame, and a commit or a page landing before then must not take a
   *  reader who just scrolled up for one still following. */
  const readScroll = (el: HTMLElement): ScrollBox => {
    const before = lastBoxRef.current;
    const now = boxOf(el);
    // A hidden scroller (its pane hidden while mounted) reads all zeros: that
    // is no scroll, and least of all the reader reaching the end. The box
    // before it is kept for when it is shown again.
    if (now.client === 0 || writingOlderRef.current) return now;
    lastBoxRef.current = now;
    // Still where a wheel or finger left it: its scroll is yet to come, and
    // the end it reads is not the reader coming back. Content that all fits
    // has nothing to scroll back with: it lets go. Content that shrank pulls
    // the scroller back to its new end: the hold moves there.
    if (heldAtRef.current !== null) {
      if (now.top === heldAtRef.current && now.height > now.client) return now;
      const pulledBack = before !== null && now.height < before.height && now.top < heldAtRef.current && distanceFromEnd(now) <= AT_END_PX;
      if (pulledBack && now.height > now.client) {
        heldAtRef.current = now.top;
        return now;
      }
      heldAtRef.current = null;
      if (touchYRef.current !== null) touchScrolledRef.current = true;
    }
    // A wheel turned up sideways stopped nothing by itself: the transcript
    // moving up after it does, by however little.
    if (sidewaysAtRef.current !== null && performance.now() - sidewaysAtRef.current > SIDEWAYS_INTENT_MS) sidewaysAtRef.current = null;
    if (sidewaysAtRef.current !== null && before !== null && isFollowing() && movedUpByReader(before, now)) {
      follow(false);
      return now;
    }
    follow(followAfterScroll(isFollowing(), before, now));
    return now;
  };
  // The reader's own send takes them to the end, whether they were following
  // or had scrolled up to read: what they sent, and the answer to it, are
  // what they look for next. Once, at the send: an open run still holds what
  // follows after it.
  // The newest send seen: only a newer one moves the reader (a message
  // settling into the transcript leaves an older one, or none). One clock
  // writes them all, so it holds across conversations too.
  const sentRef = useRef(sentAt);
  const onSent = useEffectEvent(() => {
    const seen = sentRef.current;
    if (sentAt === null || (seen !== null && sentAt <= seen)) return;
    sentRef.current = sentAt;
    sidewaysAtRef.current = null;
    follow(true);
    const el = scrollRef.current;
    if (el) pin(el);
  });
  useLayoutEffect(() => { onSent(); }, [sentAt]);
  const loadOf = (id: string) => useOlderLoadsStore.getState().byThread.get(id);
  const setLoad = (id: string, load: OlderLoad | null) => useOlderLoadsStore.getState().set(id, load);

  // The window counts items, and a stretch of tool-only steps folds into one
  // run line, so 24 items can be two rows that do not fill the screen.
  // Painted like that, they sit at the top and jump to the bottom when the
  // rest is released. So before the first paint (a layout effect's update
  // renders synchronously) the window doubles until the transcript overflows
  // or holds everything. A box with no height is left to the release.
  useLayoutEffect(() => {
    if (!windowed) return;
    const el = scrollRef.current;
    if (!el || el.clientHeight === 0 || el.scrollHeight > el.clientHeight) return;
    setWindowState({ thread: key, size: renderWindow * 2 });
  }, [windowed, key, renderWindow, itemCount]);

  // Mounting a long transcript in one pass was ~80ms of reconciliation, enough
  // to eat the dock's open animation, and all but the last screenful is out
  // of sight. So a window is drawn first and the rest released once the
  // browser has painted: two frames, one to paint, one to be sure it landed,
  // then at low priority. (content-visibility measured as a no-op: the cost
  // is reconciliation, not layout or paint.)
  useEffect(() => {
    if (!windowed) return;
    const id = key;
    let raf = requestAnimationFrame(() => {
      raf = requestAnimationFrame(() => startTransition(() => setWindowState({ thread: id, size: Number.POSITIVE_INFINITY })));
    });
    return () => cancelAnimationFrame(raf);
  }, [windowed, key]);

  const cancelReveal = useCallback(() => {
    if (revealRafRef.current !== null) {
      cancelAnimationFrame(revealRafRef.current);
      revealRafRef.current = null;
    }
    revealExpectedTopRef.current = null;
  }, []);
  useEffect(() => cancelReveal, [cancelReveal, key]);

  const revealExpanded = useCallback((target: HTMLElement) => {
    cancelReveal();
    const el = scrollRef.current;
    // Ignore portaled disclosures (such as a subagent's TaskStepsPeek popover)
    // that inherit RevealExpandedContext while living outside this scroller.
    if (!el || el.clientHeight === 0 || !within(target, el)) return;
    // Snapshot whether the reader was at the end before the disclosure opened:
    // if so, keep the end in view (including footer/padding under the run) as
    // far as possible without pushing the run's header off the top, so opening
    // the latest run does not immediately pop the "scroll to latest" button.
    const wasAtEnd = detachedRef.current !== live.current.key && distanceFromEnd(lastBoxRef.current ?? boxOf(el)) <= AT_END_PX;
    const deadline = performance.now() + REVEAL_MAX_MS;
    let firstFrame = true;
    const step = () => {
      const scroller = scrollRef.current;
      if (!scroller || !within(target, scroller) || scroller.clientHeight === 0) {
        revealRafRef.current = null;
        revealExpectedTopRef.current = null;
        return;
      }
      // Yield immediately if cancelled or if the reader scrolled via keyboard
      // (PageUp/ArrowUp), scrollbar drag, or any other input since the previous frame.
      if (!firstFrame && (revealExpectedTopRef.current === null || Math.abs(scroller.scrollTop - revealExpectedTopRef.current) > 1)) {
        revealRafRef.current = null;
        revealExpectedTopRef.current = null;
        return;
      }
      // If the disclosure already closed (e.g. rapid click-open then click-close
      // mid-animation), stop before writing scrollTop so collapsing never jumps down.
      const openingFold = target.querySelector<HTMLElement>('[data-slot="fold"][data-state="open"]');
      if (target.querySelector('[data-slot="fold"]') !== null && !openingFold) {
        revealRafRef.current = null;
        revealExpectedTopRef.current = null;
        return;
      }
      const scRect = scroller.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      const maxDown = Math.max(0, tRect.top - (scRect.top + REVEAL_TOP_MARGIN_PX));
      const needed = wasAtEnd
        ? Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight)
        : Math.max(0, tRect.bottom + REVEAL_BOTTOM_MARGIN_PX - scRect.bottom);
      const delta = Math.min(needed, maxDown);
      if (delta > 0.5) {
        scroller.scrollTop += delta;
        lastBoxRef.current = boxOf(scroller);
      }
      revealExpectedTopRef.current = scroller.scrollTop;
      setEndHidden(distanceFromEnd(boxOf(scroller)) > AT_END_PX);
      const hasAnimation = Boolean(
        openingFold && (
          (typeof openingFold.getAnimations === "function" && openingFold.getAnimations().length > 0) ||
          (firstFrame && typeof getComputedStyle === "function" && (() => {
            const name = getComputedStyle(openingFold).animationName;
            return Boolean(name && name !== "none");
          })())
        )
      );
      firstFrame = false;
      if (hasAnimation && performance.now() < deadline) {
        revealRafRef.current = requestAnimationFrame(step);
      } else {
        revealRafRef.current = null;
        revealExpectedTopRef.current = null;
      }
    };
    step();
  }, [cancelReveal]);

  // A conversation's first content opens at its end. After that, each commit
  // that can have grown the transcript keeps a following reader at the end,
  // before the paint: a new message, the window opening (its rows go ABOVE
  // the ones on screen, which would leave scrollTop pointing into older
  // messages), a streaming reply. Closing a fold never yanks scrollTop down
  // ahead of its close animation, and leaving a pause while away from the
  // end keeps the reader's place instead of teleporting to the bottom.
  const onGrowth = useEffectEvent(() => {
    const el = scrollRef.current;
    const wasPaused = prevFollowPausedRef.current;
    prevFollowPausedRef.current = followPaused;
    if (!el) return;
    if (openedRef.current !== key && itemCount > 0) {
      const place = startAtRef.current;
      if (place) {
        const row = rowByKey(el, place.messageId);
        startAtRef.current = null;
        if (row) {
          openedRef.current = key;
          sidewaysAtRef.current = null;
          follow(false);
          el.scrollTop = contentTop(el, row) - place.offset;
          lastBoxRef.current = boxOf(el);
          noteEnd(el);
          return;
        }
      }
      openedRef.current = key;
      sidewaysAtRef.current = null;
      follow(true);
      pin(el);
      return;
    }
    const unpaused = wasPaused && !followPaused;
    const before = lastBoxRef.current;
    const now = readScroll(el);
    if (hasClosingFold(el, true)) {
      cancelReveal();
      if (unpaused && before !== null && distanceFromEnd(before) > AT_END_PX && distanceFromEnd(now) > AT_END_PX) {
        follow(false);
      }
      noteEnd(el);
      return;
    }
    if (unpaused) cancelReveal();
    if (unpaused && before !== null && distanceFromEnd(before) > AT_END_PX && distanceFromEnd(now) > AT_END_PX) {
      follow(false);
      noteEnd(el);
      return;
    }
    if (isFollowing() && !followPaused) pin(el);
    else noteEnd(el);
  });
  useLayoutEffect(() => {
    onGrowth();
  }, [key, itemCount, renderWindow, growthKey, followPaused]);

  useLayoutEffect(() => {
    if (!filling) return;
    const el = scrollRef.current;
    if (el && overflows(el)) setFilledThread(key);
  }, [filling, key, itemCount, renderWindow, growthKey]);

  // Synchronous growth callback for isolated leaf children (such as the
  // streaming reply bubble) that update without re-rendering the list.
  const notifyGrowthRef = useRef<() => void>(() => {});
  useLayoutEffect(() => {
    notifyGrowthRef.current = () => {
      const el = scrollRef.current;
      if (!el) return;
      if (filling && overflows(el)) setFilledThread(key);
      readScroll(el);
      if (isFollowing() && !live.current.followPaused) pin(el);
      else noteEnd(el);
    };
  });
  const notifyGrowth = useCallback(() => { notifyGrowthRef.current(); }, []);

  // Wraps an older page's write (see ApplyOlder): the reader's place is
  // measured right before the rows land and restored right after, with the
  // window released in the same commit so every row lands at once. Inserted
  // a commit or two apart, they moved the reader by the rows still to come.
  // This transcript's part in an older page landing (applyToShown): its
  // reader's place measured before the write, with the window released in
  // the write's commit, and put back after.
  const prepareOlder = useEffectEvent(() => {
    const el = scrollRef.current;
    // Hidden, nothing in it can be measured, nor kept in place.
    if (!el || el.clientHeight === 0) return { finish: () => {}, cancel: () => {} };
    const id = key;
    const before = readScroll(el);
    const rows = rowTops(el);
    writingOlderRef.current = true;
    setWindowState((current) => (current.thread === id && current.size === Number.POSITIVE_INFINITY
      ? current
      : { thread: id, size: Number.POSITIVE_INFINITY }));
    return {
      cancel: () => { writingOlderRef.current = false; },
      finish: () => {
        writingOlderRef.current = false;
        if (isFollowing() && !live.current.followPaused) {
          pin(el);
          return;
        }
        const row = rows.find((r) => r.node.isConnected);
        el.scrollTop = scrollTopAfterPrepend(
          { top: before.top, height: before.height, anchorTop: row?.top ?? null },
          { height: el.scrollHeight, anchorTop: row ? contentTop(el, row.node) : null }
        );
        // A hold moves with the reader's row: this move is not theirs.
        if (heldAtRef.current !== null) heldAtRef.current = el.scrollTop;
        lastBoxRef.current = boxOf(el);
        noteEnd(el);
      }
    };
  });
  useLayoutEffect(() => {
    if (!threadId) return;
    const transcript: ShownTranscript = { prepare: () => prepareOlder() };
    let views = shownTranscripts.get(threadId);
    if (!views) shownTranscripts.set(threadId, views = new Set());
    views.add(transcript);
    return () => {
      const shown = shownTranscripts.get(threadId);
      shown?.delete(transcript);
      if (shown?.size === 0) shownTranscripts.delete(threadId);
    };
  }, [threadId]);

  const runLoad = async (id: string) => {
    setLoad(id, { status: "loading" });
    try {
      await loadOlder((write) => applyToShown(id, write));
      setLoad(id, null);
    } catch (err) {
      setLoad(id, { status: "failed", error: errorText(err) });
    }
  };

  // Older messages load as the reader scrolls within a screen of the top, or
  // when what is loaded does not fill the pane: a "Load 50
  // older" button asked of the reader what no chat does. One at a time per
  // conversation; after a failure only Retry asks again.
  const maybeLoadOlder = () => {
    const el = scrollRef.current;
    if (!el || !threadId) return;
    const load = loadOf(threadId);
    const ask = shouldLoadOlder(boxOf(el), {
      hasMore: hasMoreOlder,
      failed: load?.status === "failed",
      loading: load?.status === "loading",
      windowed
    });
    if (ask) void runLoad(threadId);
  };

  const retryOlder = () => {
    if (!threadId || loadOf(threadId)?.status !== "failed") return;
    void runLoad(threadId);
  };

  /** Loads the page before the oldest loaded, as a reader near the top does:
   *  false when none can start (none more, one loading, one failed). */
  const loadOlderPage = (): boolean => {
    if (!threadId || !hasMoreOlder) return false;
    const status = loadOf(threadId)?.status;
    if (status === "loading" || status === "failed") return false;
    void runLoad(threadId);
    return true;
  };

  // After commits that can change whether older messages are needed: a page
  // that does not fill the pane, or a reader still within a screen of the top
  // when a page lands, reads on.
  const olderLoadStatus = olderLoad?.status ?? null;
  const checkOlder = useEffectEvent(maybeLoadOlder);
  useEffect(() => {
    checkOlder();
  }, [threadId, hasMoreOlder, itemCount, windowed, olderLoadStatus, growthKey]);

  // Growth no commit announces: the scroller's own box (a pane resize, the
  // phone keyboard), and each row's (the markdown renderer reflowing a reply,
  // an image, a streaming delta inside a row). A following reader is pinned
  // on the next frame; content that now fills the pane is shown; content
  // that no longer does reads on.
  const onResize = useEffectEvent((): boolean => {
    const el = scrollRef.current;
    if (!el) return false;
    if (overflows(el)) setFilledThread((current) => (current === key ? current : key));
    readScroll(el);
    maybeLoadOlder();
    if (hasClosingFold(el)) {
      noteEnd(el);
      return false;
    }
    if (isFollowing() && !followPaused) return true;
    noteEnd(el);
    return false;
  });
  const onPinFrame = useEffectEvent(() => {
    const el = scrollRef.current;
    if (!el) return;
    readScroll(el);
    if (hasClosingFold(el)) {
      noteEnd(el);
      return;
    }
    if (isFollowing() && !followPaused) pin(el);
  });
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let raf: number | null = null;
    const keepPinned = () => {
      // Cancel before deciding: a pin queued by an earlier event must not
      // survive one after which the reader no longer follows.
      if (raf !== null) {
        cancelAnimationFrame(raf);
        raf = null;
      }
      if (!onResize()) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        onPinFrame();
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(keepPinned);
    observer?.observe(el);
    // The scroller's own box does not change when the transcript grows, so
    // the centring column (whose height tracks every row) is observed once
    // instead of disconnecting and re-observing hundreds of individual rows
    // on every DOM mutation.
    const column = el.querySelector('[data-slot="transcript-column"]') ?? el;
    if (column !== el) observer?.observe(column);
    // A row leaving is a change of the content's height that nothing else
    // reports before the next commit: the working line leaves by itself when
    // the reply starts and the browser pulls scrollTop back with it. Unread,
    // that was taken for the reader scrolling up as soon as the reply's row
    // made the content taller again: following stopped, 35px short of the end,
    // on any reply that came in one piece. So the scroller is read when the
    // rows change, before the next commit can grow them.
    const rowsChanged = typeof MutationObserver === "undefined" ? null : new MutationObserver(keepPinned);
    rowsChanged?.observe(column, { childList: true });
    const vv = window.visualViewport;
    vv?.addEventListener("resize", keepPinned);
    vv?.addEventListener("scroll", keepPinned);
    return () => {
      observer?.disconnect();
      rowsChanged?.disconnect();
      vv?.removeEventListener("resize", keepPinned);
      vv?.removeEventListener("scroll", keepPinned);
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, []);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (revealExpectedTopRef.current !== null && Math.abs(el.scrollTop - revealExpectedTopRef.current) > 1) {
      cancelReveal();
    }
    readScroll(el);
    noteEnd(el);
    onPlace?.(isFollowing() ? null : placeOf(el));
    maybeLoadOlder();
  };

  // A scroll up by wheel or finger stops following at once, before its
  // scroll event: a streaming reply pins the end between those, and would
  // take back a scroll smaller than DETACH_PX each time. Only one over the
  // conversation itself: a box drawn outside it (a reply opened from a
  // line, a picture) passes its events here too, through React.
  const onWheel = (event: WheelEvent<HTMLDivElement>) => {
    cancelReveal();
    const el = scrollRef.current;
    if (!el || !within(event.target, el) || event.deltaY >= 0 || el.scrollHeight <= el.clientHeight || innerScrollsUp(event.target, el)) return;
    // A pinch zooms (the wheel with Ctrl): it scrolls nothing.
    if (event.ctrlKey) return;
    // Mostly sideways (Shift with the wheel, a trackpad across a wide table),
    // it may not move the transcript at all: it stops following only once
    // the transcript moves up (readScroll). A page pin made before its
    // scroll can cancel that scroll; then the reader is where they were.
    if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
      sidewaysAtRef.current = performance.now();
      return;
    }
    follow(false);
    heldAtRef.current = el.scrollTop;
  };
  const onTouchStart = (event: TouchEvent<HTMLDivElement>) => {
    cancelReveal();
    touchYRef.current = event.touches[0]?.clientY ?? null;
    followedAtTouchRef.current = isFollowing();
    touchScrolledRef.current = false;
  };
  const onTouchMove = (event: TouchEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    const y = event.touches[0]?.clientY;
    const from = touchYRef.current;
    if (!el || y === undefined || from === null || !within(event.target, el)) return;
    touchYRef.current = y;
    // The finger moving down scrolls the transcript up.
    if (y > from && el.scrollHeight > el.clientHeight && !innerScrollsUp(event.target, el)) {
      // A move whose scroll event has not come yet is the finger scrolling.
      if (heldAtRef.current !== null && el.scrollTop !== heldAtRef.current) touchScrolledRef.current = true;
      follow(false);
      heldAtRef.current = el.scrollTop;
    }
  };

  // A finger lifted: its hold lets go. One that scrolled the transcript
  // nowhere since it came down (a swipe across a wide table; the page's own
  // moves do not count) leaves a reader who followed then following again,
  // at the end the reply has grown to meanwhile; otherwise the scroller is
  // read as it is.
  const onTouchEnd = () => {
    const el = scrollRef.current;
    // A move whose scroll event has not come yet is read first (a flick).
    if (el && heldAtRef.current !== null) readScroll(el);
    touchYRef.current = null;
    if (!el || heldAtRef.current === null) return;
    heldAtRef.current = null;
    if (!touchScrolledRef.current && followedAtTouchRef.current) {
      follow(true);
      if (!live.current.followPaused) pin(el);
      return;
    }
    readScroll(el);
  };

  const scrollToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    sidewaysAtRef.current = null;
    follow(true);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  return {
    scrollRef,
    onScroll,
    onWheel,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    renderWindow,
    /** Offer the way to the latest: the reader left the end, or a pause
     *  holds them while the end grew out of sight. */
    showLatest: !following || (followPaused && endHidden),
    /** Kept at the end as it grows: neither scrolled up nor held by a pause. */
    pinned: following && !followPaused,
    /** Whether the reader is with the end now, a pause aside: read when
     *  asked, as an event handler needs it. */
    followingNow: isFollowing,
    scrollToLatest,
    /** Where the reader is now: the row at the top of the view. */
    currentPlace: (): TranscriptPlace | null => (scrollRef.current ? placeOf(scrollRef.current) : null),
    loadingOlder: olderLoad?.status === "loading",
    olderError,
    retryOlder,
    loadOlderPage,
    filling,
    notifyGrowth,
    revealExpanded
  };
}

/** Whether an event's target is in the conversation's own markup. */
function within(target: EventTarget, el: HTMLElement): boolean {
  return target instanceof Node && el.contains(target);
}
