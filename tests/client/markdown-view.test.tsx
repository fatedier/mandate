import { describe, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import { MarkdownView } from "@/components/MarkdownView";
import { mount, type Mounted } from "../helpers/mount.js";

let view: Mounted | null = null;
let container: HTMLElement | null = null;

function render(node: ReactNode): void {
  view = mount(node);
  container = view.host;
}

describe("MarkdownView code block strip", () => {
  test("Copy writes the fence's text, not its markdown, and flips to Copied", async () => {
    const writes: string[] = [];
    const nav = navigator as unknown as { clipboard?: { writeText: (t: string) => Promise<void> } };
    const clipboard = Object.getOwnPropertyDescriptor(nav, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (t: string) => { writes.push(t); } }
    });
    const secure = Object.getOwnPropertyDescriptor(window, "isSecureContext");
    Object.defineProperty(window, "isSecureContext", { configurable: true, value: true });
    try {
      render(<MarkdownView text={"```go\ntype A struct {\n\tX int\n}\n```"} />);
      const copy = container!.querySelector('button[aria-label="Copy code"]') as HTMLButtonElement;
      await act(async () => {
        copy.click();
      });
      expect(writes).toStrictEqual(["type A struct {\n\tX int\n}\n"]);
      expect(copy.textContent).toBe("Copied");
      // While it says Copied it stays visible even after the pointer leaves.
      expect(copy.className.split(/\s+/)).toContain("opacity-100");
    } finally {
      if (clipboard) Object.defineProperty(nav, "clipboard", clipboard);
      else delete nav.clipboard;
      if (secure) Object.defineProperty(window, "isSecureContext", secure);
      else delete (window as { isSecureContext?: boolean }).isSecureContext;
    }
  });

});

describe("MarkdownView tables", () => {
  const PHONE_MIN = "@max-[30rem]:min-w-[28ch]";
  /** The class of the box a long cell's text sits in, or "" for a cell with none. */
  const cellClass = (text: string) =>
    [...container!.querySelectorAll("td")].find((td) => td.textContent === text)!.querySelector(":scope > .inline-block")?.className ?? "";

  test("width is the text's display width across the whole cell (string-width)", () => {
    // Katakana's long-vowel mark is wide although its script is Common; a flag
    // is one wide character; an accent split from its letter by emphasis still
    // belongs to it.
    render(<MarkdownView text={[
      "| a | b | c | d |",
      "| --- | --- | --- | --- |",
      `| ユーザーインターフェース | ${"\u{1F1EF}\u{1F1F5}".repeat(12)} | ${"e*\u0301*".repeat(12)} | ユーザーインター |`
    ].join("\n")} />);
    expect(cellClass("ユーザーインターフェース")).toContain(PHONE_MIN);
    expect(cellClass("\u{1F1EF}\u{1F1F5}".repeat(12))).toContain(PHONE_MIN);
    expect(cellClass("e\u0301".repeat(12))).not.toContain(PHONE_MIN);
    expect(cellClass("ユーザーインター")).not.toContain(PHONE_MIN);
  });
});

describe("MarkdownView fenced code syntax highlighting", () => {
  test("skips syntax highlighting for oversized blocks past the safety cap", () => {
    const oversized = Array.from({ length: 650 }, (_, i) => `const line_${i} = ${i};`).join("\n");
    render(<MarkdownView text={`\`\`\`ts\n${oversized}\n\`\`\``} />);
    const blockCode = container!.querySelector('[data-slot="code-block"] pre code')!;
    expect(blockCode.querySelector("span") === null).toBe(true);
    expect(blockCode.textContent).toContain("const line_649 = 649;");
  });
});
