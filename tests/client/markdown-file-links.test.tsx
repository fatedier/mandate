import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { MarkdownView } from "@/components/MarkdownView";
import { FileOpenerProvider } from "@/routes/files/FileOpenerProvider";
import { type FileTarget } from "@/lib/file-link";
import { runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

// An agent's link to a file is drawn as one (an icon before its words) and a
// plain click asks the page to open it; text from the web keeps its links.

afterEach(() => { runCleanups(); });

function render(text: string, fromWeb = false) {
  const asked: FileTarget[] = [];
  const { host } = mount(
    <MemoryRouter initialEntries={["/threads/thr_a"]}>
      <FileOpenerProvider open={(t) => asked.push(t)}><MarkdownView text={text} fromWeb={fromWeb} /></FileOpenerProvider>
    </MemoryRouter>
  );
  return { host, asked };
}
const click = (el: Element | null, init: MouseEventInit = {}) => {
  expect(el === null).toBe(false);
  act(() => { (el as HTMLElement).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init })); });
};

test("a linked image keeps the link's file: one link, to where it points", () => {
  const { host, asked } = render("[![Screenshot](/tmp/thumb.png)](/tmp/shot.png)");
  const links = [...host.querySelectorAll("a[data-file-link]")];
  expect(links.map((a) => a.textContent)).toEqual(["Screenshot"]);
  click(links[0]!);
  expect(asked).toStrictEqual([{ path: "/tmp/shot.png" }]);
});
