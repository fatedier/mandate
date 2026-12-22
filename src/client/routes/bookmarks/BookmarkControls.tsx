import { useState } from "react";
import { Bookmark } from "lucide-react";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ContextMenuItem } from "@/components/ui/context-menu";
import { useBookmarkFor } from "@/store/bookmarks";
import { cn } from "@/lib/utils";
import type { CreateBookmarkBody } from "@shared/api/bookmarks";
import { toggleBookmarkAction } from "./bookmark-actions";

/** Shared Bookmark / Remove bookmark item for DropdownMenus across the app. */
export function BookmarkDropdownMenuItem({
  body,
  addLabel = "Bookmark",
  removeLabel = "Remove bookmark",
  icon = true
}: {
  body: CreateBookmarkBody;
  addLabel?: string;
  removeLabel?: string;
  /** False in plain-word menus such as TaskActionsItems. */
  icon?: boolean;
}) {
  const existing = useBookmarkFor(body.kind, body.targetId);
  const [busy, setBusy] = useState(false);

  const onSelect = () => {
    if (busy) return;
    setBusy(true);
    void toggleBookmarkAction(body, existing).finally(() => setBusy(false));
  };

  return (
    <DropdownMenuItem
      data-slot="bookmark-menu-item"
      disabled={busy}
      onSelect={onSelect}
      className={cn(existing && "text-status-input-fg")}
    >
      {icon && (
        <Bookmark
          aria-hidden
          className={cn("h-4 w-4", existing && "fill-current text-status-input-fg")}
        />
      )}
      <span>{existing ? removeLabel : addLabel}</span>
    </DropdownMenuItem>
  );
}

/** Shared Bookmark / Remove bookmark item for ContextMenus (such as chat resource chips). */
export function BookmarkContextMenuItem({
  body,
  addLabel = "Bookmark",
  removeLabel = "Remove bookmark"
}: {
  body: CreateBookmarkBody;
  addLabel?: string;
  removeLabel?: string;
}) {
  const existing = useBookmarkFor(body.kind, body.targetId);
  const [busy, setBusy] = useState(false);

  const onSelect = () => {
    if (busy) return;
    setBusy(true);
    void toggleBookmarkAction(body, existing).finally(() => setBusy(false));
  };

  return (
    <ContextMenuItem
      data-slot="bookmark-menu-item"
      disabled={busy}
      onSelect={onSelect}
      className={cn(existing && "text-status-input-fg")}
    >
      <Bookmark
        aria-hidden
        className={cn("h-4 w-4", existing && "fill-current text-status-input-fg")}
      />
      <span>{existing ? removeLabel : addLabel}</span>
    </ContextMenuItem>
  );
}

/** Quiet filled bookmark mark shown beside a header's ⋯ button only when the item is saved. */
export function BookmarkedHeaderMark({
  kind,
  targetId,
  className
}: {
  kind: CreateBookmarkBody["kind"];
  targetId: string | null;
  className?: string;
}) {
  const existing = useBookmarkFor(kind, targetId);
  const [busy, setBusy] = useState(false);
  if (!existing) return null;

  const onClick = () => {
    if (busy) return;
    setBusy(true);
    void toggleBookmarkAction({ kind, targetId: existing.targetId }, existing).finally(() => setBusy(false));
  };

  return (
    <button
      type="button"
      data-slot="bookmarked-mark"
      disabled={busy}
      onClick={onClick}
      aria-label="Remove bookmark"
      title="Bookmarked — click to remove"
      className={cn(
        "hit relative inline-flex size-7 shrink-0 items-center justify-center rounded-sm text-status-input-fg transition-colors hover:bg-sel disabled:opacity-50 pointer-coarse:mr-1",
        className
      )}
    >
      <Bookmark aria-hidden className="size-3.5 fill-current" />
    </button>
  );
}
