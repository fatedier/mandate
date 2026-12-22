import { expect, test } from "bun:test";
import { mount } from "../helpers/mount.js";
import type { AgentMessage } from "@/store/agent-chat";
import { causeForTriggerMessage } from "@/routes/window/chat/chatProvenance";
import { ChatProvenanceLine } from "@/routes/window/chat/ChatProvenanceLine";
import { threadNoticeMetadata, type ThreadNotice } from "@shared/thread-notice";
const notice: ThreadNotice = { handoffIds: ["hof_1"], kind: "thread", targetThreadId: "thr_1", workerId: null, title: "Search timeout", stop: "stopped", reason: null };
const message = (over: Partial<AgentMessage> = {}, n: ThreadNotice = notice): AgentMessage => ({
  id: "m1", seq: 1, threadId: "g", role: "user", source: "thread-notice", sourceThreadId: "thr_1", wakeId: null,
  wakeReason: null, wakeMetadata: null, wakeStartedAt: null, createdAt: "2026-10-12T06:52:00.000Z",
  content: { type: "text", text: "[Thread notice] …", metadata: threadNoticeMetadata(n) }, ...over
} as unknown as AgentMessage);
const noPane = () => null;

test("a question a followed thread asked is a line with the question; its name is a plain link, for the wait has not ended", () => {
  const asked: ThreadNotice = { ...notice, stop: "asked", question: { id: "q_1", text: "Push fix/evict-order and open a pull request?", options: [{ label: "Push and open the PR" }, { label: "Hold it" }] } };
  const cause = causeForTriggerMessage(message({}, asked), noPane)!;
  expect([cause.subject?.text, cause.subject?.href, cause.label, cause.detail]).toEqual(["Search timeout", "/threads/thr_1", "asked a question", "Push fix/evict-order and open a pull request?"]);
  // No reply to open: the name leaves for the thread, where the question is answered.
  expect(cause.subject?.reply).toBeUndefined();
  const { host } = mount(<ChatProvenanceLine provenance={cause} />, { path: "/agent" });
  const link = host.querySelector('[data-slot="provenance-link"]')!;
  expect([link.tagName, link.textContent, link.getAttribute("data-nav-to")]).toEqual(["BUTTON", "Search timeout", "/threads/thr_1"]);
  expect(host.querySelector('[data-slot="notice-name"]') === null).toBe(true);
  expect(host.querySelector('[data-slot="provenance-label"]')!.textContent).toBe("Search timeout · asked a question");
});
