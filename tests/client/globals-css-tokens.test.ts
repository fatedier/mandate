import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Guards the self-named token bridges in the @theme inline block
// (e.g. `--shadow-composer: var(--shadow-composer)`). Those only work because the
// same name is declared in the unlayered :root/[data-theme="dark"] scopes,
// which out-cascade Tailwind's @layer theme emission. If an author
// declaration is renamed or removed, the bridge turns circular and the
// utility silently drops — no build error, shadows just disappear.

const css = readFileSync(
  join(import.meta.dir, "..", "..", "src", "client", "styles", "globals.css"),
  "utf8"
);

function extractBlock(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`"${marker}" not found in globals.css`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`Unbalanced braces after "${marker}"`);
}

function declaredNames(block: string): Set<string> {
  const names = new Set<string>();
  for (const match of block.matchAll(/--([\w-]+)\s*:/g)) names.add(match[1] ?? "");
  return names;
}

// Line-anchored markers: `[data-theme="dark"]` also appears inside the
// @custom-variant prelude, which would otherwise match first and capture
// the wrong block.
const themeBlock = extractBlock(css, "@theme inline");
const lightBlock = extractBlock(css, "\n:root {");
const darkBlock = extractBlock(css, '\n[data-theme="dark"] {');

describe("globals.css @theme bridges", () => {
  test("every var() referenced in @theme resolves to a declaration", () => {
    const declaredSomewhere = new Set([
      ...declaredNames(lightBlock),
      ...declaredNames(darkBlock),
      ...declaredNames(themeBlock)
    ]);
    const unresolved = [...themeBlock.matchAll(/var\(--([\w-]+)\)/g)]
      .map((match) => match[1] ?? "")
      .filter((name) => !declaredSomewhere.has(name));
    expect(unresolved).toEqual([]);
  });

  test("button, field, and segmented control tokens are declared in both light and dark themes", () => {
    const lightNames = declaredNames(lightBlock);
    const darkNames = declaredNames(darkBlock);
    const controlRefs = [...new Set(
      [...themeBlock.matchAll(/var\(--((?:btn|field|seg)-[\w-]+)\)/g)].map((match) => match[1] ?? "")
    )];
    expect(controlRefs.length).toBeGreaterThan(0);
    expect(controlRefs.filter((name) => !lightNames.has(name))).toEqual([]);
    expect(controlRefs.filter((name) => !darkNames.has(name))).toEqual([]);
    // Shadow tokens composed with focus-visible:ring-* must never be `none`,
    // which invalidates the comma-separated box-shadow list in Tailwind v4.
    const invalidNoneShadows = [lightBlock, darkBlock].flatMap((block) =>
      [...block.matchAll(/--((?:btn|field|seg)-[\w-]*shadow)\s*:\s*none\s*;/g)].map((match) => match[1] ?? "")
    );
    expect(invalidNoneShadows).toEqual([]);
  });
});

import { TERMINAL_THEME, TERMINAL_THEME_LIGHT, terminalThemeForMode } from "@/hooks/terminal/terminal-theme";

describe("desktop redesign tokens", () => {
  test("xterm terminal themes stay synced with --terminal-bg in both themes", () => {
    const lightTerm = lightBlock.match(/--terminal-bg\s*:\s*(#[0-9a-fA-F]{6})\b/)?.[1]?.toLowerCase();
    const darkTerm = darkBlock.match(/--terminal-bg\s*:\s*(#[0-9a-fA-F]{6})\b/)?.[1]?.toLowerCase();
    expect(darkTerm).toBe(TERMINAL_THEME.background.toLowerCase());
    expect(lightTerm).toBe(TERMINAL_THEME_LIGHT.background.toLowerCase());
    expect(terminalThemeForMode(true)).toBe(TERMINAL_THEME);
    expect(terminalThemeForMode(false)).toBe(TERMINAL_THEME_LIGHT);
  });

});

describe("iOS Safari input auto-zoom guard", () => {
  test("scopes the 16px floor to WebKit coarse pointers and preserves chat prose scaling", () => {
    const iosBlock = extractBlock(css, "@supports (-webkit-touch-callout: none)");
    const coarseBlock = extractBlock(iosBlock, "@media (pointer: coarse)");

    expect(coarseBlock).toContain("font-size: 16px;");
    expect(coarseBlock).toContain("font-size: max(16px, var(--chat-font-size));");
    // Must stay after the base `[data-chat-prose="text"]` rule so unlayered
    // source order + specificity guarantees the 16px floor wins.
    expect(css.indexOf("@supports (-webkit-touch-callout: none)")).toBeGreaterThan(
      css.indexOf('[data-chat-prose="text"] {')
    );
    // Non-text inputs and larger heading utilities must remain excluded.
    expect(coarseBlock).toContain('[type="checkbox"]');
    expect(coarseBlock).toContain('[type="file"]');
    expect(coarseBlock).toContain(".text-lg");
  });
});
