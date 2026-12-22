import { lazy } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate, type Location } from "react-router";
import { LazyBoundary } from "@/components/LazyBoundary";
import { AppShell } from "@/shell/AppShell";
import { CoveredRouteContext, HistoryLocationContext } from "@/lib/covered-route";
import { useUIStore } from "@/store/ui";

// Personal agent (/agent) is the landing route. Secondary routes (including
// Activity, Settings, Terminal, and Canvas) load on demand to keep heavy
// charts, terminal emulators, and editors off the initial bundle.
const ActivityPage = lazy(() => import("@/routes/activity/ActivityPage").then((m) => ({ default: m.ActivityPage })));
const ProjectsPage = lazy(() => import("@/routes/projects/ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const ProjectPage = lazy(() => import("@/routes/projects/ProjectPage").then((m) => ({ default: m.ProjectPage })));
const SideChatPage = lazy(() => import("@/routes/side-chat/SideChatPage").then((m) => ({ default: m.SideChatPage })));
const ThreadPage = lazy(() => import("@/routes/threads/ThreadPage").then((m) => ({ default: m.ThreadPage })));
const ThreadsListPage = lazy(() => import("@/routes/threads/ThreadsListPage").then((m) => ({ default: m.ThreadsListPage })));
const TerminalPage = lazy(() => import("@/routes/terminal/TerminalPage").then((m) => ({ default: m.TerminalPage })));
const DutyPage = lazy(() => import("@/routes/duty/DutyPage").then((m) => ({ default: m.DutyPage })));
const TasksPage = lazy(() => import("@/routes/task-board/TasksPage").then((m) => ({ default: m.TasksPage })));
const NotesPage = lazy(() => import("@/routes/sticky-notes/NotesPage").then((m) => ({ default: m.NotesPage })));
const BookmarksPage = lazy(() => import("@/routes/bookmarks/BookmarksPage").then((m) => ({ default: m.BookmarksPage })));
const CanvasesPage = lazy(() => import("@/routes/canvas/CanvasesPage").then((m) => ({ default: m.CanvasesPage })));
const CalendarPage = lazy(() => import("@/routes/calendar/CalendarPage").then((m) => ({ default: m.CalendarPage })));
const WindowDetailPage = lazy(() => import("@/routes/terminals/WindowDetailPage").then((m) => ({ default: m.WindowDetailPage })));
const SettingsPage = lazy(() => import("@/routes/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const CanvasPage = lazy(() => import("@/routes/canvas/CanvasPage").then((m) => ({ default: m.CanvasPage })));
const CanvasModal = lazy(() => import("@/routes/canvas/CanvasPage").then((m) => ({ default: m.CanvasModal })));
const FilePage = lazy(() => import("@/routes/files/FilePage").then((m) => ({ default: m.FilePage })));
const FileModal = lazy(() => import("@/routes/files/FilePage").then((m) => ({ default: m.FileModal })));
const MemoryPage = lazy(() => import("@/routes/memory/MemoryPage").then((m) => ({ default: m.MemoryPage })));

export default function App() {
  return (
    <BrowserRouter>
      <AppRoutes />
    </BrowserRouter>
  );
}

function AppRoutes() {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as { backgroundLocation?: Location } | null;
  const backgroundLocation = (location.pathname.startsWith("/canvas/") || location.pathname === "/file") && isRouterLocation(state?.backgroundLocation)
    ? state.backgroundLocation
    : null;

  return (
    <>
      {/* Under a canvas modal the page behind stays mounted and says so: its
          location is no longer the history's current entry. */}
      <HistoryLocationContext.Provider value={location}>
      <CoveredRouteContext.Provider value={backgroundLocation !== null}>
      {/* A new page also goes in APP_ROUTE_PATTERNS (lib/app-routes.ts):
          an agent's link to any other absolute path is a file. */}
      <Routes location={backgroundLocation ?? location}>
        {/* Embed route renders the canvas content alone — no AppShell —
            so worker views can iframe it inline without double-chrome.
            It needs its own boundary: it renders outside the shell, so it
            cannot use the one wrapping the shell's Outlet. */}
        <Route
          path="/canvas/:canvasId/embed"
          element={<LazyBoundary resetKey={location.pathname}><CanvasPage presentation="embed" /></LazyBoundary>}
        />
        <Route element={<AppShell />}>
          <Route index element={<Navigate to="/agent" replace />} />
          <Route path="/home" element={<Navigate to="/agent" replace />} />
          {/* Drawn by the shell, which keeps it once opened (KeptPage). */}
          <Route path="/agent" element={null} />
          <Route path="/agent/side-chats/:threadId" element={<SideChatPage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:projectSlug" element={<ProjectPage />} />
          <Route path="/threads" element={<ThreadsListPage />} />
          <Route path="/threads/:threadId" element={<ThreadPage />} />
          <Route path="/projects/:projectSlug/workers/:workerSlug/pane/:paneId" element={<TerminalPage />} />
          {/* Drawn by the shell, which keeps it running a while after it is
              left (KeptAlivePage). */}
          <Route path="/terminals" element={null} />
          <Route path="/terminals/pane/:paneId" element={null} />
          <Route path="/terminals/window/:windowId" element={<WindowDetailPage />} />
          <Route path="/duty" element={<DutyPage />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/tasks/:taskId" element={<TasksPage />} />
          <Route path="/desk" element={<DeskRedirect />} />
          <Route path="/notes" element={<NotesPage />} />
          <Route path="/bookmarks" element={<BookmarksPage />} />
          <Route path="/canvases" element={<CanvasesPage />} />
          <Route path="/calendar" element={<CalendarPage />} />
          <Route path="/activity" element={<ActivityPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/canvas/:canvasId" element={<CanvasPage />} />
          <Route path="/memory" element={<MemoryPage />} />
          <Route path="/file" element={<FilePage />} />
          <Route path="*" element={<Navigate to="/agent" replace />} />
        </Route>
      </Routes>
      </CoveredRouteContext.Provider>
      </HistoryLocationContext.Provider>
      {backgroundLocation && (
        <Routes>
          {/* Also outside the shell's boundary — the modal renders over
              whatever route is behind it. */}
          <Route
            path="/canvas/:canvasId"
            element={<LazyBoundary overlay resetKey={`${location.key}:${location.pathname}`} onDismiss={() => void navigate(-1)}><CanvasModal /></LazyBoundary>}
          />
          <Route path="/file" element={<LazyBoundary overlay resetKey={`${location.key}:${location.pathname}${location.search}`} onDismiss={() => void navigate(-1)}><FileModal /></LazyBoundary>} />
        </Routes>
      )}
    </>
  );
}

function DeskRedirect() {
  const lastDeskTab = useUIStore((s) => s.lastDeskTab);
  return <Navigate to={`/${lastDeskTab}`} replace />;
}

function isRouterLocation(value: unknown): value is Location {
  if (!value || typeof value !== "object") return false;
  const location = value as Partial<Location>;
  return typeof location.pathname === "string" &&
    typeof location.search === "string" &&
    typeof location.hash === "string";
}
