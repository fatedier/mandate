import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { ChatInput } from "../src/client/routes/window/chat/ChatInput.js";
import type { AgentCommandDto, AgentCommandState } from "../src/shared/api/agents.js";
import { onCleanup, runCleanups } from "./helpers/cleanup.js";
import { mountAsync, typeInto } from "./helpers/mount.js";
const COMMANDS: AgentCommandDto[] = [
  { name: "/compact", description: "Summarize earlier messages to free up context", blocked: { running: "A turn is running", compacting: "Already compacting" } },
  { name: "/stop", description: "Stop the running turn", blocked: { idle: "Nothing is running", compacting: "A compaction can't be stopped" } },
  { name: "/context", description: "Show how much context is in use", blocked: {} }
];

afterEach(() => runCleanups());

type Scope = { type: "worker"; workerId: string };

async function composer(opts: { commands?: AgentCommandDto[] | null; state?: AgentCommandState; taken?: boolean | Promise<boolean>; scope?: Scope } = {}) {
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const sent: string[] = [];
  const commanded: Array<[string, number]> = [];
  let inputs = 0;
  const node = (scope: Scope | undefined) => (
    <ChatInput
      scope={scope}
      onSend={(content) => { sent.push(content); }}
      commands={opts.commands === null ? undefined : opts.commands ?? COMMANDS}
      commandState={opts.state ?? "idle"}
      onCommand={async (text, attachments) => { commanded.push([text, attachments]); return opts.taken ?? true; }}
      onDraftInput={() => { inputs += 1; }}
    />
  );
  const { host, unmount, rerender } = await mountAsync(node(opts.scope));
  /** The same composer, shown for another conversation. */
  const show = (scope: Scope) => rerender(node(scope));
  const textarea = host.getElementsByTagName("textarea")[0]!;
  const type = (text: string) => typeInto(textarea, text);
  const key = async (name: string, init: KeyboardEventInit = {}) => {
    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="command-list"] [role="option"]')];
  const list = () => rows().map((row) => `${row.children[0]!.textContent}${row.getAttribute("aria-selected") === "true" ? "*" : ""}`);
  return { textarea, type, key, rows, list, sent, commanded, inputs: () => inputs, unmount, show };
}

test("Tab and a click fill a command in without running it; Esc closes the list and leaves the text", async () => {
  const c = await composer();
  await c.type("/co");
  await c.key("Tab");
  expect([c.textarea.value, c.list(), c.commanded]).toEqual(["/compact", [], []]);
  // A name already whole has nothing left to fill in: Tab puts the list away.
  await c.type("/stop");
  await c.key("Tab");
  expect([c.textarea.value, c.list(), c.commanded]).toEqual(["/stop", [], []]);

  await c.type("/");
  await act(async () => { c.rows()[2]!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
  expect([c.textarea.value, c.list(), c.commanded]).toEqual(["/context", [], []]);

  await c.type("/");
  await c.key("Escape");
  expect([c.textarea.value, c.list()]).toEqual(["/", []]);
  // It stays closed for that text, and comes back when the text changes.
  await c.type("/s");
  expect(c.list()).toEqual(["/stop*"]);
  // Esc closes it from anywhere on the page, not only from the textarea.
  await act(async () => { document.body.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(c.list()).toEqual([]);
});

test("sending a command puts its list away: a refusal's line above the box is not under it", async () => {
  const c = await composer({ taken: false });
  await c.type("/compact");
  expect(c.list()).toEqual(["/compact*"]);
  await c.key("Enter");
  // Refused: the draft stays, and the list does not stay over what the refusal says.
  expect([c.commanded, c.textarea.value, c.list()]).toEqual([[["/compact", 0]], "/compact", []]);
  // The next keystroke brings it back.
  await c.type("/compac");
  expect(c.list()).toEqual(["/compact*"]);
});
