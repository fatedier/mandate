import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { API_ROUTES, SSE_EVENTS } from "../src/shared/api-contracts.js";
import { MandateStore } from "../src/server/app/store.js";
import { AppSettingsStore } from "../src/server/modules/settings/app-settings-store.js";
import { ProviderStore } from "../src/server/modules/settings/provider-store.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

const ENV_KEYS = ["MANDATE_DATA_DIR"] as const;
let savedEnv: Record<string, string | undefined> = {};
let dir: string;
let store: MandateStore;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  dir = tempDir("md-pinned-models-");
  process.env.MANDATE_DATA_DIR = dir;
  fs.writeFileSync(path.join(dir, "config.json"), configJson({}));
  store = new MandateStore(dir);
});

afterEach(() => {
  store.db.close();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function createApp() {
  const appSettingsStore = new AppSettingsStore(store.db);
  const providerStore = new ProviderStore(store.db);
  const emitted: Array<{ event: string; data: unknown }> = [];
  const app = new Hono();
  mountSettingsRoutes(app, {
    store,
    appSettingsStore,
    providerStore,
    sse: { emit: (event, data) => emitted.push({ event, data }) }
  });
  const getPins = () => app.request(API_ROUTES.settingsPinnedModels);
  const putPins = (body: unknown) => app.request(API_ROUTES.settingsPinnedModels, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return { app, appSettingsStore, providerStore, emitted, getPins, putPins };
}

test("pinned models persist in SQLite, emit SSE on changes, and stay out of config overlay", async () => {
  const { emitted, getPins, putPins } = createApp();

  expect(await (await getPins()).json()).toEqual({ ok: true, pinned: [] });

  const pinA = await putPins({ ref: "prv_1/gpt-5", pinned: true });
  expect(pinA.status).toBe(200);
  expect(await pinA.json()).toEqual({ ok: true, pinned: ["prv_1/gpt-5"] });
  expect(emitted).toEqual([{ event: SSE_EVENTS.pinnedModelsChanged, data: { pinned: ["prv_1/gpt-5"] } }]);

  // Duplicate pin is idempotent and does not re-emit SSE.
  const dup = await putPins({ ref: "prv_1/gpt-5", pinned: true });
  expect(await dup.json()).toEqual({ ok: true, pinned: ["prv_1/gpt-5"] });
  expect(emitted).toHaveLength(1);

  const pinB = await putPins({ ref: "prv_2/anthropic/claude-opus-5-5", pinned: true });
  expect(await pinB.json()).toEqual({ ok: true, pinned: ["prv_1/gpt-5", "prv_2/anthropic/claude-opus-5-5"] });

  // Survives a fresh AppSettingsStore read (simulating another browser/restart) and stays out of flat config overlay.
  const reopened = new AppSettingsStore(store.db);
  expect(reopened.getPinnedModels()).toEqual(["prv_1/gpt-5", "prv_2/anthropic/claude-opus-5-5"]);
  expect(reopened.toFlatOverlay()).toEqual({});

  await putPins({ ref: "prv_1/gpt-5", pinned: false });
  const empty = await putPins({ ref: "prv_2/anthropic/claude-opus-5-5", pinned: false });
  expect(await empty.json()).toEqual({ ok: true, pinned: [] });
  expect(await (await getPins()).json()).toEqual({ ok: true, pinned: [] });
});

test("replacing pinned models deduplicates and emits SSE only on change", async () => {
  const { emitted, putPins } = createApp();

  const first = await putPins({ pinned: ["prv_1/gpt-5", "prv_1/gpt-5", "prv_2/flash"] });
  expect(first.status).toBe(200);
  expect(await first.json()).toEqual({ ok: true, pinned: ["prv_1/gpt-5", "prv_2/flash"] });
  expect(emitted).toHaveLength(1);

  const same = await putPins({ pinned: ["prv_1/gpt-5", "prv_2/flash"] });
  expect(await same.json()).toEqual({ ok: true, pinned: ["prv_1/gpt-5", "prv_2/flash"] });
  expect(emitted).toHaveLength(1);
});

test("pinned-models API rejects invalid payloads and refs", async () => {
  const { app, putPins } = createApp();

  const badJson = await app.request(API_ROUTES.settingsPinnedModels, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: "{not-json"
  });
  expect(badJson.status).toBe(400);
  expect((await putPins({ ref: "no-slash", pinned: true })).status).toBe(400);
  expect((await putPins({ ref: "prv_1/bad\nline", pinned: true })).status).toBe(400);
  expect((await putPins({ ref: "prv_1/gpt-5", pinned: "yes" })).status).toBe(400);
  expect((await putPins({ pinned: ["prv_1/ok", "bad"] })).status).toBe(400);
  expect((await putPins({})).status).toBe(400);
});

test("deleting a provider removes its pinned models and notifies via SSE", async () => {
  const { app, providerStore, emitted, getPins, putPins } = createApp();
  providerStore.create({
    id: "prv_keep",
    name: "Keep",
    type: "openai",
    config: { baseURL: "", apiKey: "sk-1", models: [{ id: "gpt-5", input: ["text"] }] },
    sortOrder: 0
  });
  providerStore.create({
    id: "prv_drop",
    name: "Drop",
    type: "openai",
    config: { baseURL: "", apiKey: "sk-2", models: [{ id: "gpt-4o", input: ["text"] }] },
    sortOrder: 1
  });

  await putPins({ pinned: ["prv_keep/gpt-5", "prv_drop/gpt-4o"] });
  emitted.length = 0;

  const del = await app.request(`/api/settings/providers/prv_drop`, { method: "DELETE" });
  expect(del.status).toBe(200);
  expect(await (await getPins()).json()).toEqual({ ok: true, pinned: ["prv_keep/gpt-5"] });
  expect(emitted).toEqual([{ event: SSE_EVENTS.pinnedModelsChanged, data: { pinned: ["prv_keep/gpt-5"] } }]);
});
