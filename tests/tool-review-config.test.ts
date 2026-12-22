import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
import { mountSettingsRoutes } from "../src/server/modules/settings/settings-routes.js";
import { tempDir } from "./helpers/temp.js";
import { setStartOverrides } from "../src/server/config/start-overrides.js";
import { configJson } from "./helpers/config-file.js";
import { flatFromFile } from "../src/server/config/file-layout.js";

// The tool-call review is off until the user turns it on in General.
// Its screen uses Decision model -> Judgement LLM; its second look uses
// Judgement LLM chat models only. Without a Judgement LLM it cannot hold
// anything back, so it cannot be turned on.

type Raw = Record<string, unknown>;
const step = (model: string) => ({ model, reasoningEffort: "provider-default" });
const BASE = applySettingsConfigPatch({}, {
  models: {
    default: { model: "gw/deepseek/deepseek-flash", reasoningEffort: "medium" },
    providers: {
      gw: {
        type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test",
        models: [
          { id: "vendor/judge-1", input: ["text"], kind: "decision" },
          { id: "deepseek/deepseek-flash", input: ["text"] },
          { id: "openai/gpt-6-luna", input: ["text"] }
        ]
      }
    }
  }
});
const QUICK_JUDGEMENTS = { decisionModel: step("gw/vendor/judge-1"), judgementLlmModel: step("gw/deepseek/deepseek-flash") };
const JUDGE_ONLY = { decisionModel: step("gw/vendor/judge-1") };

const withAgent = (agent: Raw) => applySettingsConfigPatch(BASE, { agent });
const ENV_KEYS = ["MANDATE_DATA_DIR"] as const;
let savedEnv: Record<string, string | undefined> = {};
let dir: string;
beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  dir = tempDir("md-tool-review-settings-");
  process.env.MANDATE_DATA_DIR = dir;
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function settingsApp(raw: Raw) {
  fs.writeFileSync(path.join(dir, "config.json"), configJson(raw));
  const app = new Hono();
  mountSettingsRoutes(app);
  const post = (agent: Raw) => app.request("/api/settings/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent })
  });
  // The saved file in the app's flat keys (its grouped layout is tested in config-file-layout).
  const saved = () => flatFromFile(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))) as { agent?: Raw };
  return { app, post, saved };
}

test("with no Judgement LLM the review cannot be turned on", async () => {
  const { post, saved } = settingsApp(withAgent(JUDGE_ONLY));
  const refused = await post({ toolReviewEnabled: true });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ ok: false, error: "Set a Judgement LLM in Routing first." });
  expect(saved().agent?.toolReviewEnabled).toBeUndefined();

  // Once a Judgement LLM is configured, it can.
  expect((await post({ judgementLlmModel: step("gw/deepseek/deepseek-flash") })).status).toBe(200);
  expect((await post({ toolReviewEnabled: true })).status).toBe(200);
  expect(saved().agent?.toolReviewEnabled).toBe(true);
});

test("Judgement LLM set to Follow Fast tasks unlocks tool review when Fast tasks has a non-ACP chat model", async () => {
  const { post, saved } = settingsApp(withAgent(JUDGE_ONLY));
  expect((await post({ judgementLlmFollowFast: true })).status).toBe(200);
  expect((await post({ toolReviewEnabled: true })).status).toBe(200);
  expect(saved().agent?.judgementLlmFollowFast).toBe(true);
  expect(saved().agent?.toolReviewEnabled).toBe(true);

  // Turning Judgement LLM back off automatically disables toolReviewEnabled.
  expect((await post({ judgementLlmFollowFast: false })).status).toBe(200);
  expect(saved().agent?.toolReviewEnabled).toBe(false);
});

test("checking whether the review can run writes nothing a serve flag overrides into the file", async () => {
  setStartOverrides({ logLevel: "debug" });
  try {
    const { post, saved } = settingsApp({ ...withAgent({ ...QUICK_JUDGEMENTS, toolReviewEnabled: true }), logging: { level: "info" } });
    expect((await post({ toolReviewRules: "Ask before production changes." })).status).toBe(200);
    expect((saved() as { logging?: { level?: string } }).logging?.level).toBe("info");
  } finally {
    setStartOverrides({});
  }
});
