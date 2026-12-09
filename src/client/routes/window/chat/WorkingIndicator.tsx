import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useSecondClock } from "@/hooks/useSecondClock";
import { formatElapsedClock } from "@/lib/format";
import { Shown } from "@/components/Shown";
import { cn } from "@/lib/utils";
import { useWakeRuntimeStore } from "@/store/wake-runtime";
import { lineVisible, type WorkingLine } from "./working-line";

/** A star that opens and closes, out and back. U+2733 asks for its text
 *  form: it has an emoji one too. */
const FRAMES = ["·", "✢", "✳\uFE0E", "✶", "✻", "✽"];
const SEQUENCE = [...FRAMES, ...FRAMES.slice(1, -1).reverse()];
const FRAME_MS = 120;

const glyphListeners = new Set<() => void>();
let glyphFrame = 0;
let glyphTimer: ReturnType<typeof setInterval> | null = null;

function subscribeGlyph(listener: () => void) {
  glyphListeners.add(listener);
  if (glyphTimer === null) {
    glyphTimer = setInterval(() => {
      glyphFrame = (glyphFrame + 1) % SEQUENCE.length;
      for (const fn of glyphListeners) fn();
    }, FRAME_MS);
  }
  return () => {
    glyphListeners.delete(listener);
    if (glyphListeners.size === 0 && glyphTimer !== null) {
      clearInterval(glyphTimer);
      glyphTimer = null;
    }
  };
}

const noopSubscribe = () => () => {};
const getGlyphFrame = () => glyphFrame;
const getZeroFrame = () => 0;

export function WorkingGlyph() {
  const still = useMediaQuery("(prefers-reduced-motion: reduce)");
  const frame = useSyncExternalStore(
    still ? noopSubscribe : subscribeGlyph,
    still ? getZeroFrame : getGlyphFrame,
    getZeroFrame
  );
  return (
    // Fixed 14x14px box with strict CSS containment so 120ms glyph swaps never
    // invalidate layout or paint outside the mark itself.
    <span
      data-slot="working-glyph"
      aria-hidden="true"
      className="flex size-3.5 shrink-0 items-center justify-center text-sm leading-none text-live [contain:strict]"
    >
      {still ? "✻" : SEQUENCE[frame]}
    </span>
  );
}

/** True while `Shown` holds the last `WorkingRow` for its exit fade: freezes
 *  its reply-activity state so `useWakeRuntimeStore.clearWake` on wake finish
 *  cannot flash an aside line back into view mid-exit. */
const WorkingExitingContext = createContext(false);

/** The chat's one line while a turn works: a turning mark, what it is doing
 *  (the text shimmers; while it thinks, the heading its reasoning summary has
 *  reached), and how long the turn has run. The clock sits outside the
 *  shimmer so a tick never restarts it. It fades in as a turn starts and out
 *  as it ends (opened mid-turn, it is just there). Null: no turn works. */
export function WorkingIndicator({ line, replyingWakeId = null, onPresenceChange }: {
  line: WorkingLine | null;
  replyingWakeId?: string | null;
  /** Called synchronously on mount/unmount of the visible/exiting row so the
   *  transcript keeps its trailing spacing throughout the 150ms exit fade. */
  onPresenceChange?: (mounted: boolean) => void;
}) {
  const exiting = line === null;
  return (
    <WorkingExitingContext.Provider value={exiting}>
      <Shown when={!exiting} enter="animate-in fade-in-0 duration-150" exit="animate-out fade-out-0 duration-150">
        {line && <WorkingRow line={line} replyingWakeId={replyingWakeId} onPresenceChange={onPresenceChange} />}
      </Shown>
    </WorkingExitingContext.Provider>
  );
}

function WorkingRow({ line, replyingWakeId, onPresenceChange }: {
  line: WorkingLine;
  replyingWakeId: string | null;
  onPresenceChange?: (mounted: boolean) => void;
}) {
  useLayoutEffect(() => {
    onPresenceChange?.(true);
    return () => onPresenceChange?.(false);
  }, [onPresenceChange]);
  const [firstSeen] = useState(Date.now);
  const now = useSecondClock();
  const exiting = useContext(WorkingExitingContext);
  const liveReplyMovedAt = useWakeRuntimeStore((s) => (replyingWakeId ? s.replyActivityByWake.get(replyingWakeId) ?? null : null));
  const [heldMovedAt, setHeldMovedAt] = useState<{ wakeId: string | null; at: number | null }>({
    wakeId: replyingWakeId,
    at: liveReplyMovedAt
  });
  if (!exiting && (heldMovedAt.wakeId !== replyingWakeId || heldMovedAt.at !== liveReplyMovedAt)) {
    setHeldMovedAt({ wakeId: replyingWakeId, at: liveReplyMovedAt });
  }
  const replyMovedAt = exiting ? heldMovedAt.at : liveReplyMovedAt;
  const effectiveLine = line.replyMovedAt === undefined && typeof replyMovedAt === "number"
    ? { ...line, replyMovedAt }
    : line;
  const since = line.since ? Date.parse(line.since) : Number.NaN;
  const start = Number.isFinite(since) ? since : firstSeen;
  // While the reply moves it is what the eye follows: the line fades aside,
  // keeping its place, so the chat does not move by its height each time the
  // reply starts and stops; the second's tick brings it back once the text
  // has been still a moment.
  const aside = !lineVisible(effectiveLine, now);
  return (
    <div
      data-slot="working-indicator"
      data-state={aside ? "aside" : "shown"}
      role="status"
      className={cn(
        "flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground transition-[opacity,visibility] duration-150 ease-(--ease-ui) motion-reduce:transition-none",
        aside && "invisible opacity-0"
      )}
    >
      <WorkingGlyph />
      {/* A reasoning heading can be long: it gives way, the clock does not. */}
      <span data-slot="working-verb" className="min-w-0 truncate text-shimmer">{line.verb}…</span>
      <span data-slot="working-clock" aria-hidden="true" className="shrink-0 tabular-nums text-faint">
        {formatElapsedClock(now - start)}
      </span>
    </div>
  );
}
