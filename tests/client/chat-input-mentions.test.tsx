import { afterEach, expect, test } from "bun:test";
import { act, Profiler } from "react";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { useManagerThreadsStore } from "@/store/manager-threads";
import type { AgentChatScope } from "@/store/agent-chat";
import type { AgentCommandDto, ArchivedThreadDto, ManagerThreadDto } from "@shared/api/agents";
import type { Mention } from "@shared/mentions";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mountAsync, typeInto } from "../helpers/mount.js";
import { managerThreadDto } from "../helpers/client-builders.js";

afterEach(() => {
  runCleanups();
  act(() => useManagerThreadsStore.setState({ threads: new Map(), archived: [] }));
});

const thread = (id: string, title: string, lastActivityAt: string) => managerThreadDto(id, { title, createdAt: lastActivityAt, lastActivityAt });
const ERRORS = thread("thr_errors", "Parser errors", "2026-10-19T05:00:00.000Z");
const SPEED = thread("thr_speed", "Parser speed", "2026-10-18T05:00:00.000Z");
const GENERAL = thread("thr_general", "General", "2026-10-17T05:00:00.000Z");
const ARCHIVED: ArchivedThreadDto = { id: "thr_old", title: "Parser archived", archivedAt: "2026-10-01T00:00:00.000Z", lastActivityAt: "2026-10-01T00:00:00.000Z", workers: 0, canvases: 0, labels: [], projects: [] };
const mention = (t: ManagerThreadDto): Mention => ({ kind: "thread", id: t.id, label: t.title });

async function composer(opts: { mentions?: { excludeId: string | null } | null; scope?: AgentChatScope; commands?: AgentCommandDto[] } = {}) {
  // Kept in no particular order: the list sorts by last activity itself.
  act(() => useManagerThreadsStore.setState({ threads: new Map([GENERAL, SPEED, ERRORS].map((t) => [t.id, t])), archived: [ARCHIVED] }));
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const sent: Array<{ content: string; mentions: Mention[] }> = [];
  let renders = 0;
  const node = (scope: AgentChatScope | undefined) => (
    <Profiler id="composer" onRender={() => { renders += 1; }}>
    <ChatInput
      scope={scope}
      onSend={(content, _attachments, mentions) => { sent.push({ content, mentions: mentions ?? [] }); }}
      mentions={opts.mentions === null ? undefined : opts.mentions ?? { excludeId: null }}
      commands={opts.commands}
      commandState="idle"
      onCommand={async () => true}
    />
    </Profiler>
  );
  const { host, rerender } = await mountAsync(node(opts.scope));
  const show = (scope: AgentChatScope) => rerender(node(scope));
  const textarea = () => host.getElementsByTagName("textarea")[0]!;
  /** Types the whole draft, with the caret where a person left it (or what
   *  the edit wrote left selected, as a drop does: caret..end). */
  const type = (text: string, caret = text.length, end = caret) => typeInto(textarea(), text, caret, end);
  const key = async (name: string, init: KeyboardEventInit = {}) => {
    await act(async () => {
      textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="mention-list"] [role="option"]')];
  const list = () => rows().map((row) => `${row.querySelector('[data-slot="mention-title"]')!.textContent}${row.getAttribute("aria-selected") === "true" ? "*" : ""}`);
  return { textarea, type, key, rows, list, sent, show, renders: () => renders };
}

test("two threads of one title picked out of text order still each name the thread picked for their place", async () => {
  const c = await composer();
  const older = thread("thr_same_old", "Same", "2026-10-10T00:00:00.000Z");
  const newer = thread("thr_same_new", "Same", "2026-10-12T00:00:00.000Z");
  act(() => useManagerThreadsStore.setState((s) => ({ threads: new Map([...s.threads, [older.id, older], [newer.id, newer]]) })));
  // "keep @Same" names the newer one.
  await c.type("keep @Sa");
  await c.key("Enter");
  expect(c.textarea().value).toBe("keep @Same ");
  // Back at the start, "archive @Same" names the older one.
  await c.type("archive @Sa keep @Same ", "archive @Sa".length);
  await c.key("ArrowDown");
  await c.key("Enter");
  expect(c.textarea().value).toBe("archive @Same keep @Same ");
  await c.key("Enter");
  expect(c.sent.at(-1)).toEqual({ content: "archive @Same keep @Same", mentions: [mention(older), mention(newer)] });
});

const GENERAL_NOTES = thread("thr_general_notes", "General notes", "2026-10-16T00:00:00.000Z");

test("picking a longer title over a mention reopened at its end replaces it", async () => {
  const c = await composer();
  act(() => useManagerThreadsStore.setState((s) => ({ threads: new Map([...s.threads, [GENERAL_NOTES.id, GENERAL_NOTES]]) })));
  await c.type("@General");
  await c.key("Enter");
  // Its trailing space deleted: the caret is in the mention again.
  await c.type("@General");
  expect(c.list()).toEqual(["General*", "General notes"]);
  await c.key("ArrowDown");
  await c.key("Enter");
  expect(c.textarea().value).toBe("@General notes ");
  await c.key("Enter");
  expect(c.sent.at(-1)).toEqual({ content: "@General notes", mentions: [mention(GENERAL_NOTES)] });
});
