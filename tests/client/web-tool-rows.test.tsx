import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ToolRun } from "@/routes/window/chat/ToolRun";
import { ToolCallDetails } from "@/routes/window/chat/ToolCallDetails";
import { type ToolRunRow } from "@/routes/window/chat/tool-run-summary";
import { formatFetchText, formatSearchText } from "@shared/web-tool-text";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount, settleUntil } from "../helpers/mount.js";
import { headings, section } from "../helpers/tool-details.js";

afterEach(() => {
  runCleanups();
  document.body.innerHTML = "";
});

const ID = "0123456789abcdef";
const START = "2026-08-02T10:04:00.000Z";
const call = (toolName: string, args: unknown, result: ToolRunRow["result"]): ToolRunRow =>
  ({ call: { toolCallId: `${toolName}-1`, toolName, args }, result, isRunning: false, startedAt: START });
const details = (row: ToolRunRow) => mount(<ToolCallDetails row={row} />).host;

const searchText = formatSearchText({ answer: "Kettles boil at **100**.", backend: "Tavily", ms: 1200, id: ID, results: [
  { title: "Kettle facts", url: "https://tea.test/facts", excerpt: "Water boils", site: "Tea" },
  { title: "More", url: "https://tea.test/more", excerpt: "x" }
] });
const pageText = formatFetchText({ finalUrl: "https://tea.test/a", length: 48213, start: 0, end: 16000, cut: false, title: "Kettle Notes", author: "Ada", published: "2026-02-03", site: "Tea", window: "# Kettle Notes\n\nBoil." }, ID);

test("an image in web text is a link to it, never loaded", () => {
  const withImage = formatFetchText({ finalUrl: "https://tea.test/a", length: 60, start: 0, end: 60, cut: false, window: "Look: ![A kettle](https://tea.test/k.png) and ![](https://tea.test/bare.png)" }, ID);
  const el = details(call("web_fetch", { url: "https://tea.test/a" }, { result: withImage }));
  expect(el.querySelector("img") === null).toBe(true);
  expect([...section(el, "Text shown").querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
    ["A kettle", "https://tea.test/k.png"],
    ["https://tea.test/bare.png", "https://tea.test/bare.png"]
  ]);
  const answer = formatSearchText({ answer: "See ![a chart](https://tea.test/c.png).", backend: "Exa", ms: 1, id: ID, results: [{ title: "T", url: "https://tea.test/t", excerpt: "e" }] });
  const searchEl = details(call("web_search", { query: "q" }, { result: answer }));
  expect(searchEl.querySelector("img") === null).toBe(true);
  expect(section(searchEl, "Answer").querySelector("a")?.getAttribute("href")).toBe("https://tea.test/c.png");
});

test("a failure shows its error; a shape the views do not know falls back to the generic view", () => {
  const failed = details(call("web_search", { query: "q" }, { isError: true, error: "Web search failed (Exa): 401 Unauthorized." }));
  expect(failed.textContent).toContain("Web search failed (Exa): 401 Unauthorized.");
  const odd = details(call("web_search", { query: "q", extra: 1 }, { result: searchText }));
  expect(headings(odd)).not.toContain("Answer");
  const garbled = details(call("web_fetch", { url: "https://tea.test/a" }, { result: "garbled" }));
  expect(headings(garbled)).not.toContain("Page");
  const refused = details(call("web_fetch", { url: "https://tea.test/a" }, { isError: true, error: "The page answered 404 Not Found." }));
  expect(headings(refused)).toEqual(["Error"]);
  expect(refused.textContent).toContain("The page answered 404 Not Found.");
  const oddPage = details(call("web_fetch", { url: "https://tea.test/a", extra: 1 }, { result: pageText }));
  expect(headings(oddPage)).not.toContain("Page");
});

test("ToolRun expands touch targets on phone coarse pointers, keeps desktop/tablet rows compact, and lets phone sheet toggle failed-only vs all calls", async () => {
  const ok1 = { ...call("web_search", { query: "kettle" }, { result: searchText }), call: { toolCallId: "c1", toolName: "web_search", args: { query: "kettle" } } };
  const ok2 = { ...call("web_fetch", { url: "https://tea.test/a" }, { result: pageText }), call: { toolCallId: "c2", toolName: "web_fetch", args: { url: "https://tea.test/a" } } };
  const err1 = { ...call("web_fetch", { url: "https://tea.test/missing" }, { isError: true, error: "404 Not Found" }), call: { toolCallId: "c3", toolName: "web_fetch", args: { url: "https://tea.test/missing" } } };

  // Desktop / touch-tablet layout stays compact so expanded calls stay clear of floating controls.
  const desktopHost = mount(<ToolRun rows={[ok1, ok2, err1]} expandedIds={new Set(["run:c1"])} />).host;
  for (const slot of ["tool-run-head", "tool-run-line", "tool-run-failed", "tool-call"]) {
    const tokens = desktopHost.querySelector(`[data-slot="${slot}"]`)!.className.split(/\s+/);
    expect(tokens).not.toContain("pointer-coarse:min-h-11");
  }

  onCleanup(fakePhoneWidth(390));
  const host = mount(<ToolRun rows={[ok1, ok2, err1]} />).host;

  for (const slot of ["tool-run-head", "tool-run-line", "tool-run-failed"]) {
    const tokens = host.querySelector(`[data-slot="${slot}"]`)!.className.split(/\s+/);
    expect(tokens).toContain("pointer-coarse:min-h-11");
  }

  // Opening via the red failure count shows "1 failed call" and lets the user switch to all 3 in place.
  await act(async () => { (host.querySelector('[data-slot="tool-run-failed"]') as HTMLElement).click(); });
  await settleUntil(() => document.querySelector('[data-slot="tool-sheet"]') !== null, "tool sheet mounted");
  const sheet = [...document.querySelectorAll('[data-slot="tool-sheet"]')].at(-1)!;
  expect(sheet.querySelector("h2")?.textContent).toContain("1 failed call");
  expect(sheet.querySelectorAll('[data-slot="tool-call"]').length).toBe(1);
  const toggle = sheet.querySelector<HTMLButtonElement>('[data-slot="tool-sheet-filter-toggle"]')!;
  expect(toggle.textContent).toBe("Show all 3");
  expect(toggle.className.split(/\s+/)).toContain("hit");
  expect(toggle.className.split(/\s+/)).toContain("relative");

  await act(async () => { toggle.click(); });
  expect(sheet.querySelector("h2")?.textContent).toContain("3 tool calls");
  expect(sheet.querySelectorAll('[data-slot="tool-call"]').length).toBe(3);
  expect(sheet.querySelector('[data-slot="tool-sheet-filter-toggle"]')?.textContent).toBe("Show failed only");

  await act(async () => { sheet.querySelector<HTMLButtonElement>('[data-slot="tool-sheet-filter-toggle"]')!.click(); });
  expect(sheet.querySelector("h2")?.textContent).toContain("1 failed call");
  expect(sheet.querySelectorAll('[data-slot="tool-call"]').length).toBe(1);
});
