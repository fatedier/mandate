import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import { DiffHunkView } from "@/routes/window/changes/DiffHunkView";
import { parseUnifiedDiff } from "@/lib/diff-parse";

const PATCH = [
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1,2 +1,3 @@",
  " ctxline",
  "-oldline",
  "+freshline",
  "+extraline"
].join("\n");

function renderRows(): string[] {
  const html = renderToString(<DiffHunkView hunks={parseUnifiedDiff(PATCH)} />);
  return html.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
}

describe("DiffHunkView", () => {
  test("renders an unpaired add with an empty left side", () => {
    const extra = renderRows().find((r) => r.includes("extraline"));
    expect(extra).toBeDefined();
    expect(extra!).not.toContain("bg-diff-del-bg");
  });
});

/** Old and new line numbers deliberately differ, so a context row tells
 *  `newNo ?? oldNo` (40) apart from `oldNo ?? newNo` (27). With the usual
 *  matching numbers both orders render the same digits and the gutter
 *  semantics go untested. */
const SHIFTED_PATCH = [
  "--- a/b.txt",
  "+++ b/b.txt",
  "@@ -27,2 +40,2 @@",
  " ctxline",
  "-oldline",
  "+freshline"
].join("\n");

function render(unified: boolean, patch: string = SHIFTED_PATCH): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToString(
    <DiffHunkView hunks={parseUnifiedDiff(patch)} unified={unified} />
  );
  return host;
}

describe("DiffHunkView unified mode", () => {
  test("gutter shows the new-file line number, falling back to the old one", () => {
    const rows = render(true).querySelectorAll('[data-slot="diff-line"]');
    const gutter = (row: Element) => row.firstElementChild!.textContent!.trim();
    expect(gutter(rows[0]!)).toBe("40"); // context: new side, not the old 27
    expect(gutter(rows[1]!)).toBe("28"); // deletion: only oldNo exists
    expect(gutter(rows[2]!)).toBe("41"); // addition
  });

});
