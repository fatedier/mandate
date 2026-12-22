import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocation } from "react-router";
import { Menu, Search, X } from "lucide-react";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { navSettings, type NavItem } from "@/shell/nav-config";
import { NavItemRow } from "@/shell/NavItemRow";
import { PersonalAgentDot, PersonalAgentRow } from "@/shell/PersonalAgentRow";
import { SidebarNavItems } from "@/shell/SidebarNavItems";
import { CustomizeSidebarHost } from "@/shell/CustomizeSidebarHost";
import { usePersonalAgentIndicator } from "@/shell/personal-agent-indicator";
import { FullscreenToggle } from "@/shell/FullscreenToggle";
import { ThreadsNavSection } from "@/shell/ThreadsNavSection";
import { OnDutyNavSection } from "@/shell/OnDutyNavSection";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { useQuickSwitcherStore } from "@/store/quick-switcher";
import { getSectionUrl, isInSection } from "@/lib/section-memory";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { useActiveComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";
import { focusComposer } from "@/routes/window/chat/composer-mention-request";
import { NO_NATIVE_CALLOUT_CLASS } from "@/lib/touch-callout-guard";
import { cn } from "@/lib/utils";

const brandLogoSrc = "/brand/mandate-logo-panes.svg";

export function MobileNav() {
  const { pathname, key: locationKey } = useLocation();
  const [open, setOpen] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const customizeOpeningRef = useRef(false);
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
  const openCustomize = useCallback(() => {
    mentionDraftRef.current = null;
    customizeOpeningRef.current = true;
    setOpen(false);
    setCustomizeOpen(true);
  }, []);
  const openQuickSwitcher = useCallback(() => {
    mentionDraftRef.current = null;
    setOpen(false);
    useQuickSwitcherStore.getState().openDialog(menuButtonRef.current);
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
    <>
    {/* Non-modal: AppShell is already h-dvh overflow-hidden, so Radix's modal
        body mutations (pointer-events:none + data-scroll-locked) would force a
        full-document style recalc over a long conversation without blocking any
        body scroll. SheetContent still draws the backdrop, preserves [aria-live]
        while hiding background siblings, traps keyboard focus, and handles Back/Esc. */}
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
        showCloseButton={false}
        className="w-64 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] pl-[max(0.75rem,env(safe-area-inset-left,0px))] flex flex-col"
        onCloseAutoFocus={(event) => {
          // If closing the drawer opened NewThreadDialog, do not pull focus back
          // to Open navigation when the drawer's exit animation ends; NewThreadDialog
          // returns focus to menuButtonRef when dismissed.
          if (useNewThreadDialogStore.getState().open || useQuickSwitcherStore.getState().open) {
            mentionDraftRef.current = null;
            event.preventDefault();
            return;
          }
          if (customizeOpeningRef.current) {
            customizeOpeningRef.current = false;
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
        <div className="mb-2.5 flex h-8 shrink-0 items-center gap-1 pr-px">
          <SheetTitle className="flex min-w-0 flex-1 items-center gap-2.5 pl-2 text-sm font-semibold">
            <img src={brandLogoSrc} alt="" className="size-4 shrink-0" />
            <span className="truncate">Mandate</span>
          </SheetTitle>
          {/* Spaced 12px apart so each 32px icon's 44px touch box meets its neighbour without overlap. */}
          <div className="flex shrink-0 items-center gap-3">
            <Button
              variant="ghost"
              size="icon-sm"
              data-slot="quick-switcher-trigger"
              aria-label="Quick switcher"
              onClick={openQuickSwitcher}
              className="text-chrome hover:text-foreground"
            >
              <Search className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close"
              onClick={closeDrawer}
              className="text-chrome hover:text-foreground"
            >
              <X className="size-4" />
            </Button>
          </div>
        </div>
        <nav data-slot="app-nav" className={cn("flex flex-col flex-1 min-h-0", NO_NATIVE_CALLOUT_CLASS)}>
          <div data-scrollbar="none" className="flex flex-col gap-0.5 flex-1 min-h-0 overflow-y-auto">
            {/* One uninterrupted list of destinations — no heading, no group, no
                gap. See the note in Sidebar.tsx. */}
            <div className="flex flex-col gap-0.5">
              <PersonalAgentRow current={pathname === "/agent"} onNavigate={closeDrawer} />
              <SidebarNavItems
                inlineMore
                onNavigate={closeDrawer}
                onOpenCustomize={openCustomize}
              />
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
              the fold. Fullscreen sits beside Settings to match Sidebar. */}
          <div data-slot="mobile-nav-footer" className="shrink-0 border-t border-border-soft pt-2 mt-1 flex items-center gap-2">
            <div className="min-w-0 flex-1">{renderItem(navSettings)}</div>
            <FullscreenToggle size="icon-sm" onToggle={() => setOpen(false)} />
          </div>
        </nav>
      </SheetContent>
    </Sheet>
    <CustomizeSidebarHost
      open={customizeOpen}
      onOpenChange={setCustomizeOpen}
      returnFocusTo={menuButtonRef}
    />
    </>
  );
}
