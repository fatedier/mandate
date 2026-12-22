import { expect, test } from "bun:test";
import { ComposerList } from "@/routes/window/chat/ComposerList";
import { composerOptionId } from "@/routes/window/chat/composer-option-id";
import { mount } from "../helpers/mount.js";

// The one listbox the composer shows over itself, for its commands and for
// what @ can name: headed groups, the picked option marked, and a pick taken
// on the way down so the caret never leaves the textarea.
test("a composer list shows each group's heading, marks the picked option, and picks on mouse down", () => {
  const picks: string[] = [];
  const { host } = mount(
    <ComposerList
      id="list"
      label="Threads"
      picked={1}
      rowClassName="items-center gap-2.5"
      onPick={(key) => picks.push(key)}
      groups={[
        { heading: "Threads", options: [{ key: "a", content: "First" }, { key: "b", content: "Second" }] },
        { heading: "Workers", options: [{ key: "c", content: <span>Third</span>, attributes: { "data-blocked": "" } }] }
      ]}
    />
  );
  const listbox = host.querySelector('[role="listbox"]')!;
  expect(listbox.getAttribute("aria-label")).toBe("Threads");
  const options = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(options.map((o) => o.textContent)).toEqual(["First", "Second", "Third"]);
  expect(options.map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "true", "false"]);
  expect(options[1]!.id).toBe(composerOptionId("list", "b"));
  // An option's own data attributes and content land on the option itself.
  expect(options[2]!.hasAttribute("data-blocked")).toBe(true);
  expect(options[2]!.children[0]!.textContent).toBe("Third");
  // Headings are text in the list, not options.
  expect(listbox.textContent).toContain("Workers");
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  options[2]!.dispatchEvent(down);
  expect(picks).toStrictEqual(["c"]);
  expect(down.defaultPrevented).toBe(true);
});
