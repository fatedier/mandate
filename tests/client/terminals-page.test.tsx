import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { PaneHeaderActionsSlot, PaneHeaderSlotsProvider, PaneHeaderTitleSlot } from "@/shell/pane-header-slots";
import { TerminalsPage } from "@/routes/terminals/TerminalsPage";
import { useTerminalsStore } from "@/store/terminals";
import { TERMINAL_TABS_STORAGE_KEY, useTerminalTabsStore } from "@/store/terminal-tabs";
import { resetKeptTerminals, TERMINALS_PAGE_PATHS } from "@/routes/terminals/kept-terminals";
import { KeptAlivePage } from "@/shell/KeptAlivePage";
import type { SessionDto, SessionPaneDto, TerminalPinDto } from "@shared/api-contracts";
import { mount, typeInto } from "../helpers/mount.js";
import { onCleanup } from "../helpers/cleanup.js";

afterEach(() => {
  useTerminalsStore.setState({ sessions: null, pins: [], status: "idle", error: null, latest: 0, applied: 0, listApplied: 0 });
  useTerminalTabsStore.setState({ open: [] });
  localStorage.removeItem(TERMINAL_TABS_STORAGE_KEY);
  localStorage.removeItem("mandate.terminals.folded");
  resetKeptTerminals();
});

const pane = (paneId: string, pid: number, over: Partial<SessionPaneDto> = {}): SessionPaneDto => ({
  paneId, index: 0, active: true, currentCommand: "codex", currentPath: "/home/dev/work", title: `Topic ${paneId}`, pid, ...over
});
const SESSIONS: SessionDto[] = [
  { name: "work", ownership: "unmanaged", projectId: null, projectName: null, windows: [
    { name: "main", windowId: "@1", index: 0, active: true, panes: [pane("%1", 101), pane("%2", 102)] },
    { name: "notes", windowId: "@2", index: 1, active: false, panes: [pane("%3", 103, { currentCommand: "zsh", title: "dev@box:~/work" }), pane("%4", 104, { currentCommand: "zsh", currentPath: "/home/dev" })] }
  ] }
];
const pin = (paneId: string, pid: number): TerminalPinDto => ({ paneId, pid, pinnedAt: `2026-11-13T00:00:0${pid % 10}.000Z` });

/** The server, as the page reads it: the list, pins, a new shell, pane lookups. */
function server(state: { sessions: SessionDto[]; pins: TerminalPinDto[]; lookupsHang?: boolean }) {
  const original = globalThis.fetch;
  const posts: string[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (u.endsWith("/api/terminals") && method === "GET") return json(state);
    if (u.endsWith("/api/terminals") && method === "POST") { posts.push("shell"); return json({ paneId: "%4", pid: 104 }); }
    if (u.endsWith("/api/terminals/pins") && method === "POST") {
      const body = JSON.parse(String(init?.body)) as { paneId: string; pid: number };
      posts.push(`pin ${body.paneId}`);
      state.pins = [...state.pins, pin(body.paneId, body.pid)];
      return json({ pins: state.pins });
    }
    if (u.endsWith("/api/terminals/pins/order") && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as { pins: Array<{ paneId: string; pid: number }> };
      posts.push(`order ${body.pins.map((p) => p.paneId).join(" ")}`);
      state.pins = body.pins.flatMap((o) => state.pins.filter((p) => p.paneId === o.paneId && p.pid === o.pid));
      return json({ pins: state.pins });
    }
    if (u.includes("/api/terminals/pins/") && method === "DELETE") {
      const id = decodeURIComponent(u.split("/api/terminals/pins/")[1]!);
      posts.push(`unpin ${id}`);
      state.pins = state.pins.filter((p) => p.paneId !== id);
      return json({ pins: state.pins });
    }
    const lookup = u.match(/\/api\/panes\/([^/?]+)/);
    if (lookup && state.lookupsHang) return new Promise<Response>(() => {});
    if (lookup) {
      const id = decodeURIComponent(lookup[1]!);
      const hit = state.sessions.flatMap((s) => s.windows.flatMap((w) => w.panes.map((p) => ({ p, s, w })))).find(({ p }) => p.paneId === id);
      if (!hit) return json({ error: "pane not found" }, 404);
      return json({ paneId: id, sessionName: hit.s.name, windowName: hit.w.name, windowId: hit.w.windowId, windowIndex: hit.w.index, paneIndex: hit.p.index, active: true, currentCommand: hit.p.currentCommand, currentPath: hit.p.currentPath, pid: hit.p.pid, paneWidth: 80, paneHeight: 24, projectId: null });
    }
    return json({ error: "not stubbed" }, 404);
  }) as typeof fetch;
  const ws = globalThis.WebSocket;
  const sockets: string[] = [];
  globalThis.WebSocket = class { static OPEN = 1; readyState = 0; binaryType = ""; onopen = null; onclose = null; onerror = null; onmessage = null; constructor(url: string) { sockets.push(new URL(url, "http://x").searchParams.get("paneId") ?? url); } send() {} close() {} } as unknown as typeof WebSocket;
  onCleanup(() => { globalThis.fetch = original; globalThis.WebSocket = ws; });
  return { state, posts, sockets };
}

let where = "";
/** Follows an address from inside the page, as a link would. */
let goTo: (to: string) => void = () => {};
function GoTo() {
  const navigate = useNavigate();
  goTo = (to) => navigate(to);
  return null;
}
function Where() {
  const location = useLocation();
  where = `${location.pathname}${location.search}`;
  return null;
}

async function open(path: string, state: { sessions: SessionDto[]; pins: TerminalPinDto[]; lookupsHang?: boolean }) {
  return openWith(path, state);
}
async function openWith(path: string, state: { sessions: SessionDto[]; pins: TerminalPinDto[]; lookupsHang?: boolean }) {
  const s = server(state);
  const view = mount(
    <MemoryRouter initialEntries={[path]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderTitleSlot />
        <PaneHeaderActionsSlot />
        <Routes>
          <Route path="/terminals" element={<><TerminalsPage /><Where /></>} />
          <Route path="/terminals/pane/:paneId" element={<><TerminalsPage /><Where /></>} />
        </Routes>
        <GoTo />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return { ...s, host: view.host, unmount: () => act(() => { view.unmount(); }) };
}
/** Lets fetches answer and the tree catch up: until the list has arrived and nothing changes for a few turns. */
const settle = async () => {
  let quiet = 0;
  let last = "";
  for (let i = 0; i < 200 && quiet < 5; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 1)); });
    const now = `${useTerminalsStore.getState().status}|${document.body.innerHTML.length}`;
    quiet = now === last && useTerminalsStore.getState().status !== "loading" ? quiet + 1 : 0;
    last = now;
  }
};
const tabs = (host: HTMLElement) => [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent?.replace(/Close .*/, "").trim());
const tab = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.includes(label))!;
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); await settle(); };

const closable = (host: HTMLElement, label: string) => tab(host, label).querySelector('[aria-label^="Close"]') !== null;

/** The open terminal's ⋯, opened: its items. */
async function terminalMenu(host: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    host.querySelector<HTMLElement>('[aria-label="Terminal actions"]')!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
}
const pinItem = async (host: HTMLElement) => (await terminalMenu(host)).find((i) => /^(Pin|Unpin)$/.test(i.textContent?.trim() ?? ""))!;

test("an address without a pid for a pane already open shows that tab while the pane is looked up, not a second one", async () => {
  const first = await open("/terminals/pane/%253?pid=103", { sessions: SESSIONS, pins: [] });
  first.unmount();
  const again = await open("/terminals/pane/%253", { sessions: SESSIONS, pins: [], lookupsHang: true });
  expect(tabs(again.host)).toEqual(["All", "zsh · ~/work"]);
  expect(tab(again.host, "zsh · ~/work").getAttribute("aria-selected")).toBe("true");
});

test("another window's tabs reach this one, and a list read that renames nothing writes nothing over them", async () => {
  await open("/terminals/pane/%253?pid=103", { sessions: SESSIONS, pins: [] });
  const theirs = JSON.stringify({ state: { open: [{ paneId: "%3", pid: 103, name: "zsh · ~/work" }, { paneId: "%4", pid: 104, name: "zsh · ~" }] }, version: 0 });
  localStorage.setItem(TERMINAL_TABS_STORAGE_KEY, theirs);
  await act(async () => { window.dispatchEvent(new window.StorageEvent("storage", { key: TERMINAL_TABS_STORAGE_KEY, newValue: theirs })); await new Promise((r) => setTimeout(r, 0)); });
  expect(useTerminalTabsStore.getState().open.map((t) => t.paneId)).toEqual(["%3", "%4"]);
  useTerminalTabsStore.getState().rename([{ paneId: "%3", pid: 103, name: "zsh · ~/work" }]);
  expect(localStorage.getItem(TERMINAL_TABS_STORAGE_KEY)).toBe(theirs);
});

test("a pane whose tab was closed opens as a tab again when it is opened again", async () => {
  const { host } = await open("/terminals/pane/%253?pid=103", { sessions: SESSIONS, pins: [] });
  await click(tab(host, "All"));
  await click(host.querySelector('[aria-label="Close zsh · ~/work"]')!);
  await click([...host.querySelectorAll('[data-open-pane="%3"]')][0]!);
  expect(useTerminalTabsStore.getState().open.map((t) => t.paneId)).toEqual(["%3"]);
});

const kept = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-kept-terminal]")];
test("an address without a pid for a pinned pane, followed once the pins are read, takes the pane's pid, so a reused id never reaches the pin's terminal", async () => {
  await open("/terminals", { sessions: SESSIONS, pins: [pin("%1", 101)] });
  await act(async () => { goTo("/terminals/pane/%251"); });
  await settle();
  expect(where).toBe("/terminals/pane/%251?pid=101");
});

test("Pin moves an open tab among the pins; Unpin leaves it open, with its ×", async () => {
  const { host, posts } = await open("/terminals/pane/%252?pid=102", { sessions: SESSIONS, pins: [] });
  let item = await pinItem(host);
  expect(item.textContent?.trim()).toBe("Pin");
  await click(item);
  expect(posts).toEqual(["pin %2"]);
  expect(closable(host, "Topic %2")).toBe(false);
  item = await pinItem(host);
  expect(item.textContent?.trim()).toBe("Unpin");
  await click(item);
  expect(posts).toEqual(["pin %2", "unpin %2"]);
  expect(closable(host, "Topic %2")).toBe(true);
});

test("a pane whose pid no longer matches shows the terminal closed", async () => {
  const { host } = await open("/terminals/pane/%251?pid=999", { sessions: SESSIONS, pins: [] });
  expect(host.textContent).toContain("This terminal has closed.");
});

test("an address without a pid takes the pane's pid at once, so a reused id never attaches later", async () => {
  await open("/terminals/pane/%251", { sessions: SESSIONS, pins: [] });
  expect(where).toBe("/terminals/pane/%251?pid=101");
});

/** The page as the shell keeps it (KeptAlivePage), beside other pages. */
async function openKept(path: string, state: { sessions: SessionDto[]; pins: TerminalPinDto[] }) {
  const s = server(state);
  const view = mount(
    <MemoryRouter initialEntries={[path]}>
      <PaneHeaderSlotsProvider>
        <PaneHeaderTitleSlot />
        <PaneHeaderActionsSlot />
        <KeptAlivePage paths={TERMINALS_PAGE_PATHS} keepMs={60_000}><TerminalsPage /></KeptAlivePage>
        <Routes><Route path="*" element={<Where />} /></Routes>
        <GoTo />
      </PaneHeaderSlotsProvider>
    </MemoryRouter>
  );
  await settle();
  return { ...s, host: view.host };
}

test("left for another page, it keeps its terminals connected, hidden, reads no list and draws no tabs; back, the one shown shows again", async () => {
  const { host, sockets } = await openKept("/terminals/pane/%251?pid=101", { sessions: SESSIONS, pins: [pin("%3", 103)] });
  await click(tab(host, "zsh · ~/work"));
  expect(sockets).toEqual(["%1", "%3"]);
  let lists = 0;
  const stub = globalThis.fetch;
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    if (String(url).endsWith("/api/terminals") && (init?.method ?? "GET") === "GET") lists += 1;
    return stub(url, init);
  }) as typeof fetch;

  act(() => { goTo("/tasks"); });
  await settle();
  expect(host.querySelector('[data-slot="pane-title"] [role="tab"]') === null).toBe(true);
  expect(kept(host).map((el) => el.className.includes("invisible"))).toEqual([true, true]);
  act(() => { document.dispatchEvent(new window.Event("visibilitychange")); });
  await settle();
  expect(lists).toBe(0);

  act(() => { goTo("/terminals/pane/%253?pid=103"); });
  await settle();
  expect(sockets).toEqual(["%1", "%3"]);
  expect(kept(host).filter((el) => !el.className.includes("invisible")).map((el) => el.getAttribute("data-kept-terminal"))).toEqual(["%3:103"]);
  expect(tabs(host)).toContain("zsh · ~/work");
});


// Tab order is changed by dragging (covered in e2e/terminal-tab-drag.test.ts);
// the ⋯ menu stays focused on terminal actions rather than Move left / Move right.
test("Terminal actions menu omits Move left and Move right while keeping Pin and view actions", async () => {
  const { host } = await open("/terminals/pane/%251?pid=101", { sessions: SESSIONS, pins: [pin("%1", 101), pin("%2", 102)] });
  expect(tabs(host)).toEqual(["All", "Topic %1", "Topic %2"]);
  const items = await terminalMenu(host);
  const labels = items.map((i) => i.textContent?.trim());
  expect(labels).not.toContain("Move left");
  expect(labels).not.toContain("Move right");
  expect(labels).toContain("Unpin");
  await act(async () => { document.activeElement?.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await settle();
});

const TWO_SESSIONS: SessionDto[] = [
  ...SESSIONS,
  {
    name: "ops",
    ownership: "unmanaged",
    projectId: null,
    projectName: null,
    windows: [{ name: "ssh", windowId: "@9", index: 0, active: true, panes: [pane("%9", 109, { title: "bastion" })] }]
  }
];

test("All hides batch collapse for a single session, toggles all sessions when multiple exist, persists to storage, and hides during search", async () => {
  const single = await open("/terminals", { sessions: SESSIONS, pins: [] });
  expect(single.host.querySelector('[data-slot="terminals-toggle-all"]') === null).toBe(true);
  single.unmount();

  const { host, unmount } = await open("/terminals", { sessions: TWO_SESSIONS, pins: [] });
  const toggleBtn = () => host.querySelector<HTMLButtonElement>('[data-slot="terminals-toggle-all"]');
  const expandedStates = () => [...host.querySelectorAll<HTMLButtonElement>("section > button[aria-expanded]")].map((b) => b.getAttribute("aria-expanded"));

  expect(toggleBtn()?.getAttribute("aria-label")).toBe("Collapse all");
  expect(expandedStates()).toEqual(["true", "true"]);

  // Fold one session manually: batch action remains "Collapse all" until every session is folded.
  await click(host.querySelector<HTMLButtonElement>("section > button[aria-expanded]")!);
  expect(expandedStates()).toEqual(["false", "true"]);
  expect(toggleBtn()?.getAttribute("aria-label")).toBe("Collapse all");

  // Batch collapse folds all sessions, persists, and flips to "Expand all".
  await click(toggleBtn()!);
  expect(expandedStates()).toEqual(["false", "false"]);
  expect(host.querySelectorAll("[data-pane-row]").length).toBe(0);
  expect(toggleBtn()?.getAttribute("aria-label")).toBe("Expand all");
  expect(JSON.parse(localStorage.getItem("mandate.terminals.folded") ?? "[]")).toEqual(["work", "ops"]);

  // Typing a search query hides the batch button while flat hits are shown; clearing restores it.
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search terminals"]')!;
  await act(async () => { typeInto(search, "bastion"); });
  await settle();
  expect(toggleBtn() === null).toBe(true);
  expect(host.querySelectorAll("[data-pane-row]").length).toBe(1);

  await act(async () => { typeInto(search, ""); });
  await settle();
  expect(toggleBtn()?.getAttribute("aria-label")).toBe("Expand all");

  // Batch expand reopens all sessions and updates persisted folded set.
  await click(toggleBtn()!);
  expect(expandedStates()).toEqual(["true", "true"]);
  expect(host.querySelectorAll("[data-pane-row]").length).toBe(5);
  expect(toggleBtn()?.getAttribute("aria-label")).toBe("Collapse all");
  expect(JSON.parse(localStorage.getItem("mandate.terminals.folded") ?? "[]")).toEqual([]);
  unmount();
});

test("closing all unpinned terminal tabs via All tabs menu closes every unpinned tab without reopening a neighbor", async () => {
  const { host, unmount } = await open("/terminals", { sessions: TWO_SESSIONS, pins: [] });
  await click([...host.querySelectorAll('[data-open-pane="%3"]')][0]!);
  await click(tab(host, "All"));
  await click([...host.querySelectorAll('[data-open-pane="%4"]')][0]!);
  await click(tab(host, "All"));
  await click([...host.querySelectorAll('[data-open-pane="%9"]')][0]!);
  expect(tabs(host)).toEqual(["All", "zsh · ~/work", "zsh · ~", "bastion"]);
  expect(where).toBe("/terminals/pane/%259?pid=109");

  // Force the tabs list to overflow so AllTabsMenu renders, then trigger Close all tabs.
  const tablist = host.querySelector<HTMLElement>('[role="tablist"]')!;
  Object.defineProperty(tablist, "clientWidth", { configurable: true, get: () => 180 });
  Object.defineProperty(tablist, "scrollWidth", { configurable: true, get: () => 520 });
  await act(async () => { tablist.dispatchEvent(new window.Event("scroll")); });
  await settle();

  const allTabsBtn = host.querySelector<HTMLElement>('button[aria-label="All tabs"]')!;
  expect(allTabsBtn).toBeTruthy();
  await act(async () => {
    allTabsBtn.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  const closeAll = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.trim() === "Close all tabs");
  expect(closeAll).toBeTruthy();
  await click(closeAll!);

  expect(where).toBe("/terminals");
  expect(tabs(host)).toEqual(["All"]);
  expect(useTerminalTabsStore.getState().open).toEqual([]);
  unmount();
});
