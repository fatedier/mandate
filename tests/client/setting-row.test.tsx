import { describe, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { SettingRow } from "@/routes/settings/SettingRow";
import { mount } from "../helpers/mount.js";

function render(node: ReactNode): HTMLElement {
  return mount(node).host;
}

function row(c: HTMLElement): HTMLElement {
  const el = c.firstElementChild;
  if (!el) throw new Error("expected the row to render");
  return el as HTMLElement;
}

/** SettingRow is the two-column primitive every pane is built from: name and
 *  description left, control right. These pin the geometry the panes rely on —
 *  the shared control gutter, the stacked escape hatch, and the search anchor
 *  the settings shell scrolls to. */
describe("SettingRow", () => {
  test("no anchor means no id — an empty id would collide across rows", () => {
    const c = render(
      <SettingRow label="Port">
        <input data-control />
      </SettingRow>
    );
    expect(row(c).id).toBe("");
    expect(row(c).hasAttribute("data-setting-anchor")).toBe(false);
  });

});
