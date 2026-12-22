import { expect, test } from "bun:test";
import { act } from "react";
import { SearchSelect, type SearchSelectOption } from "@/components/ui/search-select";
import { mountAsync, settleUntil, typeInto } from "../helpers/mount.js";

const OPTIONS: SearchSelectOption[] = [
  { value: "", label: "Any model" },
  { value: "a", label: "gateway / anthropic/claude-opus-5-5" },
  { value: "b", label: "gateway / deepseek/deepseek-v4-flash" },
  { value: "c", label: "mirror / anthropic/claude-OPUS-4-5" }
];

async function render(value = "", onValueChange: (value: string) => void = () => {}) {
  const { host } = await mountAsync(
    <SearchSelect aria-label="Model" value={value} options={OPTIONS} searchPlaceholder="Search models…" onValueChange={onValueChange} />
  );
  return host;
}

const trigger = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
const listed = () => [...document.querySelectorAll('[cmdk-item]')].map((item) => item.textContent);
const search = () => document.querySelector<HTMLInputElement>("[cmdk-input]")!;

async function open(host: HTMLElement) {
  await act(async () => { trigger(host).click(); });
}

const type = (text: string) => typeInto(search(), text);

/** cmdk picks on Enter by dispatching `new Event(...)` on the item. In a
 *  browser that is the DOM's one Event; here the global is Bun's, which
 *  happy-dom refuses (and which other tests dispatch on Bun's own targets, so
 *  it stays Bun's), so a key is pressed with the DOM's Event in place. */
async function key(name: string) {
  const native = globalThis.Event;
  globalThis.Event = window.Event as unknown as typeof Event;
  try {
    await act(async () => { search().dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true })); });
  } finally {
    globalThis.Event = native;
  }
}

test("supports placeholder, controlled open, and custom footer", async () => {
  const closedEvents: boolean[] = [];
  const { host } = await mountAsync(
    <SearchSelect
      aria-label="Model"
      value=""
      placeholder="Select a model"
      open
      onOpenChange={(next) => closedEvents.push(next)}
      footer={<span>Live models</span>}
      options={OPTIONS.filter((o) => o.value !== "")}
      searchPlaceholder="Search models…"
      onValueChange={() => {}}
    />
  );
  expect(trigger(host).textContent).toBe("Select a model");
  expect(document.body.textContent).toContain("Live models");
  await key("Enter");
  expect(closedEvents).toEqual([false]);
});

test("Escape closes the list, but not while an input method is composing", async () => {
  const host = await render();
  await open(host);
  // A Chinese input method cancels what is being composed with Escape: the
  // search stays open, and what was typed stays.
  await act(async () => {
    search().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true }));
  });
  expect(search()).not.toBeNull();
  await act(async () => {
    search().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(search() === null).toBe(true);
});

test("on mobile viewports, opens in a content-fitted BottomSheet without auto-focusing the search input", async () => {
  const origMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("max-width"),
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false
  })) as typeof window.matchMedia;
  try {
    const picked: string[] = [];
    const host = await render("", (value) => { picked.push(value); });
    await open(host);
    await settleUntil(() => document.querySelector('[data-slot="search-select-sheet"]') !== null, "search select sheet mounted");
    const sheet = document.querySelector('[data-slot="search-select-sheet"]');
    expect(sheet === null).toBe(false);
    expect(sheet?.className.split(/\s+/)).toContain("h-auto");
    expect(sheet?.textContent).toContain("Model");
    // Must not auto-focus the search input on touch screens (avoids popping the soft keyboard).
    expect(document.activeElement === search()).toBe(false);
    await type("flash");
    expect(listed()).toEqual(["gateway / deepseek/deepseek-v4-flash"]);
    const item = document.querySelector<HTMLElement>("[cmdk-item]")!;
    await act(async () => { item.click(); });
    expect(picked).toEqual(["b"]);
  } finally {
    window.matchMedia = origMatchMedia;
  }
});

test("narrows options by space-separated tokens in any order and highlights matches", async () => {
  const picked: string[] = [];
  const host = await render("", (value) => { picked.push(value); });
  await open(host);
  await type("mirror opus");
  expect(listed()).toEqual(["mirror / anthropic/claude-OPUS-4-5"]);
  const marks = [...document.querySelectorAll("[cmdk-item] mark")].map((el) => el.textContent);
  expect(marks).toEqual(["mirror", "OPUS"]);
  await key("Enter");
  expect(picked).toEqual(["c"]);
});
