import { expect, test } from "bun:test";
import { noteTokens, type NoteLinkContext } from "@/routes/window/plan/note-links";

const ctx: NoteLinkContext = {
  paneHref: (id) => `/projects/project-1/workers/f/pane/${encodeURIComponent(id)}`,
  paneName: (id) => (id === "%133" ? "Test runner" : undefined),
  canvasTitle: (id) => (id === "cnv_AbCdEfGhIjK" ? "TTL analysis" : undefined),
  webBase: "https://github.com/acmecorp/project-1",
  maxStepId: 0
};

test("panes, reports, commits, issues and URLs become links; the rest stays text", () => {
  const tokens = noteTokens("ran in %133 and %9; see cnv_AbCdEfGhIjK, commit c0ffee1, #34, acmecorp/project-2#17, project-2#17, 100%5, https://ci.example.com/run/7.", ctx);
  expect(tokens.filter((t) => t.kind !== "text")).toEqual([
    { kind: "pane", paneId: "%133", label: "Test runner", href: "/projects/project-1/workers/f/pane/%25133" },
    { kind: "pane", paneId: "%9", label: "%9", href: "/projects/project-1/workers/f/pane/%259" },
    { kind: "canvas", canvasId: "cnv_AbCdEfGhIjK", label: "TTL analysis" },
    { kind: "web", label: "c0ffee1", href: "https://github.com/acmecorp/project-1/commit/c0ffee1" },
    { kind: "web", label: "#34", href: "https://github.com/acmecorp/project-1/issues/34" },
    { kind: "web", label: "acmecorp/project-2#17", href: "https://github.com/acmecorp/project-2/issues/17" },
    { kind: "web", label: "https://ci.example.com/run/7", href: "https://ci.example.com/run/7" }
  ]);
  expect(tokens.map((t) => (t.kind === "text" ? t.text : t.label)).join("")).toBe(
    "ran in Test runner and %9; see TTL analysis, commit c0ffee1, #34, acmecorp/project-2#17, project-2#17, 100%5, https://ci.example.com/run/7."
  );
});

test("a URL in Markdown backticks or brackets leaves the wrapper as text", () => {
  const tokens = noteTokens("ran `https://ci.example.com/run/7` and [https://x.dev/a] and [docs](https://x.dev/b)", ctx);
  expect(tokens.filter((t) => t.kind === "web").map((t) => t.label)).toEqual([
    "https://ci.example.com/run/7", "https://x.dev/a", "https://x.dev/b"
  ]);
  expect(tokens.map((t) => (t.kind === "text" ? t.text : t.label)).join("")).toBe("ran `https://ci.example.com/run/7` and [https://x.dev/a] and [docs](https://x.dev/b)");
});
