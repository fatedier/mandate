import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { UserMessage } from "@/routes/window/chat/UserMessage";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { resetCanvasTitles } from "@/store/canvas-titles";
import type { CanvasMentionDto } from "@shared/api/canvas";
import type { PersonalAgentDto } from "@shared/api/personal-agent";
import type { Mention } from "@shared/mentions";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch, type FetchCall } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { managerThreadDto } from "../helpers/client-builders.js";
import { stub } from "../helpers/typed.js";

// The composer's @ names canvases too, after the threads: a bare @ shows the
// four newest of each and how many more there are; typing narrows both, up to
// eight each. A canvas row says where it came from and when it last changed.
// Sent, a canvas is a tag that opens it over the page; one gone since is words.

afterEach(() => {
  runCleanups();
  resetCanvasTitles();
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
    usePersonalAgentStore.setState({ agent: null });
  });
});

const at = (minute: number) => new Date(Date.UTC(2026, 10, 6, 10, minute)).toISOString();
const THREADS = Array.from({ length: 6 }, (_, i) => managerThreadDto(`thr_${i}`, { title: `Release step ${i}`, createdAt: at(i), lastActivityAt: at(i) }));
const CANVASES: CanvasMentionDto[] = [
  { id: "cnv_thumb000001", title: "Thumbnail cache report", kind: "report", updatedAt: at(50), origin: { kind: "worker", name: "thumb-fix" } },
  { id: "cnv_design00001", title: "Settings page design", kind: "design", updatedAt: at(40), origin: { kind: "agent" } },
  { id: "cnv_release0001", title: "Release checklist", kind: "report", updatedAt: at(30), origin: { kind: "thread", name: "Release 3.21" } },
  ...Array.from({ length: 7 }, (_, i): CanvasMentionDto => ({ id: `cnv_old0000000${i}`, title: `Old note ${i}`, kind: "report", updatedAt: at(20 - i), origin: null }))
];

/** The server's search: titles holding q, newest first, as many as asked. */
function canvasServer(call: FetchCall): Response {
  const url = new URL(call.url, "http://x");
  const q = (url.searchParams.get("q") ?? "").toLowerCase();
  const limit = Number(url.searchParams.get("limit"));
  const hits = CANVASES.filter((c) => c.title.toLowerCase().includes(q));
  return jsonResponse({ canvases: hits.slice(0, limit), total: hits.length });
}

/** `hold`: the queries whose answer waits until released. */
async function composer(hold: (q: string) => boolean = () => false) {
  act(() => {
    useManagerThreadsStore.setState({ threads: new Map(THREADS.map((t) => [t.id, t])), archived: [] });
    usePersonalAgentStore.setState({ agent: stub<PersonalAgentDto>({ name: "Juno", named: true }) });
  });
  const asked: string[] = [];
  const held: Array<() => void> = [];
  mockFetch((call) => {
    const url = new URL(call.url, "http://x");
    asked.push(`${url.searchParams.get("q")}|${url.searchParams.get("limit")}`);
    if (!hold(url.searchParams.get("q") ?? "")) return canvasServer(call);
    return new Promise<Response>((resolve) => { held.push(() => resolve(canvasServer(call))); });
  });
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const sent: Mention[][] = [];
  const { host } = await mountAsync(
    <MemoryRouter>
      <ChatInput onSend={(_content, _attachments, mentions) => { sent.push(mentions ?? []); }} mentions={{ excludeId: null }} />
    </MemoryRouter>
  );
  const textarea = () => host.getElementsByTagName("textarea")[0]!;
  const type = async (text: string) => { await typeInto(textarea(), text, text.length, text.length); await settle(); };
  const key = (name: string) => act(async () => {
    textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  /** Each group: its heading, its rows (title, and what is beside it), and the line under it. */
  const groups = () => [...document.querySelectorAll<HTMLElement>('[data-slot="mention-list"] [role="group"]')].map((group) => ({
    heading: group.getAttribute("aria-label"),
    rows: [...group.querySelectorAll<HTMLElement>('[role="option"]')].map((row) => [
      row.querySelector('[data-slot="mention-title"]')!.textContent,
      row.querySelector('[data-slot="mention-meta"]')?.textContent ?? null
    ]),
    more: group.querySelector('[data-slot="group-more"]')?.textContent ?? null
  }));
  const release = async () => { await act(async () => { for (const go of held.splice(0)) go(); }); await settle(); };
  return { textarea, type, key, groups, asked, sent, release };
}

test("an answer that does not come lets the list change anyway, soon after", async () => {
  const c = await composer((q) => q === "Old");
  await c.type("@");
  await c.type("@Old");
  // What it already has that fits what is typed: the one old note.
  await settleUntil(() => c.groups().length === 1, "the list moved on without the answer", 200, 2_000);
  expect(c.groups().map((g) => [g.heading, g.rows.map(([title]) => title)])).toEqual([["Canvases", ["Old note 0"]]]);
});

test("a canvas deleted while this page was away (asleep, offline) turns its tag into words once the page is back", async () => {
  let there = true;
  mockFetch(() => jsonResponse({ canvases: there ? [{ id: "cnv_thumb000001", title: "Thumbnail cache report", kind: "report" }] : [] }));
  const mentions: Mention[] = [{ kind: "canvas", id: "cnv_thumb000001", label: "Thumbnail cache report" }];
  const { host } = await mountAsync(<MemoryRouter><UserMessage text="Check @Thumbnail cache report" status="persisted" mentions={mentions} /></MemoryRouter>);
  await settle();
  expect(host.querySelectorAll('[data-slot="mention-tag"]').length).toBe(1);
  // Deleted meanwhile: no word of it came. The page's stream opens again.
  there = false;
  act(() => { window.dispatchEvent(new window.Event("mandate:sse-open")); });
  await settle();
  expect(host.querySelectorAll('[data-slot="mention-tag"]').length).toBe(0);
});
