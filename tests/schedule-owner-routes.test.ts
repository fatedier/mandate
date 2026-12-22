import { expect, test } from "bun:test";
import { Hono } from "hono";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { tempDir } from "./helpers/temp.js";
import { waitUntil } from "./helpers/wait.js";
import { ScheduleStore } from "../src/server/modules/schedules/schedule-store.js";
import { ScheduleManager, type ScheduleClock, type ScheduleRunResult } from "../src/server/modules/schedules/schedule-manager.js";
import { schedulesModule } from "../src/server/modules/schedules/module.js";
import { API_PATHS } from "../src/shared/api-contracts.js";
import type { AppDeps } from "../src/server/app/deps.js";
import type { AgentSseEmitter } from "../src/server/modules/sse/sse-events.js";

// The owner's controls on the On duty page: pause, resume and run a check
// now, each told to the personal agent as a note that does not wake it; and a duty
// thread put in or taken out of the sidebar.

const START = Date.parse("2026-11-05T08:20:00.000Z");
const MIN = 60_000;
const QUIET = '{"wake":false}';

function setup(over: { disabled?: boolean } = {}) {
  const env = freshStoresEnv("md-sched-owner-");
  const store = new ScheduleStore(env.store.db);
  let now = START;
  const timers: Array<{ at: number; cb: () => void; done: boolean }> = [];
  const clock: ScheduleClock = {
    now: () => now, setInterval: () => 0, clearInterval: () => {},
    setTimeout: (cb, ms) => { const t = { at: now + ms, cb, done: false }; timers.push(t); return t; },
    clearTimeout: (h) => { (h as { done: boolean }).done = true; }
  };
  let script: () => Partial<ScheduleRunResult> | Promise<Partial<ScheduleRunResult>> = () => ({ stdout: QUIET });
  let busy = false;
  const told: string[] = [];
  const noted: string[] = [];
  const woke: string[] = [];
  const changed: string[] = [];
  const manager = new ScheduleManager({
    store, agentStore: env.agentStore, dataDir: tempDir("md-sched-owner-data-"), disabled: over.disabled ?? false, clock,
    sse: { emit: () => {} } as unknown as AgentSseEmitter,
    onWake: (threadId) => { woke.push(threadId); return `wake-${woke.length}`; },
    isThreadBusy: () => busy,
    tellAgent: (text) => { told.push(text); },
    noteAgent: (text) => { noted.push(text); },
    onScheduleChanged: (threadId) => { changed.push(threadId); },
    openDutyThread: (target) => ({ threadId: "newTitle" in target ? env.agentStore.createManagerThread(target.newTitle).id : target.threadId }),
    runner: { run: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false, ...(await script()) }) }
  });
  const app = new Hono();
  schedulesModule.mountRoutes!(app, { deps: { schedules: manager } as unknown as AppDeps, upgradeWebSocket: (() => {}) as never });
  const post = async (path: string) => { const res = await app.request(path, { method: "POST" }); return { status: res.status, body: await res.json() as Record<string, unknown> }; };
  return {
    env, store, manager, app, told, noted, woke, changed, post,
    setBusy: (value: boolean) => { busy = value; },
    script: (fn: typeof script) => { script = fn; },
    advance: (ms: number) => { now += ms; for (const t of timers) if (!t.done && t.at <= now) { t.done = true; t.cb(); } }
  };
}

async function activeSchedule(s: ReturnType<typeof setup>) {
  const made = await s.manager.create({ name: "greenhouse daily check", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "Watch the greenhouse.", thread: { newTitle: "greenhouse watch" } });
  if (!("schedule" in made)) throw new Error(`not created: ${JSON.stringify(made)}`);
  await s.manager.settled();
  s.told.length = 0;
  return made.schedule;
}

test("pausing from the page pauses the schedule and tells the personal agent quietly", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  const r = await s.post(API_PATHS.schedulePause(sch.id));
  expect(r.status).toBe(200);
  expect(r.body.schedule).toMatchObject({ status: "paused", pausedReason: "Paused by the user on the On duty page" });
  expect(s.noted).toEqual(['[Schedule] The user paused "greenhouse daily check" from the On duty page.']);
  expect([s.told, s.woke]).toEqual([[], []]);
  s.manager.dispose();
});

test("run now on a slow check answers running; a second press is refused", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  s.advance(5 * MIN);
  let release!: (v: Partial<ScheduleRunResult>) => void;
  s.script(() => new Promise((r) => { release = r; }));
  const first = s.manager.ownerRunNow(sch.id);
  await Bun.sleep(0);
  const second = await s.post(API_PATHS.scheduleRun(sch.id));
  expect(second).toEqual({ status: 409, body: { error: expect.any(String), code: "running" } });
  release({ stdout: QUIET });
  expect(await first).toMatchObject({ schedule: { id: sch.id } });
  s.manager.dispose();
});

test("a check still running after 5 s answers running, well inside the server's 10 s; its result follows", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  s.advance(5 * MIN);
  let release!: (v: Partial<ScheduleRunResult>) => void;
  s.script(() => new Promise((r) => { release = r; }));
  const pending = s.post(API_PATHS.scheduleRun(sch.id));
  await Bun.sleep(0);
  s.advance(5_000);
  expect(await pending).toEqual({ status: 202, body: { status: "running" } });
  expect(s.noted).toEqual(['[Schedule] The user ran "greenhouse daily check" now from the On duty page.']);
  release({ stdout: QUIET });
  await waitUntil(() => s.store.runs(sch.id, 1)[0]?.outcome === "manual_quiet" || null, { timeout: 2000, label: "the check's result" });
  s.manager.dispose();
});

test("each refusal has its code, and none tells the personal agent", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  expect(await s.post(API_PATHS.scheduleRun("sch_none"))).toEqual({ status: 404, body: { error: expect.any(String), code: "missing" } });
  s.manager.pause({ id: sch.id }, "x");
  expect((await s.post(API_PATHS.scheduleRun(sch.id))).body).toMatchObject({ code: "paused" });
  s.env.agentStore.archiveThread(sch.threadId);
  expect(await s.post(API_PATHS.scheduleResume(sch.id))).toEqual({ status: 409, body: { error: expect.any(String), code: "archived" } });
  expect(s.noted).toStrictEqual([]);
  s.manager.dispose();
  const off = setup({ disabled: true });
  off.store.insert({ threadId: off.env.agentStore.createManagerThread("t").id, name: "n", cron: "0 9 * * *", timezone: "UTC", checkScript: "c", checkTimeoutMs: 60_000, brief: "b", status: "active", nextDueAt: null }, new Date(START).toISOString());
  const id = off.store.all()[0]!.id;
  expect((await off.post(API_PATHS.scheduleRun(id))).body).toMatchObject({ code: "off" });
  off.manager.dispose();
});

test("a duty thread goes in and out of the sidebar; an ordinary thread cannot", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  s.store.ensureDutyThread(sch.threadId, "investigate", "/tmp/n", new Date(START).toISOString());
  s.changed.length = 0;
  const put = await s.app.request(API_PATHS.dutySidebar(sch.threadId), { method: "PUT" });
  expect([put.status, await put.json()]).toEqual([200, { ok: true }]);
  expect(s.store.sidebarAddedAt(sch.threadId)).toBe(new Date(START).toISOString());
  expect(s.changed).toEqual([sch.threadId]);
  const del = await s.app.request(API_PATHS.dutySidebar(sch.threadId), { method: "DELETE" });
  expect(del.status).toBe(200);
  expect(s.store.sidebarAddedAt(sch.threadId)).toBeNull();
  const ordinary = s.env.agentStore.createManagerThread("Release 3.21").id;
  expect((await s.app.request(API_PATHS.dutySidebar(ordinary), { method: "PUT" })).status).toBe(404);
  // Its last schedule deleted, it is no longer on duty: no sidebar for it.
  s.manager.delete(sch.id);
  expect((await s.app.request(API_PATHS.dutySidebar(sch.threadId), { method: "PUT" })).status).toBe(404);
  s.manager.dispose();
});

test("a check the owner ran, cut off by a change while it ran, says it changed, not that one is running", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  s.advance(5 * MIN);
  let release!: (v: Partial<ScheduleRunResult>) => void;
  s.script(() => new Promise((r) => { release = r; }));
  const first = s.manager.ownerRunNow(sch.id);
  await Bun.sleep(0);
  // Paused and resumed while its check runs: that check no longer counts.
  s.manager.ownerPause(sch.id);
  s.manager.ownerResume(sch.id);
  release({ stdout: QUIET });
  expect(await first).toEqual({ error: expect.stringContaining("changed while its check ran"), code: "changed" });
  s.manager.dispose();
});

test("GET /api/schedules/wakes returns recent woken and failed checks, honors limit, and reports 24h coverage", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  const t1 = new Date(START + 10 * MIN).toISOString();
  const t2 = new Date(START + 20 * MIN).toISOString();
  const t3 = new Date(START + 30 * MIN).toISOString();
  s.advance(40 * MIN);
  s.store.recordRun({ scheduleId: sch.id, threadId: sch.threadId, dueAt: t1, startedAt: t1, finishedAt: t1, outcome: "quiet", exitCode: 0, durationMs: 50, line: "", missed: 0 });
  s.store.recordRun({ scheduleId: sch.id, threadId: sch.threadId, dueAt: t2, startedAt: t2, finishedAt: t2, outcome: "woke", exitCode: 0, durationMs: 120, line: "new alert", missed: 0 });
  s.store.recordRun({ scheduleId: sch.id, threadId: sch.threadId, dueAt: t3, startedAt: t3, finishedAt: t3, outcome: "failed", exitCode: 1, durationMs: 300, line: "script error", missed: 0 });

  const allRes = await s.app.request(API_PATHS.dutyWakes());
  expect(allRes.status).toBe(200);
  const allBody = await allRes.json() as { events: Array<{ outcome: string; line: string }>; complete24h: boolean; coveredSince: string | null };
  expect(allBody.complete24h).toBe(true);
  expect(allBody.coveredSince).toBeNull();
  expect(allBody.events.map((e) => [e.outcome, e.line])).toEqual([
    ["failed", "script error"],
    ["woke", "new alert"]
  ]);

  const limitedRes = await s.app.request(API_PATHS.dutyWakes({ limit: 1 }));
  expect(limitedRes.status).toBe(200);
  const limitedBody = await limitedRes.json() as { events: Array<{ outcome: string }>; complete24h: boolean; coveredSince: string | null };
  expect(limitedBody.events.map((e) => e.outcome)).toEqual(["failed"]);
  expect(limitedBody.complete24h).toBe(false);
  expect(limitedBody.coveredSince).toBe(t3);
  s.manager.dispose();
});

test("ScheduleManager links delivered wakes to runs so a queued check while busy never steals the running turn's report", async () => {
  const s = setup();
  const schA = await activeSchedule(s);
  const madeB = await s.manager.create({
    name: "greenhouse second check", cron: "5 9 * * *", timezone: "UTC", check: "c", brief: "Second watch.",
    thread: { threadId: schA.threadId }
  });
  if (!("schedule" in madeB)) throw new Error(`not created: ${JSON.stringify(madeB)}`);
  await s.manager.settled();
  const schB = madeB.schedule;

  // 10:00 — A wakes immediately (gets wake-1).
  s.advance(MIN);
  s.script(() => ({ stdout: JSON.stringify({ wake: true, message: "A alert" }) }));
  await s.manager.runNow(schA.id);
  const wakeIdA = `wake-${s.woke.length}`;

  // 10:01 — Thread is now busy running A's turn; B wakes and queues in pendingWakeJson.
  s.setBusy(true);
  s.advance(MIN);
  s.script(() => ({ stdout: JSON.stringify({ wake: true, message: "B alert" }) }));
  await s.manager.runNow(schB.id);

  // 10:02 — A's turn finishes and records "sent".
  s.advance(MIN);
  const replyA = s.env.agentStore.appendMessage({
    threadId: schA.threadId, role: "assistant", source: "self", wakeId: wakeIdA,
    content: { type: "assistant", text: "A reported" }
  });
  s.store.recordReport(replyA.id, schA.threadId, "sent", new Date(START + 3 * MIN).toISOString());

  expect(s.manager.recentWakes(10).events.map((e) => [e.line, e.reportOutcome])).toEqual([
    ["B alert", null],
    ["A alert", "sent"]
  ]);

  // 10:02:30 — Thread becomes idle; B drains and gets wake-2; 10:03 — B records "no_report".
  s.setBusy(false);
  s.advance(30_000);
  await s.manager.flushPendingWake(schA.threadId);
  const wakeIdB = `wake-${s.woke.length}`;
  s.advance(30_000);
  const replyB = s.env.agentStore.appendMessage({
    threadId: schA.threadId, role: "assistant", source: "self", wakeId: wakeIdB,
    content: { type: "assistant", text: "NO_REPORT" }
  });
  s.store.recordReport(replyB.id, schA.threadId, "no_report", new Date(START + 4 * MIN).toISOString());

  expect(s.manager.recentWakes(10).events.map((e) => [e.line, e.reportOutcome])).toEqual([
    ["B alert", "no_report"],
    ["A alert", "sent"]
  ]);
  s.manager.dispose();
});

test("ScheduleManager links pre-upgrade pending_wake_json entries lacking runIds even when drained over 4h later", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  const ranAt = new Date(START + MIN).toISOString();
  const runId = s.store.recordRun({
    scheduleId: sch.id, threadId: sch.threadId,
    dueAt: ranAt, startedAt: ranAt, finishedAt: ranAt,
    outcome: "woke", exitCode: 0, durationMs: 500, line: "legacy queued alert", missed: 0
  });
  // Persist a pre-upgrade pendingWakeJson entry without runIds.
  s.store.update(
    sch.id,
    { pendingWakeJson: JSON.stringify([{ key: "legacy-k", dueAt: ranAt, ranAt, missed: 0, message: "legacy queued alert", items: [], context: "" }]) },
    { at: ranAt }
  );

  // Drain 5 hours later (past the 4h finish-time fallback window), then record report.
  s.advance(5 * 60 * MIN);
  await s.manager.flushPendingWake(sch.threadId);
  const wakeId = `wake-${s.woke.length}`;
  const reply = s.env.agentStore.appendMessage({
    threadId: sch.threadId, role: "assistant", source: "self", wakeId,
    content: { type: "assistant", text: "Late delivered report" }
  });
  s.store.recordReport(reply.id, sch.threadId, "sent", new Date(START + 5 * 60 * MIN + 30_000).toISOString());

  expect(s.manager.recentWakes(10).events.map((e) => [e.id, e.reportOutcome])).toEqual([[runId, "sent"]]);
  s.manager.dispose();
});

test("ScheduleManager recovers legacy run link when retrying a pre-upgrade pendingMessageId over 4h later", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  const ranAt = new Date(START + MIN).toISOString();
  const runId = s.store.recordRun({
    scheduleId: sch.id, threadId: sch.threadId,
    dueAt: ranAt, startedAt: ranAt, finishedAt: ranAt,
    outcome: "woke", exitCode: 0, durationMs: 400, line: "pre-upgrade pending message", missed: 0
  });
  const pendingMsg = s.env.agentStore.appendMessage({
    threadId: sch.threadId, role: "user", source: "schedule",
    content: { type: "text", text: `[Mandate schedule check]\nschedule: ${sch.name} (id ${sch.id})\nmessage: pre-upgrade pending message` }
  });
  // Simulate pre-upgrade DB: pendingMessageId persisted, pendingWakeJson already cleared, trigger_message_id NULL.
  s.store.update(sch.id, { pendingMessageId: pendingMsg.id, pendingWakeJson: null }, { at: ranAt });

  // Retry 5h later, then record report.
  s.advance(5 * 60 * MIN);
  await s.manager.flushPendingWake(sch.threadId);
  const wakeId = `wake-${s.woke.length}`;
  const reply = s.env.agentStore.appendMessage({
    threadId: sch.threadId, role: "assistant", source: "self", wakeId,
    content: { type: "assistant", text: "Retried wake reported" }
  });
  s.store.recordReport(reply.id, sch.threadId, "sent", new Date(START + 5 * 60 * MIN + 30_000).toISOString());

  expect(s.manager.recentWakes(10).events.map((e) => [e.id, e.reportOutcome])).toEqual([[runId, "sent"]]);
  s.manager.dispose();
});

test("ScheduleManager preserves the oldest pre-upgrade run when coalescing >20 pending entries before delivery", async () => {
  const s = setup();
  const sch = await activeSchedule(s);
  s.setBusy(true);

  const legacyEntries: Array<Record<string, unknown>> = [];
  const legacyRunIds: number[] = [];
  for (let i = 0; i < 20; i++) {
    const at = new Date(START + (i + 1) * MIN).toISOString();
    const rid = s.store.recordRun({
      scheduleId: sch.id, threadId: sch.threadId,
      dueAt: at, startedAt: at, finishedAt: at,
      outcome: "woke", exitCode: 0, durationMs: 100, line: `legacy ${i}`, missed: 0
    });
    legacyRunIds.push(rid);
    legacyEntries.push({ key: `old-${i}`, dueAt: at, ranAt: at, missed: 0, message: `legacy ${i}`, items: [], context: "" });
  }
  s.store.update(sch.id, { pendingWakeJson: JSON.stringify(legacyEntries) }, { at: new Date(START + 21 * MIN).toISOString() });

  // 21st wake triggers withEntry() folding entry 0 into entry 1 while still busy.
  s.advance(25 * MIN);
  s.script(() => ({ stdout: JSON.stringify({ wake: true, message: "wake 21" }) }));
  await s.manager.runNow(sch.id);

  // Drain 5h later and report "sent" — the folded oldest legacy run must still link and get "sent".
  s.setBusy(false);
  s.advance(5 * 60 * MIN);
  await s.manager.flushPendingWake(sch.threadId);
  const wakeId = `wake-${s.woke.length}`;
  const reply = s.env.agentStore.appendMessage({
    threadId: sch.threadId, role: "assistant", source: "self", wakeId,
    content: { type: "assistant", text: "Coalesced batch reported" }
  });
  s.store.recordReport(reply.id, sch.threadId, "sent", new Date(START + 6 * 60 * MIN).toISOString());

  const wakes = s.manager.recentWakes(30).events;
  const oldest = wakes.find((e) => e.id === legacyRunIds[0]);
  expect(oldest?.reportOutcome).toBe("sent");
  s.manager.dispose();
});
