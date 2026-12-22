import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation, type Location } from "react-router";
import { MarkdownView } from "@/components/MarkdownView";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, settle, settleUntil } from "../helpers/mount.js";
import { resetCanvasTitles } from "@/store/canvas-titles";

// A link to a canvas in what an agent wrote opened a new browser tab, like
// any other link, and left the conversation behind. The canvas's card in the
// same chat opens it over the page. The link does too now, and so does the
// canvas's path where the agent wrote it as code or bare in its text, which
// could not be clicked.

afterEach(() => { runCleanups(); resetCanvasTitles(); });

const HERE = "/threads/thr_a?worker=w1";
let at: Location | null = null;
function Where() {
  at = useLocation();
  return null;
}

function reply(text: string, props: { inline?: boolean; fromWeb?: boolean } = {}): HTMLElement {
  at = null;
  return mount(
    <MemoryRouter initialEntries={[HERE]}>
      <MarkdownView text={text} {...props} />
      <Where />
    </MemoryRouter>
  ).host;
}

/** A click as the browser sends it; whether the page kept it from the browser. */
function click(el: Element, init: MouseEventInit = {}): boolean {
  const event = new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
  act(() => { el.dispatchEvent(event); });
  return event.defaultPrevented;
}
const where = () => `${at!.pathname}${at!.search}${at!.hash}`;
const behind = () => {
  const from = (at!.state as { backgroundLocation?: Location } | null)?.backgroundLocation;
  return from ? `${from.pathname}${from.search}` : null;
};

test("in the desktop app a canvas link opens over the page too, and is not handed to the system's browser", async () => {
  // What the desktop app is asked to open in the system's browser.
  const handed: Array<[string, string | undefined]> = [];
  (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (command: string, args?: { url?: string }) => { handed.push([command, args?.url]); }
  };
  onCleanup(() => { delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__; });
  // A full address is one the desktop app hands over, unless it is this
  // app's canvas.
  const host = reply(`[the notes](${window.location.origin}/canvas/cnv_1), [the defaults](/canvas/cnv_2) and [the docs](https://example.com/docs)`);
  const [notes, defaults, docs] = [...host.querySelectorAll("a")];
  expect(click(notes!)).toBe(true);
  expect([where(), behind()]).toEqual(["/canvas/cnv_1", HERE]);
  expect(click(defaults!)).toBe(true);
  expect(where()).toBe("/canvas/cnv_2");
  // The docs are handed over, after the two canvas links: they were not.
  expect(click(docs!)).toBe(true);
  expect(where()).toBe("/canvas/cnv_2");
  await settleUntil(() => handed.length > 0, "the docs link is handed to the system's browser");
  await settle(20);
  expect(handed).toStrictEqual([["plugin:opener|open_url", "https://example.com/docs"]]);
});

test("code in a fence, and a link's own code, are not made links a second time", () => {
  const host = reply("```\n/canvas/cnv_1\n```\n\n[`/canvas/cnv_2`](/canvas/cnv_2)");
  // The fenced path is a block of code, not a link.
  expect(host.querySelector("pre a") === null).toBe(true);
  expect(host.querySelector("pre")!.textContent).toContain("/canvas/cnv_1");
  // The linked one is one link, not a link inside a link.
  const links = [...host.querySelectorAll("a")];
  expect(links.map((link) => [link.getAttribute("href"), link.querySelector("a") === null])).toEqual([["/canvas/cnv_2", true]]);
});
