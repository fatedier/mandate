import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Config, NotificationChannelConfig } from "../src/server/config.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import type { PresenceReport } from "../src/shared/api/notifications.js";
import { initializeNotificationsSchema } from "../src/server/modules/notifications/schema.js";
import { NotificationStore } from "../src/server/modules/notifications/notification-store.js";
import { PresenceBook } from "../src/server/modules/notifications/presence.js";
import { NotificationService, type NotifyRequest } from "../src/server/modules/notifications/notification-service.js";
import { SSE_EVENTS } from "../src/shared/api-contracts.js";
import type { ChannelContext, ChannelKind, OutgoingNotification, SendOutcome } from "../src/server/modules/notifications/channel-kind.js";
import { telegramKind, telegramText } from "../src/server/modules/notifications/channels/telegram.js";
// The service decides, for each notice, where it goes now and later, sends
// it, and takes it back when the user has seen it or the matter is settled.

const T0 = new Date("2026-11-02T10:00:00.000Z");
const TOKEN = "000000:example-token";

const phone: NotificationChannelConfig = {
  id: "nch_phone", kind: "telegram", name: "Phone", enabled: true, includeText: true,
  values: { botToken: TOKEN, chatId: "424242", botName: "@mandate_example_bot" }
};

type TelegramCall = { method: string; body: Record<string, unknown> };

/** A Bot API call of the kind below; "already so" answers count as done. */
async function botCall(ctx: ChannelContext, channel: NotificationChannelConfig, method: string, body: Record<string, unknown>, ref: string): Promise<SendOutcome> {
  const response = await ctx.http.fetch(`${ctx.config.telegramApiBase}/bot${channel.values.botToken}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
  });
  const json = await response.json() as { ok?: boolean; description?: string };
  if (json.ok) return { ok: true, ref };
  const error = json.description ?? `Telegram answered ${response.status}`;
  return /message is not modified|message to delete not found|message can't be deleted/i.test(error) ? { ok: true, ref } : { ok: false, error };
}
const messageId = (ref: string) => Number(ref.slice(ref.lastIndexOf(":") + 1));

/** A channel that can change and take back what it sent, a capability a
 *  kind may have (Telegram keeps every message, so it has neither): the
 *  service's rules for such a channel are tested through this one, over the
 *  same fake Bot API. */
const takesBack: ChannelKind = {
  ...telegramKind,
  replace: (ctx, channel, ref, notice: OutgoingNotification) =>
    botCall(ctx, channel, "editMessageText", { chat_id: channel.values.chatId, message_id: messageId(ref), text: telegramText(notice), parse_mode: "HTML" }, ref),
  withdraw: (ctx, channel, ref) => botCall(ctx, channel, "deleteMessage", { chat_id: channel.values.chatId, message_id: messageId(ref) }, ref)
};

function harness(options: { channels?: NotificationChannelConfig[]; desktopApp?: boolean; db?: Database; telegram?: (call: TelegramCall) => { status?: number; json: unknown }; startAt?: number; kinds?: readonly ChannelKind[] } = {}) {
  const clock = { now: new Date(T0.getTime() + (options.startAt ?? 0)) };
  const db = options.db ?? (() => { const fresh = new Database(":memory:"); initializeNotificationsSchema(fresh); return fresh; })();
  const calls: TelegramCall[] = [];
  let nextMessageId = 100;
  let current: HttpClient | null = null;
  const base: HttpClient = {
    async fetch(input, init) {
      const call = { method: String(input).split("/").pop()!, body: JSON.parse(String(init?.body ?? "{}")) };
      calls.push(call);
      const answer = options.telegram?.(call) ?? { json: { ok: true, result: call.method === "sendMessage" ? { message_id: nextMessageId++ } : true } };
      return new Response(JSON.stringify(answer.json), { status: answer.status ?? 200 });
    }
  };
  const http: HttpClient = { fetch: (input, init) => (current ?? base).fetch(input, init) };
  const config = {
    notifications: { linkBase: "http://mac.example.net:8080", desktopApp: options.desktopApp ?? false, telegramApiBase: "https://bot-api.example.net", channels: options.channels ?? [phone] }
  } as unknown as Config;
  const emits: Array<{ event: string; data: unknown }> = [];
  const presence = new PresenceBook();
  const service = new NotificationService({
    store: new NotificationStore(db, () => clock.now),
    presence,
    sse: { emit: (event: string, data: unknown) => { emits.push({ event, data }); } } as never,
    getConfig: () => config,
    http,
    owners: () => null,
    now: () => clock.now,
    kinds: options.kinds ?? [takesBack]
  });
  const report = (r: Partial<PresenceReport> & { windowId: string }) => service.reportPresence({
    device: "desktop", shell: "browser", visible: true, focused: true, lastInputAt: clock.now.toISOString(), path: "/projects", canShowSystem: true, ...r
  });
  const at = (ms: number) => { clock.now = new Date(T0.getTime() + ms); };
  return { service, calls, emits, report, at, clock, db, config, http: base, setHttp: (next: HttpClient) => { current = next; } };
}

const request = (overrides: Partial<NotifyRequest> = {}): NotifyRequest => ({
  source: "agent",
  matter: { key: "thread:thr_a", link: "/threads/thr_a" },
  title: "Login fix needs your call",
  text: "The manager asks whether the migration test may use staging.",
  level: "needs_you",
  ...overrides
});

const shows = (emits: Array<{ event: string; data: unknown }>) => emits.filter((e) => e.event === SSE_EVENTS.notificationShow).map((e) => e.data);
const withdraws = (emits: Array<{ event: string; data: unknown }>) => emits.filter((e) => e.event === SSE_EVENTS.notificationWithdraw).map((e) => e.data);
test("a repeat with the same text in 10 minutes sends nothing", async () => {
  const h = harness();
  const first = await h.service.notify(request());
  h.at(9 * 60_000);
  expect(await h.service.notify(request())).toEqual(first);
  expect(h.calls).toHaveLength(1);
  h.at(11 * 60_000);
  await h.service.notify(request());
  // Sent again, as a new message: it needs the user.
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage", "deleteMessage", "sendMessage"]);
});

test("a newer notice of news on the same matter edits the Telegram message", async () => {
  const h = harness();
  await h.service.notify(request());
  await h.service.notify(request({ text: "Still going.", level: "news" }));
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage", "editMessageText"]);
  expect(h.calls[1]!.body).toMatchObject({ message_id: 100 });
  await h.service.settle("thread:thr_a");
  expect(h.calls[2]).toEqual({ method: "deleteMessage", body: { chat_id: "424242", message_id: 100 } });
});

test("include text off sends the title alone", async () => {
  const h = harness({ channels: [{ ...phone, includeText: false }] });
  await h.service.notify(request());
  expect(h.calls[0]!.body.text).toBe("<b>Login fix needs your call</b>");
});

test("a failing channel is reported once per notice and not retried", async () => {
  const h = harness({ telegram: () => ({ status: 403, json: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" } }) });
  expect(await h.service.notify(request())).toEqual({ line: "Failed: Phone (Forbidden: bot was blocked by the user)." });
  await h.service.tick();
  h.at(60 * 60_000);
  await h.service.tick();
  expect(h.calls).toHaveLength(1);

  const desk = harness({ telegram: () => ({ status: 403, json: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" } }) });
  desk.report({ windowId: "tab", focused: false, lastInputAt: new Date(T0.getTime() - 60_000).toISOString() });
  await desk.service.notify(request());
  desk.at(5 * 60_000);
  await desk.service.tick();
  desk.at(10 * 60_000);
  await desk.service.tick();
  expect(desk.calls).toHaveLength(1);
});

test("a send that fails later, at the desk's turn, is logged", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {});
  try {
    const h = harness({ telegram: () => ({ status: 401, json: { ok: false, error_code: 401, description: "Unauthorized" } }) });
    h.report({ windowId: "tab", focused: false, lastInputAt: new Date(T0.getTime() - 60_000).toISOString() });
    await h.service.notify(request());
    h.at(5 * 60_000);
    await h.service.tick();
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain("[mandate] notifications-send: Phone: Unauthorized");
  } finally {
    errors.mockRestore();
  }
});

test("a cap notice that fails is reported as the channel's failure", async () => {
  let refuse = false;
  const h = harness({ telegram: (call) => (refuse ? { status: 401, json: { ok: false, error_code: 401, description: "Unauthorized" } } : { json: { ok: true, result: { message_id: call.body.text ? 1 : 1 } } }) });
  for (let i = 0; i < 20; i++) {
    h.at(i * 1000);
    await h.service.notify(request({ matter: { key: `thread:t${i}`, link: `/threads/t${i}` } }));
  }
  refuse = true;
  h.at(21_000);
  expect(await h.service.notify(request({ matter: { key: "thread:t20", link: "/threads/t20" } }))).toEqual({ line: "Failed: Phone (Unauthorized)." });
});

test("looking when the notice came, but untouched since: after 5 minutes it reaches the phone", async () => {
  const h = harness();
  const touchedBefore = new Date(T0.getTime() - 10_000).toISOString();
  h.report({ windowId: "tab", path: "/threads/thr_a", lastInputAt: touchedBefore });
  expect(await h.service.notify(request())).toEqual({ line: "Not sent: the user is looking at it.", notSent: "looking" });
  // The window keeps reporting, never touched: a heartbeat is not seeing it.
  h.at(2 * 60_000);
  h.report({ windowId: "tab", path: "/threads/thr_a", lastInputAt: touchedBefore });
  h.at(4 * 60_000);
  h.report({ windowId: "tab", path: "/threads/thr_a", lastInputAt: touchedBefore });
  await h.service.idle();
  expect(withdraws(h.emits)).toStrictEqual([]);
  h.at(5 * 60_000);
  await h.service.tick();
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage"]);
  expect(shows(h.emits)).toMatchObject([{ toast: [], system: ["tab"] }]);
});

const HELD = { line: "Not sent yet: the user may be looking at it. It goes out in 2 minutes unless they see it first.", notSent: "held" } as const;
/** The matter's page on screen in a window behind another, touched a minute
 *  before the notice. */
const behind = { path: "/threads/thr_a", focused: false, lastInputAt: new Date(T0.getTime() - 60_000).toISOString() };

// Out at the end of its wait, a notice counts what the user does from then
// on: a touch elsewhere during the wait does not cancel its later turn.
test("what the user did during a held notice's wait does not keep it from the phone afterwards", async () => {
  const h = harness();
  h.report({ windowId: "tab", ...behind });
  await h.service.notify(request());
  // Another page used at 1 minute, then left.
  const touchedAt = new Date(T0.getTime() + 60_000).toISOString();
  h.at(60_000);
  h.report({ windowId: "other", path: "/projects" });
  const both = () => {
    h.report({ windowId: "tab", ...behind });
    h.report({ windowId: "other", path: "/projects", focused: false, lastInputAt: touchedAt });
  };
  h.at(2 * 60_000);
  both();
  await h.service.tick();
  expect(shows(h.emits).map((show) => (show as { system: string[] }).system.toSorted())).toEqual([["other", "tab"]]);
  expect(h.calls).toStrictEqual([]);
  // Heartbeats carry the same touch from before it went out.
  for (const minute of [4, 6]) {
    h.at(minute * 60_000);
    both();
  }
  h.at(7 * 60_000);
  await h.service.tick();
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage"]);
});

// Nowhere to go when its wait ends (every window closed, no channel): as a
// notice with nowhere to go is not recorded, the same words later go where
// they can rather than count as already sent.
test("with nowhere to go when its wait ends, a held notice does not count as sent: the same words later go where they can", async () => {
  const h = harness({ channels: [] });
  h.report({ windowId: "tab", ...behind });
  expect(await h.service.notify(request())).toEqual(HELD);
  h.at(60_000);
  h.report({ windowId: "tab", gone: true });
  h.at(2 * 60_000);
  await h.service.tick();
  expect(shows(h.emits)).toStrictEqual([]);
  h.at(3 * 60_000);
  h.report({ windowId: "back", path: "/projects" });
  expect(await h.service.notify(request())).toEqual({ line: "Sent to: Browser." });
  expect(shows(h.emits)).toMatchObject([{ toast: ["back"], system: [] }]);
});

test("just after a restart, a due phone send waits for the windows to report", async () => {
  const first = harness();
  first.report({ windowId: "tab", focused: false, lastInputAt: new Date(T0.getTime() - 60_000).toISOString() });
  await first.service.notify(request());
  // Restarted at 5 minutes: nobody has reported yet.
  const second = harness({ db: first.db, startAt: 5 * 60_000 });
  await second.service.tick();
  expect(second.calls).toStrictEqual([]);
  // Still nobody after a heartbeat and more: the user is not there.
  second.at(5 * 60_000 + 46_000);
  await second.service.tick();
  expect(second.calls.map((c) => c.method)).toEqual(["sendMessage"]);
});

// The personal agent may name channels, where the user has said they want to be
// told: those get it at once, wherever the user is, and keep it once seen.

test("named Browser: a system notification where the window allows one, a toast in the others, kept once seen", async () => {
  const h = harness();
  h.report({ windowId: "w1", path: "/threads/thr_a" });
  h.report({ windowId: "phone-page", device: "phone", canShowSystem: false, path: "/home", focused: false });
  h.report({ windowId: "blocked", canShowSystem: false, path: "/projects", focused: false });
  expect(await h.service.notify(request({ channels: ["browser"] }))).toEqual({ line: "Sent to: Browser." });
  expect(shows(h.emits)).toMatchObject([{ key: "thread:thr_a", toast: ["phone-page", "blocked"], system: ["w1"] }]);
  expect(h.calls).toStrictEqual([]);
  h.at(1000);
  h.report({ windowId: "w1", path: "/threads/thr_a" });
  await h.service.idle();
  expect(withdraws(h.emits)).toStrictEqual([]);
});

test("a name that is no channel sends nothing and lists the channels", async () => {
  const h = harness({ desktopApp: true });
  expect(await h.service.notify(request({ channels: ["Phon"] }))).toEqual({ line: "No channel named \"Phon\". Channels: Browser, Desktop app, Phone.", notSent: "channel" });
  expect(h.emits).toStrictEqual([]);
  expect(h.calls).toStrictEqual([]);
  expect(h.db.prepare("select count(*) n from notifications").get()).toEqual({ n: 0 });
});

test("a repeat is the same words to the same channels: naming them after Mandate held it back sends it", async () => {
  const h = harness();
  h.report({ windowId: "w1", path: "/threads/thr_a" });
  expect(await h.service.notify(request())).toEqual({ line: "Not sent: the user is looking at it.", notSent: "looking" });
  expect(await h.service.notify(request({ channels: ["Phone"] }))).toEqual({ line: "Sent to: Phone." });
  h.at(60_000);
  expect(await h.service.notify(request({ channels: ["Phone"] }))).toEqual({ line: "Sent to: Phone." });
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage"]);
});

test("the hour's limit holds for named channels", async () => {
  const h = harness();
  for (let i = 0; i < 21; i++) {
    h.at(i * 1000);
    await h.service.notify(request({ matter: { key: `thread:t${i}`, link: `/threads/t${i}` } }));
  }
  h.at(30_000);
  expect(await h.service.notify(request({ matter: { key: "thread:named", link: "/threads/named" }, channels: ["Phone"] }))).toEqual({ line: "Not sent: the hourly limit is reached.", notSent: "limit" });
});

test("the channels the personal agent can name: none until one is set up; an off one marked", () => {
  expect(harness({ channels: [] }).service.channelChoices()).toStrictEqual([]);
  expect(harness({ channels: [], desktopApp: true }).service.channelChoices().map((c) => c.name)).toEqual(["Browser", "Desktop app"]);
  expect(harness({ channels: [phone, { ...phone, id: "nch_team", name: "Team", enabled: false }] }).service.channelChoices()).toEqual([
    { name: "Browser", about: "Mandate's open browser windows: a system notification where allowed, otherwise a pop-up in the page", on: true },
    { name: "Phone", about: "Telegram", on: true },
    { name: "Team", about: "Telegram", on: false }
  ]);
});

test("a named notice kept once seen is still taken back when its matter settles", async () => {
  const h = harness();
  h.report({ windowId: "w1", path: "/threads/thr_a" });
  await h.service.notify(request({ channels: ["Phone"] }));
  h.at(1000);
  h.report({ windowId: "w1", path: "/threads/thr_a" });
  await h.service.idle();
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage"]);
  expect(h.service.openMatterKeys()).toEqual(["thread:thr_a"]);
  await h.service.settle("thread:thr_a");
  expect(h.calls.map((c) => c.method)).toEqual(["sendMessage", "deleteMessage"]);
  expect(h.service.openMatterKeys()).toStrictEqual([]);
});

// A window in use — visible, focused, touched in the last three minutes —
// that shows a thread's own page with its chat in sight: the user is in that
// thread now.
test("the user is in a thread while a window in use shows its page with its chat in sight", () => {
  const h = harness();
  expect(h.service.userInThread("thr_a")).toBe(false);
  h.report({ windowId: "w1", path: "/threads/thr_a?tab=changes", threadChat: "thr_a" });
  expect([h.service.userInThread("thr_a"), h.service.userInThread("thr_b")]).toEqual([true, false]);
  // The page, its chat behind the worker panel (or a window too old to say).
  h.report({ windowId: "w1", path: "/threads/thr_a" });
  expect(h.service.userInThread("thr_a")).toBe(false);
  // Behind another window, or not touched for over three minutes: not in use.
  h.report({ windowId: "w1", path: "/threads/thr_a", threadChat: "thr_a", focused: false });
  expect(h.service.userInThread("thr_a")).toBe(false);
  h.report({ windowId: "w1", path: "/threads/thr_a", threadChat: "thr_a", lastInputAt: new Date(T0.getTime() - 3 * 60_000 - 1).toISOString() });
  expect(h.service.userInThread("thr_a")).toBe(false);
  // Another page, Home's list included: not the thread, whatever it said last.
  h.report({ windowId: "w1", path: "/home", threadChat: "thr_a" });
  h.report({ windowId: "w2", path: "/agent" });
  expect(h.service.userInThread("thr_a")).toBe(false);
  // A phone in use counts as much as a desktop.
  h.report({ windowId: "w3", path: "/threads/thr_a", threadChat: "thr_a", device: "phone", canShowSystem: false });
  expect(h.service.userInThread("thr_a")).toBe(true);
});
