import { expect, test } from "bun:test";
import { act } from "react";
import { TerminalControls, TerminalHeader } from "@/routes/terminal/TerminalHeader";
import { LiveTerminal } from "@/routes/terminal/LiveTerminal";
import { installFileDropNavigationGuard } from "@/shell/file-drop-guard";
import { mount, settleUntil } from "../helpers/mount.js";
import { onCleanup } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { useUIStore, type TerminalDisplay } from "@/store/ui";

const controls = {
  isMobile: false, status: "connected" as const, windowZoomed: false, display: "auto" as TerminalDisplay, keysVisible: false,
  onDisplay: () => {}, onToggleKeysVisible: () => {}, onRefresh: () => {}
};
async function openMenu(host: HTMLElement): Promise<HTMLElement[]> {
  await act(async () => {
    host.querySelector<HTMLElement>('[aria-label="Terminal actions"]')!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 0));
  });
  return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
}
/** An item's own words: a submenu's row without the way in use beside it. */
const words = (items: HTMLElement[]) => items.map((i) => {
  const copy = i.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-slot="menu-value"]').forEach((v) => v.remove());
  return copy.textContent?.trim();
});
/** The Display row's choices, opened as a touch or a click opens them. */
async function openDisplay(items: HTMLElement[]) {
  const row = items.find((i) => words([i])[0] === "Display")!;
  await act(async () => { row.click(); await new Promise((r) => setTimeout(r, 0)); });
  return [...document.querySelectorAll<HTMLElement>('[data-slot="dropdown-menu-sub-content"] [role="menuitemradio"]')];
}
const choice = (item: HTMLElement) => ({
  name: item.querySelector('[data-slot="display-name"]')?.textContent,
  hint: item.querySelector('[data-slot="display-hint"]')?.textContent,
  checked: item.getAttribute("aria-checked")
});
test("Display says the way in use and opens its choices beside the menu: on a desktop three, the one in use ticked", async () => {
  const picked: TerminalDisplay[] = [];
  const el = mount(<TerminalControls {...controls} display="pane" onDisplay={(d) => { picked.push(d); }} />).host;
  const items = await openMenu(el);
  expect(items.find((i) => words([i])[0] === "Display")!.querySelector('[data-slot="menu-value"]')?.textContent).toBe("Pane's size");
  const choices = await openDisplay(items);
  expect(choices.map(choice)).toEqual([
    { name: "Auto", hint: "Follows the screen used last.", checked: "false" },
    { name: "This screen", hint: "Always sized to this screen.", checked: "false" },
    { name: "Pane's size", hint: "Leaves tmux as it is. Scroll to see it all.", checked: "true" }
  ]);
  await act(async () => { choices[1]!.click(); });
  expect(picked).toEqual(["screen"]);
});

test("terminal ⋯ menu caps width for long place labels, exposes full title, and widens on mobile Display choices", async () => {
  const longPlace = "zsh · md-gateway-01 › research_long_window_name · ~/.mandate/worktrees/md-gateway-01/research_long_window_name";
  const el = mount(<TerminalControls {...controls} isMobile place={longPlace} />).host;
  const items = await openMenu(el);
  const content = document.querySelector<HTMLElement>('[data-slot="dropdown-menu-content"]')!;
  expect(content.className).toContain("max-w-[min(16rem,calc(100vw-2rem))]");
  const placeLabel = content.querySelector<HTMLElement>('[data-slot="dropdown-menu-label"]')!;
  expect(placeLabel.textContent).toBe(longPlace);
  expect(placeLabel.getAttribute("title")).toBe(longPlace);
  expect(placeLabel.className).toContain("truncate");

  // Switching to mobile Display choices widens the menu for two-line hints and resets when going back.
  const displayRow = items.find((i) => words([i])[0] === "Display")!;
  await act(async () => { displayRow.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(content.className).toContain("w-72");
  expect(content.className).toContain("max-w-[calc(100vw-2rem)]");
  const backRow = content.querySelector<HTMLElement>('[data-slot="menu-back"]')!;
  await act(async () => { backRow.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(content.className).toContain("max-w-[min(16rem,calc(100vw-2rem))]");
  expect(content.className).not.toContain("w-72");
});

test("mobile TerminalHeader switcher truncates long windowName so titleText and right controls keep room", () => {
  const longWindow = "chore_cleanup_tcp_nlb_health_check_annotations";
  const el = mount(
    <TerminalHeader
      {...controls}
      isMobile
      titleText="Codex"
      path="~/project"
      switcher={{ windowName: longWindow, paneIndex: 0, open: false, onToggle: () => {} }}
    />
  ).host;
  const switcherBtn = el.querySelector<HTMLButtonElement>('[aria-label="Switch window or pane"]')!;
  const spans = [...switcherBtn.querySelectorAll("span")];
  const winSpan = spans.find((s) => s.textContent === longWindow)!;
  const titleSpan = spans.find((s) => s.textContent === "Codex")!;
  expect(winSpan.className).toContain("truncate");
  expect(winSpan.className).toContain("max-w-[45%]");
  expect(winSpan.className).not.toContain("shrink-0");
  expect(winSpan.getAttribute("title")).toBe(longWindow);
  expect(titleSpan.className).toContain("flex-1");
  expect(titleSpan.className).toContain("truncate");
});

/** WebSockets the terminal opens, kept to drive them by hand. */
function fakeSockets() {
  const made: Array<{ url: string; close: (code: number) => void; open: () => void; sent: string[]; deliver: (data: string) => void }> = [];
  const original = globalThis.WebSocket;
  class FakeWebSocket {
    static OPEN = 1;
    readyState = 0;
    binaryType = "blob";
    onopen: ((e: Event) => void) | null = null;
    onclose: ((e: CloseEvent) => void) | null = null;
    onerror: ((e: Event) => void) | null = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    sent: string[] = [];
    constructor(readonly url: string) {
      made.push({
        url,
        close: (code) => { this.readyState = 3; this.onclose?.({ code } as CloseEvent); },
        open: () => { this.readyState = 1; this.onopen?.({} as Event); },
        sent: this.sent,
        deliver: (data) => { this.onmessage?.({ data } as MessageEvent); }
      });
    }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  onCleanup(() => { globalThis.WebSocket = original; });
  return made;
}

test("after a closed pane, the same terminal shown for another pane connects to it", async () => {
  const sockets = fakeSockets();
  const pane = (paneId: string) => ({ paneId, paneWidth: 80, paneHeight: 24, currentCommand: "zsh", currentPath: "/home/dev" });
  const header = { titleText: "zsh · ~", path: "zsh · work › main · ~" };
  const view = mount(<LiveTerminal pane={pane("%3")} expectPid={111} windowZoomed={false} header={header} />);
  expect(sockets.map((s) => new URL(s.url, "ws://x").searchParams.get("paneId"))).toEqual(["%3"]);
  act(() => { sockets[0]!.close(4404); });
  expect(view.host.textContent).toContain("This terminal has closed.");
  act(() => { view.rerender(<LiveTerminal pane={pane("%4")} expectPid={222} windowZoomed={false} header={header} />); });
  expect(view.host.textContent).not.toContain("This terminal has closed.");
  expect(sockets.map((s) => new URL(s.url, "ws://x").searchParams.get("paneId"))).toEqual(["%3", "%4"]);
  expect(new URL(sockets[1]!.url, "ws://x").searchParams.get("pid")).toBe("222");
  await turn();
});

// Fitted to the browser, a terminal kept behind another tab (kept-terminals.ts)
// keeps the fit it has: it asks for none while hidden, as it would take its
// window from the one shown when they share it, and asks for its own again
// when it shows.
const fitPane = { paneId: "%3", paneWidth: 80, paneHeight: 24, currentCommand: "zsh", currentPath: "/home/dev" };
const fitHeader = { titleText: "zsh · ~", path: "zsh · work › main · ~" };
const fitTerminal = (shown: boolean) => <LiveTerminal pane={fitPane} expectPid={111} windowZoomed={false} header={fitHeader} shown={shown} />;
const fitsAsked = (sent: string[]) => sent.map((m) => JSON.parse(m) as { type: string; enabled?: boolean; cols?: number; rows?: number; auto?: boolean; grace?: boolean; ifHeld?: boolean; revalidate?: boolean; dormant?: boolean; resume?: boolean }).filter((m) => m.type === "fit");
const asksFit = (url: string) => new URL(url, "ws://x").searchParams.get("fit") === "1";
const asksAuto = (url: string) => new URL(url, "ws://x").searchParams.get("auto") === "1";
const turn = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
function display(d: TerminalDisplay) {
  const before = useUIStore.getState().terminalDisplay;
  act(() => { useUIStore.getState().setTerminalDisplay(d); });
  // A terminal still mounted when it is put back hears of it.
  onCleanup(() => { act(() => { useUIStore.getState().setTerminalDisplay(before); }); });
}
const fitOn = { type: "fit", enabled: true, cols: expect.any(Number), rows: expect.any(Number) };
/** The server's word on the terminal's socket: its window given back. */
const givenBack = (cols: number, rows: number) => `\u0000${JSON.stringify({ type: "given-back", cols, rows })}`;
const fitAuto = { ...fitOn, auto: true };

test("on Auto, the default, a shown terminal asks for its fit as Auto; on This screen not as Auto; on Pane's size for none", () => {
  display("auto");
  const sockets = fakeSockets();
  mount(fitTerminal(true));
  expect([asksFit(sockets[0]!.url), asksAuto(sockets[0]!.url)]).toEqual([true, true]);
  display("screen");
  mount(fitTerminal(true));
  expect([asksFit(sockets[1]!.url), asksAuto(sockets[1]!.url)]).toEqual([true, false]);
  display("pane");
  mount(fitTerminal(true));
  expect([asksFit(sockets[2]!.url), asksAuto(sockets[2]!.url)]).toEqual([false, false]);
});

test("on Auto, given back to a terminal on its window used since, it shows the pane's size and lets go of any fit still its own; used again, it asks for its fit", async () => {
  display("auto");
  const sockets = fakeSockets();
  const view = mount(fitTerminal(true));
  act(() => { sockets[0]!.open(); });
  await turn();
  const before = sockets[0]!.sent.length;
  act(() => { sockets[0]!.deliver(givenBack(120, 40)); });
  await turn();
  // Its view turns to the pane's own size (a resize), and it lets go: a fit
  // asked for as the notice came would be its own again.
  expect(sockets[0]!.sent.slice(before).map((m) => (JSON.parse(m) as { type: string }).type)).toEqual(["resize", "fit"]);
  expect(fitsAsked(sockets[0]!.sent.slice(before))).toEqual([{ type: "fit", enabled: false }]);
  const xterm = view.host.querySelector<HTMLElement>(".xterm")!;
  const given = sockets[0]!.sent.length;
  act(() => { xterm.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
  await turn();
  expect(fitsAsked(sockets[0]!.sent.slice(given))).toEqual([fitAuto]);
});

// On a desktop the keyboard is the one at hand: the keys bar and its toggle
// leave the terminal focused, so a key pressed next (Ctrl, then a letter)
// goes to it, not to the button just clicked.
const frame = () => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); await new Promise((r) => setTimeout(r, 0)); });
const inTerminal = (host: HTMLElement) => document.activeElement instanceof HTMLTextAreaElement
  && document.activeElement.classList.contains("xterm-helper-textarea") && host.contains(document.activeElement);

test("on a desktop, Show keys from the ⋯ menu and each key of the bar leave the terminal focused", async () => {
  fakeSockets();
  const view = mount(<LiveTerminal pane={fitPane} expectPid={111} windowZoomed={false} header={fitHeader} />);
  await turn();
  const button = (name: string) => [...view.host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
  // Desktop TerminalHeader collapses all view/pane actions into the single ⋯ trigger.
  const headerButtons = [...view.host.querySelectorAll("header button")];
  expect(headerButtons.map((b) => b.getAttribute("aria-label"))).toEqual(["Terminal actions"]);

  const items = await openMenu(view.host);
  expect(words(items)).toEqual(["Insert image", "Display", "Show keys", "Refresh"]);
  const showKeys = items.find((i) => words([i])[0] === "Show keys")!;
  act(() => { showKeys.click(); });
  await frame();
  expect(button("Control modifier")).toBeDefined();
  expect(inTerminal(view.host)).toBe(true);
  // Focus elsewhere, then a key of the bar: the terminal has it again.
  act(() => { button("Terminal actions")!.focus(); });
  expect(inTerminal(view.host)).toBe(false);
  act(() => { button("Control modifier")!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true })); });
  await frame();
  expect(inTerminal(view.host)).toBe(true);
  // Reached by Tab and pressed with Space: the terminal has it again too.
  act(() => { button("Alt modifier")!.focus(); });
  act(() => { button("Alt modifier")!.dispatchEvent(new window.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true })); });
  await frame();
  expect(inTerminal(view.host)).toBe(true);
  // Reopening ⋯ shows Hide keys with its active check, and hiding keys leaves the terminal focused.
  const nextItems = await openMenu(view.host);
  const hideKeys = nextItems.find((i) => words([i])[0] === "Hide keys")!;
  expect(hideKeys).toBeDefined();
  expect(hideKeys.querySelector("svg.ml-auto")?.getAttribute("class")).not.toContain("invisible");
  act(() => { hideKeys.click(); });
  await frame();
  expect(button("Control modifier")).toBeUndefined();
  expect(inTerminal(view.host)).toBe(true);
});

test("on Auto, given back, a key of the keys bar is using it: it asks for its fit", async () => {
  display("auto");
  const sockets = fakeSockets();
  const view = mount(fitTerminal(true));
  act(() => { sockets[0]!.open(); });
  await turn();
  const button = (name: string) => [...view.host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name)!;
  const items = await openMenu(view.host);
  act(() => { items.find((i) => words([i])[0] === "Show keys")!.click(); });
  await turn();
  act(() => { sockets[0]!.deliver(givenBack(120, 40)); });
  await turn();
  const given = sockets[0]!.sent.length;
  act(() => { button("Escape").dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true })); });
  await turn();
  expect(fitsAsked(sockets[0]!.sent.slice(given))).toEqual([fitAuto]);
});

for (const answered of ["given back", "taken"] as const) {
  test(`on Auto, a resume overridden by a use (its answer ${answered}) ignores only that answer: a give-back after its first paint is taken`, async () => {
    display("auto");
    const sockets = fakeSockets();
    const view = mount(fitTerminal(true));
    act(() => { sockets[0]!.open(); });
    await turn();
    act(() => { sockets[0]!.close(1006); });
    act(() => { window.dispatchEvent(new window.Event("mandate:sse-open")); });
    const back = sockets.at(-1)!;
    act(() => { window.dispatchEvent(new window.Event("focus")); });
    await turn();
    act(() => { back.open(); });
    await turn();
    if (answered === "given back") {
      act(() => { back.deliver(givenBack(120, 40)); });
      await turn();
    }
    // Its first paint, then a terminal on the window used later on.
    act(() => { back.deliver("$ "); });
    await turn();
    const before = back.sent.length;
    act(() => { back.deliver(givenBack(120, 40)); });
    await turn();
    expect(fitsAsked(back.sent.slice(before))).toEqual([{ type: "fit", enabled: false }]);
    expect(view.host.querySelector(".xterm-rows")!.children.length).toBe(40);
  });
}

test("expanding a semantic selection after scrollback trimming rebases onto the trimmed buffer row", async () => {
  const sockets = fakeSockets();
  const view = mount(fitTerminal(true));
  act(() => { sockets[0]!.open(); });
  await turn();

  // Fill scrollback near its 1,000-row cap, place a path near the top of the viewport, then double-click it.
  const filler = Array.from({ length: 1005 }, (_, i) => `pad-${i}`).join("\r\n");
  act(() => {
    sockets[0]!.deliver(`${filler}\r\ncheck src/server/agent.ts ok\r\nunrelated trailing line`);
  });
  await turn();

  const screen = view.host.querySelector<HTMLElement>(".xterm-screen")!;
  screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 240, right: 800, bottom: 240, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);

  // Locate which visible row holds "check src/server/agent.ts ok".
  const rows = [...view.host.querySelectorAll(".xterm-rows > div")];
  const pathRowIdx = rows.findIndex((r) => (r.textContent ?? "").includes("check src/server/agent.ts ok"));
  expect(pathRowIdx).toBeGreaterThanOrEqual(0);
  const y = pathRowIdx * 10 + 5;

  // Double-click "src" (col 6..8 -> x = 75).
  act(() => {
    for (const ts of [100, 200]) {
      screen.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, clientX: 75, clientY: y }));
      const clk = new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, clientX: 75, clientY: y });
      Object.defineProperty(clk, "timeStamp", { value: ts });
      screen.dispatchEvent(clk);
    }
  });
  await turn();

  // Stream more lines so xterm trims the full scrollback buffer and shifts the selected row upward.
  act(() => {
    sockets[0]!.deliver("\r\n" + Array.from({ length: 10 }, (_, i) => `after-${i}`).join("\r\n"));
  });
  await turn();

  const expandPath = view.host.querySelector<HTMLButtonElement>('[aria-label="Expand selection to Path"]');
  expect(expandPath !== null).toBe(true);
  act(() => { expandPath!.click(); });
  await turn();

  // Copy via mocked clipboard and verify the rebased expansion captured the exact path, not a shifted row.
  let copied = "";
  const origClipboard = navigator.clipboard;
  const origSecure = window.isSecureContext;
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied = text; } }
  });
  try {
    const copyBtn = view.host.querySelector<HTMLButtonElement>('[aria-label="Copy selection"]')!;
    await act(async () => { copyBtn.click(); await Promise.resolve(); });
    expect(copied).toBe("src/server/agent.ts");
  } finally {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: origSecure });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  }
});

function mockMobileViewport() {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width: 767px"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  onCleanup(() => { window.matchMedia = original; });
}

function dispatchTouch(target: EventTarget, type: string, clientX: number, clientY: number, identifier = 1) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  const finger = { identifier, clientX, clientY };
  const list = { length: 1, item: (i: number) => (i === 0 ? finger : null) };
  Object.defineProperty(event, "touches", { value: type === "touchend" || type === "touchcancel" ? { length: 0, item: () => null } : list });
  Object.defineProperty(event, "changedTouches", { value: list });
  target.dispatchEvent(event);
}

test("on mobile with clipboard read support, blank long-press shows Paste only and pastes into the terminal", async () => {
  mockMobileViewport();
  const origClipboard = navigator.clipboard;
  const origSecure = window.isSecureContext;
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText: async () => "echo pasted" }
  });
  onCleanup(() => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: origSecure });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  });

  const sockets = fakeSockets();
  const view = mount(fitTerminal(true));
  act(() => { sockets[0]!.open(); });
  await turn();
  act(() => { sockets[0]!.deliver("$ "); });
  await turn();

  const screen = view.host.querySelector<HTMLElement>(".xterm-screen")!;
  const container = screen.closest<HTMLElement>(".xterm")!.parentElement!;
  screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 240, right: 800, bottom: 240, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);

  // Hold on blank area (col 15, row 0 -> x=155, y=5) and lift.
  act(() => { dispatchTouch(container, "touchstart", 155, 5); });
  await act(async () => { await new Promise((r) => setTimeout(r, 440)); });
  act(() => { dispatchTouch(container, "touchend", 155, 5); });
  await turn();

  const pasteBtn = view.host.querySelector<HTMLButtonElement>('[aria-label="Paste from clipboard"]');
  expect(pasteBtn !== null).toBe(true);
  expect(view.host.querySelector('[aria-label="Copy selection"]') === null).toBe(true);
  expect(view.host.querySelector('[aria-label="Drag selection start"]') === null).toBe(true);

  const sentBefore = sockets[0]!.sent.length;
  await act(async () => { pasteBtn!.click(); await Promise.resolve(); });
  await turn();

  const inputs = sockets[0]!.sent
    .slice(sentBefore)
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((msg) => msg.type === "input");
  expect(inputs).toEqual([{ type: "input", data: "echo pasted" }]);
  expect(view.host.querySelector('[aria-label="Paste from clipboard"]') === null).toBe(true);
});

test("on mobile, Paste appears alongside Copy only when selection is near the cursor row", async () => {
  mockMobileViewport();
  const origClipboard = navigator.clipboard;
  const origSecure = window.isSecureContext;
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText: async () => "hello" }
  });
  onCleanup(() => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: origSecure });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  });

  const sockets = fakeSockets();
  const view = mount(fitTerminal(true));
  act(() => { sockets[0]!.open(); });
  await turn();
  // Put historical output on row 0 and cursor prompt on row 5 (farther than ±1 row).
  act(() => { sockets[0]!.deliver("history output line\r\nline1\r\nline2\r\nline3\r\nline4\r\n$ draftcmd"); });
  await turn();

  const screen = view.host.querySelector<HTMLElement>(".xterm-screen")!;
  const container = screen.closest<HTMLElement>(".xterm")!.parentElement!;
  screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 240, right: 800, bottom: 240, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);

  // Long-press historical row 0 ("history") -> Copy only, no Paste.
  act(() => { dispatchTouch(container, "touchstart", 25, 5, 1); });
  await act(async () => { await new Promise((r) => setTimeout(r, 440)); });
  act(() => { dispatchTouch(container, "touchend", 25, 5, 1); });
  await turn();
  expect(view.host.querySelector('[aria-label="Copy selection"]') !== null).toBe(true);
  expect(view.host.querySelector('[aria-label="Paste from clipboard"]') === null).toBe(true);

  // Long-press prompt row 5 ("draftcmd") -> both Copy and Paste.
  act(() => { dispatchTouch(container, "touchstart", 45, 55, 2); });
  await act(async () => { await new Promise((r) => setTimeout(r, 440)); });
  act(() => { dispatchTouch(container, "touchend", 45, 55, 2); });
  await turn();
  expect(view.host.querySelector('[aria-label="Copy selection"]') !== null).toBe(true);
  expect(view.host.querySelector('[aria-label="Paste from clipboard"]') !== null).toBe(true);
});

test("updates Paste visibility when full-scrollback trimming shifts a selected prompt upward", async () => {
  mockMobileViewport();
  const origClipboard = navigator.clipboard;
  const origSecure = window.isSecureContext;
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText: async () => "hello" }
  });
  onCleanup(() => {
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: origSecure });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  });

  const sockets = fakeSockets();
  const view = mount(fitTerminal(true));
  act(() => { sockets[0]!.open(); });
  await turn();

  const filler = Array.from({ length: 1030 }, (_, i) => `pad-${i}`).join("\r\n");
  act(() => { sockets[0]!.deliver(`${filler}\r\n$ draftcmd`); });
  await turn();

  const screen = view.host.querySelector<HTMLElement>(".xterm-screen")!;
  const container = screen.closest<HTMLElement>(".xterm")!.parentElement!;
  screen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 240, right: 800, bottom: 240, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);

  const rows = [...view.host.querySelectorAll(".xterm-rows > div")];
  const promptRow = rows.findIndex((r) => (r.textContent ?? "").includes("$ draftcmd"));
  expect(promptRow).toBeGreaterThanOrEqual(5);
  const y = promptRow * 10 + 5;

  act(() => { dispatchTouch(container, "touchstart", 45, y); });
  await act(async () => { await new Promise((r) => setTimeout(r, 440)); });
  act(() => { dispatchTouch(container, "touchend", 45, y); });
  await turn();
  expect(view.host.querySelector('[aria-label="Paste from clipboard"]') !== null).toBe(true);

  // Scrollback is already full: 5 more lines trim history and shift the selection upward while baseY+cursorY stays constant.
  act(() => { sockets[0]!.deliver("\r\nl1\r\nl2\r\nl3\r\nl4\r\nl5"); });
  await turn();
  expect(view.host.querySelector('[aria-label="Copy selection"]') !== null).toBe(true);
  expect(view.host.querySelector('[aria-label="Paste from clipboard"]') === null).toBe(true);
});

test("Plan B terminal image upload works via ⋯ menu picker, clipboard paste, and drag-and-drop without interfering with text paste", async () => {
  const sockets = fakeSockets();
  let uploadIndex = 0;
  const calls = mockFetch((call) => {
    if (call.url === "/api/terminals/images" && call.method === "POST") {
      uploadIndex += 1;
      const uploadedPath = uploadIndex === 3
        ? "/tmp/mandate's test dir/img 3.png"
        : `/tmp/mandate-test/img-${uploadIndex}.png`;
      return jsonResponse({
        path: uploadedPath,
        mediaType: "image/png",
        sizeBytes: 12
      });
    }
    return new Response("not found", { status: 404 });
  });

  const view = mount(fitTerminal(false));
  // Disconnected state: Insert image is present in ⋯ menu and disabled.
  const disconnectedItems = await openMenu(view.host);
  const disabledInsert = disconnectedItems.find((i) => i.textContent?.includes("Insert image"));
  expect(disabledInsert !== undefined).toBe(true);
  expect(disabledInsert!.getAttribute("aria-disabled")).toBe("true");
  await act(async () => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });

  // Connect socket and enable bracketed paste mode as codex/agy do.
  act(() => { sockets[0]!.open(); });
  await turn();
  act(() => { sockets[0]!.deliver("\x1b[?2004h$ "); });
  await turn();

  // 1. Plan B ⋯ menu → Insert image triggers hidden file input; selecting a file uploads & pastes bracketed path.
  const fileInput = view.host.querySelector<HTMLInputElement>('[data-slot="terminal-image-input"]')!;
  let pickerClicked = 0;
  fileInput.click = () => { pickerClicked += 1; };
  const connectedItems = await openMenu(view.host);
  const insertItem = connectedItems.find((i) => i.textContent?.includes("Insert image"))!;
  expect(insertItem.getAttribute("aria-disabled")).toBeNull();
  await act(async () => { insertItem.click(); });
  expect(pickerClicked).toBe(1);

  const file1 = new window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], "shot.png", { type: "image/png" });
  Object.defineProperty(fileInput, "files", { configurable: true, value: [file1] });
  await act(async () => {
    fileInput.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  await settleUntil(
    () => sockets[0]!.sent.some((msg) => msg.includes("/tmp/mandate-test/img-1.png")),
    "file input upload pasted into terminal"
  );
  expect(calls.filter((c) => c.url === "/api/terminals/images")).toHaveLength(1);
  expect(sockets[0]!.sent.some((msg) => msg.includes("\\u001b[200~/tmp/mandate-test/img-1.png\\u001b[201~"))).toBe(true);

  // 2. Clipboard paste with an image file uploads & pastes path; plain-text paste is not intercepted.
  const shell = view.host.querySelector<HTMLElement>('[data-slot="terminal-image-input"]')!.parentElement!.querySelector<HTMLElement>(".bg-terminal-bg.select-none")!;
  const textPaste = new window.Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData?: unknown };
  textPaste.clipboardData = { items: [{ kind: "string", type: "text/plain", getAsFile: () => null }], files: [] };
  act(() => { shell.dispatchEvent(textPaste); });
  expect(textPaste.defaultPrevented).toBe(false);

  const file2 = new window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 5, 6, 7, 8])], "clip.png", { type: "image/png" });
  const imgPaste = new window.Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData?: unknown };
  imgPaste.clipboardData = { items: [{ kind: "file", type: "image/png", getAsFile: () => file2 }], files: [file2] };
  await act(async () => { shell.dispatchEvent(imgPaste); });
  expect(imgPaste.defaultPrevented).toBe(true);
  await settleUntil(
    () => sockets[0]!.sent.some((msg) => msg.includes("/tmp/mandate-test/img-2.png")),
    "clipboard image upload pasted into terminal"
  );

  // 3. Drag-and-drop image shows overlay and uploads on drop.
  const dragEnter = new window.Event("dragenter", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: unknown };
  dragEnter.dataTransfer = { types: ["Files"] };
  act(() => { shell.dispatchEvent(dragEnter); });
  expect(view.host.querySelector('[data-slot="terminal-image-drop-overlay"]') !== null).toBe(true);

  const file3 = new window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 10, 11, 12])], "drop.png", { type: "image/png" });
  const dropEvt = new window.Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: unknown };
  dropEvt.dataTransfer = { types: ["Files"], files: [file3] };
  await act(async () => { shell.dispatchEvent(dropEvt); });
  expect(view.host.querySelector('[data-slot="terminal-image-drop-overlay"]') === null).toBe(true);
  await settleUntil(
    () => sockets[0]!.sent.some((msg) => msg.includes("img 3.png")),
    "dropped image upload pasted into terminal"
  );
  const expectedQuoted = "'/tmp/mandate'\\''s test dir/img 3.png'";
  expect(
    sockets[0]!.sent.some((msg) => {
      const parsed = JSON.parse(msg) as { type?: string; data?: string };
      return parsed.type === "input" && parsed.data === `\u001b[200~${expectedQuoted}\u001b[201~`;
    })
  ).toBe(true);
  expect(calls.filter((c) => c.url === "/api/terminals/images")).toHaveLength(3);
});

test("file-drop navigation guard blocks unhandled file drops outside TerminalShell without blocking terminal uploads or non-file drags", async () => {
  const dispose = installFileDropNavigationGuard(window);
  onCleanup(dispose);
  const sockets = fakeSockets();
  mockFetch((call) => {
    if (call.url === "/api/terminals/images" && call.method === "POST") {
      return jsonResponse({ path: "/tmp/mandate-test/guarded.png", mediaType: "image/png", sizeBytes: 12 });
    }
    return new Response("not found", { status: 404 });
  });

  const view = mount(fitTerminal(false));
  act(() => { sockets[0]!.open(); });
  await turn();

  // Unhandled file dragover/drop on the terminal header is prevented with dropEffect = "none".
  const headerEl = view.host.querySelector<HTMLElement>('[aria-label="Terminal actions"]')!;
  const outsideDragOver = new window.Event("dragover", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: { types: string[]; dropEffect: string } };
  outsideDragOver.dataTransfer = { types: ["Files"], dropEffect: "copy" };
  headerEl.dispatchEvent(outsideDragOver);
  expect(outsideDragOver.defaultPrevented).toBe(true);
  expect(outsideDragOver.dataTransfer.dropEffect).toBe("none");

  const outsideDrop = new window.Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: { types: string[] } };
  outsideDrop.dataTransfer = { types: ["Files"] };
  headerEl.dispatchEvent(outsideDrop);
  expect(outsideDrop.defaultPrevented).toBe(true);

  // Non-file drags are ignored so internal drag-and-drop still works.
  const textDragOver = new window.Event("dragover", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: { types: string[]; dropEffect: string } };
  textDragOver.dataTransfer = { types: ["text/plain"], dropEffect: "move" };
  headerEl.dispatchEvent(textDragOver);
  expect(textDragOver.defaultPrevented).toBe(false);
  expect(textDragOver.dataTransfer.dropEffect).toBe("move");

  // File dragover/drop inside TerminalShell keeps dropEffect = "copy" and uploads normally.
  const shell = view.host.querySelector<HTMLElement>('[data-slot="terminal-image-input"]')!.parentElement!.querySelector<HTMLElement>(".bg-terminal-bg.select-none")!;
  const shellDragOver = new window.Event("dragover", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: { types: string[]; dropEffect: string } };
  shellDragOver.dataTransfer = { types: ["Files"], dropEffect: "none" };
  act(() => { shell.dispatchEvent(shellDragOver); });
  expect(shellDragOver.defaultPrevented).toBe(true);
  expect(shellDragOver.dataTransfer.dropEffect).toBe("copy");

  const imgFile = new window.File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], "drop.png", { type: "image/png" });
  const shellDrop = new window.Event("drop", { bubbles: true, cancelable: true }) as Event & { dataTransfer?: unknown };
  shellDrop.dataTransfer = { types: ["Files"], files: [imgFile] };
  await act(async () => { shell.dispatchEvent(shellDrop); });
  await settleUntil(
    () => sockets[0]!.sent.some((msg) => msg.includes("/tmp/mandate-test/guarded.png")),
    "terminal drop still uploads with navigation guard installed"
  );
});
