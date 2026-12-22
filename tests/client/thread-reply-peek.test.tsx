import { act } from "react";
import { afterEach, expect, test } from "bun:test";
import { mount } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";
import { ThreadReplyPeek } from "@/routes/personal/ThreadReplyPeek";
import type { NoticeReplyRef } from "@/routes/window/chat/chatProvenance";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { NO_TEXT_REPLY, type PersonalHandoffDto } from "@shared/api/personal-agent";

afterEach(() => {
  runCleanups();
  usePersonalAgentStore.setState({ handoffs: new Map() });
});

const AT = "2026-01-12T14:32:00.000Z";
const handoff = (over: Partial<PersonalHandoffDto> = {}): PersonalHandoffDto => ({
  id: "hof_1", kind: "thread", state: "replied", text: "Look into it.", spoken: false, workerId: null, workerName: null,
  ownerThreadTitle: null, threadId: "thr_1", threadTitle: "Search timeout", newThreadTitle: null, reply: "**3.21** is ready to tag.", reason: null,
  stop: "stopped", createdAt: "2026-01-12T14:00:00.000Z", updatedAt: AT, repliedAt: AT, ...over
});
const hold = (...rows: PersonalHandoffDto[]) => act(() => { usePersonalAgentStore.setState({ handoffs: new Map(rows.map((h) => [h.id, h])) }); });
const thread: NoticeReplyRef = { handoffIds: ["hof_1"], kind: "thread", stop: "stopped" };
const peek = (reply = thread, href = "/threads/thr_1") => mount(<ThreadReplyPeek title="Search timeout" href={href} reply={reply} />, { path: "/agent" });
const box = () => document.querySelector<HTMLElement>('[data-slot="thread-reply"]');
const open = (host: HTMLElement) => act(() => { host.querySelector<HTMLElement>('[data-slot="notice-name"]')!.click(); });
const text = (slot: string) => box()?.querySelector(`[data-slot="${slot}"]`)?.textContent ?? null;

test("a thread that stopped without writing says so; one whose wait failed says why", () => {
  hold(handoff({ reply: NO_TEXT_REPLY, stop: "stopped" }));
  const silent = peek({ ...thread, stop: "stopped" });
  open(silent.host);
  expect(text("thread-reply-body")).toBe("It stopped without a reply.");
  silent.unmount();
  hold(handoff({ state: "failed", stop: "failed", reply: null, reason: "Its turn failed twice." }));
  const failed = peek({ ...thread, stop: "failed" });
  open(failed.host);
  expect(text("thread-reply-body")).toBe("Its turn failed twice.");
});

test("opened before the page holds the record, it says it is loading, and shows the reply when the record arrives", () => {
  const { host } = peek();
  open(host);
  expect(box()!.querySelector('[data-slot="loading-line"]') !== null).toBe(true);
  // No time to give yet: the state alone.
  expect(text("thread-reply-state")).toBe("stopped");
  hold(handoff());
  expect(box()!.querySelector('[data-slot="loading-line"]') === null).toBe(true);
  expect(box()!.querySelector('[data-slot="thread-reply-body"]')!.textContent).toBe("3.21 is ready to tag.");
});
