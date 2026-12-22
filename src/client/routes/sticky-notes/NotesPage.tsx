import { useContext } from "react";
import { useHasPaneHeaderActionsSlot } from "@/shell/pane-header-context";
import { PaneHeaderTitle } from "@/shell/pane-header-slots";
import { DeskHeaderTabs } from "@/shell/DeskHeaderTabs";
import { PageShownContext } from "@/lib/page-shown";
import { useIsMobile } from "@/hooks/useIsMobile";
import { usePageVisible } from "@/hooks/usePageVisible";
import { NotesWall } from "./NotesWall";

/** The Notes page: the agent's sticky notes, the wall the panel tab draws too. */
export function NotesPage() {
  const kept = useContext(PageShownContext);
  const visible = usePageVisible();
  const phone = useIsMobile();
  const hasActionsSlot = useHasPaneHeaderActionsSlot();
  return (
    <div data-slot="notes-page" className="flex min-h-0 w-full flex-1 flex-col overflow-hidden">
      <PaneHeaderTitle>
        <DeskHeaderTabs active="notes" />
      </PaneHeaderTitle>
      <NotesWall inSight={kept && visible} inHeader={!phone && hasActionsSlot} />
    </div>
  );
}
