import { expect, test } from "bun:test";
import { act } from "react";
import { ToolCallDetails } from "@/routes/window/chat/ToolCallDetails";
import type { DetailLayout } from "@/routes/window/chat/tool-details/blocks";
import type { ToolRunRow } from "@/routes/window/chat/tool-run-summary";
import { mount, type Mounted } from "../helpers/mount.js";
import { call, classes, dts, headings, section } from "../helpers/tool-details.js";

let view: Mounted | null = null;

function render(row: ToolRunRow, layout: DetailLayout = "inline") {
  view = mount(<ToolCallDetails row={row} layout={layout} />);
  return view.host;
}

const partLabels = (el: ParentNode) => [...el.querySelectorAll('[data-slot="tool-part-label"]')].map((l) => l.textContent);
// ── bash ────────────────────────────────────────────────────────────────

test("a command that failed says how it exited, and its stderr is red", () => {
  const el = render(call("bash", { command: "ls /nope" }, { result: "stderr:\nls: /nope: No such file\nexitCode: 2" }));
  expect(el.querySelector('[data-slot="bash-exit"]')!.textContent).toBe("Exited with code 2");
  expect(classes(section(el, "Stderr").querySelector('[data-slot="tool-output"]'))).toContain("text-destructive");
});

// ── edit ────────────────────────────────────────────────────────────────

const EDIT_ARGS = {
  path: "/repo/src/client/ToolRun.tsx",
  oldString: "const a = 1;\nconst b = 2;\nconst c = 3;",
  newString: "const a = 1;\nconst b = 20;\nconst c = 3;"
};

test("an edit result that is not the success text is shown whole", () => {
  const el = render(call("edit", EDIT_ARGS, { result: "Edited /repo/src/client/ToolRun.tsx" }));
  expect(headings(el)).toEqual(["File", "Change", "Output"]);
  expect(section(el, "Output").textContent).toContain("Edited /repo/src/client/ToolRun.tsx");
  view!.rerender(<ToolCallDetails row={call("edit", EDIT_ARGS, { result: { error: "oldString not found" } })} />);
  expect(headings(el)).toEqual(["File", "Change", "Error"]);
  expect(section(el, "Error").textContent).toContain("oldString not found");
  expect(classes(section(el, "Error").querySelector('[data-slot="tool-output"]'))).toContain("text-destructive");
});

test("a batched multi-hunk edit renders each hunk diff, per-hunk replaceAll, and total replacements", () => {
  const batchArgs = {
    path: "/repo/scripts/check.sh",
    edits: [
      { oldString: "TIMEOUT=10", newString: "TIMEOUT=20" },
      { oldString: "log_err", newString: "log_error", replaceAll: true }
    ]
  };
  const el = render(
    call("edit", batchArgs, { result: "Updated /repo/scripts/check.sh (4 replacements, +4 -4 lines)." })
  );
  expect(headings(el)).toEqual(["File", "Changes (2)"]);
  const hunks = [...el.querySelectorAll('[data-slot="edit-hunk"]')];
  expect(hunks).toHaveLength(2);
  expect(hunks[0]!.textContent).toContain("Edit 1 of 2");
  expect(hunks[0]!.querySelector('[data-slot="edit-replace-all"]') === null).toBe(true);
  expect(hunks[1]!.textContent).toContain("Edit 2 of 2");
  expect(hunks[1]!.querySelector('[data-slot="edit-replace-all"]')!.textContent).toBe("Every occurrence");
  expect(el.querySelector('[data-slot="edit-total-replacements"]')!.textContent).toBe("4 places replaced in total");
  expect(el.textContent).not.toContain("Updated /repo/scripts/check.sh");
});

// ── any other tool ──────────────────────────────────────────────────────

test("a reported error keeps the rest of what came with it, and its JSON", () => {
  const raw = { ok: false, error: "No active client is associated with this agent thread.", clientId: "c_1" };
  const el = render(call("ui_read_page_summary", { timeoutMs: 2000 }, { result: raw }));
  const error = section(el, "Error");
  expect(error.querySelector('[data-slot="tool-output"]')!.textContent).toBe(raw.error);
  // The other fields laid out; `ok: false` is what the red already says.
  expect(dts(error)).toEqual(["Client ID"]);
  const button = [...error.querySelectorAll("button")].find((b) => b.textContent === "JSON")!;
  act(() => button.click());
  expect(error.querySelector("pre")!.textContent).toBe(JSON.stringify(raw, null, 2));
});

test("a long structured result is capped in the transcript, as long text is, but not in the sheet", () => {
  const panes = Array.from({ length: 30 }, (_, i) => ({ paneId: `%${i}`, name: `pane number ${i}`, status: "running" }));
  const row = call("list_panes", {}, { result: { panes } });
  const body = (el: ParentNode) => section(el, "Output").querySelector('[data-slot="tool-result-body"]')!;
  const inline = render(row);
  expect(classes(body(inline))).toContain("overflow-y-auto");
  const expand = [...section(inline, "Output").querySelectorAll("button")].find((b) => b.textContent === "Expand")!;
  act(() => expand.click());
  expect(classes(body(inline))).not.toContain("overflow-y-auto");
  view!.unmount();
  const sheet = render(row, "sheet");
  expect(classes(body(sheet))).not.toContain("overflow-y-auto");
  expect([...section(sheet, "Output").querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Expand");
  view!.unmount();
  // Short: nothing to cap.
  const short = render(call("list_panes", {}, { result: { panes: panes.slice(0, 2) } }));
  expect(classes(body(short))).not.toContain("overflow-y-auto");
});

test("a list of many short items is capped too: the cap counts lines, not only characters", () => {
  const el = render(call("some_tool", {}, { result: Array.from({ length: 40 }, (_, i) => String(i)) }));
  expect(JSON.stringify(Array.from({ length: 40 }, (_, i) => String(i))).length).toBeLessThan(800);
  expect(classes(section(el, "Output").querySelector('[data-slot="tool-result-body"]'))).toContain("overflow-y-auto");
});

test("the arguments exactly as sent are a tap away, whatever the layout made of them", () => {
  const long = "x".repeat(80);
  const args = { content: long, metadata: { foo_bar: long, fooBar: `${long}y` } };
  const el = render(call("memory_remember", args, { result: { ok: true } }));
  // No short argument, so no grid — and still one section, with Copy and JSON.
  expect(headings(el)).toEqual(["Arguments"]);
  expect(el.querySelector('[data-slot="tool-options"]') === null).toBe(true);
  // Two keys, one label: the layout blurs them, the JSON does not.
  expect(partLabels(el)).toEqual(["Content", "Metadata · Foo bar", "Metadata · Foo bar"]);
  const json = [...section(el, "Arguments").querySelectorAll("button")].find((b) => b.textContent === "JSON")!;
  act(() => json.click());
  expect(section(el, "Arguments").querySelector("pre")!.textContent).toBe(JSON.stringify(args, null, 2));
  expect(section(el, "Arguments").querySelector('[aria-label="Copy arguments"]') === null).toBe(false);
});
