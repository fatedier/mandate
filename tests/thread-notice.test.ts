import { expect, test } from "bun:test";
import { formatThreadNoticeText, threadNoticeMetadata, threadNoticeOf, type ThreadNotice } from "../src/shared/thread-notice.js";

const notice: ThreadNotice = { handoffIds: ["hof_1"], kind: "thread", targetThreadId: "thr_1", workerId: null, title: "Search timeout", stop: "stopped", reason: null };

const asked: ThreadNotice = {
  ...notice, stop: "asked",
  question: { id: "q_ab12cd", text: "Push fix/evict-order and open a pull request?", options: [{ label: "Push and open the PR", description: "The tests pass." }, { label: "Hold it" }] }
};

test("a question from a thread the agent waits on nothing in says so: the user's now, or theirs in front of them in their own round", () => {
  const unwaited: ThreadNotice = { ...asked, handoffIds: [], noWait: true };
  expect(formatThreadNoticeText(unwaited, null)).toBe([
    '[Thread notice] Thread "Search timeout" (thr_1): asked the user a question.',
    "Question (q_ab12cd): Push fix/evict-order and open a pull request?",
    "Suggested answers:",
    "1. Push and open the PR: The tests pass.",
    "2. Hold it",
    "You were not waiting on this thread: it asked the user on its own. Tell the user now: the question is theirs."
  ].join("\n"));
  const own: ThreadNotice = { ...unwaited, direct: true };
  expect(formatThreadNoticeText(own, null).split("\n").slice(-2)).toEqual([
    "2. Hold it",
    "The user is talking with this thread directly and has this question in front of them; it is theirs to answer."
  ]);
  expect(threadNoticeOf({ type: "text", text: "x", metadata: threadNoticeMetadata(unwaited) })).toEqual(unwaited);
  expect(threadNoticeOf({ type: "text", text: "x", metadata: threadNoticeMetadata(own) })).toEqual(own);
});

const settled = (how: "answered" | "skipped" | "withdrawn"): ThreadNotice => ({
  ...notice, handoffIds: [], stop: "settled",
  question: { id: "q_1", text: "Push fix/evict-order and open a pull request?", options: [] },
  settled: how === "answered" ? { how, answer: "Push and open the PR" } : { how }
});

test("a settled notice reads back with its question and how; without either it is no notice; an asked notice keeps its question's id", () => {
  const content = (n: unknown) => ({ type: "text" as const, text: "x", metadata: { threadNotice: n } });
  for (const how of ["answered", "skipped", "withdrawn"] as const) {
    expect(threadNoticeOf({ type: "text", text: "x", metadata: threadNoticeMetadata(settled(how)) })).toEqual(settled(how));
  }
  expect(threadNoticeOf(content({ ...settled("skipped"), question: undefined }))).toBeNull();
  expect(threadNoticeOf(content({ ...settled("skipped"), settled: undefined }))).toBeNull();
  expect(threadNoticeOf(content({ ...settled("skipped"), settled: { how: "forgotten" } }))).toBeNull();
  expect(threadNoticeOf(content({ ...settled("answered"), settled: { how: "answered" } }))).toBeNull();
  expect(threadNoticeOf(content(asked))).toEqual(asked);
  // A stop carries no settlement.
  expect(threadNoticeOf(content({ ...notice, settled: { how: "skipped" } }))).toEqual(notice);
});

// A request its thread says is done (or cannot go on) while the thread works
// on: the wait for that one request ends; the model reads which request it was.
const judged: ThreadNotice = { ...notice, stop: "done", requests: ["Merge #41 once the pipeline passes.", "Update the changelog."] };

test("a request its thread says is done reads with each request, says the thread goes on, and what was last said", () => {
  expect(formatThreadNoticeText(judged, "Merged #41.")).toBe(
    '[Thread notice] Thread "Search timeout" (thr_1): says your request is done.\n' +
    "Your request: Merge #41 once the pipeline passes.\nYour request: Update the changelog.\n" +
    "The thread goes on working on other things.\nLast reply:\nMerged #41."
  );
  expect(formatThreadNoticeText({ ...judged, stop: "cannot", requests: ["Publish the docs."] }, "Needs your approval first.")).toBe(
    '[Thread notice] Thread "Search timeout" (thr_1): says your request cannot go on.\n' +
    "Your request: Publish the docs.\nThe thread goes on working on other things.\nLast reply:\nNeeds your approval first."
  );
});

test("a judged notice reads back with its requests", () => {
  expect(threadNoticeOf({ type: "text", text: "x", metadata: threadNoticeMetadata(judged) })).toEqual(judged);
});


// The user's direct chat with a thread, told once it went quiet: when, how
// many messages, what they said and where the thread stands. Word for word.
const chat: ThreadNotice = {
  handoffIds: [], kind: "thread", targetThreadId: "thr_1", workerId: null, title: "Search timeout", stop: "chat", reason: null,
  chat: { from: "2026-11-17T10:04:10.000Z", to: "2026-11-17T10:22:06.000Z", messages: 2 }, words: "Shorter, please.\n\nShip it."
};

test("a direct chat reads word for word, with the times as the agent reads them, and survives a read-back", () => {
  const time = (at: string) => `<${at.slice(11, 16)}>`;
  expect(formatThreadNoticeText(chat, "Shipped behind the flag.", { time })).toBe([
    '[Thread notice] Thread "Search timeout" (thr_1): the user talked with it directly from <10:04> to <10:22> (2 messages) and has seen its replies; you were not told of these rounds as they happened. Keep what it changed, as on your page and the tasks. Tell the user only what still needs them; otherwise no reply is needed.',
    "The user said:",
    "Shorter, please.",
    "",
    "Ship it.",
    "Its latest reply:",
    "Shipped behind the flag."
  ].join("\n"));
  expect(threadNoticeOf({ type: "text", text: "x", metadata: threadNoticeMetadata(chat) })).toEqual(chat);
  // One message; a reply that waits for the user's decision says so last.
  const one = formatThreadNoticeText({ ...chat, chat: { ...chat.chat!, messages: 1 }, verdict: "decision" }, "The 12th or the 19th?", { time }).split("\n");
  expect(one[0]).toContain("(1 message)");
  expect(one.at(-1)).toBe("Manager stop check: its latest reply waits for a decision from the user.");
  // A result is no line of its own; no reply, no reply section.
  expect(formatThreadNoticeText({ ...chat, verdict: "result" }, "Done.", { time }).split("\n").at(-1)).toBe("Done.");
  expect(formatThreadNoticeText(chat, null, { time })).not.toContain("Its latest reply");
  // Without a time format the times are as stored.
  expect(formatThreadNoticeText(chat, null)).toContain("from 2026-11-17T10:04:10.000Z to 2026-11-17T10:22:06.000Z");
  // A chat without its span is no notice.
  expect(threadNoticeOf({ type: "text", text: "x", metadata: { threadNotice: { ...chat, chat: { from: "x" } } } })).toBeNull();
});
