import { expect, jest, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { LITELLM_PRICES_URL } from "../src/server/modules/pricing/litellm.js";
import { MODELS_DEV_URL } from "../src/server/modules/pricing/models-dev.js";
import { OPENROUTER_MODELS_URL } from "../src/server/modules/pricing/openrouter.js";
import { PriceData } from "../src/server/modules/pricing/price-data.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import { fakeClock } from "./helpers/fake-clock.js";
import { tempDir } from "./helpers/temp.js";

// The three lists as their sources publish them, with sample rates.
function litellmTable(extra = 0) {
  const table: Record<string, unknown> = {
    "gpt-test-5": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 },
    "claude-test-1": { litellm_provider: "anthropic", mode: "chat", input_cost_per_token: 4e-6, output_cost_per_token: 2e-5 }
  };
  for (let i = 0; i < extra; i += 1) table[`extra-${i}`] = { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 };
  return JSON.stringify(table);
}
function modelsDevApi() {
  return JSON.stringify({
    fill: { id: "fill", name: "Fill", api: "https://fill.example.test/v1", models: { m1: { id: "m1", cost: { input: 0.5, output: 1 } } } },
    "fill-coding-plan": { id: "fill-coding-plan", name: "Fill plan", api: "https://plan.example.test/v1", models: { p: { id: "p", cost: { input: 0, output: 0 } } } }
  });
}

function openRouterList(extra = 0) {
  const data: unknown[] = [
    { id: "vendor/judge-1.14", name: "Vendor: Judge 1.14", pricing: { prompt: "0.000000042", completion: "0" } },
    { id: "vendor/or-1", name: "Vendor: OR 1", pricing: { prompt: "0.000001", completion: "0.000002" } }
  ];
  for (let i = 0; i < extra; i += 1) data.push({ id: `vendor/extra-${i}`, pricing: { prompt: "0.000001", completion: "0.000001" } });
  return JSON.stringify({ data });
}

type Reply = { status: number; body?: string; headers?: Record<string, string> };
function fakeHttp(replies: Record<string, Reply | ((init?: RequestInit) => Reply)>) {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const http: HttpClient = {
    async fetch(input, init) {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers) });
      const reply = replies[url];
      if (!reply) return new Response("missing", { status: 404 });
      const r = typeof reply === "function" ? reply(init) : reply;
      return new Response(r.status === 304 ? null : r.body ?? "", { status: r.status, headers: r.headers });
    }
  };
  return { http, calls };
}

const ALL = () => ({
  [LITELLM_PRICES_URL]: { status: 200, body: litellmTable(), headers: { etag: "\"l1\"" } },
  [MODELS_DEV_URL]: { status: 200, body: modelsDevApi(), headers: { etag: "\"m1\"" } },
  [OPENROUTER_MODELS_URL]: { status: 200, body: openRouterList(), headers: { etag: "\"o1\"" } }
});

const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
const openai = { model: "gpt-test-5", baseURL: "https://api.openai.com/v1", providerType: "openai", serviceTier: null, usage };
let clock = Date.parse("2026-10-22T08:00:00Z");
async function loaded(dataDir: string, http: HttpClient, autoUpdate = true) {
  const data = new PriceData({ dataDir, http, autoUpdate: () => autoUpdate, now: () => new Date(clock) });
  await data.load();
  return data;
}

/** Waits for a download `ensure()` started. */
async function settled(data: PriceData) {
  for (let i = 0; i < 50 && !data.ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

test("a failed download keeps what is in use, lets pricing go on, and is not tried again for an hour", async () => {
  const dir = tempDir("md-prices-");
  const { http, calls } = fakeHttp({});
  const data = await loaded(dir, http);
  data.ensure();
  await settled(data);
  expect(data.ready()).toBe(true);
  expect(data.catalog().listPrice(openai)).toBeNull();
  data.ensure();
  expect(calls).toHaveLength(3);
  clock += 61 * 60 * 1000;
  data.ensure();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(calls).toHaveLength(6);
});

test("an unwritable data dir still prices with what was downloaded", async () => {
  const dir = tempDir("md-prices-");
  fs.writeFileSync(path.join(dir, "prices"), "not a directory");
  const data = await loaded(dir, fakeHttp(ALL()).http);
  expect(await data.refresh()).toEqual({ litellm: "updated", modelsDev: "updated", openrouter: "updated" });
  expect(data.catalog().listPrice(openai)).not.toBeNull();
});

test("a saved copy whose optional rates have the wrong shape is set aside, whichever list it is", async () => {
  const dir = tempDir("md-prices-");
  const first = await loaded(dir, fakeHttp(ALL()).http);
  await first.refresh();
  const litellm = JSON.parse(fs.readFileSync(path.join(dir, "prices", "litellm.json"), "utf8"));
  const modelsDev = JSON.parse(fs.readFileSync(path.join(dir, "prices", "models-dev.json"), "utf8"));
  const bad: Array<[string, (rates: Record<string, unknown>) => void]> = [
    ["tiers not a list", (r) => { r.tiers = {}; }],
    ["a tier without a threshold", (r) => { r.tiers = [{ rates: { input: 1 } }]; }],
    ["a tier rate not a number", (r) => { r.tiers = [{ above: 1000, rates: { input: "1" } }]; }],
    ["a cache rate not a number", (r) => { (r.base as Record<string, unknown>).cacheRead = null; }],
    ["flex not rates", (r) => { r.flex = 1; }],
    ["flex tiers not a list", (r) => { r.flex = { base: {}, tiers: "x" }; }],
    ["ultrafast not rates", (r) => { r.ultrafast = 1; }],
    ["ultrafast tiers not a list", (r) => { r.ultrafast = { base: {}, tiers: {} }; }]
  ];
  for (const [, spoil] of bad) {
    const l = structuredClone(litellm);
    spoil(l.entries["gpt-test-5"].rates);
    fs.writeFileSync(path.join(dir, "prices", "litellm.json"), JSON.stringify(l));
    const m = structuredClone(modelsDev);
    spoil(m.providers[0].models[0].rates);
    fs.writeFileSync(path.join(dir, "prices", "models-dev.json"), JSON.stringify(m));
    const data = await loaded(dir, fakeHttp({}).http);
    expect(data.catalog().dataInfo()).toMatchObject({ litellmDate: null, modelsDevDate: null });
  }
});

test("a wait for a download stays until its time, and then answers with what there is", async () => {
  const http: HttpClient = { fetch: () => new Promise<Response>(() => {}) };
  const data = await loaded(tempDir("md-prices-"), http);
  data.ensure();
  fakeClock();
  let done = false;
  const waited = data.whenSettled(15_000).then(() => { done = true; });
  jest.advanceTimersByTime(14_999);
  // Long enough for a settled wait to reach `done`.
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  expect(done).toBe(false);
  jest.advanceTimersByTime(1);
  await waited;
  expect(done).toBe(true);
  expect(data.catalog().listPrice(openai)).toBeNull();
});

test("OpenRouter's download that lost most of its models, or is not its list, is kept out; a saved copy of the wrong shape is set aside", async () => {
  const dir = tempDir("md-prices-");
  const data = await loaded(dir, fakeHttp({ ...ALL(), [OPENROUTER_MODELS_URL]: { status: 200, body: openRouterList(10) } }).http);
  await data.refresh();
  for (const body of [openRouterList(), "[]", "{}", "{\"data\": 1}"]) {
    const next = fakeHttp({ [LITELLM_PRICES_URL]: { status: 304 }, [MODELS_DEV_URL]: { status: 304 }, [OPENROUTER_MODELS_URL]: { status: 200, body } });
    const replaced = new PriceData({ dataDir: dir, http: next.http, autoUpdate: () => true, now: () => new Date(clock) });
    await replaced.load();
    expect((await replaced.refresh()).openrouter).toBe("kept");
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, "prices", "openrouter.json"), "utf8")).entries)).toHaveLength(12);
  }
  fs.writeFileSync(path.join(dir, "prices", "openrouter.json"), JSON.stringify({ date: "2026-10-22", entries: { x: { rates: { base: { input: "1", output: 1 } } } } }));
  const spoiled = await loaded(dir, fakeHttp({}).http);
  expect(spoiled.catalog().dataInfo().openrouterDate).toBeNull();
  expect(spoiled.catalog().listPrice(openai)).not.toBeNull();
  expect(spoiled.ready()).toBe(false);
});
