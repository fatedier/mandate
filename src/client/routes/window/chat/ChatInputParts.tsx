import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ImageViewer } from "@/components/ImageViewer";
import { useScrollEdges } from "@/hooks/useScrollEdges";
import { cn } from "@/lib/utils";
import type { PendingMessage } from "@/store/agent-chat";
import type { AgentMessageAttachment } from "@shared/agent-message-types";
import type { PageQuote } from "@shared/page-quotes";
import { imageAttachmentSrc } from "./attachments";

export function QueuedMessageLine({
  message,
  onDelete
}: {
  message: PendingMessage;
  onDelete?: (localId: string) => void;
}) {
  const attachmentCount = message.attachments?.length ?? message.attachmentCount ?? 0;
  // An answer says what it answers after its words: they stay in sight.
  const answerTo = message.answers?.[0]?.question;
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-md bg-background/70 px-2 py-1 text-xs text-foreground/90 pointer-coarse:min-h-9 pointer-coarse:py-0.5 pointer-coarse:pr-1">
      <div data-slot="queued-message" title={answerTo} className="min-w-0 flex-1 truncate">
        {message.sideChat && (
          <span
            data-slot="queued-side-chat-badge"
            className="mr-1.5 inline-flex items-center rounded bg-muted px-1 py-0.5 text-2xs font-medium text-muted-foreground"
          >
            Side chat
          </span>
        )}
        {/* No words: what it quotes, else its image. */}
        {message.content || message.pageQuotes?.[0]?.text || "(image)"}
        {answerTo && <span data-slot="queued-answer-to" className="text-muted-foreground">{` · answer to “${answerTo}”`}</span>}
        {attachmentCount > 0 && (
          <span className="ml-1 text-muted-foreground">
            +{attachmentCount} image{attachmentCount === 1 ? "" : "s"}
          </span>
        )}
      </div>
      {onDelete && (
        <button
          type="button"
          aria-label="Remove queued message"
          title="Remove queued message"
          className="hit relative flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          onClick={() => onDelete(message.localId)}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/** The page's items about to be quoted, each as a sent message shows it (a
 *  grey bar, two lines, the rest on hover), with a way to take it out. */
export function QuoteChips({ quotes, onRemove }: { quotes: readonly PageQuote[]; onRemove: (quote: PageQuote) => void }) {
  return (
    <div data-slot="composer-quotes" className="flex flex-col gap-1 px-1">
      {quotes.map((quote) => (
        <div key={`${quote.path}\n${quote.text}`} data-slot="composer-quote" className="flex items-start gap-2 rounded-r-md border border-border-soft border-l-2 border-l-chrome/50 bg-composer-bg py-1 pl-2.5 pr-1 text-xs leading-[1.5]">
          <div className="min-w-0 flex-1 py-0.5">
            <div className="text-2xs text-faint">From the page</div>
            <div title={quote.text} className="line-clamp-2 break-words text-foreground">{quote.text}</div>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Remove quote"
            title="Remove quote"
            onClick={() => onRemove(quote)}
            className="shrink-0 text-chrome hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ))}
    </div>
  );
}

/** The images about to be sent, each opening large in place, as a sent
 *  one's does, with a way to take it back. */
export function AttachmentThumbnails({ attachments, onRemove, disabled = false }: {
  attachments: AgentMessageAttachment[];
  onRemove: (id: string) => void;
  disabled?: boolean;
}) {
  const { ref, more, onFocus } = useScrollEdges<HTMLDivElement>(attachments.map((a) => a.id).join(","));
  return (
    <div
      ref={ref}
      data-slot="attachment-thumbnails"
      data-more={more === "none" ? undefined : more}
      onFocus={onFocus}
      className="scroll-x-edges relative flex max-h-28 gap-2 px-1 pb-1"
    >
      {attachments.map((attachment) => (
        // 96px on a touch screen: the remove button's 44px corner then leaves
        // the thumbnail a 44px strip of its own, its middle included.
        <div key={attachment.id} className="relative h-20 w-20 shrink-0 overflow-hidden rounded-md border border-border-soft bg-muted pointer-coarse:size-24">
          <ImageViewer
            src={imageAttachmentSrc(attachment)}
            alt={attachment.name || "Attached image"}
            label={attachment.name || "Attached image"}
            // Inset: the thumbnail clips what is drawn outside it.
            className="relative block h-full w-full focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60 focus-visible:outline-none"
          >
            <img
              src={imageAttachmentSrc(attachment)}
              alt={attachment.name || "Attached image"}
              className="h-full w-full object-cover"
            />
            {/* Inside the thumbnail, as a tab's Close is inside its tab: two
                controls side by side may not share touch areas. A button
                cannot hold a button, so a span acts as one and keeps its
                click and keys from the thumbnail. On a touch screen it is
                the thumbnail's 44px corner, the dot drawn in the same place. */}
            <span
              role="button"
              tabIndex={disabled ? -1 : 0}
              aria-disabled={disabled || undefined}
              aria-label="Remove image"
              onClick={(event) => { event.stopPropagation(); if (!disabled) onRemove(attachment.id); }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                if (!disabled) onRemove(attachment.id);
              }}
              className={cn(
                "absolute right-1 top-1 rounded-full focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:outline-none pointer-coarse:right-0 pointer-coarse:top-0 pointer-coarse:flex pointer-coarse:size-9 pointer-coarse:items-start pointer-coarse:justify-end pointer-coarse:p-1",
                disabled && "opacity-40"
              )}
            >
              <span className="block rounded-full bg-background/90 p-0.5 text-foreground shadow-sm">
                <X className="h-3 w-3" />
              </span>
            </span>
          </ImageViewer>
        </div>
      ))}
    </div>
  );
}
