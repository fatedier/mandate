import { Copy, MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { MarkdownView } from "@/components/MarkdownView";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatClockMinutes, formatDateTimeTitle } from "@/lib/format";
import { copyTextToClipboard } from "@/lib/clipboard";
import { BookmarkDropdownMenuItem, BookmarkedHeaderMark } from "@/routes/bookmarks/BookmarkControls";
import type { ReplyTabDto } from "@shared/api-contracts";
import { cn } from "@/lib/utils";

/** A reply opened in the right panel, drawn as the chat draws it, from the
 *  copy the tab keeps (the chat need not have it loaded). Its bar says when
 *  it was written; the tab's Close removes it. */
export function ReplyTabView({ tab, shown = true }: { tab: ReplyTabDto; shown?: boolean }) {
  const copyReply = () => {
    void copyTextToClipboard(tab.text).then((ok) => {
      if (ok) toast.success("Copied reply");
      else toast.error("Couldn't copy reply");
    });
  };
  return (
    // Hidden, not unmounted, behind another tab: it keeps its scroll.
    <div data-slot="reply-tab-view" data-reply-tab={tab.id} className={cn("min-h-0 flex-1 flex-col", shown ? "flex" : "hidden")}>
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border-soft pl-3 pr-2">
        <h2 className="shrink-0 text-sm font-semibold text-foreground">Reply</h2>
        <time dateTime={tab.repliedAt} title={formatDateTimeTitle(tab.repliedAt) || undefined} className="num shrink-0 text-xs text-faint">
          · {formatClockMinutes(tab.repliedAt)}
        </time>
        <div className="min-w-0 flex-1" />
        <BookmarkedHeaderMark kind="reply" targetId={tab.messageId} />
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Reply actions">
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <BookmarkDropdownMenuItem
              body={{ kind: "reply", targetId: tab.messageId, threadId: tab.threadId, text: tab.text }}
              addLabel="Bookmark reply"
            />
            <DropdownMenuItem onSelect={copyReply}>
              <Copy className="h-4 w-4" aria-hidden />
              <span>Copy reply</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[760px] px-5 py-4">
          <MarkdownView text={tab.text} chatProse />
        </div>
      </div>
    </div>
  );
}
