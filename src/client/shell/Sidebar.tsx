import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useLocation } from "react-router";
import {
  ArrowLeft,
  Bell,
  Cpu,
  GitFork,
  Globe,
  KeyRound,
  Mic,
  PanelLeft,
  PanelLeftClose,
  Plug,
  Search,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon
} from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { navSettings, type NavItem } from "@/shell/nav-config";
import { NavItemRow } from "@/shell/NavItemRow";
import { PersonalAgentRow } from "@/shell/PersonalAgentRow";
import { SidebarNavItems } from "@/shell/SidebarNavItems";
import { CustomizeSidebarHost } from "@/shell/CustomizeSidebarHost";
import { quickSwitcherShortcutLabel } from "@/shell/quick-switcher-items";
import { useQuickSwitcherStore } from "@/store/quick-switcher";
import { FullscreenToggle } from "@/shell/FullscreenToggle";
import { ThreadsNavSection } from "@/shell/ThreadsNavSection";
import { OnDutyNavSection } from "@/shell/OnDutyNavSection";
import {
  useUIStore,
  SIDEBAR_WIDTH_MIN,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_DEFAULT
} from "@/store/ui";
import { cn } from "@/lib/utils";
import { NO_NATIVE_CALLOUT_CLASS } from "@/lib/touch-callout-guard";
import { TitlebarStrip } from "@/shell/TitlebarStrip";
import { getSectionUrl, isInSection } from "@/lib/section-memory";
import { SETTINGS_NAV_GROUPS, sectionFromParam, type SettingsSectionId } from "@/routes/settings/settings-nav";
import { useSettingsSearchStore } from "@/store/settings-search";
import { VoiceDock } from "@/routes/voice/VoiceDock";
import { ComposerMention } from "@/routes/window/chat/composer-mention-target";
import { useActiveComposerMentionTarget } from "@/routes/window/chat/composer-mention-navigation";

const brandLogoSrc = "/brand/mandate-logo-panes.svg";

export function Sidebar() {
  const collapsed = useUIStore((s) => s.sidebarCollapsed);
  const setCollapsed = useUIStore((s) => s.setSidebarCollapsed);
  const sidebarWidth = useUIStore((s) => s.sidebarWidth);
  const setSidebarWidth = useUIStore((s) => s.setSidebarWidth);
  const { pathname, search } = useLocation();
  const sidebarMention = useActiveComposerMentionTarget();
  // Settings swaps the sidebar's body for its own section nav (a contextual
  // sidebar) instead of growing a second rail inside the page.
  const settingsMode = pathname.startsWith("/settings");
  const settingsSection = sectionFromParam(new URLSearchParams(search).get("tab"));
  // While Settings' search shows its matches, which span sections, none is current.
  const settingsSearching = useSettingsSearchStore((s) => s.query.trim() !== "");
  const asideRef = useRef<HTMLElement>(null);
  const dragStateRef = useRef<{ startX: number; startWidth: number; currentWidth: number } | null>(null);
  // State, not a ref: the width transition has to be off while dragging or the
  // panel lags 200ms behind the pointer, and turning it off needs a render.
  const [dragging, setDragging] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  const resolveCustomizeFocusTarget = () =>
    navRef.current?.querySelector<HTMLElement>('[data-slot="nav-more-toggle"]') ??
    navRef.current?.querySelector<HTMLElement>('[data-slot="personal-agent"]') ??
    null;

  useEffect(() => () => {
    if (!dragStateRef.current) return;
    dragStateRef.current = null;
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  }, []);

  const onResizeStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragStateRef.current = { startX: e.clientX, startWidth: sidebarWidth, currentWidth: sidebarWidth };
    setDragging(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Some pointer sources reject setPointerCapture; the drag still works.
    }
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const onResizeMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state) return;
    // Anchored to the left edge, so drag-right grows it — the mirror of the
    // chat drawer, which is anchored right and grows on drag-left.
    const nextWidth = Math.max(
      SIDEBAR_WIDTH_MIN,
      Math.min(SIDEBAR_WIDTH_MAX, Math.round(state.startWidth + (e.clientX - state.startX)))
    );
    state.currentWidth = nextWidth;
    // Mutate width directly during drag and commit to the persisted store once
    // on pointerup to avoid per-pixel localStorage writes and full tree re-renders.
    if (asideRef.current) asideRef.current.style.width = `${nextWidth}px`;
    e.currentTarget.setAttribute("aria-valuenow", String(nextWidth));
  };

  const onResizeEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state) return;
    dragStateRef.current = null;
    setDragging(false);
    if (state.currentWidth !== state.startWidth) {
      setSidebarWidth(state.currentWidth);
    }
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Defensive: see onResizeStart.
    }
    document.body.style.cursor = "";
    document.body.style.userSelect = "";
  };

  const renderItem = (item: NavItem) => {
    const active = isInSection(pathname, item.to);
    const target = active ? item.to : getSectionUrl(item.to);

    if (collapsed) {
      return (
        <Tooltip key={item.to}>
          <TooltipTrigger asChild>
            <NavItemRow
              item={item}
              active={active}
              target={target}
              collapsed
            />
          </TooltipTrigger>
          <TooltipContent side="right">{item.label}</TooltipContent>
        </Tooltip>
      );
    }

    return (
      <NavItemRow
        key={item.to}
        item={item}
        active={active}
        target={target}
      />
    );
  };

  const groupClass = cn("flex flex-col", collapsed ? "gap-1 items-center" : "gap-0.5");
  const gapClass = collapsed ? "gap-1 items-center" : "gap-px";

  return (
    <aside
      ref={asideRef}
      className={cn(
        "relative flex h-full flex-col bg-sidebar border-r border-border-soft pb-2.5",
        // The transition is for the collapse toggle. During a drag it has to be
        // off, or the edge trails the pointer by 200ms and the drag feels stuck.
        !dragging && "transition-[width] duration-200",
        collapsed ? "w-12 items-center" : "px-2.5"
      )}
      style={collapsed ? undefined : { width: `${sidebarWidth}px` }}
      data-collapsed={collapsed ? "true" : "false"}
    >
      {!collapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuemin={SIDEBAR_WIDTH_MIN}
          aria-valuemax={SIDEBAR_WIDTH_MAX}
          aria-valuenow={sidebarWidth}
          onPointerDown={onResizeStart}
          onPointerMove={onResizeMove}
          onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd}
          onLostPointerCapture={onResizeEnd}
          onDoubleClick={() => setSidebarWidth(SIDEBAR_WIDTH_DEFAULT)}
          title="Drag to resize · double-click to reset"
          className="group absolute inset-y-0 right-0 z-[1] flex w-2 cursor-col-resize touch-none select-none items-stretch"
        >
          {/* Same as the chat drawer's: an 8px transparent grab area with a 1px
              stripe on the edge it borders, so nothing protrudes into the
              content column. `ml-auto` puts the stripe on the right, mirroring
              the chat's, which sits on its left. */}
          <div className="ml-auto w-px bg-transparent transition-colors group-hover:bg-border group-active:bg-border" />
        </div>
      )}
      {/* Desktop shell only: the traffic lights' strip. The header band below
          is then the same in both shells. */}
      <TitlebarStrip />
      <TooltipProvider>
      <div
        data-slot="sidebar-header"
        data-tauri-drag-region
        className={cn("flex h-13 shrink-0 items-center", collapsed ? "justify-center" : "gap-2 pl-2 pr-[3px]")}
      >
        {/* Collapsed rail: nothing else occupies the band, so the expand
            toggle sits in it, level with the pane headers' titles. */}
        {collapsed && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-chrome hover:text-foreground"
            onClick={() => setCollapsed(false)}
            aria-label="Expand sidebar"
          >
            <PanelLeft className="size-4" />
          </Button>
        )}
        {!collapsed && (
          <NavButton
            to="/agent"
            data-slot="brand"
            className="flex min-w-0 items-center gap-2.5 text-xs font-semibold text-foreground/90 transition-colors hover:text-foreground"
          >
            <img src={brandLogoSrc} alt="" className="size-4 shrink-0" />
            <span className="truncate">Mandate</span>
          </NavButton>
        )}
        {!collapsed && (
          // 16px between Search and Collapse on a touch screen: each 28px
          // icon's 44px .hit box reaches 8px out. Fullscreen lives in the
          // footer beside Settings so the brand label stays unclipped on
          // narrow/foldable touch viewports.
          <div className="ml-auto flex shrink-0 items-center gap-1 pointer-coarse:gap-4">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  data-slot="quick-switcher-trigger"
                  className="text-chrome hover:text-foreground"
                  onClick={(event) => useQuickSwitcherStore.getState().openDialog(event.currentTarget)}
                  aria-label="Quick switcher"
                >
                  <Search className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">Quick switcher · {quickSwitcherShortcutLabel()}</TooltipContent>
            </Tooltip>
            <Button
              variant="ghost"
              size="icon-xs"
              className="text-chrome hover:text-foreground"
              onClick={() => setCollapsed(true)}
              aria-label="Collapse sidebar"
            >
              <PanelLeftClose className="size-4" />
            </Button>
          </div>
        )}
      </div>

        {/* The nav's upper box is a scroll container, and the collapsed
            attention badge overhangs its link by 2px on top and right
            (absolute -top/right-0.5). Anything past the padding box gets
            clipped (or, horizontally, becomes a stub scrollbar), so the badge
            needs headroom inside it: w-full (not the shrink-wrapped rail width)
            absorbs the right overhang, and the collapsed rail's pt-1 keeps the
            first link's badge off the box's top edge. */}
        <nav ref={navRef} data-slot="app-nav" className={cn("flex flex-col flex-1 min-h-0 w-full", gapClass, NO_NATIVE_CALLOUT_CLASS)}>
          {/* One scroller for the menu and the threads, wherever a person
              wheels. Scrolling only the threads put
              them in a box a short window squeezed while the menu above stayed
              put. */}
          <div data-scrollbar="none" className={cn("flex flex-col flex-1 min-h-0 overflow-y-auto w-full", gapClass, collapsed && "pt-1")}>
            {/* No role="group" on the destination clusters. Both names were
                invisible, so the split was a fact only a screen reader got — and
                "System" is a word that says nothing `Activity` and `Memory` do
                not. The `<nav>` landmark already announces the
                links. The Threads list below keeps its group, because there the
                name is load-bearing: its rows are otherwise like the links. */}
            {settingsMode ? (
              <SettingsSidebarNav
                collapsed={collapsed}
                section={settingsSearching ? null : settingsSection}
                groupClass={groupClass}
              />
            ) : (<>
            <div className={groupClass}>
              {collapsed && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      data-slot="quick-switcher-trigger"
                      className="text-chrome hover:text-foreground"
                      onClick={(event) => useQuickSwitcherStore.getState().openDialog(event.currentTarget)}
                      aria-label="Quick switcher"
                    >
                      <Search className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="right">Quick switcher · {quickSwitcherShortcutLabel()}</TooltipContent>
                </Tooltip>
              )}
              <PersonalAgentRow collapsed={collapsed} current={pathname === "/agent"} />
              <SidebarNavItems
                collapsed={collapsed}
                onOpenCustomize={() => setCustomizeOpen(true)}
              />
            </div>

            {/* Threads go last because theirs is the only height that varies.
                Anything below would shift under the user; above, every nav row
                keeps a fixed position. No workers: a worker is reached from its
                thread, and Home lists the ones that wait.

                Collapsed keeps no list, and no count stands in for it:
                expanding is one click. */}
            {!collapsed && (
              <ComposerMention.Provider value={sidebarMention}>
                <OnDutyNavSection />
                <ThreadsNavSection />
              </ComposerMention.Provider>
            )}
            </>)}
          </div>
          {/* Under the scroller, not in it, so they anchor the bottom however
              long the list. While voice is on, from any page (Settings too):
              its state, Mute, Stop. On touch browsers, Fullscreen joins the
              footer beside Settings (or above it in the collapsed rail) so
              the header stays at two icons and the brand never truncates. */}
          <div
            data-slot="sidebar-footer"
            className={cn(
              "flex shrink-0 flex-col w-full border-t border-border-soft pt-2 mt-1 empty:hidden",
              gapClass,
              collapsed && "pointer-coarse:gap-2"
            )}
          >
            <VoiceDock collapsed={collapsed} />
            {collapsed ? (
              <>
                <FullscreenToggle size="icon-sm" touchOnly />
                {!settingsMode && renderItem(navSettings)}
              </>
            ) : settingsMode ? (
              <FullscreenToggle size="icon-xs" touchOnly className="mr-[3px] self-end" />
            ) : (
              <div className="flex items-center gap-1 pointer-coarse:gap-2">
                <div className="min-w-0 flex-1">{renderItem(navSettings)}</div>
                <FullscreenToggle size="icon-xs" touchOnly className="mr-[3px]" />
              </div>
            )}
          </div>
        </nav>
      </TooltipProvider>
      <CustomizeSidebarHost
        open={customizeOpen}
        onOpenChange={setCustomizeOpen}
        returnFocusTo={resolveCustomizeFocusTarget}
      />
    </aside>
  );
}

const SETTINGS_SECTION_ICONS: Record<SettingsSectionId, LucideIcon> = {
  general: SlidersHorizontal,
  notifications: Bell,
  providers: Cpu,
  routing: GitFork,
  voice: Mic,
  skills: Sparkles,
  "web-search": Globe,
  mcp: Plug,
  secrets: KeyRound
};

/** Sidebar body while on /settings: back to the app, then the section groups.
 *  Collapsed keeps only the back affordance so the page's tab strip takes over
 *  (it un-hides when the sidebar collapses). */
function SettingsSidebarNav({
  collapsed,
  section,
  groupClass
}: {
  collapsed: boolean;
  section: ReturnType<typeof sectionFromParam> | null;
  groupClass: string;
}) {
  const backRow = (
    <NavButton
      to="/agent"
      className={cn(
        "flex items-center rounded-sm text-xs text-muted-foreground transition-colors hover:bg-nav-hover hover:text-foreground",
        collapsed ? "h-9 w-9 justify-center" : "h-[30px] w-full gap-2.5 px-2 pointer-coarse:h-9"
      )}
    >
      <ArrowLeft className="size-4 shrink-0" aria-hidden />
      {!collapsed && <span>Back</span>}
    </NavButton>
  );
  if (collapsed) {
    return (
      <div className={groupClass}>
        <Tooltip>
          <TooltipTrigger asChild>{backRow}</TooltipTrigger>
          <TooltipContent side="right">Back</TooltipContent>
        </Tooltip>
      </div>
    );
  }
  return (
    <nav aria-label="Settings sections" className="flex flex-col gap-px">
      <div className={groupClass}>{backRow}</div>
      {SETTINGS_NAV_GROUPS.map((group) => (
        <div key={group.label} className="flex flex-col gap-0.5">
          <div className="label-group mt-3.5 mb-1 flex h-6 items-center px-2">{group.label}</div>
          {group.items.map((item) => {
            const active = item.id === section;
            const Icon = SETTINGS_SECTION_ICONS[item.id];
            return (
              <NavButton
                key={item.id}
                to={`/settings?tab=${item.id}`}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex h-[30px] w-full items-center gap-2 rounded-sm px-2 text-left text-xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground pointer-coarse:h-9",
                  active && "bg-sel font-medium text-foreground"
                )}
              >
                <Icon className={cn("size-3.5 shrink-0", active ? "text-foreground" : "text-chrome")} aria-hidden />
                <span className="min-w-0 truncate">{item.label}</span>
              </NavButton>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
