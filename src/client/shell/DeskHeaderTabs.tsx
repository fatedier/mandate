import { useEffect } from "react";
import { NavButton } from "@/components/NavButton";
import { useScrollEdges } from "@/hooks/useScrollEdges";
import { AttentionBadge } from "@/shell/AttentionBadge";
import { DESK_TABS, type DeskTab } from "@/shell/sidebar-nav-config";
import { useUnseenNotes } from "@/routes/sticky-notes/unseen-notes";
import { useUIStore } from "@/store/ui";
import { cn } from "@/lib/utils";

/** Shared underline tab bar rendered inside the pane header for Notes,
 *  Bookmarks, and Calendar — keeping each route's own URL while uniting them
 *  under the Desk sidebar destination. */
export function DeskHeaderTabs({ active }: { active: DeskTab }) {
  const unseen = useUnseenNotes();
  const activeTab = DESK_TABS.find((t) => t.id === active) ?? DESK_TABS[0]!;
  const { ref, more, onFocus } = useScrollEdges<HTMLElement>(active);

  useEffect(() => {
    useUIStore.getState().setLastDeskTab(active);
  }, [active]);

  return (
    <div data-slot="desk-header" className="flex min-w-0 max-w-full items-center gap-2 @md:gap-3">
      <h1 className="sr-only">{activeTab.label}</h1>
      <span aria-hidden className="hidden shrink-0 text-sm font-semibold text-foreground @md:inline">
        Desk
      </span>
      <span aria-hidden className="hidden h-3.5 w-px shrink-0 bg-border-soft @md:block" />
      <nav
        ref={ref}
        aria-label="Desk sections"
        data-slot="desk-tabs"
        data-more={more === "none" ? undefined : more}
        onFocus={onFocus}
        className="scroll-x-edges relative flex min-w-0 items-center gap-0.5 @md:gap-1"
      >
        {DESK_TABS.map((tab) => {
          const Icon = tab.icon;
          const isActive = tab.id === active;
          return (
            <NavButton
              key={tab.id}
              to={tab.to}
              data-slot={`desk-tab-${tab.id}`}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-sm px-2 text-xs transition-colors @md:px-2.5 pointer-coarse:min-w-9",
                isActive
                  ? "font-medium text-foreground after:absolute after:inset-x-2 after:bottom-0 after:h-0.5 after:rounded-full after:bg-foreground"
                  : "font-[450] text-chrome hover:text-foreground"
              )}
            >
              <Icon aria-hidden className="hidden size-3.5 shrink-0 @md:inline" />
              <span>{tab.label}</span>
              {tab.id === "notes" && unseen > 0 && (
                <AttentionBadge count={unseen} urgent={false} />
              )}
            </NavButton>
          );
        })}
      </nav>
    </div>
  );
}
