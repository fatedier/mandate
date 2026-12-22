import { expect, test } from "bun:test";
import { Hono } from "hono";
import { createBunWebSocket } from "hono/bun";
import { ACTIVITY_GROUP_KEYS, type LlmCallDetailDto, type LlmCallsResponse } from "../src/shared/api-contracts.js";
import { stateModule } from "../src/server/modules/state/module.js";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { stub } from "./helpers/typed.js";
import type { Config, ProviderConfig } from "../src/server/config/types.js";
import { buildActivityTestApp } from "./helpers/activity-app.js";

const { upgradeWebSocket } = createBunWebSocket();

test("a call's provider name is the one it was recorded under, else its provider: none is guessed from today's settings", async () => {
  const env = freshStoresEnv("md-activity-provider-name-");
  const providers = {
    "team-proxy": stub<ProviderConfig>({ type: "custom", baseURL: "https://proxy.example.test/v1" })
  };
  const named = env.store.startLlmCall({ purpose: "agent_wake_step", provider: "openai-compatible", providerName: "team-proxy", model: "codex/gpt-6-astra", baseURL: "https://proxy.example.test/v1" });
  // Recorded without a name, at the address of a configured connection.
  const unnamed = env.store.startLlmCall({ purpose: "agent_wake_step", provider: "openai-compatible", model: "codex/gpt-6-astra", baseURL: "https://proxy.example.test/v1" });
  const app = buildActivityTestApp({ store: env.store, config: stub<Config>({ models: stub<Config["models"]>({ providers }) }) });
  const { calls } = await (await app.request("/api/activity/calls?limit=20")).json() as LlmCallsResponse;
  const detail = async (id: string) => ((await (await app.request(`/api/activity/calls/${encodeURIComponent(id)}`)).json()) as { call: LlmCallDetailDto }).call;
  expect(calls.find((row) => row.id === named.id)?.providerName).toBe("team-proxy");
  expect(calls.find((row) => row.id === unnamed.id)?.providerName).toBe("openai-compatible");
  expect((await detail(named.id)).providerName).toBe("team-proxy");
  expect((await detail(unnamed.id)).providerName).toBe("openai-compatible");
});

test("activity module mounts LLM call and summary routes", async () => {
  const env = freshStoresEnv("md-activity-module-");
  const started = env.store.startLlmCall({
    purpose: "agent_wake_step",
    scopeType: "agent_thread",
    scopeId: "thr-test",
    provider: "codex",
    model: "gpt-5.4-mini"
  });
  env.store.finishLlmCall(started.id, {
    status: "succeeded",
    usageJson: { inputTokens: 3, outputTokens: 2 },
    inputTokens: 3,
    outputTokens: 2
  });

  const app = buildActivityTestApp({ store: env.store });

  const listRes = await app.request("/api/activity/calls?limit=5&purpose=agent_wake_step");
  expect(listRes.status).toBe(200);
  const listBody = await listRes.json() as { calls: Array<Record<string, unknown>> };
  expect(listBody.calls.map((call) => call.id)).toEqual([started.id]);
  // The list carries no usage payload; the detail does.
  expect("usage" in listBody.calls[0]!).toBe(false);

  const detailRes = await app.request(`/api/activity/calls/${encodeURIComponent(started.id)}`);
  expect(detailRes.status).toBe(200);
  const detailBody = await detailRes.json() as { call: { id: string; usage: { inputTokens: number; outputTokens: number } } };
  expect(detailBody.call.id).toBe(started.id);
  expect(detailBody.call.usage).toEqual({ inputTokens: 3, outputTokens: 2 });

  const summaryRes = await app.request("/api/activity/summary?days=30");
  expect(summaryRes.status).toBe(200);
  const summaryBody = await summaryRes.json() as { days: number; groups: Array<{ calls: number }> };
  expect(summaryBody.days).toBe(30);
  // The one call recorded above, counted.
  expect(summaryBody.groups.map((group) => group.calls)).toEqual([1]);

  // What the log can be filtered by, worked out on the summary's thread.
  const optionsRes = await app.request("/api/activity/filter-options");
  expect(optionsRes.status).toBe(200);
  const options = await optionsRes.json() as { models: Array<{ provider: string; model: string | null }>; purposes: string[] };
  expect(options.purposes).toEqual(["agent_wake_step"]);
  expect(options.models.length).toBe(1);

  // `/api/activity/calls/:id` owns its prefix, so the summary has to be a
  // sibling of it, not a child. And an unparseable window must not reach
  // `new Date(NaN)`, which throws on the way to an ISO string.
  const junkRes = await app.request("/api/activity/summary?days=abc");
  expect(junkRes.status).toBe(200);
  expect((await junkRes.json() as { days: number }).days).toBe(30);

  const clampedRes = await app.request("/api/activity/summary?days=9000");
  expect((await clampedRes.json() as { days: number }).days).toBe(90);

  // The grouping travels on its own parameter and the response says which one
  // it answered — a page that asked for one and rendered another would look
  // right and be wrong.
  const groupedRes = await app.request("/api/activity/summary?days=30&group=purpose");
  const grouped = await groupedRes.json() as { group: string; groups: Array<{ key: string }> };
  expect(grouped.group).toBe("purpose");
  expect(grouped.groups[0]!.key).toBe("agent_wake_step");

  // An unknown grouping falls back rather than 500ing a stale bookmark.
  const junkGroupRes = await app.request("/api/activity/summary?days=30&group=nonsense");
  expect(junkGroupRes.status).toBe(200);
  expect((await junkGroupRes.json() as { group: string }).group).toBe("model");

  // Every dimension the selector offers, not only the one above. Dropping one
  // from the shared list is a compile error now that the type is read off it,
  // but a `readGroup` that stopped honouring four of the five is not: each of
  // those pills would quietly answer with the `model` cut under its own
  // heading, and one valid value passing says nothing about its neighbours.
  const answered: string[] = [];
  for (const key of ACTIVITY_GROUP_KEYS) {
    const res = await app.request(`/api/activity/summary?days=30&group=${key}`);
    answered.push((await res.json() as { group: string }).group);
  }
  expect(answered).toStrictEqual([...ACTIVITY_GROUP_KEYS]);
});

test("info readiness checks return no body without loading config or voice auth", async () => {
  const app = new Hono();
  stateModule.mountRoutes?.(app, {
    // Deliberately not stub(): it reads every member it is given, and this
    // getter throws when read.
    deps: {
      get config() { throw new Error("Readiness must not read config or voice auth"); }
    } as any,
    upgradeWebSocket
  });
  const response = await app.request("/api/info", { method: "HEAD" });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Content-Type")).toBeNull();
});
