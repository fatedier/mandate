import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import type { ReplyTabDto } from "../../src/shared/api-contracts.js";
import { OpenInPanelButton } from "../../src/client/routes/reply-tabs/OpenInPanelButton.js";
import { ReplyTabTargetContext, type ReplyTabTarget } from "../../src/client/routes/reply-tabs/reply-tab-target.js";
import { replyTabId } from "../../src/client/lib/panel-tabs.js";
import { useReplyTabsStore } from "../../src/client/store/reply-tabs.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settleUntil } from "../helpers/mount.js";

// A reply's action line opens the reply in the right panel: the first click
// adds it on the server and opens its tab; once it has one, the click shows it.

afterEach(() => {
  runCleanups();
  useReplyTabsStore.setState({ byThread: new Map(), latest: new Map(), applied: new Map() });
});

const tab = (id: string, messageId: string): ReplyTabDto => ({
  id, threadId: "thr_1", messageId, text: `Reply ${messageId}`, repliedAt: "2026-10-29T12:00:00.000Z", createdAt: "2026-10-29T12:01:00.000Z"
});

function serve(initial: ReplyTabDto[], options: { hold?: boolean; refuse?: boolean } = {}) {
  let tabs = initial;
  let release: (() => void) | null = null;
  const calls = mockFetch((call) => {
    if (call.method !== "POST") return jsonResponse({ tabs });
    if (options.refuse) return jsonResponse({ error: "reply not found in this thread" }, 404);
    tabs = [...tabs, tab("rtab_new", "msg_1")];
    const answer = jsonResponse({ tabs });
    return options.hold ? new Promise<Response>((resolve) => { release = () => resolve(answer); }) : answer;
  });
  return { calls, release: () => release?.() };
}

function target(): ReplyTabTarget & { opened: string[] } {
  const opened: string[] = [];
  return { threadId: "thr_1", open: (tabId) => { opened.push(tabId); }, opened };
}

const button = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-slot="open-in-panel"]');

async function render(to: ReplyTabTarget | null) {
  return mountAsync(
    <ReplyTabTargetContext.Provider value={to}>
      <OpenInPanelButton messageId="msg_1" text="**Release check**: two of three ready." />
    </ReplyTabTargetContext.Provider>
  );
}

test("Open in panel adds the reply and opens its tab", async () => {
  const { calls } = serve([]);
  const to = target();
  const m = await render(to);
  await settleUntil(() => button(m.host)?.getAttribute("aria-label") === "Open in panel", "the button reads Open in panel");
  await act(async () => { button(m.host)!.click(); });
  await settleUntil(() => to.opened.length === 1, "its tab opened");
  expect(to.opened).toEqual([replyTabId("rtab_new")]);
  expect(JSON.parse(String(calls.find((c) => c.method === "POST")!.init?.body))).toEqual({ messageId: "msg_1", text: "**Release check**: two of three ready." });
  await settleUntil(() => button(m.host)?.getAttribute("aria-label") === "Show in panel", "the button reads Show in panel");
});

test("a refused add shows the toast and opens nothing", async () => {
  serve([], { refuse: true });
  const shown: string[] = [];
  const original = toast.error;
  toast.error = ((message: unknown) => { shown.push(String(message)); return 0; }) as typeof toast.error;
  onCleanup(() => { toast.error = original; });
  const to = target();
  const m = await render(to);
  await settleUntil(() => button(m.host)?.getAttribute("aria-label") === "Open in panel", "the button reads Open in panel");
  await act(async () => { button(m.host)!.click(); });
  await settleUntil(() => shown.length === 1, "the toast showed");
  expect(shown).toEqual(["Couldn't open it in the panel: reply not found in this thread"]);
  expect(to.opened).toEqual([]);
});
