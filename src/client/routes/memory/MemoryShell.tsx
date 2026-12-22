import type { ReactNode } from "react";

import { PillTabs } from "@/components/PillTabs";
import { RefreshButton } from "@/components/RefreshButton";
import { useIsMobile } from "@/hooks/useIsMobile";
import { cn } from "@/lib/utils";
import { useHasPaneHeaderTitleSlot } from "@/shell/pane-header-context";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { PaneHeaderTabs } from "@/shell/PaneHeaderTabs";
import { MEMORY_VIEWS, type MemoryView } from "./memory-views";

/**
 * Page frame shared by all Memory views: refresh portals into the pane header
 * actions, desktop puts the view switcher inline in the pane header band, and
 * mobile keeps the pill strip in the page column so the top bar stays uncluttered.
 */
export function MemoryShell({
  view,
  setView,
  refreshing,
  onRefresh,
  children
}: {
  view: MemoryView;
  setView: (next: MemoryView) => void;
  refreshing: boolean;
  onRefresh: () => void;
  children: ReactNode;
}) {
  const isMobile = useIsMobile();
  const hasTitleSlot = useHasPaneHeaderTitleSlot();
  const tabsInHeader = !isMobile && hasTitleSlot;

  return (
    <div
      data-slot="page-column"
      className={cn(
        "@container mx-auto flex w-full max-w-[1280px] flex-col px-4 pointer-coarse:pt-2 pb-6 md:px-8",
        tabsInHeader ? "gap-4 pt-2" : "gap-6 pt-1"
      )}
    >
      {tabsInHeader && (
        <PaneHeaderTitle>
          <PaneHeaderTabs
            title="Memory"
            items={MEMORY_VIEWS}
            value={view}
            onChange={setView}
            aria-label="Memory views"
            role="nav"
          />
        </PaneHeaderTitle>
      )}
      <PaneHeaderActions>
        <RefreshButton refreshing={refreshing} onRefresh={onRefresh} size="icon-xs" />
      </PaneHeaderActions>
      {!tabsInHeader && (
        <PillTabs
          items={MEMORY_VIEWS}
          value={view}
          onChange={setView}
          aria-label="Memory views"
          fadesNext
          role="nav"
        />
      )}
      {children}
    </div>
  );
}
