import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import { MemoryRouter, useLocation } from "react-router";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { TaskComments } from "@/routes/task-board/TaskComments";
import { useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { useBookmarksStore } from "@/store/bookmarks";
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
    useBookmarksStore.setState({ items: null, byKey: new Map(), details: new Map() });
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

async function conversation(scope: AgentChatScope, messages: AgentMessageDto[], opts: { readOnlyNote?: string; failPatch?: string } = {}) {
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
  const calls = mockFetch((call) => {
    if (call.method === "PATCH") {
      if (opts.failPatch) return jsonResponse({ error: opts.failPatch }, 500);
      const body = JSON.parse(String(call.init!.body)) as { status?: "backlog" | "todo" | "progress" | "review" | "done" | "cancelled" };
      const id = call.url.split("/").at(-1)!;
      const existing = useTaskBoardStore.getState().tasks?.get(id);
      return jsonResponse({ task: taskDto(id, { ...(existing ? { title: existing.title, status: existing.status } : {}), ...(body.status ? { status: body.status } : {}) }) });
    }
    if (call.url.endsWith("/api/bookmarks") && call.method === "POST") {
      const body = JSON.parse(String(call.init!.body)) as { kind: "task" | "thread" | "canvas" | "reply"; targetId: string };
      return jsonResponse({
        bookmark: {
          id: `bmk_${body.targetId}`,
          kind: body.kind,
          targetId: body.targetId,
          threadId: null,
          title: body.targetId,
          customTitle: null,
          note: "",
          excerpt: "",
          sourceLabel: "",
          meta: null,
          repliedAt: null,
          createdAt: at,
          updatedAt: at,
          body: null
        }
      }, 201);
    }
    return call.method === "POST"
      ? jsonResponse({ threadId, messageId: "m1", wakeId: null, queued: false }, 202)
      : jsonResponse({ thread: { id: threadId }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null });
  });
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
  const patches = () => calls.filter((call) => call.method === "PATCH").map((call) => ({ url: call.url, body: JSON.parse(String(call.init!.body)) as Record<string, unknown> }));
  const where = () => host.querySelector('[data-slot="where"]')?.textContent;
  return { host, textarea, enter, posts, patches, where };
}

async function rightClick(el: Element) {
  const event = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 60 });
  act(() => { el.dispatchEvent(event); });
  await settle();
  return event;
}

const menuItems = () => [...document.querySelectorAll('[data-slot="chip-menu"] [role="menuitem"]')].map((n) => n.textContent);
const statusMenuItems = () => [...document.querySelectorAll('[data-slot="task-status-submenu"] [role="menuitemradio"]')].map((n) => n.textContent);
const menuOpen = () => document.querySelector('[role="menu"]') !== null;
async function openStatusSubmenu() {
  const trigger = document.querySelector<HTMLElement>('[data-slot="task-status-trigger"]');
  expect(trigger === null).toBe(false);
  await act(async () => { trigger!.click(); });
  await settleUntil(() => document.querySelector('[data-slot="task-status-submenu"]') !== null, "status submenu opened");
}
async function choose(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"], [role="menu"] [role="menuitemradio"]')].find((n) => n.textContent === label);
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
  expect(document.querySelector<HTMLElement>('[data-slot="chip-menu"]')!.className).toContain("max-w-[calc(100vw-2rem)]");
  expect(menuItems()).toEqual(["Mention", "Open", "Bookmark", "Status"]);
  expect(statusMenuItems()).toEqual([]);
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

test("an archived thread, with no composer, omits Mention on its chips while offering Open and Bookmark", async () => {
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", `Start with [Order flour](/tasks/tsk_flour000001) and [the report](/canvas/${PLAN}).`)], { readOnlyNote: "Archived on 20 Nov." });
  expect(c.textarea() === null).toBe(true);
  const event = await rightClick(c.host.querySelector('[data-slot="task-chip"]')!);
  expect(event.defaultPrevented).toBe(true);
  expect(menuItems()).toEqual(["Open", "Bookmark", "Status"]);
  await choose("Bookmark");
  await settleUntil(() => useBookmarksStore.getState().byKey.has("task:tsk_flour000001"), "task bookmarked in archived thread");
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

test("a long-pressed task chip on a phone and a @task mention tag both support quick status change", async () => {
  onCleanup(fakePhoneWidth());
  const c = await conversation({ type: "manager", threadId: "t_here" }, [
    typed("t_here", "Follow up on @Order flour", [{ kind: "task", id: "tsk_flour000001", label: "Order flour" }])
  ]);
  // A live task mention tag draws the status icon in place of "@", so its text is the task title.
  const tag = tagNamed(c.host, "Order flour");
  const touch = (type: string) => new window.PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerType: "touch", clientX: 40, clientY: 60 });
  act(() => { tag.dispatchEvent(touch("pointerdown")); });
  await settleUntil(menuOpen, "the long press opened the menu", 50, 2000);
  await openStatusSubmenu();
  await choose("In review");
  await settleUntil(() => useTaskBoardStore.getState().tasks?.get("tsk_flour000001")?.status === "review", "task updated to review");
  expect(c.patches()).toEqual([{ url: "/api/task-board/tasks/tsk_flour000001", body: { status: "review" } }]);
  expect(c.where()).toBe("/threads/t_here");
});

test("a failed status change from a task chip shows an error toast and leaves the existing status intact", async () => {
  const errors: string[] = [];
  const originalError = toast.error;
  toast.error = ((message: unknown) => { errors.push(String(message)); return ""; }) as typeof toast.error;
  onCleanup(() => { toast.error = originalError; });
  const c = await conversation({ type: "manager", threadId: "t_here" }, [reply("t_here", "Start with [Order flour](/tasks/tsk_flour000001).")], { failPatch: "Server busy" });
  const chip = c.host.querySelector<HTMLElement>('[data-slot="task-chip"]')!;
  await rightClick(chip);
  await openStatusSubmenu();
  await choose("Done");
  await settleUntil(() => errors.includes("Server busy"), "error toast shown for failed status patch");
  expect(c.patches()).toEqual([{ url: "/api/task-board/tasks/tsk_flour000001", body: { status: "done" } }]);
  expect(chip.querySelector('[data-slot="task-status-icon"]')?.getAttribute("data-status")).toBe("progress");
});
