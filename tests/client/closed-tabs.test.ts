import { afterEach, expect, test } from "bun:test";
import { useClosedTabsStore } from "@/store/closed-tabs";
import { useAgentPageUi } from "@/store/agent-page-ui";
import { useWorkerPanelStore } from "@/store/worker-panel";
import { onReopenClosedTab } from "@/lib/reopen-closed-tab";
import { installDesktopReopenTabIfDesktop } from "@/shell/desktop-reopen-tab-wiring";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";

// A right panel's recently closed tabs: newest first, in memory only, more
// kept than the five listed; and the panel stores putting one back where it
// stood.

afterEach(() => {
  runCleanups();
  useClosedTabsStore.setState({ byPanel: {} });
  localStorage.removeItem("mandate.worker-panel.v3");
  localStorage.removeItem("mandate.agent-page.v1");
  useWorkerPanelStore.setState({ byThread: {}, maximized: null, narrow: false, narrowView: "chat" });
  useAgentPageUi.setState({ open: true, maximized: false, ratio: 0.5, narrow: false, narrowView: "chat", tabs: [], active: "page", fileLines: {}, history: false, recent: [] });
});

test("a file reopened beside the personal agent points at its lines again; a narrow row turns to the side", () => {
  useAgentPageUi.setState({ narrow: true, narrowView: "chat" });
  useAgentPageUi.getState().reopenTab("file:/src/a.ts", null, { line: 12, end: 20 });
  expect(useAgentPageUi.getState()).toMatchObject({ tabs: ["file:/src/a.ts"], active: "file:/src/a.ts", narrowView: "side" });
  expect(useAgentPageUi.getState().fileLines["file:/src/a.ts"]).toMatchObject({ line: 12, end: 20 });
});

test("a thread's panel puts a reopened tab back after the one it followed, a file at its lines, and turns to the panel", () => {
  const panel = useWorkerPanelStore.getState();
  useWorkerPanelStore.setState({ byThread: { thr_a: { open: false, tabs: ["w1", "canvas:cnv_r"], active: "workers", workerTab: {} } } });
  panel.reopenTab("thr_a", "w2", "w1");
  expect(useWorkerPanelStore.getState().get("thr_a")).toMatchObject({ open: true, tabs: ["w1", "w2", "canvas:cnv_r"], active: "w2" });
  expect(useWorkerPanelStore.getState().narrowView).toBe("panel");
  panel.reopenTab("thr_a", "w0", null);
  expect(useWorkerPanelStore.getState().get("thr_a").tabs).toEqual(["w0", "w1", "w2", "canvas:cnv_r"]);
  panel.reopenTab("thr_a", "file:/src/b.ts", "canvas:cnv_gone", { line: 3 });
  expect(useWorkerPanelStore.getState().get("thr_a").tabs.at(-1)).toBe("file:/src/b.ts");
  expect(useWorkerPanelStore.getState().get("thr_a").fileLines?.["file:/src/b.ts"]).toMatchObject({ line: 3 });
});

// The menu's event into the page: the desktop app listens, a browser does not.
type TauriWindow = Window & { __TAURI_INTERNALS__?: unknown };
function fakeListen() {
  const heard = new Map<string, () => void>();
  return { heard, listen: (event: string, handler: () => void) => { heard.set(event, handler); return Promise.resolve(() => {}); } };
}

test("desktop: File › Reopen Closed Tab reopens through the panel in sight", () => {
  (window as TauriWindow).__TAURI_INTERNALS__ = {};
  onCleanup(() => { delete (window as TauriWindow).__TAURI_INTERNALS__; });
  const { heard, listen } = fakeListen();
  installDesktopReopenTabIfDesktop(listen);
  let reopened = 0;
  onCleanup(onReopenClosedTab(() => { reopened += 1; }));
  heard.get("mandate:reopen-closed-tab")?.();
  expect(reopened).toBe(1);
});
