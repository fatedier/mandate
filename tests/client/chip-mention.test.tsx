import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter, useLocation } from "react-router";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { CanvasReferenceLink } from "@/routes/window/chat/CanvasReferenceLink";
import { ComposerMention, type ComposerMentionTarget } from "@/routes/window/chat/composer-mention-target";
import { TaskComments } from "@/routes/task-board/TaskComments";
import { useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useTaskBoardStore } from "@/store/task-board";
import { useCanvasTitles } from "@/store/canvas-titles";
import type { AgentMessageDto } from "@shared/api/agents";
import type { TaskEntryDto } from "@shared/api/task-board";
import { mentionsMetadata, type Mention } from "@shared/mentions";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mount, mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { agentMessage } from "../helpers/typed.js";
import { managerThreadDto, taskDto } from "../helpers/client-builders.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";
import { fakePhoneWidth } from "../helpers/fake-phone-width.js";

// A task, a thread or a canvas drawn in a conversation offers "Mention" on a
// right-click (a long press on a touch screen): it is written into that
// conversation's composer as the @ list would write it. Only where the
// composer takes mentions and is there; elsewhere the browser keeps its menu.

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  act(() => {
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
    useCanvasTitles.setState({ titles: new Map() });
  });
});

const PLAN = "cnv_spring00001";
const GONE = "cnv_gone0000001";

/** Radix places a context menu at the pointer with a DOMRect, which the
 *  harness does not register: happy-dom's own, while the test runs. */
function withDomRect() {
  const before = Object.getOwnPropertyDescriptor(globalThis, "DOMRect");
  Object.defineProperty(globalThis, "DOMRect", { configurable: true, writable: true, value: (window as unknown as { DOMRect: typeof DOMRect }).DOMRect });
  onCleanup(() => {
    if (before) Object.defineProperty(globalThis, "DOMRect", before);
    else delete (globalThis as { DOMRect?: unknown }).DOMRect;
  });
}

function Where() {
  const location = useLocation();
  return <span data-slot="where">{location.pathname}</span>;
}

const at = "2026-11-20T09:00:00.000Z";
const reply = (threadId: string, text: string): AgentMessageDto => agentMessage({
  id: "a1", threadId, seq: 1, role: "assistant", source: "self", wakeId: "w1", createdAt: at,
  content: { type: "assistant", text, toolCalls: [] }
});
const typed = (threadId: string, text: string, mentions: Mention[]): AgentMessageDto => agentMessage({
  id: "u1", threadId, seq: 2, role: "user", source: "user", createdAt: at,
  content: { type: "text", text, metadata: mentionsMetadata(mentions) }
});

async function conversation(scope: AgentChatScope, messages: AgentMessageDto[], opts: { readOnlyNote?: string } = {}) {
  withDomRect();
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        ["t_here", managerThreadDto("t_here", { title: "Eviction order", lastActivityAt: at })],
        ["t_parser", managerThreadDto("t_parser", { title: "Parser errors", lastActivityAt: at })]
      ]),
      archived: []
    });
    useTaskBoardStore.getState().replaceAll([taskDto("tsk_flour000001", { title: "Order flour", status: "progress" })]);
    useCanvasTitles.setState({ titles: new Map([[PLAN, { id: PLAN, title: "Spring menu plan", kind: "report" }], [GONE, null]]) });
  });
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const threadId = scope.type === "worker" ? "t_worker" : scope.threadId;
  const calls = mockFetch((call) => call.method === "POST"
    ? jsonResponse({ threadId, messageId: "m1", wakeId: null, queued: false }, 202)
    : jsonResponse({ thread: { id: threadId }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null }));
  const start = scope.type === "manager" ? `/threads/${scope.threadId}` : "/agent";
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[start]}>
      <ChatConversation scope={scope} {...(opts.readOnlyNote ? { readOnlyNote: opts.readOnlyNote } : {})} />
      <Where />
    </MemoryRouter>
  );
  await settleUntil(() => host.querySelector('[data-slot="task-chip"], [data-slot="mention-tag"], a[href^="/canvas/"]') !== null, "the conversation drew its chips");
  const textarea = () => host.querySelector("textarea");
  const enter = () => act(async () => {
    textarea()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const posts = () => calls.filter((call) => call.method === "POST").map((call) => JSON.parse(String(call.init!.body)) as Record<string, unknown>);
  const where = () => host.querySelector('[data-slot="where"]')?.textContent;
  return { host, textarea, enter, posts, where };
}

async function rightClick(el: Element) {
  const event = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 });
  act(() => { el.dispatchEvent(event); });
  await settle();
  return event;
}

const menuItems = () => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((n) => n.textContent);
const menuOpen = () => document.querySelector('[role="menu"]') !== null;
async function choose(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find((n) => n.textContent === label);
  expect(item === undefined).toBe(false);
  await act(async () => { item!.click(); });
  await settle();
}
const tagNamed = (host: Element, words: string) =>
  [...host.querySelectorAll('[data-slot="mention-tag"]')].find((a) => a.textContent === words)!;

test("in a manager thread a task in a reply offers Mention and Open; Mention writes it at the caret and the message names it", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", "Start with [Order flour](/tasks/tsk_flour000001).")]);
  await typeInto(c.textarea()!, "first second", 5);
  const chip = c.host.querySelector<HTMLElement>('[data-slot="task-chip"]')!;
  // A browser focuses a link pressed with the mouse: the closing menu must
  // not give focus back to it.
  chip.focus();
  const event = await rightClick(chip);
  expect(event.defaultPrevented).toBe(true);
  expect(menuItems()).toEqual(["Mention", "Open"]);
  await choose("Mention");
  expect(menuOpen()).toBe(false);
  // At the caret, a space on each side; the words after it are untouched,
  // the caret past the space after the mention, the composer focused.
  expect(c.textarea()!.value).toBe("first @Order flour second");
  await settle(20);
  expect(document.activeElement === c.textarea()).toBe(true);
  expect(c.textarea()!.selectionStart).toBe("first @Order flour ".length);
  await c.enter();
  await settle();
  expect(c.posts().at(-1)).toMatchObject({ content: "first @Order flour second", mentions: [{ kind: "task", id: "tsk_flour000001", label: "Order flour" }] });
});

test("a mention already in the draft keeps its place when one is written before it", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", "Start with [Order flour](/tasks/tsk_flour000001).")]);
  await typeInto(c.textarea()!, "@Parser", 7);
  await act(async () => {
    c.textarea()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(c.textarea()!.value).toBe("@Parser errors ");
  c.textarea()!.setSelectionRange(0, 0);
  await rightClick(c.host.querySelector('[data-slot="task-chip"]')!);
  await choose("Mention");
  expect(c.textarea()!.value).toBe("@Order flour @Parser errors ");
  await c.enter();
  await settle();
  expect(c.posts().at(-1)).toMatchObject({ mentions: [
    { kind: "task", id: "tsk_flour000001", label: "Order flour" },
    { kind: "thread", id: "t_parser", label: "Parser errors" }
  ] });
});

test("a thread's tag is mentioned in another thread's composer; its own thread's tag keeps the browser's menu", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [
    typed("t_here", "See @Eviction order and @Parser errors", [
      { kind: "thread", id: "t_here", label: "Eviction order" },
      { kind: "thread", id: "t_parser", label: "Parser errors" }
    ])
  ]);
  const own = await rightClick(tagNamed(c.host, "@Eviction order"));
  expect(own.defaultPrevented).toBe(false);
  expect(menuOpen()).toBe(false);
  const other = await rightClick(tagNamed(c.host, "@Parser errors"));
  expect(other.defaultPrevented).toBe(true);
  await choose("Mention");
  expect(c.textarea()!.value).toBe("@Parser errors ");
  await c.enter();
  await settle();
  expect(c.posts().at(-1)).toMatchObject({ mentions: [{ kind: "thread", id: "t_parser", label: "Parser errors" }] });
});

test("Open does what a click on the chip does", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [
    typed("t_here", "Continue from @Parser errors", [{ kind: "thread", id: "t_parser", label: "Parser errors" }])
  ]);
  expect(c.where()).toBe("/threads/t_here");
  await rightClick(tagNamed(c.host, "@Parser errors"));
  await choose("Open");
  expect(c.where()).toBe("/threads/t_parser");
  expect(c.textarea()?.value ?? "").toBe("");
});

test("with a mouse, a click on a chip whose menu is open closes the menu and opens the chip", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [
    typed("t_here", "Continue from @Parser errors", [{ kind: "thread", id: "t_parser", label: "Parser errors" }])
  ]);
  const tag = tagNamed(c.host, "@Parser errors");
  await rightClick(tag);
  expect(menuOpen()).toBe(true);
  const mouse = (type: string) => new window.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "mouse", clientX: 10, clientY: 10 });
  act(() => { tag.dispatchEvent(mouse("pointerdown")); });
  await settle();
  act(() => {
    tag.dispatchEvent(mouse("pointerup"));
    tag.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle();
  expect(menuOpen()).toBe(false);
  expect(c.where()).toBe("/threads/t_parser");
});

test("in the personal agent's conversation a canvas link is mentioned by its title; a canvas gone keeps the browser's menu", async () => {
  const c = await conversation({ type: "personal", threadId: "t_global" }, [
    reply("t_global", `The plan is in [the report](/canvas/${PLAN}); the old one was [here](/canvas/${GONE}).`)
  ]);
  const gone = await rightClick(c.host.querySelector(`a[href="/canvas/${GONE}"]`)!);
  expect(gone.defaultPrevented).toBe(false);
  expect(menuOpen()).toBe(false);
  await rightClick(c.host.querySelector(`a[href="/canvas/${PLAN}"]`)!);
  expect(menuItems()).toEqual(["Mention", "Open"]);
  await choose("Mention");
  expect(c.textarea()!.value).toBe("@Spring menu plan ");
  await c.enter();
  await settle();
  expect(c.posts().at(-1)).toMatchObject({ mentions: [{ kind: "canvas", id: PLAN, label: "Spring menu plan" }] });
});

test("a task the board no longer has keeps the browser's menu", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", "Old: [Bake rye](/tasks/tsk_gone0000001).")]);
  const event = await rightClick(c.host.querySelector('[data-slot="task-chip"]')!);
  expect(event.defaultPrevented).toBe(false);
  expect(menuOpen()).toBe(false);
});

test("a worker's conversation keeps the browser's menu on its chips: its composer takes no mentions", async () => {
  const c = await conversation({ type: "worker", workerId: "wkr_1" }, [reply("t_worker", "Start with [Order flour](/tasks/tsk_flour000001).")]);
  expect(c.textarea() === null).toBe(false);
  const event = await rightClick(c.host.querySelector('[data-slot="task-chip"]')!);
  expect(event.defaultPrevented).toBe(false);
  expect(menuOpen()).toBe(false);
});

test("an archived thread, with no composer, keeps the browser's menu on its chips", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", "Start with [Order flour](/tasks/tsk_flour000001).")], { readOnlyNote: "Archived on 20 Nov." });
  expect(c.textarea() === null).toBe(true);
  const event = await rightClick(c.host.querySelector('[data-slot="task-chip"]')!);
  expect(event.defaultPrevented).toBe(false);
  expect(menuOpen()).toBe(false);
});

test("a long press on a phone opens the same menu, and lifting the finger does not open the task", async () => {
  onCleanup(fakePhoneWidth());
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", "Start with [Order flour](/tasks/tsk_flour000001).")]);
  const chip = c.host.querySelector('[data-slot="task-chip"]')!;
  const touch = (type: string) => new window.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "touch", clientX: 40, clientY: 60 });
  act(() => { chip.dispatchEvent(touch("pointerdown")); });
  // Radix opens it after 700 ms held.
  await settleUntil(menuOpen, "the long press opened the menu", 50, 2000);
  expect(menuItems()).toEqual(["Mention", "Open"]);
  // The finger comes up: a browser may take the press for a tap and click
  // the chip, which on a phone opens the task full screen.
  // A tap also gives the chip focus, which leaves the menu.
  act(() => {
    chip.dispatchEvent(touch("pointerup"));
    (chip as HTMLElement).focus();
    chip.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle();
  expect(c.where()).toBe("/threads/t_here");
  expect(menuOpen()).toBe(true);
  await choose("Mention");
  expect(c.textarea()!.value).toBe("@Order flour ");
});

test("a canvas a step published offers Mention for the composer it is drawn by", async () => {
  withDomRect();
  act(() => { useCanvasTitles.setState({ titles: new Map([[PLAN, { id: PLAN, title: "Spring menu plan", kind: "report" }]]) }); });
  const inserted: Mention[] = [];
  const target: ComposerMentionTarget = { insert: (mention) => { inserted.push(mention); }, excludeId: null };
  const { host } = mount(<ComposerMention.Provider value={target}><CanvasReferenceLink title="Spring menu plan" path={`/canvas/${PLAN}`} /></ComposerMention.Provider>, { path: "/agent" });
  await rightClick(host.querySelector('[data-slot="published-canvas"]')!);
  await choose("Mention");
  expect(inserted).toEqual([{ kind: "canvas", id: PLAN, label: "Spring menu plan" }]);
});

test("in a task's comments a task named in a comment is mentioned in the comment box", async () => {
  withDomRect();
  act(() => { useTaskBoardStore.getState().replaceAll([taskDto("tsk_here0000001", { title: "Spring menu" }), taskDto("tsk_flour000001", { title: "Order flour" })]); });
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const entry: TaskEntryDto = { id: "e1", seq: 1, kind: "comment", by: "owner", text: "Needs [Order flour](/tasks/tsk_flour000001) first.", status: null, threadId: null, threadTitle: null, newThread: false, createdAt: at };
  const { host } = mount(<TaskComments taskId="tsk_here0000001" entries={[entry]} agentName="Juno" now={Date.parse(at)} />, { path: "/tasks/tsk_here0000001" });
  await settle();
  await rightClick(host.querySelector('[data-slot="task-stream"] [data-slot="task-chip"]')!);
  await choose("Mention");
  expect(host.querySelector("textarea")!.value).toBe("@Order flour ");
});

test("in a manager thread a thread chip in a reply offers Mention and Open for another open thread, never for its own thread", async () => {
  const here = "thr_here0000001";
  const other = "thr_other000001";
  withDomRect();
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        [here, managerThreadDto(here, { title: "Eviction order", lastActivityAt: at })],
        [other, managerThreadDto(other, { title: "Parser errors", lastActivityAt: at })]
      ]),
      archived: []
    });
  });
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const calls = mockFetch((call) => call.method === "POST"
    ? jsonResponse({ threadId: here, messageId: "m1", wakeId: null, queued: false }, 202)
    : jsonResponse({
      thread: { id: here },
      messages: [reply(here, `See [Parser](/threads/${other}) and this thread ${here}.`)],
      hasMore: false,
      contextUsage: null,
      activeWake: null,
      readAt: null
    }));
  const { host } = await mountAsync(
    <MemoryRouter initialEntries={[`/threads/${here}`]}>
      <ChatConversation scope={{ type: "manager", threadId: here }} />
      <Where />
    </MemoryRouter>
  );
  await settleUntil(() => host.querySelectorAll('[data-slot="thread-chip"]').length === 2, "both thread chips drawn");
  const [otherChip, selfChip] = [...host.querySelectorAll<HTMLElement>('[data-slot="thread-chip"]')];

  const selfEvent = await rightClick(selfChip!);
  expect(selfEvent.defaultPrevented).toBe(false);
  expect(menuOpen()).toBe(false);

  const otherEvent = await rightClick(otherChip!);
  expect(otherEvent.defaultPrevented).toBe(true);
  expect(menuItems()).toEqual(["Mention", "Open"]);
  await choose("Mention");
  const textarea = host.querySelector("textarea")!;
  expect(textarea.value).toBe("@Parser errors ");
  await act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  const posts = calls.filter((call) => call.method === "POST").map((call) => JSON.parse(String(call.init!.body)) as Record<string, unknown>);
  expect(posts.at(-1)).toMatchObject({ mentions: [{ kind: "thread", id: other, label: "Parser errors" }] });
});
