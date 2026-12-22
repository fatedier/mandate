import { expect, test } from "bun:test";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import type { NotificationChannelConfig } from "../src/server/config.js";
import { telegramKind } from "../src/server/modules/notifications/channels/telegram.js";
import type { ChannelContext } from "../src/server/modules/notifications/channel-kind.js";

// Telegram through the Bot API: the user's own bot sends to the chat it was
// connected to, each notice a new message that stays as it was sent.

const TOKEN = "000000:example-token";
const BASE = "https://bot-api.example.net";

type Call = { method: string; body: Record<string, unknown> };

function fakeTelegram(answers: Array<{ status?: number; json: unknown } | Error>): { http: HttpClient; calls: Call[] } {
  const calls: Call[] = [];
  const http: HttpClient = {
    async fetch(input, init) {
      const url = String(input);
      expect(url.startsWith(`${BASE}/bot${TOKEN}/`)).toBe(true);
      calls.push({ method: url.slice(`${BASE}/bot${TOKEN}/`.length), body: JSON.parse(String(init?.body ?? "{}")) });
      const answer = answers.shift();
      if (!answer) throw new Error("no answer scripted");
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify(answer.json), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
    }
  };
  return { http, calls };
}

const ctx = (http: HttpClient): ChannelContext => ({
  http,
  config: { linkBase: "http://mac.example.net:8080", desktopApp: false, telegramApiBase: BASE, channels: [] }
});

const channel: NotificationChannelConfig = {
  id: "nch_phone", kind: "telegram", name: "Phone", enabled: true, includeText: true,
  values: { botToken: TOKEN, chatId: "424242", botName: "@mandate_example_bot" }
};

const notice = { key: "thread:thr_a", level: "needs_you" as const, title: "Login fix needs your call", text: "The manager asks whether the migration test may use staging.", url: "http://mac.example.net:8080/threads/thr_a" };
const ok = (result: unknown) => ({ json: { ok: true, result } });

test("telegram cuts and escapes text to the limit", async () => {
  const { http, calls } = fakeTelegram([ok({ message_id: 79 })]);
  await telegramKind.send(ctx(http), channel, { ...notice, title: "a < b", text: `<b>&${"x".repeat(5000)}` });
  const text = calls[0]!.body.text as string;
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(text.startsWith("<b>a &lt; b</b>\n\n&lt;b&gt;&amp;xxx")).toBe(true);
  expect(text.endsWith("…")).toBe(true);
});

test("an unknown token gives Telegram's description and the token is in no error", async () => {
  const { http } = fakeTelegram([
    { status: 401, json: { ok: false, error_code: 401, description: "Unauthorized" } },
    new TypeError(`fetch failed: ${BASE}/bot${TOKEN}/sendMessage`)
  ]);
  const refused = await telegramKind.send(ctx(http), channel, notice);
  expect(refused).toEqual({ ok: false, error: "Unauthorized" });
  const unreachable = await telegramKind.send(ctx(http), channel, notice);
  expect(unreachable).toEqual({ ok: false, error: "Telegram could not be reached" });
  expect(JSON.stringify([refused, unreachable])).not.toContain("example-token");
});
