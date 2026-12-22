import { memo, useContext, useRef, useState } from "react";
import { Bookmark, MoreHorizontal, Share } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/components/CopyButton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatClockMinutes, formatDateTimeTitle, formatDuration } from "@/lib/format";
import { VoiceMarkerHeader } from "./VoiceMarkerHeader";
import { ChatProvenanceLine } from "./ChatProvenanceLine";
import type { ChatProvenance } from "./chatProvenance";
import type { RowActions } from "./row-actions";
import { OpenInPanelButton } from "@/routes/reply-tabs/OpenInPanelButton";
import { useReplyHasTab } from "@/routes/reply-tabs/reply-tab-target";
import { ShareBeginContext } from "./share-selection-state";
import { DeleteMessageButton } from "./DeleteMessageButton";
import { useBookmarkFor } from "@/store/bookmarks";
import { BookmarkDropdownMenuItem } from "@/routes/bookmarks/BookmarkControls";
import { toggleBookmarkAction } from "@/routes/bookmarks/bookmark-actions";
import { ChatThreadIdContext } from "./chat-thread-context";

export function EphemeralAssistantBubble({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-1 opacity-70">
      <VoiceMarkerHeader ephemeral />
      {text && (
        <div data-chat-prose="text" className="text-sm leading-[1.6] whitespace-pre-wrap break-words">{text}</div>
      )}
    </div>
  );
}

export function AssistantReplyGroup({
  provenance,
  children
}: {
  provenance: ChatProvenance;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1">
      <ChatProvenanceLine provenance={provenance} grouped />
      {children}
    </div>
  );
}

/** A drawn row, and where its time is.
 *
 *  The user's message and each turn's last reply carry theirs on a line
 *  under them, with Copy (RowActionLine). Any other row that has one (a
 *  worker's reply, the event that woke a turn) shows its clock on hover in the
 *  16px gap above it, and only that small time names the full date: a title
 *  on the whole row used to pop over whatever was being read. No hover on a
 *  touch screen: the dividers keep the time there.
 *
 *  Every row is framed, with or without either: a turn's last reply gains its
 *  line when the turn ends, and a frame appearing then would remount the row. */
export const RowFrame = memo(function RowFrame({ rowKey, holds, at, actions, actionsFollowed = false, noticeMember = false, shareable = false, children }: {
  /** Its key, for telling what arrived (arriving-rows). */
  rowKey: string;
  /** The messages it stands for folded (a run of notices): a reader's place
   *  saved on one of them in another list is found at this row. */
  holds?: readonly string[];
  at: string | null;
  actions: RowActions | null;
  /** True when another drawn row or trailing indicator follows this row so
   *  mouse layouts pull the next row 8px closer without a CSS `:has(~ ...)` scan. */
  actionsFollowed?: boolean;
  /** True for an expanded NoticeRunMember standing under its run's header. */
  noticeMember?: boolean;
  /** It can go into a shared image: its line offers Share as image. */
  shareable?: boolean;
  children: ReactNode;
}) {
  return (
    // Its parts stand apart as the column's rows do (16px).
    // By its slot (globals.css): a row whose content drew nothing is hidden,
    // and the row after an action line comes 8px closer.
    <div
      data-slot="transcript-row"
      data-row-key={rowKey}
      data-row-holds={holds?.join(" ")}
      data-actions-followed={actions && actionsFollowed ? "" : undefined}
      data-notice-member={noticeMember ? "" : undefined}
      className="group/row relative flex flex-col gap-4"
    >
      {children}
      {actions && <RowActionLine {...actions} rowKey={rowKey} shareable={shareable} />}
      {at && <RowTime at={at} />}
    </div>
  );
});

/** The line under a message that holds its Copy and its time.
 *
 *  It is part of the row and keeps its height whether or not it shows: in the
 *  gap between two rows it shared a corner with the next row's time and fell
 *  into the transcript's bottom fade, and a line that came and went would
 *  move everything under it. With a mouse it stands 4px under its message
 *  and 8px over the row after it (that one by the row's slot, globals.css),
 *  36px from a reply to the next turn: at 10 and 16 a hidden line left a 50px
 *  hole against the 16px between a turn's own rows. A
 *  touch screen keeps 10 and 16: every line shows there, and Copy's 44px
 *  touch area needs the room. The most recent
 *  reply's always shows; an older reply's and the user's show while their
 *  row is hovered or holds keyboard focus (`:focus-visible`: a click's focus
 *  would keep the line after the pointer left). A touch screen cannot hover,
 *  so there every line shows. Memoized: a streaming reply redraws the list
 *  per delta, and the line formats a time. */
const RowActionLine = memo(function RowActionLine({ side, copy, at, label, workedMs, latest, messageId, deleteId, rowKey, shareable }: RowActions & { rowKey: string; shareable: boolean }) {
  const inPanel = useReplyHasTab(messageId);
  const threadId = useContext(ChatThreadIdContext);
  const bookmark = useBookmarkFor("reply", side === "start" ? messageId : null);
  const [menuMounted, setMenuMounted] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const openedByKeyboardRef = useRef(false);
  // Where a conversation can share: a row that can be shared offers it.
  const beginShare = useContext(ShareBeginContext);
  const canBookmarkReply = side === "start" && copy !== null && messageId !== null && threadId !== null;
  const canShare = copy !== null && shareable && beginShare !== null;
  const hasReplyOverflow = side === "start" && (canBookmarkReply || canShare);
  return (
    <div
      data-slot="row-actions"
      data-side={side}
      className={cn(
        "-mt-3 flex h-6 min-w-0 items-center gap-0.5 transition-opacity duration-150 ease-(--ease-ui) pointer-coarse:-mt-1.5",
        // The button's own 5px inset puts the icon on the message's edge.
        side === "end" ? "-mr-[5px] justify-end" : "-ml-[5px]",
        !latest && !inPanel && !bookmark && !menuOpen && "opacity-0 group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100 pointer-coarse:opacity-100"
      )}
    >
      {side === "end" && <RowStamp at={at} label={null} workedMs={null} />}
      {copy !== null && <CopyButton text={copy} label="Copy message" />}
      {side === "end" && canShare && <ShareButton onClick={() => beginShare(rowKey)} />}
      {copy !== null && messageId !== null && <OpenInPanelButton messageId={messageId} text={copy} />}
      {hasReplyOverflow && (
        menuMounted ? (
          <DropdownMenu
            open={menuOpen}
            onOpenChange={(next) => {
              if (!next) openedByKeyboardRef.current = false;
              setMenuOpen(next);
            }}
          >
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-slot="reply-more-actions"
                aria-label="More actions"
                title="More actions"
                className="hit relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-chrome transition-colors hover:bg-foreground/10 hover:text-foreground data-[state=open]:bg-foreground/10 data-[state=open]:text-foreground pointer-coarse:ml-4.5"
              >
                <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              onFocus={(event) => {
                if (!openedByKeyboardRef.current) return;
                openedByKeyboardRef.current = false;
                if (event.target !== event.currentTarget) return;
                // On the first keyboard open, Radix's document keydown listener
                // was not mounted yet when the trigger key fired, so Radix's
                // RovingFocusGroup skips entry focus and leaves focus on
                // [role="menu"] instead of the first enabled menuitem.
                const firstItem = event.currentTarget.querySelector<HTMLElement>(
                  '[role="menuitem"]:not([data-disabled]):not([aria-disabled="true"]), [role="menuitemcheckbox"]:not([data-disabled]):not([aria-disabled="true"]), [role="menuitemradio"]:not([data-disabled]):not([aria-disabled="true"])'
                );
                firstItem?.focus({ preventScroll: true });
              }}
            >
              {canBookmarkReply && (
                <BookmarkDropdownMenuItem
                  body={{ kind: "reply", targetId: messageId, threadId, text: copy }}
                  addLabel="Bookmark reply"
                />
              )}
              {canShare && (
                <DropdownMenuItem onSelect={() => beginShare(rowKey)}>
                  <Share className="h-4 w-4" aria-hidden />
                  <span>Share as image</span>
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <button
            type="button"
            data-slot="reply-more-actions"
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={false}
            title="More actions"
            onKeyDown={(event) => {
              if (event.repeat) return;
              if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openedByKeyboardRef.current = true;
                setMenuMounted(true);
                setMenuOpen(true);
              }
            }}
            onClick={(event) => {
              openedByKeyboardRef.current = event.detail === 0;
              setMenuMounted(true);
              setMenuOpen(true);
            }}
            className="hit relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-chrome transition-colors hover:bg-foreground/10 hover:text-foreground pointer-coarse:ml-4.5"
          >
            <MoreHorizontal className="h-3.5 w-3.5" aria-hidden />
          </button>
        )
      )}
      {/* Last on the line: the one that takes something away. */}
      {deleteId !== null && <DeleteMessageButton messageId={deleteId} />}
      {side === "start" && <RowStamp at={at} label={label} workedMs={workedMs} />}
      {side === "start" && bookmark && (
        <button
          type="button"
          data-slot="reply-bookmarked"
          onClick={() => { void toggleBookmarkAction({ kind: "reply", targetId: bookmark.targetId }, bookmark); }}
          aria-label="Remove bookmark"
          title="Bookmarked — click to remove"
          className="hit relative inline-flex h-6 shrink-0 items-center gap-1 rounded-sm px-1 text-2xs font-medium text-status-input-fg transition-colors hover:bg-sel"
        >
          <Bookmark className="size-3 fill-current" aria-hidden />
          <span className="hidden @[24rem]:inline">Saved</span>
        </button>
      )}
    </div>
  );
});

/** A row's time on its action line; its title names the full date. Before
 *  it, for a turn that said nothing, the words that it finished: with no reply
 *  above the line, the time alone would not say what ended. After a
 *  long turn's it says how long the turn worked: while the row is hovered or
 *  holds keyboard focus, the rule an older reply's line shows by, so the two
 *  never disagree; and always on a touch screen, which can do neither (a tap
 *  to reveal it was one step too many there). */
function RowStamp({ at, label, workedMs }: { at: string; label: string | null; workedMs: number | null }) {
  const clock = formatClockMinutes(at);
  if (!clock) return null;
  return (
    <span className="min-w-0 truncate whitespace-nowrap px-[5px] text-2xs tabular-nums text-faint">
      {label !== null && <span data-slot="row-label">{label}{" · "}</span>}
      <time data-slot="row-stamp" dateTime={at} title={formatDateTimeTitle(at) || undefined}>{clock}</time>
      {workedMs !== null && (
        <span
          data-slot="row-worked"
          className="opacity-0 transition-opacity duration-150 ease-(--ease-ui) group-hover/row:opacity-100 group-has-[:focus-visible]/row:opacity-100 pointer-coarse:opacity-100"
        >
          {" · "}Worked for {formatDuration(workedMs)}
        </span>
      )}
    </span>
  );
}

/** Memoized on its time: a streaming reply redraws the list per delta, and
 *  formatting every row's time each time cost ~100ms at 300 rows. */
const RowTime = memo(function RowTime({ at }: { at: string }) {
  const clock = formatClockMinutes(at);
  if (!clock) return null;
  return (
    <time
      data-slot="row-time"
      dateTime={at}
      title={formatDateTimeTitle(at) || undefined}
      className="absolute -top-4 right-0 h-4 text-2xs leading-4 tabular-nums text-faint opacity-0 transition-opacity duration-150 ease-(--ease-ui) group-hover/row:opacity-100 pointer-coarse:hidden"
    >
      {clock}
    </time>
  );
});

/** The transcript's only visible times (see chat-dividers.ts). Memoized, as
 *  its full-time title is formatted, and a streaming reply redraws the list
 *  per delta. */
export const ChatDateSeparator = memo(function ChatDateSeparator({ timestamp, label }: { timestamp: string; label: string }) {
  return (
    // `aria-label`, not just the text: `separator` makes its children
    // presentational, so a screen reader would announce the rule and drop the
    // time. The `<time>` stays for the machine-readable `datetime`.
    <div
      className="my-1 flex items-center gap-3 text-2xs text-faint"
      role="separator"
      aria-label={label}
    >
      <span aria-hidden className="h-px flex-1 bg-border-soft" />
      <time className="shrink-0 tabular-nums" dateTime={timestamp} title={formatDateTimeTitle(timestamp) || undefined}>
        {label}
      </time>
      <span aria-hidden className="h-px flex-1 bg-border-soft" />
    </div>
  );
});

/** Where what the user has not read begins, back in the conversation: a
 *  line across in the colour of what waits for review, as a date's is. */
export function NewRepliesLine({ ref }: { ref?: Ref<HTMLDivElement> }) {
  return (
    <div
      ref={ref}
      data-slot="new-replies-line"
      className="my-1 flex scroll-mt-3 items-center gap-3 text-2xs font-medium text-status-review"
      role="separator"
      aria-label="New replies start here"
    >
      <span aria-hidden className="h-px flex-1 bg-status-review/60" />
      <span className="shrink-0">New</span>
      <span aria-hidden className="h-px flex-1 bg-status-review/60" />
    </div>
  );
}

/** Starts picking messages to share, at this one. As quiet as Copy beside it. */
function ShareButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Share as image"
      title="Share as image"
      // 18px further from Copy on a touch screen, as Open in panel is: their
      // 44px touch areas would otherwise overlap.
      className="hit relative inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-chrome transition-colors hover:bg-foreground/10 hover:text-foreground pointer-coarse:ml-4.5"
    >
      <Share className="h-3.5 w-3.5" aria-hidden />
    </button>
  );
}
