import { lazy, useEffect, useRef } from "react";
import { Outlet, useLocation } from "react-router";
import { ConfirmHost } from "@/components/ConfirmDialog";
import { LazyBoundary } from "@/components/LazyBoundary";
import { Toaster } from "@/components/ui/sonner";
import { useAcpQuotaAutoRefresh } from "@/hooks/useAcpQuotaAutoRefresh";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useScrollRestoration } from "@/hooks/useScrollRestoration";
import { useSectionTracking } from "@/hooks/useSectionTracking";
import { useSnapshotSubscription } from "@/hooks/useSnapshotSubscription";
import { useVoiceSession } from "@/hooks/useVoiceSession";
import { useRememberNonCanvasPath } from "@/lib/last-non-canvas-path";
import { useUIStore } from "@/store/ui";
import { applyTheme } from "@/lib/theme";
import { applyChatFontSize } from "@/lib/chat-font-size";
import { Sidebar } from "@/shell/Sidebar";
import { BannerToaster } from "@/shell/BannerToaster";
import { NoticeToaster } from "@/components/NoticeCard";
import { TopBar } from "@/shell/TopBar";
import { PaneHeader } from "@/shell/PaneHeader";
import { PaneHeaderSlotsProvider } from "@/shell/pane-header-slots";
import { TitlebarStrip } from "@/shell/TitlebarStrip";
import { BackendBanner } from "@/shell/BackendBanner";
import { DockBadge } from "@/shell/DockBadge";
import { NotificationsClient } from "@/shell/NotificationsClient";
import { ZoomBadge } from "@/shell/ZoomBadge";
import { Workspace } from "@/shell/Workspace";
import { KeptAlivePage } from "@/shell/KeptAlivePage";
import { KeptPage } from "@/shell/KeptPage";
import { TERMINALS_PAGE_KEPT_MS, TERMINALS_PAGE_PATHS } from "@/routes/terminals/kept-terminals";
import { OverlayScrollbar } from "@/shell/OverlayScrollbar";
import { useNewThreadDialogStore } from "@/store/new-thread-dialog";
import { useQuickSwitcherStore } from "@/store/quick-switcher";

let newThreadDialogLoaded = false;
let quickSwitcherLoaded = false;

const PersonalAgentPage = lazy(() => import("@/routes/personal/PersonalAgentPage").then((m) => ({ default: m.PersonalAgentPage })));
const TerminalsPage = lazy(() => import("@/routes/terminals/TerminalsPage").then((m) => ({ default: m.TerminalsPage })));
const MobileVoiceStrip = lazy(() => import("@/routes/voice/MobileVoiceStrip").then((m) => ({ default: m.MobileVoiceStrip })));
const NewThreadDialog = lazy(() =>
  import("@/routes/threads/NewThreadDialog").then((m) => {
    newThreadDialogLoaded = true;
    return { default: m.NewThreadDialog };
  })
);
const QuickSwitcher = lazy(() =>
  import("@/shell/QuickSwitcher").then((m) => {
    quickSwitcherLoaded = true;
    return { default: m.QuickSwitcher };
  })
);

/** Keeps the global ⌘K / Ctrl+K shortcut active in capture phase while deferring
 *  QuickSwitcher (cmdk + icons + search helpers) until first opened. */
function QuickSwitcherHost() {
  const open = useQuickSwitcherStore((s) => s.open);
  const openSeq = useQuickSwitcherStore((s) => s.openSeq);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      event.stopPropagation();
      useQuickSwitcherStore.getState().toggleDialog();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
  if (!open && !quickSwitcherLoaded) return null;
  return (
    <LazyBoundary
      overlay
      resetKey={String(openSeq)}
      onDismiss={() => useQuickSwitcherStore.getState().closeDialog()}
    >
      <QuickSwitcher registerShortcut={false} />
    </LazyBoundary>
  );
}

/** Defers NewThreadDialog (and its BottomSheet/composer bundle) until first opened. */
function NewThreadDialogHost() {
  const open = useNewThreadDialogStore((s) => s.open);
  const openSeq = useNewThreadDialogStore((s) => s.openSeq);
  if (!open && !newThreadDialogLoaded) return null;
  return (
    <LazyBoundary
      overlay
      resetKey={String(openSeq)}
      onDismiss={() => useNewThreadDialogStore.getState().closeDialog()}
    >
      <NewThreadDialog />
    </LazyBoundary>
  );
}

export function AppShell() {
  const isMobile = useIsMobile();
  const { pathname } = useLocation();
  const scrollRef = useRef<HTMLElement | null>(null);
  const theme = useUIStore((s) => s.theme);
  const chatFontSize = useUIStore((s) => s.chatFontSize);
  // Sync theme to <html data-theme="…"> globally — used to live in the
  // settings General pane, which only mounts on /settings, so theme didn't track
  // on other routes after a setTheme + navigate-away.
  useEffect(() => applyTheme(theme), [theme]);
  useEffect(() => { applyChatFontSize(chatFontSize); }, [chatFontSize]);
  useSnapshotSubscription();
  useRememberNonCanvasPath();
  useScrollRestoration(scrollRef);
  useSectionTracking();
  useVoiceSession();
  useAcpQuotaAutoRefresh();

  return (
    <PaneHeaderSlotsProvider>
    <div className="flex h-dvh w-full overflow-hidden">
      {!isMobile && <Sidebar />}
      {/* The column wrapper exists for the desktop shell's title strip above
          the workspace (the sidebar carries its own); in the browser the strip
          renders nothing and the wrapper is inert. */}
      <div className="flex min-w-0 min-h-0 flex-1 flex-col">
      {!isMobile && <TitlebarStrip />}
      <BackendBanner />
      <Workspace scrollRef={scrollRef}>
        {isMobile ? <TopBar /> : <PaneHeader />}
        {isMobile && (
          <LazyBoundary resetKey={pathname}>
            <MobileVoiceStrip />
          </LazyBoundary>
        )}
        <main
          ref={scrollRef}
          // Relative: a page kept running hidden lies over the place pages take.
          className="relative flex-1 min-w-0 min-h-0 overflow-auto [scrollbar-gutter:stable] flex flex-col"
        >
          {/* The boundary sits inside the shell, not around the router: routes
              are lazy now, and suspending above this point would tear down the
              sidebar and top bar on every navigation. Only the content area
              waits. The fallback is deliberately empty — a spinner that shows
              for the ~20ms a local chunk takes reads as a flash of failure. */}
          {/* The Personal agent's page is kept once opened (its route
              draws nothing): hidden, not unmounted, while another shows. */}
          <LazyBoundary resetKey={pathname}>
            <KeptPage path="/agent"><PersonalAgentPage /></KeptPage>
          </LazyBoundary>
          {/* The Terminals page runs on for a while once left (its routes
              draw nothing): its terminals stay connected for the way back. */}
          <LazyBoundary resetKey={pathname}>
            <KeptAlivePage paths={TERMINALS_PAGE_PATHS} keepMs={TERMINALS_PAGE_KEPT_MS}><TerminalsPage /></KeptAlivePage>
          </LazyBoundary>
          <LazyBoundary resetKey={pathname}>
            <Outlet />
          </LazyBoundary>
        </main>
      </Workspace>
      </div>
      <Toaster richColors position="top-center" />
      <BannerToaster />
      <NoticeToaster />
      <ZoomBadge />
      <DockBadge />
      <NotificationsClient />
      <NewThreadDialogHost />
      <QuickSwitcherHost />
      <OverlayScrollbar />
      <ConfirmHost />
    </div>
    </PaneHeaderSlotsProvider>
  );
}
