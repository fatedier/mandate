import { expect, test } from "bun:test";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { recordingInbox } from "./helpers/upward-inbox.js";
import { ScheduleStore } from "../src/server/modules/schedules/schedule-store.js";
import { createDutyReports } from "../src/server/modules/schedules/duty-reports.js";
import type { ThreadStop } from "../src/shared/thread-dot.js";
import type { DutyReportOutcome } from "../src/shared/api/schedules.js";

const AT = "2026-11-06T01:31:00.000Z";

function setup(opts: { tasksOf?: (threadId: string) => Array<{ id: string; title: string }> } = {}) {
  const env = freshStoresEnv("md-duty-reports-");
  const store = new ScheduleStore(env.store.db);
  const duty = env.agentStore.createManagerThread("greenhouse watch");
  store.insert({ threadId: duty.id, name: "greenhouse daily check", cron: "0 9 * * *", timezone: "UTC", checkScript: "c", checkTimeoutMs: 60_000, brief: "b", status: "active", nextDueAt: null }, AT);
  store.ensureDutyThread(duty.id, "investigate", "/tmp/notes", AT);
  const personal = env.agentStore.getOrCreatePersonalThread();
  const { inbox, wakes } = recordingInbox(env.agentStore);
  let stop: ThreadStop | null = "stopped";
  let waits = 0;
  const recorded: Array<[string, DutyReportOutcome]> = [];
  const reports = createDutyReports({
    store, agentStore: env.agentStore, workersStore: env.workers, inbox,
    stopOf: () => stop,
    waitsOn: () => waits,
    agentName: () => "Juno",
    onRecorded: (_threadId, messageId, outcome) => { recorded.push([messageId, outcome]); },
    now: () => AT,
    ...(opts.tasksOf ? { tasksOf: opts.tasksOf } : {})
  });
  const reply = (text: string) => env.agentStore.appendMessage({ threadId: duty.id, role: "assistant", source: "self", content: { type: "assistant", text, toolCalls: [] } });
  const told = () => env.store.db.prepare("select content, trigger_turn from agent_mailbox where thread_id = ? order by rowid").all(personal.id) as Array<{ content: string; trigger_turn: number }>;
  const notes = () => env.agentStore.getActiveMessages(personal.id).filter((m) => m.source === "thread-notice");
  const asked = () => env.store.db.prepare("select source, content from agent_mailbox where thread_id = ? order by rowid").all(duty.id) as Array<{ source: string; content: string }>;
  /** The duty thread's mail lands, as its next turn starts. */
  const land = () => {
    const wake = env.agentStore.createWake({ threadId: duty.id, reason: "schedule", triggerMessageId: null, metadata: null });
    env.agentStore.drainMailboxToMessages(duty.id, wake.id);
    env.agentStore.finishWake(wake.id, "finished");
  };
  return {
    env, store, duty, personal, reports, reply, told, notes, wakes, recorded, asked, land,
    set: (o: { stop?: ThreadStop | null; waits?: number }) => {
      if (o.stop !== undefined) stop = o.stop;
      if (o.waits !== undefined) waits = o.waits;
    }
  };
}

const textOf = (content: string) => (JSON.parse(content) as { text: string }).text;

test("settling twice tells once; nothing while not stopped or after a newer word", () => {
  const s = setup();
  s.reply("first");
  s.set({ stop: null });
  s.reports.noteSettled(s.duty.id);
  expect(s.told()).toStrictEqual([]);
  s.set({ stop: "stopped" });
  s.env.agentStore.appendMessage({ threadId: s.duty.id, role: "user", source: "user", content: { type: "text", text: "wait" } });
  s.reports.noteSettled(s.duty.id);
  expect(s.told()).toStrictEqual([]);
  s.reply("second");
  s.reports.noteSettled(s.duty.id);
  s.reports.noteSettled(s.duty.id);
  // The owner's "wait" made the round theirs: told once, as their note.
  expect([s.told().length, s.notes().length]).toStrictEqual([0, 1]);
  expect(s.recorded.map(([, outcome]) => outcome)).toStrictEqual(["owner_note"]);
});

test("a turn that stopped repeating a failing call names that stop as its error", () => {
  const s = setup();
  s.reply("Reading the sensors.");
  const wake = s.env.agentStore.createWake({ threadId: s.duty.id, reason: "schedule", triggerMessageId: null, metadata: null });
  s.env.agentStore.finishWake(wake.id, "stuck", "Stopped: the same call failed 5 times.");
  s.set({ stop: "failed" });
  s.reports.noteSettled(s.duty.id);
  expect(textOf(s.told()[0]!.content)).toContain("its round failed.\nLast error: Stopped: the same call failed 5 times.\n");
});

test("a failed round with no new reply is told once", () => {
  const s = setup();
  s.reply("earlier report");
  s.reports.noteSettled(s.duty.id);
  expect(s.told()).toHaveLength(1);
  s.env.agentStore.appendMessage({ threadId: s.duty.id, role: "user", source: "wake-failure", content: { type: "text", text: "the model was unreachable" } });
  s.set({ stop: "failed" });
  s.reports.noteSettled(s.duty.id);
  s.reports.noteSettled(s.duty.id);
  const told = s.told();
  expect(told).toHaveLength(2);
  expect(textOf(told[1]!.content)).toContain("its round failed.");
});

test("an empty reply to the ask is no report, and is not asked about again", () => {
  const s = setup();
  s.reply("");
  s.reports.noteSettled(s.duty.id);
  s.land();
  const again = s.reply("");
  s.reports.noteSettled(s.duty.id);
  s.reports.noteSettled(s.duty.id);
  expect(s.asked()).toHaveLength(1);
  expect(s.told()).toStrictEqual([]);
  expect(s.recorded).toStrictEqual([[again.id, "no_report"]]);
});
