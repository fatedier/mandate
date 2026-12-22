import { expect, test } from "bun:test";
import { attentionEntries, type AttentionThread, type AttentionWorker } from "../src/shared/waiting-on-user.js";

const thread = (id: string, over: Partial<AttentionThread> = {}): AttentionThread =>
  ({ id, title: `Thread ${id}`, running: false, watching: false, failure: null, questions: [], verdict: null, ...over });
const worker = (workerId: string, over: Partial<AttentionWorker> = {}): AttentionWorker =>
  ({ workerId, ownerThreadId: "thr_a", name: workerId, place: null, waiting: null, asking: false, running: false, watching: false, question: null, ...over });

const entries = (threads: AttentionThread[], workers: AttentionWorker[], agentQuestions?: string[]) =>
  attentionEntries(threads, workers, agentQuestions).map((e) => [e.waiting, e.kind, e.threadId, e.workerId, e.text]);

test("one order: what broke, then questions, then decisions, then results; a worker's failure is its manager's", () => {
  expect(entries([
    thread("t_result", { verdict: { kind: "result", replyText: "Done." } }),
    thread("t_decision", { verdict: { kind: "decision", replyText: "Pick one." } }),
    thread("t_asks", { questions: ["Tag it?"] }),
    thread("t_stuck", { failure: { kind: "stopped", reason: "kept failing" } }),
    thread("t_broke", { failure: { kind: "error", reason: "boom" } })
  ], [worker("probe", { ownerThreadId: "t_asks", waiting: "failed" })])).toEqual([
    ["stopped", "thread", "t_stuck", null, "kept failing"],
    ["failed", "thread", "t_broke", null, "boom"],
    ["input", "question", "t_asks", null, "Tag it?"],
    ["decision", "thread", "t_decision", null, "Pick one."],
    ["result", "thread", "t_result", null, "Done."]
  ]);
});

test("each entry is keyed by what it is about: two workers of one thread never share a key", () => {
  const keys = attentionEntries([thread("thr_a")], [
    worker("a", { asking: true, question: "A?" }), worker("b", { asking: true, question: "B?" })
  ], ["Now?"]).map((e) => e.key);
  expect(keys).toEqual(["agent:agent:input", "worker:a:input", "worker:b:input"]);
});
