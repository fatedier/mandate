import { afterEach, expect, test } from "bun:test";
import { ChatMessageList } from "@/routes/window/chat/ChatMessageList";
import { newThreadState, useAgentChatStore, type ThreadState } from "@/store/agent-chat";
import type { AgentMessage } from "@/store/agent-chat-types";
import type { VoiceTranscriptLine } from "@/store/voice";
import { runCleanups } from "../helpers/cleanup.js";
import { recordAnimations } from "../helpers/motion.js";
import { mountAsync, settle } from "../helpers/mount.js";

// Rows that arrive in a chat rise into place (6px up, fading in); what it
// opened with, and a stored copy taking the place of what showed it already,
// do not move.

afterEach(() => {
  runCleanups();
  useAgentChatStore.setState({ messageStreams: new Map() });
});

let seq = 0;
const message = (fields: Partial<AgentMessage> & Pick<AgentMessage, "role" | "content">): AgentMessage => {
  seq += 1;
  return {
    id: `msg-${seq}`, threadId: "thr-release", seq, source: fields.role === "user" ? "user" : "self", sourceThreadId: null, wakeId: null,
    createdAt: `2026-10-23T09:${String(seq).padStart(2, "0")}:00.000Z`, ...fields
  } as AgentMessage;
};
const asked = (text: string) => message({ role: "user", content: { type: "text", text } });
const replied = (text: string, wakeId: string) => message({ role: "assistant", wakeId, content: { type: "assistant", text } });
const thread = (messages: AgentMessage[], over: Partial<ThreadState> = {}): ThreadState => ({
  ...newThreadState(), threadId: "thr-release", messages, oldestSeqLoaded: messages[0]?.seq ?? 1, ...over
});

type Voice = { user: VoiceTranscriptLine | null; assistant: VoiceTranscriptLine | null };
const list = (thread: ThreadState, voice?: Voice) => <ChatMessageList thread={thread} inProgressLines={voice} onLoadOlder={async () => {}} onRetryFailed={() => {}} onOpenWorker={() => {}} />;
async function draw(first: ThreadState, voice?: Voice) {
  const view = await mountAsync(list(first, voice));
  await settle();
  return async (next: ThreadState, nextVoice?: Voice) => {
    view.rerender(list(next, nextVoice));
    await settle();
  };
}
/** The rows that rose: a row by its text (its clock left out), the streamed
 *  reply by its slot (its words come a moment after it shows). */
const rose = (started: ReturnType<typeof recordAnimations>) => started
  .filter((a) => JSON.stringify(a.keyframes).includes("translateY(6px)"))
  .map((a) => (a.slot === "transcript-row" ? (a.text ?? "").replace(/\d{2}:\d{2}$/, "") : a.slot));

test("a voice reply's stored copy does not rise over the words already shown as they were spoken", async () => {
  const started = recordAnimations();
  const opening = [asked("What failed?")];
  const spoken: Voice = { user: null, assistant: { text: "The cache test failed." } };
  const redraw = await draw(thread(opening), spoken);
  await redraw(thread([...opening, { ...replied("The cache test failed.", "w1"), source: "voice" }]), { user: null, assistant: null });
  expect(rose(started)).toEqual([]);
});
