import { describe, expect, test } from "bun:test";
import { type ReactNode } from "react";
import type { SectionFooterState } from "@/routes/settings/settings-config";
import { SettingsSection } from "@/routes/settings/SettingsSection";
import { mount } from "../helpers/mount.js";

function render(node: ReactNode): HTMLElement {
  return mount(node).host;
}

function stubFooter(overrides: Partial<SectionFooterState> = {}): SectionFooterState {
  return { dirty: false, saving: false, error: null, justSaved: false, onSave: () => {}, ...overrides };
}

/** SettingsSection is the visual save-unit shell on the list language: a 32px
 *  header line (title · description as meta · restart pill · trailing slot)
 *  over ONE bg-panel hairline panel holding the body, with a footer row that
 *  only exists while its SectionFooterState has something to say
 *  (dirty/saving/error/justSaved). These tests pin the footer's state machine
 *  and the panel's dirty frame. */
describe("SettingsSection", () => {
  test("an error replaces the dirty note, said as an InlineError: its sentence, the server's text small below", () => {
    const c = render(
      <SettingsSection
        title="General"
        footer={stubFooter({ dirty: true, error: { message: "Couldn't save.", detail: "EACCES: permission denied" } })}
      >
        <div />
      </SettingsSection>
    );
    const error = c.querySelector('[data-slot="inline-error"]');
    expect(error?.querySelector("span")?.textContent).toBe("Couldn't save.");
    expect(error?.querySelector("p")?.textContent).toBe("EACCES: permission denied");
    // The red is the icon's alone; nothing in the footer is red text.
    expect(c.querySelector(".text-destructive")?.tagName.toLowerCase()).toBe("svg");
    expect(c.textContent).not.toContain("Unsaved changes");
    // Save stays the way to try again; there is no second Retry.
    expect(Array.from(c.querySelectorAll("button")).map((b) => b.textContent)).toEqual(["Save"]);
  });

});
