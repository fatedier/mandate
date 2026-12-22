import { LayoutGrid } from "lucide-react";
import { useLocation } from "react-router";
import { NavButton } from "@/components/NavButton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AttentionBadge } from "@/shell/AttentionBadge";
import { collapsedLinkClass, expandedLinkClass } from "@/shell/NavItemRow";
import { isDeskPath } from "@/shell/sidebar-nav-config";
import { useUnseenNotes } from "@/routes/sticky-notes/unseen-notes";
import { useUIStore } from "@/store/ui";
import { cn } from "@/lib/utils";

/** Unified Desk sidebar row covering Notes, Bookmarks, and Calendar. Clicking
 *  returns to the last visited Desk section and surfaces unseen sticky notes. */
export function DeskNavRow({ collapsed = false, current, onNavigate }: {
  collapsed?: boolean;
  current: boolean;
  /** Fires on navigation; the phone's drawer closes itself with it. */
  onNavigate?: () => void;
}) {
  const { pathname } = useLocation();
  const lastDeskTab = useUIStore((s) => s.lastDeskTab);
  const unseen = useUnseenNotes();
  const target = isDeskPath(pathname) && pathname !== "/desk" ? pathname : `/${lastDeskTab}`;

  if (collapsed) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <NavButton
            to={target}
            data-slot="desk-nav"
            aria-label="Desk"
            aria-current={current ? "page" : undefined}
            onClick={onNavigate}
            className={cn(collapsedLinkClass, current && "active")}
          >
            <LayoutGrid className="h-4 w-4" />
            <AttentionBadge count={unseen} urgent={false} floating />
          </NavButton>
        </TooltipTrigger>
        <TooltipContent side="right">Desk</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <NavButton
      to={target}
      data-slot="desk-nav"
      aria-current={current ? "page" : undefined}
      onClick={onNavigate}
      className={cn(expandedLinkClass, current && "active")}
    >
      <LayoutGrid className="size-4 shrink-0" />
      <span>Desk</span>
      {unseen > 0 && (
        <span className="ml-auto">
          <AttentionBadge count={unseen} urgent={false} />
        </span>
      )}
    </NavButton>
  );
}
