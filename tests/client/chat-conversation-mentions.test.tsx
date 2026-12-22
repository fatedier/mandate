import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { useAgentChatStore, type AgentChatScope } from "@/store/agent-chat";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { useVoiceStore } from "@/store/voice";
import { useComposerMentionRequests } from "@/routes/window/chat/composer-mention-request";
import type { AgentMessageDto } from "@shared/api/agents";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, typeInto } from "../helpers/mount.js";
import { managerThreadDto } from "../helpers/client-builders.js";

afterEach(() => {
  runCleanups();
  act(() => {
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useManagerThreadsStore.setState({ threads: new Map() });
    useVoiceStore.setState({ voiceMode: false, connectionState: "idle" });
    useComposerMentionRequests.setState({ byDraft: {}, available: {} });
  });
});

const thread = (id: string, title: string) =>
  managerThreadDto(id, { title, createdAt: "2026-10-19T00:00:00.000Z", lastActivityAt: "2026-10-19T00:00:00.000Z" });

async function render(scope: AgentChatScope, messages: AgentMessageDto[] = [], fail = false) {
  useManagerThreadsStore.setState({ threads: new Map([thread("t_here", "Eviction order"), thread("t_parser", "Parser errors")].map((t) => [t.id, t])) });
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const calls = mockFetch((call) => fail
    ? jsonResponse({ error: "offline" }, 500)
    : call.method === "POST"
      ? jsonResponse({ threadId: scope.type === "worker" ? "t_worker" : scope.threadId, messageId: "m1", wakeId: null, queued: false }, 202)
      : jsonResponse({ thread: { id: scope.type === "worker" ? "t_worker" : scope.threadId }, messages, hasMore: false, contextUsage: null, activeWake: null, readAt: null }));
  const { host } = await mountAsync(<MemoryRouter><ChatConversation scope={scope} /></MemoryRouter>);
  await settle();
  const textarea = host.querySelector("textarea")!;
  const type = (text: string) => typeInto(textarea, text, text.length);
  const enter = () => act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const titles = () => [...document.querySelectorAll('[data-slot="mention-list"] [data-slot="mention-title"]')].map((el) => el.textContent);
  const posts = () => calls.filter((call) => call.method === "POST").map((call) => JSON.parse(String(call.init!.body)) as Record<string, unknown>);
  return { type, enter, titles, posts };
}

test("a manager thread's composer offers the other threads, and its message names the one picked", async () => {
  const c = await render({ type: "manager", threadId: "t_here" });
  await c.type("@");
  expect(c.titles()).toEqual(["Parser errors"]);
  await c.type("Follow up on @Parser");
  await c.enter();
  await c.enter();
  await settle();
  expect(c.posts().at(-1)).toMatchObject({ content: "Follow up on @Parser errors", mentions: [{ kind: "thread", id: "t_parser", label: "Parser errors" }] });
  // On its way, the message already draws the mention as a tag.
  expect([...document.querySelectorAll('[data-slot="mention-tag"]')].map((a) => a.getAttribute("href"))).toEqual(["/threads/t_parser"]);
});

test("a first page that fails to load does not register a composer", async () => {
  await render({ type: "manager", threadId: "t_offline" }, [], true);
  expect(document.body.textContent).toContain("Couldn't load the conversation.");
  expect(useComposerMentionRequests.getState().available["manager:t_offline"]).toBe(false);
});
