import { afterEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { SimpleSelect, type SimpleSelectOption } from "@/components/ui/select";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { mount, settle } from "../helpers/mount.js";

afterEach(() => runCleanups());

// An unset select: an empty value that no option holds showed an
// empty box, read as unchosen, failed or broken alike. It shows the
// placeholder; an empty value an option does hold ("Any purpose") still shows
// that option.

test("an empty value no option holds shows the placeholder, not an empty box", () => {
  const { host } = mount(
    <SimpleSelect aria-label="Model" value="" placeholder="None" options={[{ value: "team-proxy/text-embedding-3-small", label: "team-proxy/text-embedding-3-small" }]} onValueChange={() => {}} />
  );
  const trigger = host.querySelector('[data-slot="select-trigger"]')!;
  expect(trigger.textContent).toBe("None");
  expect(trigger.hasAttribute("data-placeholder")).toBe(true);
});

test("on phones SimpleSelect opens a BottomSheet, highlights the current choice, and closes on selection", async () => {
  onCleanup(fakePhoneWidth());
  const picked: string[] = [];
  const { host } = mount(
    <SimpleSelect
      aria-label="Chat font size"
      value="14"
      options={[
        { value: "12", label: "12 px" },
        { value: "14", label: "14 px (Default)" },
        { value: "16", label: "16 px" }
      ]}
      onValueChange={(next) => { picked.push(next); }}
    />
  );

  const trigger = host.querySelector<HTMLButtonElement>('[data-slot="select-trigger"]')!;
  expect(trigger.getAttribute("role")).toBe("combobox");
  expect(trigger.getAttribute("aria-autocomplete")).toBe("none");
  expect(trigger.getAttribute("aria-label")).toBe("Chat font size");
  expect(trigger.getAttribute("aria-controls")).toBeNull();
  expect(trigger.textContent).toBe("14 px (Default)");
  expect(document.querySelector('[data-slot="select-sheet"]') === null).toBe(true);

  await act(async () => { trigger.click(); });
  await settle();

  const sheet = document.querySelector('[data-slot="select-sheet"]');
  expect(sheet !== null).toBe(true);
  const listbox = sheet!.querySelector('[role="listbox"]');
  expect(listbox !== null).toBe(true);
  expect(trigger.getAttribute("aria-controls")).toBe(listbox!.id);
  const options = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="select-sheet"] [role="option"]')];
  expect(options.map((el) => [el.textContent, el.getAttribute("aria-selected")])).toEqual([
    ["12 px", "false"],
    ["14 px (Default)", "true"],
    ["16 px", "false"]
  ]);

  // Tapping the already-selected option closes the sheet without firing onValueChange.
  await act(async () => { options[1]!.click(); });
  await settle();
  expect(picked).toEqual([]);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  // Reopen and pick a different option.
  await act(async () => { trigger.click(); });
  await settle();
  const reopenedOptions = [...document.querySelectorAll<HTMLButtonElement>('[data-slot="select-sheet"] [role="option"]')];
  await act(async () => { reopenedOptions[2]!.click(); });
  await settle();

  expect(picked).toEqual(["16"]);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector('[data-slot="select-sheet"][data-state="open"]') === null).toBe(true);
});

test("on narrow screens SimpleSelect preserves keyboard opening and arrow navigation across options", async () => {
  onCleanup(fakePhoneWidth());
  const picked: string[] = [];
  const { host } = mount(
    <SimpleSelect
      aria-label="Chat font size"
      value="14"
      options={[
        { value: "12", label: "12 px" },
        { value: "14", label: "14 px (Default)" },
        { value: "15", label: "15 px", disabled: true },
        { value: "16", label: "16 px" }
      ]}
      onValueChange={(next) => { picked.push(next); }}
    />
  );

  const trigger = host.querySelector<HTMLButtonElement>('[data-slot="select-trigger"]')!;
  trigger.focus();
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settle(20);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  // Keyboard-opened sheet focuses the currently selected option.
  expect(document.activeElement?.textContent).toBe("14 px (Default)");

  // ArrowDown skips the disabled option and focuses 16 px; Home/End jump to ends.
  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("16 px");

  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("12 px");

  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("16 px");

  await act(async () => {
    (document.activeElement as HTMLButtonElement).click();
  });
  await settle();
  expect(picked).toEqual(["16"]);

  // Opening via Enter/Space (browser fires keydown followed by click with detail === 0)
  // must preserve keyboard focus on the selected option.
  trigger.focus();
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    trigger.dispatchEvent(new window.MouseEvent("click", { detail: 0, bubbles: true, cancelable: true }));
  });
  await settle(20);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.textContent).toBe("14 px (Default)");
});

function StatefulSelect({
  initialValue,
  options,
  onPick
}: {
  initialValue: string;
  options: ReadonlyArray<SimpleSelectOption>;
  onPick?: (next: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  return (
    <SimpleSelect
      aria-label="Voice language"
      value={value}
      options={options}
      onValueChange={(next) => {
        setValue(next);
        onPick?.(next);
      }}
    />
  );
}

test("on narrow screens SimpleSelect preserves typeahead on both the closed trigger and open listbox", async () => {
  onCleanup(fakePhoneWidth());
  const picked: string[] = [];
  const options: SimpleSelectOption[] = [
    { value: "auto", label: "Automatic" },
    { value: "en", label: "English" },
    { value: "es", label: "Spanish", disabled: true },
    { value: "et", label: "Estonian" },
    { value: "ja", label: "Japanese" },
    { value: "zh", label: "Chinese Traditional" },
    { value: "zh-cn", label: "Chinese Simplified" }
  ];
  const { host } = mount(
    <StatefulSelect initialValue="auto" options={options} onPick={(next) => { picked.push(next); }} />
  );

  const trigger = host.querySelector<HTMLButtonElement>('[data-slot="select-trigger"]')!;
  trigger.focus();

  // Disabled options are skipped by closed-trigger typeahead.
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true }));
  });
  expect(trigger.textContent).toBe("Automatic");
  expect(picked).toEqual([]);

  // Open via ArrowDown and close to reset typeahead, then verify multi-char prefix matching on closed trigger.
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settle(20);
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[data-slot="select-sheet"] button[aria-label="Close"]')!.click();
  });
  await settle();
  trigger.focus();

  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
  });
  expect(trigger.textContent).toBe("English");
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "s", bubbles: true, cancelable: true }));
  });
  expect(trigger.textContent).toBe("Estonian");
  expect(picked).toEqual(["en", "et"]);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  // Open the sheet and verify typeahead inside the open listbox.
  await act(async () => {
    trigger.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await settle(20);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(document.activeElement?.textContent).toBe("Estonian");

  // Typeahead inside the open listbox moves focus to matching options and cycles on repeated keys.
  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "j", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("Japanese");

  // Reset typeahead via ArrowDown, then verify multi-word typeahead with Space inside the open listbox.
  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("Chinese Traditional");

  let spacePrevented = false;
  await act(async () => {
    for (const key of ["c", "h", "i", "n", "e", "s", "e", " ", "s"]) {
      const ev = new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(ev);
      if (key === " ") spacePrevented = ev.defaultPrevented;
    }
  });
  expect(spacePrevented).toBe(true);
  expect(document.activeElement?.textContent).toBe("Chinese Simplified");

  // Repeated first-letter key cycles between options sharing the same initial ("c").
  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("Automatic");
  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("Chinese Traditional");
  await act(async () => {
    document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "c", bubbles: true, cancelable: true }));
  });
  expect(document.activeElement?.textContent).toBe("Chinese Simplified");
});
