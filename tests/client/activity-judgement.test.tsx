import { afterAll, beforeAll, expect, test } from "bun:test";
import type { JudgementRecordDto } from "@shared/api-contracts";
import { JudgementBox } from "@/routes/activity/JudgementBox";
import { judgementOf } from "@/routes/activity/judgement";
import { aboutLine, answerLabel, answerMeaning, notUsedLine } from "@/routes/activity/ledger-copy";
import { mountAsync } from "../helpers/mount.js";

// A judgement's answer in Activity: a chip on its row, a card in its detail.
// The model's words (done, cannot, …) stay in its prompt; the screen names them.

// The times below read as UTC wherever the tests run.
let zone: string | undefined;
beforeAll(() => { zone = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone; process.env.TZ = "UTC"; });
afterAll(() => { process.env.TZ = zone; });

const NOW = Date.parse("2026-08-03T15:00:00.000Z");
const REQUEST: JudgementRecordDto = {
  options: ["done", "cannot", "working"],
  answer: "cannot",
  subject: { replySeq: 412, replyAt: "2026-08-03T14:05:00.000Z", handoffId: "hnd_qwerty1234", requestAt: "2026-08-03T13:50:00.000Z" },
  notUsed: "question_open"
};
const STOP: JudgementRecordDto = {
  options: ["decision", "result", "nothing"],
  answer: "decision",
  probabilities: { decision: 0.861, result: 0.09, nothing: 0.049 },
  subject: { replySeq: 77, replyAt: "2026-08-02T13:42:00.000Z" }
};
const REPEAT: JudgementRecordDto = {
  options: ["repeat", "new"],
  answer: "repeat",
  probabilities: { repeat: 0.93, new: 0.07 },
  subject: { memory: "Releases of alpha are cut every Friday.", similar: ["mem_asdf1234", "mem_zxcv5678"] }
};

// Memory repeat check: whether a memory extraction was about to store said
// anything the stored memories most like it did not.
test("a memory repeat check's choices, what each means, and the memory it was about", () => {
  expect(["repeat", "new"].map(answerLabel)).toEqual(["Already stored", "New"]);
  expect(["repeat", "new"].map(answerMeaning)).toEqual([
    "A stored memory already says what it says, so it was not stored.",
    "It says something no stored memory says, so it was stored."
  ]);
  expect(aboutLine(REPEAT.subject, NOW)).toBe("About the memory “Releases of alpha are cut every Friday.”, read beside 2 stored memories");
  expect(aboutLine({ memory: "Builds run nightly.", similar: ["mem_asdf1234"] }, NOW)).toBe("About the memory “Builds run nightly.”, read beside 1 stored memory");
  expect(judgementOf({ judgement: REPEAT })).toEqual(REPEAT);
  for (const subject of [{ memory: 3, similar: [] }, { memory: "x", similar: "mem_1" }, { memory: "x", similar: [1] }, { memory: "x" }]) {
    expect(judgementOf({ judgement: { ...REPEAT, subject } })).toBeNull();
  }
});

test("why an answer was not used, for each reason", () => {
  expect((["stopped", "newer_reply", "question_open", "newer_verdict", "archived", "memory_changed"] as const).map(notUsedLine)).toEqual([
    "Not used: the thread stopped first, and its stop ended the wait.",
    "Not used: a newer reply came first.",
    "Not used: the thread waits for the user's answer.",
    "Not used: a newer reply's answer is kept.",
    "Not used: the thread was archived.",
    "Not used: a memory it was read beside changed meanwhile, so it was stored."
  ]);
  expect(judgementOf({ judgement: { ...REPEAT, notUsed: "memory_changed" } })).toEqual({ ...REPEAT, notUsed: "memory_changed" });
});

test("a call's record is read only when it holds an answer among its choices and what it was about", () => {
  expect(judgementOf({ kind: "chat", judgement: REQUEST })).toEqual(REQUEST);
  expect(judgementOf({ judgement: STOP })).toEqual(STOP);
  for (const broken of [
    null, {}, { judgement: null }, { judgement: "done" },
    { judgement: { ...REQUEST, answer: "finished" } },
    { judgement: { ...REQUEST, options: "done" } },
    { judgement: { ...REQUEST, subject: { replySeq: "412", replyAt: "2026-08-03T14:05:00.000Z" } } },
    { judgement: { ...REQUEST, subject: null } }
  ]) expect(judgementOf(broken)).toBeNull();
  // A reason or odds this screen cannot read are left out; the answer stays.
  expect(judgementOf({ judgement: { ...REQUEST, notUsed: "later_on" } })).toEqual({ ...REQUEST, notUsed: undefined });
  expect(judgementOf({ judgement: { ...STOP, probabilities: { decision: "high" } } })).toEqual({ ...STOP, probabilities: undefined });
  for (const odds of [{ decision: 1.2, result: -0.2, nothing: 0 }, { decision: Number.NaN }, { decision: Infinity }]) {
    expect(judgementOf({ judgement: { ...STOP, probabilities: odds } })).toEqual({ ...STOP, probabilities: undefined });
  }
});

test("a choice with no odds of its own shows none, whatever its name", async () => {
  const odd: JudgementRecordDto = { options: ["constructor", "toString"], answer: "constructor", probabilities: { toString: 0.4 }, subject: STOP.subject };
  const { host } = await mountAsync(<JudgementBox record={odd} nowMs={NOW} />);
  expect(Array.from(host.querySelectorAll("[data-judgement-choice]")).map((c) => c.textContent)).toEqual(["constructor", "toString40%"]);
});
