import {
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType
} from "react";
import { Link, useLocation, useSearchParams } from "react-router";
import {
  ArrowLeft,
  ArrowUpDown,
  CornerDownLeft,
  Search,
  X
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/Section";
import { flashElement } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { withParam } from "@/lib/url-params";
import { isDesktopRuntime } from "@/lib/runtime";
import { LazyBoundary } from "@/components/LazyBoundary";
import { RestartBanner } from "./RestartBanner";
import { useSettingsConfig } from "./settings-config";
import { SettingsConfigProvider } from "./SettingsConfigProvider";
import {
  SETTINGS_NAV_GROUPS,
  paramForSection,
  sectionFromParam,
  settingsNavItem,
  type SettingsSectionId
} from "./settings-nav";
import { searchSettings, type SettingsSearchResult } from "./settings-search";
import { PillTabs } from "@/components/PillTabs";
import { RefreshButton } from "@/components/RefreshButton";
import { InlineError, LoadingLine } from "@/components/ViewState";
import { useIsMobile } from "@/hooks/useIsMobile";
import { PaneHeaderActions, PaneHeaderTitle } from "@/shell/pane-header-slots";
import { useUIStore } from "@/store/ui";
import { useSettingsSearchStore } from "@/store/settings-search";

/**
 * One fixed frame, one content width, for every tab: switching sections must
 * not move the nav, the search bar, the page edges, or the content's right
 * edge. Per-pane widths (a narrower "form" measure vs a wider list cap) were
 * tried twice and rejected both times — the jump reads as breakage. Forms
 * cope with the width because SettingRow hangs controls off the right edge;
 * the gutter grows, the fields do not.
 */
type PaneSpec = { Component: ComponentType };

const FRAME_MAX = 1120;

const GeneralPane = lazy(() => import("./GeneralPane").then((m) => ({ default: m.GeneralPane })));
const NotificationsPane = lazy(() => import("./NotificationsPane").then((m) => ({ default: m.NotificationsPane })));
const ProvidersPane = lazy(() => import("./ProvidersPane").then((m) => ({ default: m.ProvidersPane })));
const RoutingPane = lazy(() => import("./RoutingPane").then((m) => ({ default: m.RoutingPane })));
const VoicePane = lazy(() => import("./VoicePane").then((m) => ({ default: m.VoicePane })));
const SkillsPane = lazy(() => import("./SkillsPane").then((m) => ({ default: m.SkillsPane })));
const WebSearchPane = lazy(() => import("./WebSearchPane").then((m) => ({ default: m.WebSearchPane })));
const McpPane = lazy(() => import("./McpPane").then((m) => ({ default: m.McpPane })));
const SecretsPane = lazy(() => import("./SecretsPane").then((m) => ({ default: m.SecretsPane })));

const PANES: Record<SettingsSectionId, PaneSpec> = {
  general: { Component: GeneralPane },
  notifications: { Component: NotificationsPane },
  providers: { Component: ProvidersPane },
  routing: { Component: RoutingPane },
  voice: { Component: VoicePane },
  skills: { Component: SkillsPane },
  "web-search": { Component: WebSearchPane },
  mcp: { Component: McpPane },
  secrets: { Component: SecretsPane }
};

/** How long to keep looking for a jump target before giving up on it. */
const ANCHOR_WAIT_MS = 1000;

export function SettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const section = sectionFromParam(searchParams.get("tab"));
  // A page inside a section (a provider's, voice provider's, or routing group/role's own page).
  const routeSubpage = searchParams.get("route");
  const roleSubpage = searchParams.get("role");
  const subpage =
    searchParams.get("provider") ??
    searchParams.get("voice") ??
    (routeSubpage ? (roleSubpage ? `${routeSubpage}:${roleSubpage}` : routeSubpage) : null);
  const clearSearch = useSettingsSearchStore((s) => s.clear);
  const setSection = (next: SettingsSectionId) => {
    clearSearch();
    // A section opens on its own first page: any subpage stays behind.
    setSearchParams(
      (prev) =>
        withParam(
          withParam(
            withParam(
              withParam(withParam(prev, "tab", paramForSection(next)), "provider", null),
              "voice",
              null
            ),
            "route",
            null
          ),
          "role",
          null
        ),
      { replace: true }
    );
  };
  // Any navigation leaves the search, which never writes the URL: a section
  // from the sidebar or the strip, the current one again, Back. Each is a new
  // location key. It kept its matches up while the highlight moved. Leaving
  // Settings drops it too.
  const { key } = useLocation();
  useEffect(() => {
    clearSearch();
  }, [key, clearSearch]);
  useEffect(() => clearSearch, [clearSearch]);
  return (
    <SettingsConfigProvider>
      <SettingsSurface section={section} subpage={subpage} setSection={setSection} />
    </SettingsConfigProvider>
  );
}

/** Commits only once the sibling lazy settings pane exits Suspense so search
 *  anchor polling waits for chunk resolution rather than expiring mid-fetch. */
function PaneReady({
  section,
  onReady
}: {
  section: SettingsSectionId;
  onReady: (section: SettingsSectionId) => void;
}) {
  useEffect(() => {
    onReady(section);
  }, [section, onReady]);
  return null;
}

/** Child of the provider so it can read the shared config store. */
function SettingsSurface({
  section,
  subpage,
  setSection
}: {
  section: SettingsSectionId;
  subpage: string | null;
  setSection: (next: SettingsSectionId) => void;
}) {
  const { config, loading, loadError, reload } = useSettingsConfig();
  // The section rail lives in the app sidebar. The in-page strip exists only
  // while that rail is gone — sidebar collapsed, or a phone, which has no
  // sidebar — never by pane width: at the 50/50 split the old <40rem rule
  // showed the rail and the strip together.
  const sidebarCollapsed = useUIStore((s) => s.sidebarCollapsed);
  const isMobile = useIsMobile();
  const showStrip = sidebarCollapsed || isMobile;
  const query = useSettingsSearchStore((s) => s.query);
  const setQuery = useSettingsSearchStore((s) => s.setQuery);
  const requestAnchor = useSettingsSearchStore((s) => s.requestAnchor);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pendingAnchorRef = useRef<{ section: SettingsSectionId; anchor: string } | null>(null);
  const cancelFlashRef = useRef<(() => void) | null>(null);
  const [readySection, setReadySection] = useState<SettingsSectionId | null>(null);
  const pane = PANES[section];
  const results = searchSettings(query, { desktop: isDesktopRuntime() });
  const searching = query.trim().length > 0;
  // The match the arrow keys have marked, for the query it was marked in.
  // Any change of query starts it again at the first, a query typed before
  // included (it kept its old mark, and Enter opened that).
  const [mark, setMark] = useState({ query, index: 0 });
  if (mark.query !== query) setMark({ query, index: 0 });
  const marked = mark.query === query ? Math.min(mark.index, Math.max(results.length - 1, 0)) : 0;
  // Whether the matches are drawn: not while an error stands in their place.
  const listed = searching && results.length > 0 && !(loadError && !config);
  // From the mark as it last stood, so keys pressed faster than a render
  // (a held arrow) each move it.
  const moveMark = (step: number) => setMark((current) => {
    const from = current.query === query ? current.index : 0;
    return { query, index: Math.min(Math.max(from + step, 0), Math.max(results.length - 1, 0)) };
  });

  useEffect(() => () => { cancelFlashRef.current?.(); }, []);

  /**
   * Jump to a search hit. The target section may not be mounted yet, so the
   * anchor is parked and consumed by the effect below once the pane renders;
   * a hit inside the section already showing resolves on the same pass.
   */
  const openResult = useCallback(
    (result: SettingsSearchResult) => {
      setQuery("");
      pendingAnchorRef.current = result.anchor
        ? { section: result.section, anchor: result.anchor }
        : null;
      requestAnchor(result.anchor ?? null);
      // A hit's row lives on the section's own page, not inside a subpage.
      if (result.section !== section || subpage) setSection(result.section);
    },
    [section, subpage, setSection, setQuery, requestAnchor]
  );

  /**
   * Wait for the row, then scroll to it and flash it.
   *
   * Poll per frame rather than assuming a fixed number of them: clearing the
   * request on a set frame consumed the anchor while the previous pane was
   * still mounted — the router's section change lands a render later than the
   * click that queued it — so the jump silently did nothing. Waiting for
   * `readySection === pending.section` ensures the deadline does not expire
   * while an uncached lazy pane chunk is still downloading. The deadline
   * stops a stale anchor (a renamed row, a desktop-only setting in the
   * browser) from polling forever.
   */
  useEffect(() => {
    const pending = pendingAnchorRef.current;
    if (!pending) return;
    if (searching || !config || section !== pending.section || readySection !== pending.section) return;
    let raf = 0;
    const deadline = performance.now() + ANCHOR_WAIT_MS;
    const attempt = () => {
      const el = document.getElementById(`setting-${pending.anchor}`);
      if (!el) {
        if (performance.now() < deadline) raf = requestAnimationFrame(attempt);
        else if (pendingAnchorRef.current === pending) pendingAnchorRef.current = null;
        return;
      }
      if (pendingAnchorRef.current === pending) pendingAnchorRef.current = null;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      cancelFlashRef.current?.();
      cancelFlashRef.current = flashElement(el, "data-setting-flash");
    };
    raf = requestAnimationFrame(attempt);
    return () => cancelAnimationFrame(raf);
  });

  // A pane switch should start at the top; without this the previous pane's
  // scroll offset carries over into a shorter one and lands mid-form. So
  // does opening a page inside a pane, or going back from one.
  useEffect(() => {
    if (pendingAnchorRef.current?.section === section) return;
    pendingAnchorRef.current = null;
    scrollRef.current?.scrollTo({ top: 0 });
  }, [section, subpage]);

  const navItem = settingsNavItem(section);

  return (
    <div className="flex min-h-0 w-full flex-1 flex-col">
      <PaneHeaderTitle>
        <div className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-sm font-medium text-faint">Settings</span>
          <span aria-hidden className="shrink-0 text-xs text-faint/60">/</span>
          <h1 className="truncate text-sm font-semibold text-foreground">
            {searching ? "Search" : navItem.label}
          </h1>
        </div>
      </PaneHeaderTitle>
      {/* Refresh is a header-band action, like every other page's. On mobile
          (where SettingsSidebarNav is absent), include a Back button beside it. */}
      <PaneHeaderActions>
        {isMobile ? (
          <Button
            variant="ghost"
            size="sm"
            asChild
            className="h-7 px-2 text-xs pointer-coarse:mr-1 pointer-coarse:h-8 pointer-coarse:px-2.5"
          >
            <Link to="/agent">
              <ArrowLeft className="size-3.5" aria-hidden />
              <span>Back</span>
            </Link>
          </Button>
        ) : null}
        <RefreshButton scope="local" what="settings" refreshing={loading} onRefresh={() => void reload()} size="icon-xs" />
      </PaneHeaderActions>
      {/* Fixed chrome: search, restart notice and load errors stay put; only
          the pane region below scrolls, so switching tabs never moves them.
          It reserves the same scrollbar gutter as that region (none where
          scrollbars overlay) and centres the same frame, so the search keeps
          the cards' edges. */}
      <div className="shrink-0 overflow-hidden border-b border-border-soft [scrollbar-gutter:stable]">
        <div className="mx-auto flex w-full flex-col gap-3 px-3.5 pb-3.5 pt-2 sm:px-6" style={{ maxWidth: FRAME_MAX }}>
          <SettingsSearchBox
            query={query}
            results={results}
            listed={listed}
            marked={marked}
            onMoveMark={moveMark}
            onQueryChange={setQuery}
            onSelect={openResult}
          />
          <RestartBanner />
          {loadError && config ? (
            <InlineError detail={loadError} onRetry={() => void reload()}>
              Couldn't refresh settings. Showing the last loaded ones.
            </InlineError>
          ) : null}
        </div>
      </div>
      {loadError && !config ? (
        <div className="mx-auto w-full px-3.5 pt-4 pb-6 sm:px-6" style={{ maxWidth: FRAME_MAX }}>
          <InlineError detail={loadError} onRetry={() => void reload()}>Couldn't load settings.</InlineError>
        </div>
      ) : (
        // The region scrolls across the whole pane, so its bar runs at the
        // pane's edge; the frame is centred inside it.
        <div
          ref={scrollRef}
          className="min-h-0 flex-1 overflow-y-auto pt-4 pb-10 pointer-coarse:pt-3 [scrollbar-gutter:stable]"
        >
          <div className="@container mx-auto w-full px-3.5 sm:px-6" style={{ maxWidth: FRAME_MAX }}>
            <div className="flex min-w-0 flex-col gap-5">
              {showStrip && (
                <PillTabs
                  items={SETTINGS_NAV_GROUPS.flatMap((group) => group.items)}
                  // No section is current while the matches, which span
                  // sections, are what the page shows.
                  value={searching ? null : section}
                  onChange={setSection}
                  aria-label="Settings sections"
                  fadesNext
                  role="nav"
                />
              )}
              {searching ? (
                <SearchResults results={results} marked={marked} onSelect={openResult} query={query} />
              ) : config ? (
                <LazyBoundary resetKey={section}>
                  <pane.Component />
                  <PaneReady section={section} onReady={setReadySection} />
                </LazyBoundary>
              ) : (
                // One line for the whole region: the panes are built from the
                // settings, and a pane of its own blank blocks says nothing.
                <LoadingLine />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** The matches' list and each match's id: the box points at the marked one
 *  (aria-activedescendant) while the keys stay in it. One Settings page is
 *  shown at a time. */
const RESULTS_ID = "settings-search-results";
const resultId = (index: number) => `settings-search-result-${index}`;

/**
 * The header row, carried by search alone: a lone subtitle at the far left
 * and a lone icon at the far right with nothing between them would read as
 * two orphans rather than a toolbar.
 */
function SettingsSearchBox({
  query,
  results,
  listed,
  marked,
  onMoveMark,
  onQueryChange,
  onSelect
}: {
  query: string;
  results: SettingsSearchResult[];
  /** The matches are drawn below, so the box can point at one. */
  listed: boolean;
  marked: number;
  onMoveMark: (step: number) => void;
  onQueryChange: (value: string) => void;
  onSelect: (result: SettingsSearchResult) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  // "/" focuses search, the convention in every tool this page competes with.
  // Ignored while typing somewhere else so it can still be a literal slash.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <div className="flex items-center gap-2">
      <div className="relative flex min-w-0 flex-1 items-center">
        <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-chrome" aria-hidden />
        <input
          ref={inputRef}
          type="search"
          value={query}
          aria-label="Search settings"
          role="combobox"
          aria-autocomplete="list"
          aria-controls={RESULTS_ID}
          aria-expanded={listed}
          aria-activedescendant={listed ? resultId(marked) : undefined}
          placeholder="Search settings…"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="h-9 w-full rounded-md border border-border-soft bg-panel pl-9 pr-9 text-sm shadow-[0_1px_2px_rgba(0,0,0,0.03)] outline-none placeholder:text-chrome focus:border-ring focus:ring-[3px] focus:ring-ring/20 [&::-webkit-search-cancel-button]:hidden"
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            // An input method picking its candidates owns these keys.
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
              onQueryChange("");
              inputRef.current?.blur();
            }
            // The arrows move the mark through the matches; the caret stays.
            if ((event.key === "ArrowDown" || event.key === "ArrowUp") && listed) {
              event.preventDefault();
              onMoveMark(event.key === "ArrowDown" ? 1 : -1);
            }
            if (event.key === "Enter" && listed && results[marked]) onSelect(results[marked]);
          }}
        />
        {query ? (
          <button
            type="button"
            aria-label="Clear search"
            className="hit absolute right-2.5 text-chrome hover:text-foreground"
            onClick={() => {
              onQueryChange("");
              inputRef.current?.focus();
            }}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : (
          // A key a touch screen has none of says nothing there.
          <kbd className="pointer-events-none absolute right-2.5 rounded border border-border-soft px-1.5 text-2xs text-chrome pointer-coarse:hidden">
            /
          </kbd>
        )}
      </div>
    </div>
  );
}

function SearchResults({
  results,
  marked,
  query,
  onSelect
}: {
  results: SettingsSearchResult[];
  marked: number;
  query: string;
  onSelect: (result: SettingsSearchResult) => void;
}) {
  // A mark moved past the edge of the view brings it along.
  useEffect(() => {
    document.getElementById(resultId(marked))?.scrollIntoView({ block: "nearest" });
  }, [marked]);
  if (results.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-border-soft px-4 py-10 text-center">
        <p className="text-sm text-muted-foreground">
          No setting matches “<span className="text-foreground">{query}</span>”.
        </p>
      </div>
    );
  }
  return (
    <Section
      title="Matches"
      meta={`${results.length} ${results.length === 1 ? "setting" : "settings"}`}
      trailing={
        <span data-slot="search-keys" className="inline-flex items-center gap-1 text-2xs text-faint pointer-coarse:hidden">
          <ArrowUpDown className="size-3" aria-hidden />
          {"to choose · "}
          <CornerDownLeft className="size-3" aria-hidden />
          {"to open"}
        </span>
      }
    >
      <div id={RESULTS_ID} role="listbox" aria-label="Matches" className="divide-y divide-border-soft">
        {results.map((result, index) => (
          <button
            key={`${result.section}-${result.label}-${index}`}
            id={resultId(index)}
            type="button"
            role="option"
            aria-selected={index === marked}
            tabIndex={-1}
            className={cn(
              "flex min-h-10 w-full items-center gap-3 px-3.5 py-1.5 text-left transition-colors hover:bg-sel pointer-coarse:min-h-11",
              index === marked && "bg-sel"
            )}
            onClick={() => onSelect(result)}
          >
            <span className="min-w-0 flex-1 truncate text-sm">{result.label}</span>
            <span className="flex shrink-0 items-center gap-1.5">
              <span className="rounded-full border border-border-soft bg-background px-2 py-px text-2xs font-medium text-muted-foreground">
                {sectionLabel(result.section)}
              </span>
              {/* A section whose only group shares its name would read
                  "Providers · Providers". */}
              {sectionLabel(result.section) !== result.group ? (
                <span className="text-2xs text-faint">{result.group}</span>
              ) : null}
            </span>
          </button>
        ))}
      </div>
    </Section>
  );
}

function sectionLabel(id: SettingsSectionId): string {
  for (const group of SETTINGS_NAV_GROUPS) {
    for (const item of group.items) if (item.id === id) return item.label;
  }
  return id;
}

