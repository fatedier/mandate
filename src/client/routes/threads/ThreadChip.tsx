import type { MouseEvent, ReactNode } from "react";
import { Archive } from "lucide-react";
import { useInRouterContext, useLocation } from "react-router";
import { NavButton } from "@/components/NavButton";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cn } from "@/lib/utils";
import { threadHref } from "@/lib/worker-href";
import { openThreadBeside } from "@/routes/thread-tabs/open-thread-beside";
import { ChipMenu } from "@/routes/window/chat/composer-mention";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useThreadStatusStore } from "@/store/thread-status";

const CHIP = "inline-flex min-w-0 max-w-full overflow-hidden items-center gap-1 rounded-md border border-border-soft bg-panel px-1.5 align-middle text-xs leading-5 text-foreground no-underline transition-colors hover:border-border hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

/**
 * A manager thread where it is named in an agent's reply: its live state mark
 * and title from the threads store (or an Archived mark when archived). Pressed,
 * it opens beside the personal agent on desktop /agent or navigates to its page
 * elsewhere. A thread the store does not have keeps the words it was named by.
 */
export function ThreadChip({ id, fallback, title: tooltip = "Open the thread", className, inert = false }: {
  id: string;
  fallback?: ReactNode;
  title?: string;
  className?: string;
  /** Drawn inside something pressable: the chip alone, not a link. */
  inert?: boolean;
}) {
  const inRouter = useInRouterContext();
  const thread = useManagerThreadsStore((s) => s.threads.get(id) ?? s.archived.find((t) => t.id === id) ?? null);
  const archived = Boolean(thread && "archivedAt" in thread && thread.archivedAt);
  const dot = useThreadStatusStore((s) => (thread && !archived ? (s.states.get(id) ?? "idle") : "idle"));
  const body = (
    <>
      {thread && !archived && <ThreadStateMark dot={dot} idleRing />}
      {archived && <Archive aria-hidden data-slot="thread-chip-archived-icon" className="size-3 shrink-0 text-faint" />}
      <span data-slot="thread-chip-title" className="min-w-0 truncate">{thread?.title.trim() ? thread.title : (fallback ?? id)}</span>
      {archived && <span data-slot="thread-chip-mark" className="shrink-0 text-2xs font-medium text-muted-foreground">Archived</span>}
    </>
  );
  if (inert) return <span data-slot="thread-chip" data-thread-id={id} className={cn(CHIP, "pointer-events-none", className)}>{body}</span>;
  if (!inRouter) return <a href={threadHref(id)} data-slot="thread-chip" data-thread-id={id} title={tooltip} className={cn(CHIP, className)}>{body}</a>;
  return <RoutedChip id={id} known={thread !== null} tooltip={tooltip} className={className}>{body}</RoutedChip>;
}

function RoutedChip({ id, known, tooltip, className, children }: { id: string; known: boolean; tooltip: string; className?: string; children: ReactNode }) {
  const { pathname } = useLocation();
  const phone = useIsMobile();
  const onClick = (event: MouseEvent<HTMLButtonElement>) => {
    // A plain click on desktop /agent opens beside the personal agent;
    // modified clicks and other routes fall through to NavButton.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!phone && pathname === "/agent" && known) {
      event.preventDefault();
      void openThreadBeside(id);
    }
  };
  return (
    <ChipMenu kind="thread" id={id}>
      <NavButton to={threadHref(id)} data-slot="thread-chip" data-thread-id={id} title={tooltip} onClick={onClick} className={cn(CHIP, className)}>{children}</NavButton>
    </ChipMenu>
  );
}
