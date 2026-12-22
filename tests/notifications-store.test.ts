import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initializeNotificationsSchema } from "../src/server/modules/notifications/schema.js";
import { NotificationStore } from "../src/server/modules/notifications/notification-store.js";

// Every notice Mandate sends is kept for a while: which matter it is about,
// what it said, and what each channel did with it, so a repeat, an
// escalation or a withdrawal still works after a restart.

const T0 = new Date("2026-11-02T10:00:00.000Z");

function storeAt(clock: { now: Date }) {
  const db = new Database(":memory:");
  initializeNotificationsSchema(db);
  return { db, store: new NotificationStore(db, () => clock.now) };
}

const notice = (matterKey = "thread:thr_a") => ({ matterKey, source: "agent" as const, level: "needs_you" as const, title: "Login fix needs your call", body: "The manager asks.", link: "/threads/thr_a" });

test("insert then latestOpen returns it until seen, settled or superseded", () => {
  const clock = { now: T0 };
  const { store } = storeAt(clock);
  const first = store.insert(notice());
  expect(first.id).toMatch(/^ntf_/);
  expect(store.latestOpen("thread:thr_a")?.id).toBe(first.id);
  expect(store.markSeen("thread:thr_a", T0.toISOString())).toEqual([first.id]);
  expect(store.latestOpen("thread:thr_a")).toBeNull();

  const second = store.insert(notice());
  store.markSettled("thread:thr_a", T0.toISOString());
  expect(store.latestOpen("thread:thr_a")).toBeNull();

  const third = store.insert(notice());
  const fourth = store.insert(notice());
  store.supersede(third.id, fourth.id);
  expect(store.latestOpen("thread:thr_a")?.id).toBe(fourth.id);
  expect(store.openMatters().map((row) => row.id)).toEqual([fourth.id]);
  expect(second.id).not.toBe(first.id);
});

test("a send is kept per channel and its state can change", () => {
  const clock = { now: T0 };
  const { store } = storeAt(clock);
  const row = store.insert(notice());
  store.recordSend(row.id, "nch_phone", { state: "sent", ref: "7", error: null });
  store.recordSend(row.id, "nch_phone", { state: "withdrawn", ref: "7", error: null });
  store.recordSend(row.id, "nch_team", { state: "failed", ref: null, error: "Forbidden: bot was blocked by the user" });
  expect(store.sendsOf(row.id).map((send) => [send.channelId, send.state, send.ref, send.error])).toEqual([
    ["nch_phone", "withdrawn", "7", null],
    ["nch_team", "failed", null, "Forbidden: bot was blocked by the user"]
  ]);
});
