import { expect, test } from "bun:test";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { ScheduleStore, type NewSchedule } from "../src/server/modules/schedules/schedule-store.js";

const AT = "2026-11-04T08:21:00.000Z";

function setup() {
  const env = freshStoresEnv("md-sched-store-");
  const store = new ScheduleStore(env.store.db);
  const thread = env.agentStore.createManagerThread("greenhouse watch");
  const input = (over: Partial<NewSchedule> = {}): NewSchedule => ({
    threadId: thread.id, name: "greenhouse daily check", cron: "0 9 * * *", timezone: "Asia/Singapore",
    checkScript: "echo '{\"wake\":false}'", checkTimeoutMs: 60_000, brief: "Watch the greenhouse.",
    status: "active", nextDueAt: "2026-11-05T01:00:00.000Z", ...over
  });
  return { env, store, thread, input };
}

test("an update against a stale revision changes nothing", () => {
  const s = setup();
  const row = s.store.insert(s.input(), AT);
  expect(s.store.update(row.id, { lastOutcome: "quiet" }, { at: AT, expectRevision: 0 })).toBe(true);
  expect(s.store.update(row.id, { lastOutcome: "woke" }, { at: AT, expectRevision: 0 })).toBe(false);
  expect(s.store.get(row.id)).toMatchObject({ lastOutcome: "quiet", revision: 1 });
});

test("recentOutcomesFor returns up to limit chronological check outcomes per schedule excluding test and skipped runs", () => {
  const s = setup();
  const a = s.store.insert(s.input({ name: "a" }), AT);
  const b = s.store.insert(s.input({ name: "b" }), AT);
  const add = (scheduleId: string, outcome: Parameters<typeof s.store.recordRun>[0]["outcome"]) =>
    s.store.recordRun({ scheduleId, threadId: s.thread.id, dueAt: AT, startedAt: AT, finishedAt: AT, outcome, exitCode: 0, durationMs: 1, line: "", missed: 0 });
  for (const o of ["test", "quiet", "woke", "skipped_overlap", "failed", "quiet", "manual_woke", "quiet", "woke", "failed"] as const) {
    add(a.id, o);
  }
  add(b.id, "manual_quiet");
  add(b.id, "skipped_floor");
  const got = s.store.recentOutcomesFor([a.id, b.id, "missing"], 6);
  expect(got.get(a.id)).toEqual(["failed", "quiet", "manual_woke", "quiet", "woke", "failed"]);
  expect(got.get(b.id)).toEqual(["manual_quiet"]);
  expect(got.has("missing")).toBe(false);
  expect(s.store.recentOutcomesFor([], 6).size).toBe(0);
});

test("recentWakes returns newest-first woke and failed runs for active threads with window-correlated report outcomes", () => {
  const s = setup();
  const activeSch = s.store.insert(s.input({ name: "sensors" }), AT);
  const archivedThread = s.env.agentStore.createManagerThread("archived duty");
  const archivedSch = s.store.insert(s.input({ threadId: archivedThread.id, name: "old check" }), AT);
  s.env.agentStore.archiveThread(archivedThread.id);

  const t = (iso: string) => iso;
  const addRun = (scheduleId: string, threadId: string, startedAt: string, finishedAt: string, outcome: Parameters<typeof s.store.recordRun>[0]["outcome"], line = "") =>
    s.store.recordRun({ scheduleId, threadId, dueAt: startedAt, startedAt, finishedAt, outcome, exitCode: outcome === "failed" ? 1 : 0, durationMs: 1200, line, missed: 0 });
  const addReport = (threadId: string, outcome: "sent" | "no_report" | "owner_note" | "told_by_wait", at: string) => {
    const msg = s.env.agentStore.appendMessage({ threadId, role: "assistant", source: "self", content: { type: "assistant", text: `reply ${at}` } });
    s.store.recordReport(msg.id, threadId, outcome, at);
  };

  // Excluded outcomes and archived thread run must never appear.
  addRun(activeSch.id, s.thread.id, t("2026-11-04T09:00:00.000Z"), t("2026-11-04T09:00:01.000Z"), "quiet", "all good");
  addRun(activeSch.id, s.thread.id, t("2026-11-04T09:05:00.000Z"), t("2026-11-04T09:05:01.000Z"), "manual_quiet");
  addRun(activeSch.id, s.thread.id, t("2026-11-04T09:10:00.000Z"), t("2026-11-04T09:10:01.000Z"), "test");
  addRun(archivedSch.id, archivedThread.id, t("2026-11-04T15:00:00.000Z"), t("2026-11-04T15:00:02.000Z"), "woke", "should be hidden");

  // Wake 1: 10:00 -> owner_note + sent in same window => priority picks "sent".
  addRun(activeSch.id, s.thread.id, t("2026-11-04T10:00:00.000Z"), t("2026-11-04T10:00:02.000Z"), "woke", "temp 42C");
  addReport(s.thread.id, "owner_note", t("2026-11-04T10:00:30.000Z"));
  addReport(s.thread.id, "sent", t("2026-11-04T10:01:00.000Z"));

  // Wake 2: 11:00 -> no_report at 11:01.
  addRun(activeSch.id, s.thread.id, t("2026-11-04T11:00:00.000Z"), t("2026-11-04T11:00:03.000Z"), "manual_woke", "manual alert");
  addReport(s.thread.id, "no_report", t("2026-11-04T11:01:00.000Z"));

  // Failed check at 11:30 -> reportOutcome must stay null even if a report happens later.
  addRun(activeSch.id, s.thread.id, t("2026-11-04T11:30:00.000Z"), t("2026-11-04T11:30:05.000Z"), "failed", "exit 1: ETIMEDOUT");

  // Wake 3: 12:00 -> report recorded >4h later (16:05) must NOT attach.
  addRun(activeSch.id, s.thread.id, t("2026-11-04T12:00:00.000Z"), t("2026-11-04T12:00:01.000Z"), "woke", "stale check");
  addReport(s.thread.id, "sent", t("2026-11-04T16:05:00.000Z"));

  const nowMs = Date.parse("2026-11-04T17:00:00.000Z");
  const wakes = s.store.recentWakes(10, nowMs);
  expect(wakes.complete24h).toBe(true);
  expect(wakes.coveredSince).toBeNull();
  expect(wakes.events.map((w) => ({
    startedAt: w.startedAt,
    outcome: w.outcome,
    reportOutcome: w.reportOutcome,
    line: w.line,
    threadTitle: w.threadTitle,
    scheduleName: w.scheduleName
  }))).toEqual([
    { startedAt: "2026-11-04T12:00:00.000Z", outcome: "woke", reportOutcome: null, line: "stale check", threadTitle: "greenhouse watch", scheduleName: "sensors" },
    { startedAt: "2026-11-04T11:30:00.000Z", outcome: "failed", reportOutcome: null, line: "exit 1: ETIMEDOUT", threadTitle: "greenhouse watch", scheduleName: "sensors" },
    { startedAt: "2026-11-04T11:00:00.000Z", outcome: "manual_woke", reportOutcome: "no_report", line: "manual alert", threadTitle: "greenhouse watch", scheduleName: "sensors" },
    { startedAt: "2026-11-04T10:00:00.000Z", outcome: "woke", reportOutcome: "sent", line: "temp 42C", threadTitle: "greenhouse watch", scheduleName: "sensors" }
  ]);

  // Capping within the last 24h marks complete24h false with the oldest covered timestamp.
  const truncated = s.store.recentWakes(2, nowMs);
  expect(truncated.events).toHaveLength(2);
  expect(truncated.complete24h).toBe(false);
  expect(truncated.coveredSince).toBe("2026-11-04T11:30:00.000Z");

  // Once >24h after the excluded run, the 2-event slice still covers the full 24h window.
  const completeLater = s.store.recentWakes(2, Date.parse("2026-11-05T11:15:00.000Z"));
  expect(completeLater.complete24h).toBe(true);
  expect(completeLater.coveredSince).toBeNull();

  expect(s.store.recentWakes(0, nowMs)).toEqual({ events: [], complete24h: true, coveredSince: null });
});

test("recentWakes attributes reports by delivered wake and trigger seq even when a second check queues while busy", () => {
  const s = setup();
  const schA = s.store.insert(s.input({ name: "check-a" }), AT);
  const schB = s.store.insert(s.input({ name: "check-b" }), AT);

  // 10:00 — A fires and delivers immediately (trigger msg seq 1, wake W_A).
  const runA = s.store.recordRun({
    scheduleId: schA.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:00:00.000Z", finishedAt: "2026-11-04T10:00:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "A triggered", missed: 0
  });
  const trigA = s.env.agentStore.appendMessage({ threadId: s.thread.id, role: "user", source: "schedule", content: { type: "text", text: "wake A" } });
  s.store.linkWakeDelivery([runA], { triggerMessageId: trigA.id, wakeId: "wake_a" });

  // 10:01 — B fires while A's turn is still running, so B stays queued in pending_wake_json.
  const runB = s.store.recordRun({
    scheduleId: schB.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:01:00.000Z", startedAt: "2026-11-04T10:01:00.000Z", finishedAt: "2026-11-04T10:01:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "B triggered", missed: 0
  });
  s.store.update(schB.id, { pendingWakeJson: JSON.stringify([{ key: "k1", dueAt: "2026-11-04T10:01:00.000Z", ranAt: "2026-11-04T10:01:00.000Z", missed: 0, message: "B triggered", items: [], context: "", runIds: [runB] }]) }, { at: "2026-11-04T10:01:01.000Z" });

  // 10:02 — A's turn finishes and reports "sent". B is still queued and must NOT claim A's report.
  const replyA = s.env.agentStore.appendMessage({ threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_a", content: { type: "assistant", text: "A report" } });
  s.store.recordReport(replyA.id, s.thread.id, "sent", "2026-11-04T10:02:00.000Z");

  const mid = s.store.recentWakes(10, Date.parse("2026-11-04T10:02:10.000Z"));
  expect(mid.events.map((e) => [e.id, e.reportOutcome])).toEqual([
    [runB, null],
    [runA, "sent"]
  ]);

  // 10:02:30 — B delivers after A settled; 10:03 — B finishes with NO_REPORT.
  const trigB = s.env.agentStore.appendMessage({ threadId: s.thread.id, role: "user", source: "schedule", content: { type: "text", text: "wake B" } });
  s.store.linkWakeDelivery([runB], { triggerMessageId: trigB.id, wakeId: "wake_b" });
  s.store.update(schB.id, { pendingWakeJson: null }, { at: "2026-11-04T10:02:30.000Z" });
  const replyB = s.env.agentStore.appendMessage({ threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_b", content: { type: "assistant", text: "NO_REPORT" } });
  s.store.recordReport(replyB.id, s.thread.id, "no_report", "2026-11-04T10:03:00.000Z");

  const after = s.store.recentWakes(10, Date.parse("2026-11-04T10:04:00.000Z"));
  expect(after.events.map((e) => [e.id, e.reportOutcome])).toEqual([
    [runB, "no_report"],
    [runA, "sent"]
  ]);
});

test("recentWakes preserves report attribution across an empty-reply retry ask", () => {
  const s = setup();
  const sch = s.store.insert(s.input({ name: "retry-check" }), AT);

  const runId = s.store.recordRun({
    scheduleId: sch.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:00:00.000Z", finishedAt: "2026-11-04T10:00:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "alert", missed: 0
  });
  const trig = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "schedule",
    content: { type: "text", text: "schedule trigger" }
  });
  s.store.linkWakeDelivery([runId], { triggerMessageId: trig.id, wakeId: "wake_1" });

  // First turn produces an empty reply, so createDutyReports posts a retry ask
  // with source="schedule" and metadata.dutyEmptyReply=true.
  s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_1",
    content: { type: "assistant", text: "" }
  });
  s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "schedule",
    content: { type: "text", text: "Please report.", metadata: { dutyEmptyReply: true } }
  });

  // Follow-up wake replies with the actual report under a different wakeId.
  const retryReply = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_2",
    content: { type: "assistant", text: "Actual report after empty reply." }
  });
  s.store.recordReport(retryReply.id, s.thread.id, "sent", "2026-11-04T10:02:00.000Z");

  const got = s.store.recentWakes(10, Date.parse("2026-11-04T10:03:00.000Z"));
  expect(got.events.map((e) => [e.id, e.reportOutcome])).toEqual([[runId, "sent"]]);
});

test("recentWakes does not attribute an unrelated later owner turn's owner_note to an earlier schedule wake", () => {
  const s = setup();
  const sch = s.store.insert(s.input({ name: "owner-boundary-check" }), AT);

  // 10:00 — Schedule wake runs and fails before producing any reply (no report row recorded).
  const runId = s.store.recordRun({
    scheduleId: sch.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:00:00.000Z", finishedAt: "2026-11-04T10:00:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "alert", missed: 0
  });
  const trig = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "schedule",
    content: { type: "text", text: "schedule trigger" }
  });
  s.store.linkWakeDelivery([runId], { triggerMessageId: trig.id, wakeId: "wake_sched" });

  // 11:00 — Owner starts an unrelated turn in the same thread; assistant replies and records owner_note.
  s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "user",
    content: { type: "text", text: "Hey, quick question" }
  });
  const ownerReply = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_owner",
    content: { type: "assistant", text: "Sure, here is the answer." }
  });
  s.store.recordReport(ownerReply.id, s.thread.id, "owner_note", "2026-11-04T11:01:00.000Z");

  const got = s.store.recentWakes(10, Date.parse("2026-11-04T11:05:00.000Z"));
  expect(got.events.map((e) => [e.id, e.reportOutcome])).toEqual([[runId, null]]);
});

test("recentWakes preserves report attribution across a relayed personal-agent follow-up", () => {
  const s = setup();
  const sch = s.store.insert(s.input({ name: "relay-check" }), AT);

  const runId = s.store.recordRun({
    scheduleId: sch.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:00:00.000Z", finishedAt: "2026-11-04T10:00:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "relay alert", missed: 0
  });
  const trig = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "schedule",
    content: { type: "text", text: "schedule trigger" }
  });
  s.store.linkWakeDelivery([runId], { triggerMessageId: trig.id, wakeId: "wake_sched_1" });

  // Relayed personal-agent follow-up carries a RelayMarker object, not boolean true.
  s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "user",
    content: { type: "text", text: "Check bed #2 too.", relay: { by: "personal", spoken: false, handoffId: "h_1" } }
  });
  const followUpReply = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_sched_2",
    content: { type: "assistant", text: "Checked bed #2; reporting." }
  });
  s.store.recordReport(followUpReply.id, s.thread.id, "sent", "2026-11-04T10:02:00.000Z");

  const got = s.store.recentWakes(10, Date.parse("2026-11-04T10:03:00.000Z"));
  expect(got.events.map((e) => [e.id, e.reportOutcome])).toEqual([[runId, "sent"]]);
});

test("recentWakes excludes legacy pending_wake_json entries lacking runIds so they cannot steal an earlier wake's report", () => {
  const s = setup();
  const schA = s.store.insert(s.input({ name: "legacy-a" }), AT);
  const schB = s.store.insert(s.input({ name: "legacy-b" }), AT);

  // Legacy pre-upgrade runs without trigger_message_id / wake_id.
  const runA = s.store.recordRun({
    scheduleId: schA.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:00:00.000Z", finishedAt: "2026-11-04T10:00:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "A triggered", missed: 0
  });
  const runB = s.store.recordRun({
    scheduleId: schB.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:01:00.000Z", startedAt: "2026-11-04T10:01:00.000Z", finishedAt: "2026-11-04T10:01:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "B queued legacy", missed: 0
  });
  // Legacy pending_wake_json without runIds (only ranAt).
  s.store.update(
    schB.id,
    { pendingWakeJson: JSON.stringify([{ key: "old-k", dueAt: "2026-11-04T10:01:00.000Z", ranAt: "2026-11-04T10:01:00.000Z", missed: 0, message: "B queued legacy", items: [], context: "" }]) },
    { at: "2026-11-04T10:01:01.000Z" }
  );

  // A finishes and reports at 10:02; legacy queued B must stay null while A receives "sent".
  const replyA = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self",
    content: { type: "assistant", text: "A reported" }
  });
  s.store.recordReport(replyA.id, s.thread.id, "sent", "2026-11-04T10:02:00.000Z");

  const got = s.store.recentWakes(10, Date.parse("2026-11-04T10:03:00.000Z"));
  expect(got.events.map((e) => [e.id, e.reportOutcome])).toEqual([
    [runB, null],
    [runA, "sent"]
  ]);
});

test("recentWakes upgrades an initial NO_REPORT when a follow-up turn in the same round reports sent", () => {
  const s = setup();
  const sch = s.store.insert(s.input({ name: "worker-follow-up" }), AT);

  const runId = s.store.recordRun({
    scheduleId: sch.id, threadId: s.thread.id,
    dueAt: "2026-11-04T10:00:00.000Z", startedAt: "2026-11-04T10:00:00.000Z", finishedAt: "2026-11-04T10:00:01.000Z",
    outcome: "woke", exitCode: 0, durationMs: 1000, line: "worker wake", missed: 0
  });
  const trig = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "user", source: "schedule",
    content: { type: "text", text: "schedule trigger" }
  });
  s.store.linkWakeDelivery([runId], { triggerMessageId: trig.id, wakeId: "wake_initial" });

  // Initial turn ends with NO_REPORT while worker is still running.
  const firstReply = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_initial",
    content: { type: "assistant", text: "NO_REPORT" }
  });
  s.store.recordReport(firstReply.id, s.thread.id, "no_report", "2026-11-04T10:01:00.000Z");

  // Worker completes and follow-up turn (new wakeId, same bounded round) reports "sent".
  const followUpReply = s.env.agentStore.appendMessage({
    threadId: s.thread.id, role: "assistant", source: "self", wakeId: "wake_followup",
    content: { type: "assistant", text: "Worker finished; here is the report." }
  });
  s.store.recordReport(followUpReply.id, s.thread.id, "sent", "2026-11-04T10:05:00.000Z");

  const got = s.store.recentWakes(10, Date.parse("2026-11-04T10:06:00.000Z"));
  expect(got.events.map((e) => [e.id, e.reportOutcome])).toEqual([[runId, "sent"]]);
});
