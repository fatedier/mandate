import { expect, test } from "bun:test";
import { readJson } from "@/lib/api-json";

test.each([
  { thread: null, messages: [] },
  { ok: true, status: "failed", error: "Login expired" },
  [{ id: "first" }]
])("readJson preserves successful response data: %j", async (payload) => {
  expect(await readJson<unknown>(Response.json(payload))).toEqual(payload);
});

test.each([
  { status: 200, payload: { error: "Conversation closed" }, message: "Conversation closed" },
  { status: 200, payload: { ok: false, error: "Save failed" }, message: "Save failed" },
  { status: 503, payload: { ok: true, error: "Service unavailable" }, message: "Service unavailable" },
  { status: 403, payload: { error: "  " }, message: "HTTP 403" },
  { status: 200, payload: { ok: false }, message: "Request failed" }
])("readJson rejects failed envelopes: %j", async ({ status, payload, message }) => {
  await expect(readJson(Response.json(payload, { status }))).rejects.toThrow(message);
});

test("readJson distinguishes HTTP errors from malformed successful responses", async () => {
  const body = "<html>Proxy error</html>";
  await expect(readJson(new Response(body, { status: 502 }))).rejects.toThrow("HTTP 502");
  await expect(readJson(new Response(body))).rejects.toThrow("Invalid JSON response");
});

test.each([null, "unexpected"])("readJson rejects invalid API payloads: %j", async (payload) => {
  await expect(readJson(Response.json(payload))).rejects.toThrow("Invalid API response");
});
