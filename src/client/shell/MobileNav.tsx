import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocation } from "react-router";
import { Menu } from "lucide-react";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { navMain, navSystem, navSettings, type NavItem } from "@/shell/nav-config";
import { NavItemRow } from "@/shell/NavItemRow";
import { OnDutyNavRow } from "@/shell/OnDutyNavRow";
import { TasksNavRow } from "@/shell/TasksNavRow";
import { NotesNavRow } from "@/shell/NotesNavRow";
import { CalendarNavRow } from "@/shell/CalendarNavRow";
import { PersonalAgentDot, PersonalAgentRow } from "@/shell/PersonalAgentRow";
import { usePersonalAgentIndicator } from "@/shell/personal-agent-indicator";
import { FullscreenToggle } from "@/shell/FullscreenToggle";
import { ThreadsNavSection } from "@/shell/ThreadsNavSection";
import { OnDutyNavSection } from "@/shell/OnDutyNavSection";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { getSectionUrl, isInSection } from "@/lib/section-memory";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { useActiveComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { focusComposer } from "@/routes/window/chat/composer-mention-request";

const brandLogoSrc = "/brand/mandate-logo-panes.svg";

export function MobileNav() {
  const { pathname, key: locationKey } = useLocation();
  const [open, setOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const mentionDraftRef = useRef<string | null>(null);
  const prevLocationKeyRef = useRef(locationKey);
  const statusId = useId();
  const personalIndicator = usePersonalAgentIndicator();
  // MobileVoiceStrip already shows active voice right below the top bar;
  // keeping voice suppression here avoids a duplicate green dot while still
  // hiding the unread dot during a live voice call.
  const menuIndicator = personalIndicator === "voice" ? null : personalIndicator;
  const closeDrawer = useCallback(() => {
    mentionDraftRef.current = null;
    setOpen(false);
  }, []);
  // Close when navigation happens outside the drawer (e.g. a notification
  // toast's Open action or browser Back/Forward) so it never stays covering
  // the newly opened route.
  useEffect(() => {
    if (prevLocationKeyRef.current === locationKey) return;
    prevLocationKeyRef.current = locationKey;
    closeDrawer();
  }, [locationKey, closeDrawer]);
  const onMention = useCallback((draftKey: string) => {
    mentionDraftRef.current = draftKey;
    setOpen(false);
  }, []);
  const mobileMention = useActiveComposerMentionTarget(onMention);

  const renderItem = (item: NavItem) => {
    const active = isInSection(pathname, item.to);
    const target = active ? item.to : getSectionUrl(item.to);
    return (
      <NavItemRow
        key={item.to}
        item={item}
        active={active}
        target={target}
        onNavigate={closeDrawer}
      />
    );
  };

  return (
    // Non-modal: AppShell is already h-dvh overflow-hidden, so Radix's modal
    // body mutations (pointer-events:none + data-scroll-locked) would force a
    // full-document style recalc over a long conversation without blocking any
    // body scroll. SheetContent still draws the backdrop, preserves [aria-live]
    // while hiding background siblings, traps keyboard focus, and handles Back/Esc.
    <Sheet modal={false} open={open} onOpenChange={(next) => { if (next) mentionDraftRef.current = null; setOpen(next); }}>
      <SheetTrigger asChild>
        <Button
          ref={menuButtonRef}
          variant="ghost"
          size="icon"
          aria-label="Open navigation"
          aria-describedby={menuIndicator ? statusId : undefined}
          className="relative text-muted-foreground hover:text-foreground"
        >
          <Menu className="h-5 w-5" />
          {/* On a phone the drawer hides the Personal agent row; this dot
              surfaces its main-conversation status (question, held-back calls,
              or unseen reply) without repeating manager-thread counts.
              `relative` above is required: the floating dot positions absolutely. */}
          <PersonalAgentDot id={statusId} indicator={menuIndicator} floating />
        </Button>
      </SheetTrigger>
      <SheetContent
        side="left"
        className="w-64 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] pl-[max(0.75rem,env(safe-area-inset-left,0px))] flex flex-col"
        onCloseAutoFocus={(event) => {
          // If closing the drawer opened NewThreadDialog, do not pull focus back
          // to Open navigation when the drawer's exit animation ends; NewThreadDialog
          // returns focus to menuButtonRef when dismissed.
          if (useNewThreadDialogStore.getState().open) {
            mentionDraftRef.current = null;
            event.preventDefault();
            return;
          }
          // If closing the drawer came from Mention, release focus into the
          // composer once the drawer's focus trap has torn down.
          const draftKey = mentionDraftRef.current;
          if (draftKey) {
            mentionDraftRef.current = null;
            event.preventDefault();
            focusComposer(draftKey);
          }
        }}
      >
        <SheetTitle className="flex items-center gap-2 text-sm font-semibold px-3 mt-1 mb-3">
          <img src={brandLogoSrc} alt="" className="h-7 w-7 shrink-0" />
          <span>Mandate</span>
        </SheetTitle>
        {/* Full screen beside the close button: the browser's own, so the
            address bar goes without installing anything. 52px from the edge
            so its touch area meets the close button's (centred 24px in, 44px
            wide) without overlap. */}
        <FullscreenToggle size="icon-sm" onToggle={() => setOpen(false)} className="absolute top-2 right-[52px] text-muted-foreground" />
        <nav data-slot="app-nav" className="flex flex-col flex-1 min-h-0">
          <div className="flex flex-col gap-0.5 flex-1 min-h-0 overflow-y-auto">
            {/* One uninterrupted list of destinations — no heading, no group, no
                gap. See the note in Sidebar.tsx. */}
            <div className="flex flex-col gap-0.5">
              <PersonalAgentRow current={pathname === "/agent"} onNavigate={() => setOpen(false)} />
              <TasksNavRow current={pathname === "/tasks" || pathname.startsWith("/tasks/")} onNavigate={() => setOpen(false)} />
              <NotesNavRow current={pathname === "/notes"} onNavigate={() => setOpen(false)} />
              <CalendarNavRow current={pathname === "/calendar"} onNavigate={() => setOpen(false)} />
              {navMain.map(renderItem)}
              <OnDutyNavRow current={pathname === "/duty"} onNavigate={() => setOpen(false)} />
            </div>
            <div className="flex flex-col gap-0.5">
              {navSystem.map(renderItem)}
            </div>
            {/* Threads last, scrolling with the menu as one, as on the desktop
                sidebar. No workers (see Sidebar.tsx). */}
            <ComposerMention.Provider value={mobileMention}>
              <OnDutyNavSection onNavigate={closeDrawer} />
              <ThreadsNavSection animateReorder={false} onNavigate={closeDrawer} returnFocusTo={menuButtonRef} />
            </ComposerMention.Provider>
          </div>
          {/* Under the scroller, not in it, so Settings anchors the bottom as
              on the desktop sidebar: in it, a long thread list pushed it below
              the fold. */}
          <div className="shrink-0 border-t border-border-soft pt-2 mt-1">
            {renderItem(navSettings)}
          </div>
        </nav>
      </SheetContent>
    </Sheet>
  );
}
