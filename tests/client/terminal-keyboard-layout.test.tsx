import { expect, test } from "bun:test";
import { act, useRef } from "react";
import { useTerminalMobileKeyboardLayout } from "@/routes/terminal/useTerminalMobileKeyboardLayout";
import { mount } from "../helpers/mount.js";

// A terminal kept hidden behind another tab (kept-terminals.ts) is not
// measured by the phone's keyboard layout: nothing scrolls it while hidden,
// and coming back measures its lift again without taking it to the bottom.

let scrolls = 0;
const scrollToBottom = () => { scrolls += 1; };
/** Where the terminal's screen sits on the page (its font may grow while it
 *  is hidden). */
let screen = { top: 0, bottom: 100 };

function Layout({ active, keysVisible }: { active: boolean; keysVisible: boolean }) {
  const shell = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLDivElement | null>(null);
  const terminal = useRef(null);
  const { terminalLift } = useTerminalMobileKeyboardLayout({
    isMobile: true, keysVisible, keyboardOpen: false, keyboardHeight: 0, keyboardLift: 0, fitBrowser: false,
    terminalShellRef: shell, terminalViewportRef: viewport, mobileInputBarRef: bar, terminalContainerRef: container,
    terminalRef: terminal, scrolledBack: false, hasSelection: false, scrollToBottom, active
  });
  const placed = (el: HTMLDivElement | null) => {
    container.current = el;
    // Lifted, the screen sits higher by the lift, as the page moves it.
    if (el) el.getBoundingClientRect = () => {
      const up = Number(el.closest("[data-lift]")?.getAttribute("data-lift") ?? 0);
      const top = screen.top - up;
      const bottom = screen.bottom - up;
      return { x: 0, y: top, left: 0, right: 100, width: 100, top, bottom, height: bottom - top, toJSON: () => ({}) };
    };
  };
  return <div ref={shell} data-lift={terminalLift}><div ref={viewport}><div ref={placed} /></div><div ref={bar} /></div>;
}

// In short steps, so the lift each measurement sets is on the page before
// the next one reads where the screen is.
async function wait(ms: number) {
  for (let left = ms; left > 0; left -= 20) {
    await act(async () => { await new Promise((r) => setTimeout(r, Math.min(20, left))); });
  }
}
function reset() {
  scrolls = 0;
  screen = { top: 0, bottom: 100 };
}

test("the key bar opened in sight scrolls to the bottom as before", async () => {
  reset();
  const view = mount(<Layout active keysVisible={false} />);
  await wait(50);
  view.rerender(<Layout active keysVisible />);
  await wait(400);
  expect(scrolls).toBeGreaterThan(0);
});
