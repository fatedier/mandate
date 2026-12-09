import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Hono } from "hono";
import { loadConfig } from "../src/server/config.js";
import {
  mountSettingsRoutes,
  type SettingsRoutesDeps
} from "../src/server/modules/settings/settings-routes.js";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  CHATGPT_AUTH_ISSUER,
  CHATGPT_PLAN_SCOPE,
  CHATGPT_TOKEN_URL,
  getCodexAuthStatus,
  type AuthStoreFile
} from "../src/server/modules/codex/codex-auth-store.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import type { JsonObject } from "../src/server/config/normalizers.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";
import { signInChatGptForTest } from "./helpers/codex.js";
import { tempDir } from "./helpers/temp.js";
import { setStartOverrides } from "../src/server/config/start-overrides.js";
import { ConfigFileError, configFileProblems } from "../src/server/config/file-check.js";
import { SettingsService } from "../src/server/modules/settings/settings-service.js";
import { flatFromFile } from "../src/server/config/file-layout.js";
import { configJson } from "./helpers/config-file.js";

const SETTINGS_ENV_KEYS = ["MANDATE_DATA_DIR"] as const;

type SettingsEnvKey = (typeof SETTINGS_ENV_KEYS)[number];

/** The saved config.json in the app's flat keys: what Settings saved, as the
 *  loader reads it (its grouped layout has a test of its own). */
function savedFlat(dir: string): Record<string, any> {
  return flatFromFile(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")));
}

function withSettingsApp(
  fn: (ctx: { dir: string; app: Hono }) => Promise<void> | void,
  env: Partial<Record<SettingsEnvKey, string | undefined>> = {},
  routeDeps: SettingsRoutesDeps = {},
  { fileMayBeInvalid = false }: { fileMayBeInvalid?: boolean } = {}
) {
  const dir = tempDir("md-settings-");
  const previous = snapshotEnv(SETTINGS_ENV_KEYS);

  for (const key of SETTINGS_ENV_KEYS) delete process.env[key];
  process.env.MANDATE_DATA_DIR = dir;
  for (const [key, value] of Object.entries(env) as [SettingsEnvKey, string | undefined][]) {
    restoreEnv(key, value);
  }

  const app = new Hono();
  mountSettingsRoutes(app, routeDeps);

  // Whatever a test saved, the server starts on it.
  const startsOn = () => {
    const file = path.join(dir, "config.json");
    if (!fileMayBeInvalid && fs.existsSync(file)) expect(configFileProblems(JSON.parse(fs.readFileSync(file, "utf8")))).toEqual([]);
  };
  return Promise.resolve(fn({ dir, app })).then(startsOn).finally(() => restoreEnvSnapshot(previous));
}

test("settings config: GET uses defaults without creating config.json or leaking secrets", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config");
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.ok).toBe(true);
    expect(body.models.default.model).toBe("");
    expect(body.models.default.reasoningEffort).toBe("provider-default");
    expect(body.models.default.modelFallbacks).toStrictEqual([]);
    expect(body.models.providers).toEqual({});
    expect(body.server.host).toBe("127.0.0.1");
    expect(body.server.port).toBe(4173);
    // Nobody's taste is built in: a preference is what the user writes.
    expect(body.agent.preferences).toBe("");
    expect(body.agent.compressionThresholdTokens).toBe(500000);
    expect(body.agent.managerModel).toEqual({ model: "", reasoningEffort: "provider-default" });
    expect(body.agent.workerModel).toEqual({ model: "", reasoningEffort: "provider-default" });
    expect(body.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    expect(body.memory.embedding.model).toBe("");
    expect(body.memory.dream.enabled).toBe(true);
    expect(body.voice.apiKeyConfigured).toBe(false);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
  });
});

test("settings config: compression threshold persists, hot reloads, and resets to default", async () => {
  const reloadedThresholds: number[] = [];
  await withSettingsApp(
    async ({ dir, app }) => {
      for (const compressionThresholdTokens of [128000, 500000]) {
        const res = await app.request("/api/settings/config", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ agent: { compressionThresholdTokens } })
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          restartRequired: false,
          agent: { compressionThresholdTokens }
        });
        const saved = savedFlat(dir);
        expect(saved.agent.compressionThresholdTokens).toBe(compressionThresholdTokens);
        const fresh = await app.request("/api/settings/config");
        expect((await fresh.json()).agent.compressionThresholdTokens).toBe(compressionThresholdTokens);
      }
      expect(reloadedThresholds).toStrictEqual([128000, 500000]);
    },
    {},
    {
      reloadConfig: () => {
        const config = loadConfig();
        reloadedThresholds.push(config.agent.compressionThresholdTokens);
        return config;
      }
    }
  );
});

test("settings config: model changes hot reload without restart", async () => {
  let reloads = 0;
  await withSettingsApp(
    async ({ app }) => {
      const res = await app.request("/api/settings/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: {
            default: {
              model: "work/gpt-5.5",
              modelFallbacks: ["backup/gpt-5.5"]
            },
            providers: {
              work: { type: "openai", apiKey: "sk-openai" },
              backup: {
                type: "openai-compatible",
                apiKey: "sk-backup",
                baseURL: "https://backup.example/v1"
              }
            }
          },
          agent: {
            managerModel: "work/gpt-5.5",
            managerModelFallbacks: ["backup/gpt-5.5"],
            workerModel: "work/gpt-5.5",
            workerModelFallbacks: ["backup/gpt-5.5"]
          },
          voice: {
            provider: "work",
            model: "gpt-live-custom"
          }
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.restartRequired).toBe(false);
      expect(body.models.default.model).toBe("work/gpt-5.5");
      expect(body.models.default.reasoningEffort).toBe("provider-default");
      expect(body.models.default.modelFallbacks).toEqual([{
        model: "backup/gpt-5.5",
        reasoningEffort: "provider-default"
      }]);
      expect(body.agent.managerModel).toEqual({
        model: "work/gpt-5.5",
        reasoningEffort: "provider-default"
      });
      expect(body.agent.managerModelFallbacks).toEqual([{
        model: "backup/gpt-5.5",
        reasoningEffort: "provider-default"
      }]);
      expect(body.agent.workerModelFallbacks).toEqual([{
        model: "backup/gpt-5.5",
        reasoningEffort: "provider-default"
      }]);
      expect(body.agent.modelOverrides).toEqual({ manager: true, worker: true, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
      expect(body.voice.model).toBe("gpt-live-custom");
      expect(reloads).toBe(1);
    },
    {},
    {
      reloadConfig: () => {
        reloads += 1;
        return loadConfig();
      }
    }
  );
});

test("settings config: Max is an effort a route and its fallbacks keep, saved and loaded again", async () => {
  await withSettingsApp(async ({ app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: { model: "work/gpt-5.5", reasoningEffort: "max", modelFallbacks: [{ model: "backup/claude-sonnet-4-6", reasoningEffort: "max" }] },
          providers: { work: { type: "openai", apiKey: "sk-openai" }, backup: { type: "anthropic", apiKey: "sk-anthropic" } }
        },
        agent: { workerModel: { model: "backup/claude-sonnet-4-6", reasoningEffort: "max" }, workerModelFallbacks: [] }
      })
    });
    expect(res.status).toBe(200);
    const saved = await res.json();
    expect([saved.models.default.reasoningEffort, saved.models.default.modelFallbacks[0].reasoningEffort, saved.agent.workerModel.reasoningEffort]).toEqual(["max", "max", "max"]);
    const loaded = await (await app.request("/api/settings/config")).json();
    expect([loaded.models.default.reasoningEffort, loaded.models.default.modelFallbacks[0].reasoningEffort, loaded.agent.workerModel.reasoningEffort]).toEqual(["max", "max", "max"]);
  });
});

test("settings config: a route step's service tier is saved, loaded again, and cleared by an empty one", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const post = (body: unknown) => app.request("/api/settings/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const res = await post({
      models: {
        default: { model: "work/gpt-5.5", serviceTier: "Flex", modelFallbacks: [{ model: "work/gpt-5-mini", serviceTier: "priority" }, { model: "backup/claude-sonnet-4-6" }] },
        providers: { work: { type: "openai", apiKey: "sk-openai" }, backup: { type: "anthropic", apiKey: "sk-anthropic" } }
      },
      // The default's model and effort at another tier: a route of its own for that alone.
      agent: { workerModel: { model: "work/gpt-5.5", serviceTier: "priority" } }
    });
    expect(res.status).toBe(200);
    const tiers = (config: any) => [
      config.models.default.serviceTier,
      config.models.default.modelFallbacks,
      config.agent.workerModel,
      // A tier of its own is a route of its own; the manager's is the default's.
      [config.agent.modelOverrides.worker, config.agent.modelOverrides.manager, config.agent.managerModel]
    ];
    const expected = [
      "flex",
      [{ model: "work/gpt-5-mini", reasoningEffort: "provider-default", serviceTier: "priority" }, { model: "backup/claude-sonnet-4-6", reasoningEffort: "provider-default" }],
      { model: "work/gpt-5.5", reasoningEffort: "provider-default", serviceTier: "priority" },
      [true, false, { model: "work/gpt-5.5", reasoningEffort: "provider-default", serviceTier: "flex" }]
    ];
    expect(tiers(await res.json())).toEqual(expected);
    expect(tiers(await (await app.request("/api/settings/config")).json())).toEqual(expected);
    const file = savedFlat(dir);
    expect([file.models.default.serviceTier, file.models.default.modelFallbacks[0].serviceTier, file.agent.workerModel.serviceTier]).toEqual(["flex", "priority", "priority"]);

    const cleared = await post({
      models: { default: { serviceTier: "", modelFallbacks: [{ model: "work/gpt-5-mini", serviceTier: "" }] } },
      agent: { workerModel: { model: "work/gpt-5.5", serviceTier: null } }
    });
    expect(cleared.status).toBe(200);
    const after = await cleared.json();
    expect(["serviceTier" in after.models.default, after.models.default.modelFallbacks, after.agent.workerModel]).toEqual([
      false,
      [{ model: "work/gpt-5-mini", reasoningEffort: "provider-default" }],
      { model: "work/gpt-5.5", reasoningEffort: "provider-default" }
    ]);
    const fileAfter = savedFlat(dir);
    expect(["serviceTier" in fileAfter.models.default, "serviceTier" in fileAfter.models.default.modelFallbacks[0], "serviceTier" in fileAfter.agent.workerModel]).toEqual([false, false, false]);
  });
});

test("settings config: a service tier that is none of them is refused, and nothing is written", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const post = (body: unknown) => app.request("/api/settings/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const providers = { work: { type: "openai", apiKey: "sk-openai" } };
    const refused: unknown[] = [];
    for (const body of [
      { models: { default: { model: "work/gpt-5.5", serviceTier: "turbo" }, providers } },
      { models: { default: { model: "work/gpt-5.5", modelFallbacks: [{ model: "work/gpt-5-mini", serviceTier: 2 }] }, providers } },
      { models: { default: { model: "work/gpt-5.5" }, providers }, agent: { workerModel: { model: "work/gpt-5.5", serviceTier: "fast" } } }
    ]) {
      const res = await post(body);
      refused.push([res.status, (await res.json()).error]);
    }
    expect(refused).toEqual([
      [400, "serviceTier is not supported"],
      [400, "modelFallbacks entries.serviceTier must be a string"],
      [400, "workerModel.serviceTier is not supported"]
    ]);
    expect(fs.existsSync(path.join(dir, "config.json"))).toBe(false);
  });
});

test("settings config: POST saves default model reasoning effort", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "work/gpt-5.5",
            reasoningEffort: "medium",
            modelFallbacks: [
              { model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }
            ]
          },
          providers: {
            work: { type: "openai", apiKey: "sk-openai" },
            backup: { type: "anthropic", apiKey: "sk-anthropic" }
          }
        }
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.models.default).toMatchObject({
      model: "work/gpt-5.5",
      reasoningEffort: "medium"
    });
    expect(body.models.default.modelFallbacks).toEqual([{
      model: "backup/claude-sonnet-4-6",
      reasoningEffort: "low"
    }]);
    expect(body.agent.managerModel).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "medium"
    });
    expect(body.agent.workerModel).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "medium"
    });
    expect(body.agent.workerModelFallbacks).toEqual([{
      model: "backup/claude-sonnet-4-6",
      reasoningEffort: "low"
    }]);
    expect(body.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });

    const file = savedFlat(dir);
    expect(file.models.default).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "medium",
      modelFallbacks: [
        { model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }
      ]
    });
  });
});

test("settings config: POST saves reasoning effort on selected agent models", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "work/gpt-5.5"
          },
          providers: {
            work: { type: "openai", apiKey: "sk-openai" },
            backup: { type: "anthropic", apiKey: "sk-anthropic" }
          }
        },
        agent: {
          managerModel: { model: "work/gpt-5.5", reasoningEffort: "high" },
          managerModelFallbacks: [
            { model: "backup/claude-sonnet-4-6", reasoningEffort: "medium" }
          ],
          workerModel: { model: "work/gpt-5-mini", reasoningEffort: "minimal" },
          workerModelFallbacks: [
            { model: "backup/claude-haiku-4-5", reasoningEffort: "low" }
          ]
        }
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agent.managerModel).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "high"
    });
    expect(body.agent.managerModelFallbacks).toEqual([{
      model: "backup/claude-sonnet-4-6",
      reasoningEffort: "medium"
    }]);
    expect(body.agent.workerModel).toEqual({
      model: "work/gpt-5-mini",
      reasoningEffort: "minimal"
    });
    expect(body.agent.workerModelFallbacks).toEqual([{
      model: "backup/claude-haiku-4-5",
      reasoningEffort: "low"
    }]);
    expect(body.agent.modelOverrides).toEqual({ manager: true, worker: true, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });

    const file = savedFlat(dir);
    expect(file.agent.managerModel).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "high"
    });
    expect(file.agent.workerModelFallbacks).toEqual([{
      model: "backup/claude-haiku-4-5",
      reasoningEffort: "low"
    }]);
  });
});

test("settings config: POST null agent model overrides restores default inheritance", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: {
          default: {
            model: "work/gpt-5.5",
            reasoningEffort: "medium",
            modelFallbacks: [
              { model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }
            ]
          },
          providers: {
            work: { type: "openai", apiKey: "sk-openai" },
            backup: { type: "anthropic", apiKey: "sk-anthropic" }
          }
        },
        agent: {
          managerModel: { model: "backup/claude-opus-4-7", reasoningEffort: "high" },
          managerModelFallbacks: [],
          workerModel: { model: "work/gpt-5-mini", reasoningEffort: "minimal" },
          workerModelFallbacks: []
        }
      })
    );

    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent: {
          managerModel: null,
          managerModelFallbacks: null,
          workerModel: null,
          workerModelFallbacks: null
        }
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    expect(body.agent.managerModel).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "medium"
    });
    expect(body.agent.workerModel).toEqual({
      model: "work/gpt-5.5",
      reasoningEffort: "medium"
    });
    expect(body.agent.managerModelFallbacks).toEqual([{
      model: "backup/claude-sonnet-4-6",
      reasoningEffort: "low"
    }]);
    expect(body.agent.workerModelFallbacks).toEqual([{
      model: "backup/claude-sonnet-4-6",
      reasoningEffort: "low"
    }]);

    const file = savedFlat(dir);
    expect(Object.hasOwn(file.agent, "managerModel")).toBe(false);
    expect(Object.hasOwn(file.agent, "managerModelFallbacks")).toBe(false);
    expect(Object.hasOwn(file.agent, "workerModel")).toBe(false);
    expect(Object.hasOwn(file.agent, "workerModelFallbacks")).toBe(false);
  });
});

test("settings config: GET shows the host and port the serve flags gave", async () => {
  setStartOverrides({ host: "0.0.0.0", port: 5123 });
  try {
    await withSettingsApp(async ({ app }) => {
      const res = await app.request("/api/settings/config");
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.server.host).toBe("0.0.0.0");
      expect(body.server.port).toBe(5123);
    });
  } finally {
    setStartOverrides({});
  }
});

// What Settings saves is the grouped layout, and only it.
test("settings config: a save writes config.json in its groups, with no flat key", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ futureSection: { kept: true } }));
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        server: { host: "127.0.0.1", port: 4599 },
        models: { providers: { work: { type: "openai", apiKey: "sk-test" } }, default: { model: "work/gpt-5.5", modelFallbacks: [{ model: "work/gpt-5-mini" }] } },
        agent: {
          managerModel: { model: "work/gpt-5.5", reasoningEffort: "high" },
          managerModelFallbacks: [{ model: "work/gpt-5-mini" }],
          idleCompactionEnabled: false,
          compressionThresholdTokens: 150000
        }
      })
    });
    expect(res.status).toBe(200);
    const file = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
    expect(file.server).toEqual({ host: "127.0.0.1", port: 4599 });
    expect(file.models.default).toEqual({ model: "work/gpt-5.5", fallbacks: [{ model: "work/gpt-5-mini", reasoningEffort: "provider-default" }] });
    expect(file.agent.routes.manager).toEqual({ model: "work/gpt-5.5", reasoningEffort: "high", fallbacks: [{ model: "work/gpt-5-mini", reasoningEffort: "provider-default" }] });
    expect(file.agent.compaction).toEqual({ thresholdTokens: 150000, idle: { enabled: false } });
    expect(file.futureSection).toEqual({ kept: true });
    const flatKeys = ["port", "host", "pollIntervalMs", "captureLines", "checkOrigin"].filter((key) => key in file);
    const flatAgentKeys = Object.keys(file.agent).filter((key) => /Model$|ModelFallbacks$|Enabled$|^idleCompaction|^compressionThreshold/.test(key));
    expect([flatKeys, flatAgentKeys, "modelFallbacks" in file.models.default]).toEqual([[], [], false]);
  });
});

// A hand edit the server would refuse: Settings says so on load and on a
// save, and writes nothing over it.
test("settings config: on a config.json the server would refuse, GET and POST answer with its problems and write nothing", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const file = path.join(dir, "config.json");
    const text = JSON.stringify({ server: { port: "4777" } }, null, 2);
    fs.writeFileSync(file, text);
    const lines = `${file} has 1 error:\n  server.port: must be a whole number from 0 to 65535 (it is "4777")`;
    const read = await app.request("/api/settings/config");
    expect([read.status, await read.json()]).toEqual([400, { ok: false, error: lines }]);
    const saved = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: { preferences: "Be brief." } })
    });
    expect([saved.status, await saved.json()]).toEqual([400, { ok: false, error: lines }]);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
  }, {}, {}, { fileMayBeInvalid: true });
});

// The last check before a write: a file that changed under the save (a hand
// edit landing between its two reads) is not written over.
test("settings config: a save whose result the server would refuse is not written", () => {
  const writes: unknown[] = [];
  let reads = 0;
  const store = {
    read: () => (reads++ === 0 ? {} : { panes: { captureLines: 3 } }),
    write: (value: unknown) => { writes.push(value); }
  };
  const service = new SettingsService({ configStore: store, reloadConfig: () => loadConfig(undefined, { read: () => ({}), write: () => {} }) });
  let caught: unknown = null;
  try {
    service.updateConfig({ agent: { preferences: "Be brief." } });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ConfigFileError);
  expect((caught as ConfigFileError).problems).toEqual(["panes.captureLines: must be a whole number of at least 20 (it is 3)"]);
  expect(writes).toEqual([]);
});

test("settings config: POST writes config.json and does not return API keys", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "claude/claude-sonnet-4-6"
          },
          providers: {
            claude: { type: "anthropic", apiKey: "sk-anthropic" },
            work: { type: "openai", apiKey: "sk-openai", baseURL: "https://api.openai.com/v1" }
          }
        },
        agent: {
          preferences: "Prefer Claude for planning and Codex for implementation.",
          managerModel: "claude/claude-sonnet-4-6",
          workerModel: "work/gpt-5-mini"
        },
        memory: {
          embedding: {
            model: "openai/text-embedding-3-small"
          },
          dream: {
            enabled: false
          }
        },
        voice: {
          provider: "openai",
          model: "gpt-realtime-mini",
          voice: "marin",
          apiKey: "sk-voice"
        }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const responseText = JSON.stringify(body);

    expect(body.restartRequired).toBe(false);
    expect(body.voice.apiKeyConfigured).toBe(true);
    expect(responseText).not.toContain("sk-anthropic");
    expect(responseText).not.toContain("sk-openai");
    expect(responseText).not.toContain("sk-voice");

    const file = savedFlat(dir);
    expect(file.models.providers.claude.type).toBe("anthropic");
    expect(file.models.providers.claude.apiKey).toBe("sk-anthropic");
    expect(file.models.providers.work.type).toBe("openai");
    expect(file.models.providers.work.apiKey).toBe("sk-openai");
    expect(file.agent.preferences).toBe("Prefer Claude for planning and Codex for implementation.");
    expect(file.agent.workerModel).toEqual({
      model: "work/gpt-5-mini",
      reasoningEffort: "provider-default"
    });
    expect(file.memory.embedding.model).toBe("openai/text-embedding-3-small");
    expect(file.memory.dream.enabled).toBe(false);
    expect(file.voice.apiKey).toBe("sk-voice");
  });
});

test("settings config: POST writes server host and port", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        server: {
          host: "0.0.0.0",
          port: 4789
        }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.server.host).toBe("0.0.0.0");
    expect(body.server.port).toBe(4789);
    expect(body.restartRequired).toBe(true);

    const file = savedFlat(dir);
    expect(file.host).toBe("0.0.0.0");
    expect(file.port).toBe(4789);
  });
});

// What the config POST refuses: a 400 with ok: false and an error naming the
// field. The provider type's error is pinned whole.
const rejections: { name: string; patch: Record<string, unknown>; error: RegExp }[] = [
  {
    name: "settings config: rejects unsupported agent model reasoning effort",
    patch: { agent: { managerModel: { model: "work/gpt-5.5", reasoningEffort: "extreme" } } },
    error: /reasoningEffort is not supported/
  },
  {
    name: "settings config: rejects unsupported default model reasoning effort",
    patch: { models: { default: { model: "work/gpt-5.5", reasoningEffort: "extreme" } } },
    error: /reasoningEffort is not supported/
  },
  {
    name: "settings config: rejects invalid server host",
    patch: { server: { host: " " } },
    error: /server\.host/
  },
  {
    name: "settings config: rejects invalid server port",
    patch: { server: { port: 70000 } },
    error: /server\.port/
  },
  {
    name: "settings config: rejects unsupported provider types",
    patch: { models: { providers: { proxy: { type: "unsupported-provider", apiKey: "sk-proxy" } } } },
    error: /^type is not supported$/
  },
  {
    name: "settings config: rejects an unknown model protocol",
    patch: { models: { providers: { proxy: { type: "openai-compatible", models: [{ id: "model-a", protocol: "smoke-signal" }] } } } },
    error: /models\[\]\.protocol/
  },
  {
    name: "settings config: rejects invalid provider model reasoning support",
    patch: {
      models: {
        providers: {
          work: {
            type: "openai",
            apiKey: "sk-work",
            models: [{ id: "gpt-5.5", input: ["text"], supportsReasoning: "force" }]
          }
        }
      }
    },
    error: /supportsReasoning must be a boolean/
  },
  {
    name: "settings config: rejects voice context message count above shared limit",
    patch: { voice: { contextMessageCount: 101 } },
    error: /contextMessageCount/
  }
];

test.each(rejections)("$name", async ({ patch, error }) => {
  await withSettingsApp(async ({ app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch)
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(error);
  });
});

// The worker token budget is gone. A tab opened before that
// still sends it with the rest of its form: the rest is saved, it is not.
test("settings config: the worker token budget is not offered, and one still sent is dropped while the rest is saved", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const shown = await (await app.request("/api/settings/config")).json() as { agent: Record<string, unknown> };
    expect(Object.keys(shown.agent)).toContain("compressionThresholdTokens");
    expect("workerTokenBudget" in shown.agent).toBe(false);
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: { workerTokenBudget: 0, preferences: "Reply in Chinese." } })
    });
    expect(res.status).toBe(200);
    expect(savedFlat(dir).agent).toEqual({ preferences: "Reply in Chinese." });
  });
});

test("settings config: POST prunes unknown section keys", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        agent: { workerTokenBudget: 25, unexpected: true },
        memory: {
          embedding: { model: "", unexpected: true },
          dream: { enabled: true, unexpected: true },
          unexpected: true
        }
      }),
      "utf8"
    );

    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent: { compressionThresholdTokens: 150000 },
        memory: { dream: { enabled: false } }
      })
    });
    expect(res.status).toBe(200);

    const file = savedFlat(dir);
    // The file's own leftover (a setting that is gone) is pruned with the rest.
    expect(file.agent).toEqual({ compressionThresholdTokens: 150000 });
    expect(file.memory).toEqual({
      embedding: { model: "" },
      dream: { enabled: false }
    });
  });
});

test("settings config: blank secret preserves current key and clear removes it", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: { providers: { myprovider: { type: "openai-compatible", apiKey: "sk-current" } } }
      }),
      "utf8"
    );

    let res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: { providers: { myprovider: { type: "openai-compatible", apiKey: "" } } }
      })
    });
    expect(res.status).toBe(200);
    let file = savedFlat(dir);
    expect(file.models.providers.myprovider.apiKey).toBe("sk-current");

    res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: { providers: { myprovider: { type: "openai-compatible", clearApiKey: true } } }
      })
    });
    expect(res.status).toBe(200);
    file = savedFlat(dir);
    expect(file.models.providers.myprovider.apiKey).toBe("");
  });
});

test("settings config: provider names are preserved exactly", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "team-proxy/gpt-5.5"
          },
          providers: {
            "team-proxy": { type: "openai-compatible", apiKey: "sk-1" },
            OpenAIProxy: { type: "openai", apiKey: "sk-2" }
          }
        }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body.models.providers)).toEqual(["team-proxy", "OpenAIProxy"]);
    expect(body.models.default.model).toBe("team-proxy/gpt-5.5");

    const file = savedFlat(dir);
    expect(Object.keys(file.models.providers)).toEqual(["team-proxy", "OpenAIProxy"]);
  });
});

test("settings config: Kilo Gateway providers save organization id", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "kilo/kilo-auto/balanced"
          },
          providers: {
            kilo: {
              type: "kilo",
              apiKey: "sk-kilo",
              organizationId: "org_123"
            }
          }
        },
        agent: {
          managerModel: "kilo/kilo-auto/balanced",
          workerModel: "kilo/kilo-auto/balanced"
        }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    const responseText = JSON.stringify(body);

    expect(body.models.providers.kilo).toMatchObject({
      type: "kilo",
      baseURL: "https://api.kilo.ai/api/gateway",
      organizationId: "org_123",
      apiKeyConfigured: true
    });
    expect(body.agent.managerModel).toMatchObject({ model: "kilo/kilo-auto/balanced" });
    expect(responseText).not.toContain("sk-kilo");

    const file = savedFlat(dir);
    expect(file.models.providers.kilo).toMatchObject({
      type: "kilo",
      apiKey: "sk-kilo",
      organizationId: "org_123"
    });
  });
});

test("settings provider models: a failing live listing falls back to configured models", async () => {
  let fetchCount = 0;
  await withSettingsApp(
    async ({ app }) => {
      const saveRes = await app.request("/api/settings/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: {
            providers: {
              work: {
                type: "openai",
                apiKey: "sk-work",
                models: [{ id: "gpt-4.1-mini", input: ["image"], supportsReasoning: true }]
              }
            }
          }
        })
      });
      expect(saveRes.status).toBe(200);

      const res = await app.request("/api/settings/providers/work/models");
      expect(res.status).toBe(200);
      const body = await res.json();
      // A keyed provider now attempts a live listing; this client throws, so
      // the catalog degrades to the configured models.
      expect(fetchCount).toBe(1);
      expect(body).toMatchObject({
        ok: true,
        providerName: "work",
        providerType: "openai",
        source: "configured",
        cached: false
      });
      expect(body.models).toEqual([
        {
          id: "gpt-4.1-mini",
          input: ["text", "image"],
          supportsReasoning: true
        }
      ]);
    },
    {},
    {
      httpClient: {
        async fetch() {
          fetchCount += 1;
          throw new Error("unexpected fetch");
        }
      }
    }
  );
});

test("settings provider models: a transient live failure is not cached for an hour", async () => {
  let failNext = true;
  await withSettingsApp(
    async ({ app }) => {
      const saveRes = await app.request("/api/settings/config", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          models: {
            providers: {
              gw: {
                type: "openai-compatible",
                apiKey: "sk-gw",
                baseURL: "https://gw.example/v1",
                models: []
              }
            }
          }
        })
      });
      expect(saveRes.status).toBe(200);

      const first = await (await app.request("/api/settings/providers/gw/models")).json();
      expect(first.source).toBe("configured");

      failNext = false;
      // No refresh flag: the fallback must not have been pinned by the cache.
      const second = await (await app.request("/api/settings/providers/gw/models")).json();
      expect(second.source).toBe("live");
      expect(second.models.map((m: { id: string }) => m.id)).toContain("gw-model-1");
    },
    {},
    {
      httpClient: {
        async fetch() {
          if (failNext) throw new Error("transient");
          return new Response(JSON.stringify({ data: [{ id: "gw-model-1" }] }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
      }
    }
  );
});

// A ChatGPT plan's catalog is the signed-in account's list, with the user's
// own entries winning; another account's list is never served from the cache.
test("settings provider models: a ChatGPT plan lists its signed-in account's models", async () => {
  const listings: string[] = [];
  let listed = [
    { slug: "gpt-5.5", visibility: "list" },
    { slug: "internal-only", visibility: "hide" },
    { slug: "gpt-5.4", visibility: "list" }
  ];
  await withSettingsApp(async ({ dir, app }) => {
    const saveRes = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          providers: {
            codex: {
              type: "codex",
              models: [
                { id: "gpt-5.5", input: ["text"], supportsReasoning: false },
                { id: "custom-codex", input: ["text"] }
              ]
            }
          }
        }
      })
    });
    expect(saveRes.status).toBe(200);
    signInChatGptForTest("codex", dir, { access_token: "access-one" }, { subject: "user-one" });

    const res = await app.request("/api/settings/providers/codex/models");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      providerName: "codex",
      providerType: "codex",
      source: "plan",
      cached: false
    });
    expect(body.models.map((model: { id: string }) => model.id)).toEqual(["gpt-5.5", "gpt-5.4", "custom-codex"]);
    expect(body.models[0]).toMatchObject({ id: "gpt-5.5", input: ["text"], supportsReasoning: false });
    expect(body.models[1]).toMatchObject({ id: "gpt-5.4", input: ["text", "image"], supportsReasoning: true });
    expect((await (await app.request("/api/settings/providers/codex/models")).json()).cached).toBe(true);

    listed = [{ slug: "gpt-5.3", visibility: "list" }];
    signInChatGptForTest("codex", dir, { access_token: "access-two" }, { subject: "user-two" });
    const other = await (await app.request("/api/settings/providers/codex/models")).json();
    expect([other.cached, other.models.map((model: { id: string }) => model.id)]).toEqual([false, ["gpt-5.3", "gpt-5.5", "custom-codex"]]);
    expect(listings).toEqual(["Bearer access-one", "Bearer access-two"]);
  }, {}, {
    httpClient: { fetch: async (url, init) => {
      if (String(url) !== "https://api.openai.com/v1/models") throw new Error(`unexpected request: ${String(url)}`);
      listings.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ models: listed });
    } }
  });
});

async function saveProxy(app: Hono, apiKey: string) {
  const res = await app.request("/api/settings/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ models: { providers: { proxy: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", apiKey, models: [{ id: "model-a", input: ["text"] }] } } } })
  });
  expect(res.status).toBe(200);
}

async function checkProxy(app: Hono, body: Record<string, unknown> = {}, name = "proxy") {
  const res = await app.request(`/api/settings/providers/${name}/check`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: await res.json() };
}

test("settings provider check: a listing that answers is ready with its model count", async () => {
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    const { status, body } = await checkProxy(app);
    expect(status).toBe(200);
    expect(body).toMatchObject({ ok: true, providerName: "proxy", result: "ready", modelCount: 2 });
    expect(typeof body.checkedAt).toBe("string");
  }, {}, { httpClient: { fetch: async () => Response.json({ data: [{ id: "model-a" }, { id: "model-b" }] }) } });
});

test("settings provider check: a refused key fails with the status and the provider's message", async () => {
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    expect((await checkProxy(app)).body).toMatchObject({ ok: true, result: "failed", httpStatus: 401, message: "401 Unauthorized: bad key" });
  }, {}, { httpClient: { fetch: async () => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401, statusText: "Unauthorized" }) } });
});

test("settings provider check: a fresh result is reused within maxAgeMs, and a replaced key is checked anew", async () => {
  let calls = 0;
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    await checkProxy(app);
    await checkProxy(app, { maxAgeMs: 3_600_000 });
    expect(calls).toBe(1);
    await checkProxy(app);
    expect(calls).toBe(2);
    await saveProxy(app, "sk-two");
    await checkProxy(app, { maxAgeMs: 3_600_000 });
    expect(calls).toBe(3);
  }, {}, { httpClient: { fetch: async () => { calls += 1; return Response.json({ data: [{ id: "model-a" }] }); } } });
});

test("settings provider check: a failed check is never answered again from the cache; it is checked anew", async () => {
  let calls = 0;
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    expect((await checkProxy(app)).body.result).toBe("failed");
    expect((await checkProxy(app, { maxAgeMs: 3_600_000 })).body.result).toBe("ready");
    expect(calls).toBe(2);
  }, {}, { httpClient: { fetch: async () => {
    calls += 1;
    return calls === 1 ? new Response("down", { status: 503, statusText: "Service Unavailable" }) : Response.json({ data: [{ id: "model-a" }] });
  } } });
});

test("settings provider models: a listing for the old key that lands after a key change is never served for the new key", async () => {
  let releaseFirst: (() => void) | null = null;
  let calls = 0;
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    const first = app.request("/api/settings/providers/proxy/models");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await saveProxy(app, "sk-two");
    releaseFirst!();
    await first;
    const res = await app.request("/api/settings/providers/proxy/models");
    const body = await res.json();
    expect(body.models.map((m: { id: string }) => m.id)).toContain("model-for-sk-two");
    expect(body.models.map((m: { id: string }) => m.id)).not.toContain("model-for-sk-one");
  }, {}, { httpClient: { fetch: async (_url, init) => {
    calls += 1;
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const answer = () => Response.json({ data: [{ id: `model-for-${key}` }] });
    if (calls === 1) return new Promise<Response>((resolve) => { releaseFirst = () => resolve(answer()); });
    return answer();
  } } });
});

test("settings provider check: a ready check refreshes the catalog Add models reads", async () => {
  let listed = ["model-a"];
  await withSettingsApp(async ({ app }) => {
    await saveProxy(app, "sk-one");
    const before = await (await app.request("/api/settings/providers/proxy/models")).json();
    expect(before.models.map((m: { id: string }) => m.id)).toEqual(["model-a"]);
    listed = ["model-a", "model-b"];
    await checkProxy(app);
    const after = await (await app.request("/api/settings/providers/proxy/models")).json();
    expect(after.models.map((m: { id: string }) => m.id)).toEqual(["model-a", "model-b"]);
  }, {}, { httpClient: { fetch: async () => Response.json({ data: listed.map((id) => ({ id })) }) } });
});

test("settings provider check: no key is unchecked and nothing is fetched; Codex is its sign-in", async () => {
  let calls = 0;
  await withSettingsApp(async ({ app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: { providers: {
        proxy: { type: "openai-compatible", baseURL: "http://127.0.0.1:9/v1", models: [] },
        codex: { type: "codex", models: [] }
      } } })
    });
    expect(res.status).toBe(200);
    expect((await checkProxy(app)).body).toMatchObject({ ok: true, result: "unchecked", reason: "no-key" });
    expect((await checkProxy(app, {}, "codex")).body).toMatchObject({ ok: true, result: "unchecked", reason: "signed-in-only" });
    expect(calls).toBe(0);
  }, {}, { httpClient: { fetch: async () => { calls += 1; return Response.json({ data: [] }); } } });
});

test("settings provider check: an unknown provider is a 400", async () => {
  await withSettingsApp(async ({ app }) => {
    const { status, body } = await checkProxy(app, {}, "nobody");
    expect(status).toBe(400);
    expect(body.ok).toBe(false);
  });
});

test("settings config: provider model capabilities are saved and returned", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "work/gpt-5.5"
          },
          providers: {
            work: {
              type: "openai",
              apiKey: "sk-work",
              models: [
                {
                  id: "gpt-5.5",
                  input: ["text", "image", "audio", "video", "document"],
                  supportsReasoning: true
                },
                {
                  id: "gpt-5.4-mini",
                  input: ["image", "text", "document"],
                  supportsReasoning: false
                }
              ]
            }
          }
        }
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.models.providers.work.models).toEqual([
      { id: "gpt-5.5", input: ["text", "image"], supportsReasoning: true },
      { id: "gpt-5.4-mini", input: ["text", "image"], supportsReasoning: false }
    ]);

    const file = savedFlat(dir);
    expect(file.models.providers.work.models).toEqual([
      { id: "gpt-5.5", input: ["text", "image"], supportsReasoning: true },
      { id: "gpt-5.4-mini", input: ["text", "image"], supportsReasoning: false }
    ]);
  });
});

test("settings config: a custom provider's model protocol is saved and returned; another type's is dropped", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          providers: {
            proxy: {
              type: "openai-compatible",
              baseURL: "http://127.0.0.1:9/v1",
              apiKey: "sk-proxy",
              models: [
                { id: "model-a", input: ["text"], protocol: "messages" },
                { id: "model-b", input: ["text"], protocol: "responses" }
              ]
            },
            direct: {
              type: "anthropic",
              apiKey: "sk-direct",
              models: [{ id: "model-c", input: ["text"], protocol: "chat" }]
            }
          }
        }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.models.providers.proxy.models).toEqual([
      { id: "model-a", input: ["text"], protocol: "messages" },
      { id: "model-b", input: ["text"] }
    ]);
    expect(body.models.providers.direct.models).toEqual([{ id: "model-c", input: ["text"] }]);
    const file = savedFlat(dir);
    expect(file.models.providers.proxy.models[0]).toEqual({ id: "model-a", input: ["text"], protocol: "messages" });
    expect(file.models.providers.direct.models[0].protocol).toBeUndefined();
  });
});

test("settings config: ChatGPT plan providers use their sign-in instead of API keys, and sign-out deletes before it revokes", async () => {
  const revocations: Array<{ token: string | null; clientId: string | null; signedInDuring: boolean }> = [];
  let dataDir = "";
  await withSettingsApp(async ({ dir, app }) => {
    let res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: {
          default: {
            model: "codex/gpt-5.5"
          },
          providers: {
            codex: {
              type: "codex",
              serviceTier: "priority",
              apiKey: "should-not-be-stored"
            }
          }
        }
      })
    });
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body.models.providers.codex.apiKeyConfigured).toBe(false);
    expect(body.models.providers.codex.serviceTier).toBe("priority");
    // No built-in list: only the models the provider was saved with.
    expect(body.models.providers.codex.models).toEqual([]);
    expect(body.models.providers.codex.auth).toMatchObject({
      status: "missing",
      configured: false
    });

    const file = savedFlat(dir);
    expect(file.models.providers.codex.type).toBe("codex");
    expect(file.models.providers.codex.serviceTier).toBe("priority");
    expect(file.models.providers.codex.apiKey).toBeUndefined();

    dataDir = dir;
    signInChatGptForTest("codex", dir, { refresh_token: "refresh-to-revoke" }, { oauthClient: "app_issued", subject: "user-dev", email: "dev@example.test" });

    res = await app.request("/api/settings/config");
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.models.providers.codex.apiKeyConfigured).toBe(true);
    expect(body.models.providers.codex.auth).toMatchObject({
      status: "authenticated",
      configured: true,
      email: "dev@example.test",
      accountId: "user-dev"
    });

    res = await app.request("/api/settings/auth/codex/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerName: "codex" })
    });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body).toMatchObject({ revoked: true, auth: { status: "missing", configured: false } });
    // The tokens are gone when OpenAI is asked; the revocation uses those read first.
    expect(revocations).toEqual([{ token: "refresh-to-revoke", clientId: "app_issued", signedInDuring: false }]);
    expect(getCodexAuthStatus("codex", dir).status).toBe("missing");
  }, {}, {
    httpClient: chatGptAuthServer({
      onRevoke: (form) => {
        revocations.push({
          token: form.get("token"),
          clientId: form.get("client_id"),
          signedInDuring: getCodexAuthStatus("codex", dataDir).configured
        });
        return new Response(null, { status: 200 });
      }
    })
  });
});

// OpenAI not answering the revocation does not keep the user signed in.
test("settings config: a sign-out OpenAI refuses to revoke still signs the provider out, and says so", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const saved = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: { providers: { codex: { type: "codex" } } } })
    });
    expect(saved.status).toBe(200);
    signInChatGptForTest("codex", dir);
    const res = await app.request("/api/settings/auth/codex/logout", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerName: "codex" })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ revoked: false, auth: { status: "missing", configured: false } });
  }, {}, { httpClient: chatGptAuthServer({ onRevoke: () => new Response("unavailable", { status: 503 }) }) });
});

test("settings config: Codex link-only login skips opener, validates pasted callback, completes end-to-end, and cancels cleanly", async () => {
  // Verify HTTP routes (/start with openBrowser: false, /complete validation, /cancel).
  await withSettingsApp(async ({ app }) => {
    const startRes = await app.request("/api/settings/auth/codex/start", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providerName: "codex", openBrowser: false })
    });
    expect(startRes.status).toBe(200);
    const started = await startRes.json();
    expect(started.ok).toBe(true);
    expect(started.opened).toBe(false);
    expect(typeof started.requestId).toBe("string");
    expect(String(started.url)).toContain("response_type=code");

    const badComplete = await app.request("/api/settings/auth/codex/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: started.requestId, callbackUrl: "not-a-url" })
    });
    expect(badComplete.status).toBe(400);
    expect((await badComplete.json()).ok).toBe(false);

    const cancelRes = await app.request("/api/settings/auth/codex/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: started.requestId })
    });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({ ok: true, cancelled: true });

    const statusRes = await app.request(`/api/settings/auth/codex/status?requestId=${encodeURIComponent(started.requestId)}`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({ ok: true, status: "failed" });

    const missingCancel = await app.request("/api/settings/auth/codex/cancel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requestId: "req_unknown_missing" })
    });
    expect(missingCancel.status).toBe(200);
    expect(await missingCancel.json()).toEqual({ ok: true, cancelled: false, notFound: true });
  });

  // Verify SettingsService opener is never invoked with openBrowser: false and completeCodexLogin authenticates.
  const openedUrls: string[] = [];
  let nonce = "";
  const service = new SettingsService({
    configStore: new MemoryJsonStore<JsonObject>({ models: { providers: { codex: { type: "codex" } } } }),
    codexAuthStore: new MemoryJsonStore<AuthStoreFile>({}),
    opener: { openUrl: (url: string) => { openedUrls.push(url); return true; } },
    httpClient: chatGptAuthServer({ nonce: () => nonce, models: ["gpt-5.5"] }),
    codexCallbackPort: 0
  });
  const login = await service.startCodexLogin({ providerName: "codex", openBrowser: false });
  expect(login.opened).toBe(false);
  expect(openedUrls).toEqual([]);
  const authorize = new URL(login.url);
  nonce = authorize.searchParams.get("nonce") ?? "";
  const redirectUri = authorize.searchParams.get("redirect_uri") ?? "";
  const state = authorize.searchParams.get("state") ?? "";
  const done = await service.completeCodexLogin({
    requestId: login.requestId,
    callbackUrl: `${redirectUri}?code=manual-1&state=${encodeURIComponent(state)}&client_id=app_manual`
  });
  expect(done).toMatchObject({ status: "authenticated", providerName: "codex", email: "plan@example.test", models: ["gpt-5.5"] });
  expect(service.cancelCodexLogin({ requestId: login.requestId })).toMatchObject({
    cancelled: false,
    status: { status: "authenticated", providerName: "codex", models: ["gpt-5.5"] }
  });
});

// Voice credentials and proxy are completely independent of models.providers:
// legacy `voice.provider` values are accepted without error and normalized to
// standalone "openai" without borrowing any provider's API key or proxy.
test("settings config: voice is standalone and never borrows a provider API key", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: { providers: { Work: { type: "openai", apiKey: "sk-work", proxy: "http://127.0.0.1:7890" } } },
        voice: { provider: "Work" }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect([body.voice.provider, body.voice.providerName, body.voice.providerType, body.voice.apiKeyConfigured]).toEqual(["openai", "", "openai", false]);
    expect(body.voice.proxy).toBeUndefined();
    const file = savedFlat(dir);
    expect([file.voice.provider, file.voice.apiKey]).toEqual([undefined, undefined]);
  });
});

test("settings config: voice proxy saves, sanitizes credentials, preserves auth on unrelated saves, and clears", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const save = (voice: Record<string, unknown>) => app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ voice })
    });

    // Rejects invalid proxy schemes.
    let res = await save({ proxy: "ftp://127.0.0.1:21" });
    expect(res.status).toBe(400);

    // Saves authenticated SOCKS5 proxy, strips userinfo from payload, marks proxyAuthConfigured.
    res = await save({ apiKey: "sk-voice", proxy: "socks5://alice:secret@127.0.0.1:1080" });
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body.voice.apiKeyConfigured).toBe(true);
    expect(body.voice.proxy).toBe("socks5://127.0.0.1:1080");
    expect(body.voice.proxyAuthConfigured).toBe(true);
    expect(savedFlat(dir).voice.proxy).toBe("socks5://alice:secret@127.0.0.1:1080");

    // Omitting proxy on an unrelated voice save preserves stored credentials.
    res = await save({ voice: "cedar" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.voice).toBe("cedar");
    expect(body.voice.proxy).toBe("socks5://127.0.0.1:1080");
    expect(body.voice.proxyAuthConfigured).toBe(true);
    expect(savedFlat(dir).voice.proxy).toBe("socks5://alice:secret@127.0.0.1:1080");

    // Explicit "direct" bypasses host proxy env vars and clears saved credentials.
    res = await save({ proxy: "direct" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.proxy).toBe("direct");
    expect(body.voice.proxyAuthConfigured).toBeUndefined();

    // Blank string resets to system default.
    res = await save({ proxy: "" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.voice.proxy).toBeUndefined();
    expect(body.voice.proxyAuthConfigured).toBeUndefined();
  });
});

test("settings config: a voice saving its own key alongside a ChatGPT plan provider stays standalone", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    signInChatGptForTest("codex", dir);
    const save = (voice: Record<string, unknown>) => app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: { providers: { codex: { type: "codex" } } }, voice })
    });
    let res = await save({ provider: "codex", model: "gpt-realtime-mini" });
    expect(res.status).toBe(200);
    let body = await res.json();
    expect([body.voice.provider, body.voice.providerName, body.voice.providerType]).toEqual(["openai", "", "openai"]);
    expect(body.voice.apiKeyConfigured).toBe(false);
    expect("auth" in body.voice).toBe(false);

    res = await save({ provider: "codex", apiKey: "sk-voice" });
    expect(res.status).toBe(200);
    body = await res.json();
    expect([body.voice.providerType, body.voice.apiKeyConfigured]).toEqual(["openai", true]);
    expect(savedFlat(dir).voice.apiKey).toBe("sk-voice");
  });
});
test.each([
  { agent: { compressionThresholdTokens: 150000 } },
  { server: { port: 4599 } }
])("settings config: unknown agent keys are ignored and pruned on save (%j)", async (patch) => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(
      path.join(dir, "config.json"),
      configJson({
        models: {
          default: { model: "claude/claude-sonnet-4-6", reasoningEffort: "medium" },
          providers: {
            claude: { type: "anthropic", apiKey: "sk-anthropic" }
          }
        },
        agent: {
          preferences: "Keep these preferences.",
          plannerModel: { model: "claude/claude-opus-4-7", reasoningEffort: "high" },
          plannerModelFallbacks: ["claude/claude-haiku-4-5"]
        }
      })
    );

    const before = await app.request("/api/settings/config");
    expect(before.status).toBe(200);
    const expectedAgent = {
      modelOverrides: { manager: false, worker: false },
      managerModel: { model: "claude/claude-sonnet-4-6", reasoningEffort: "medium" },
      workerModel: { model: "claude/claude-sonnet-4-6", reasoningEffort: "medium" },
      managerModelFallbacks: [],
      workerModelFallbacks: []
    };
    expect((await before.json()).agent).toMatchObject(expectedAgent);

    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch)
    });
    expect(res.status).toBe(200);
    expect((await res.json()).agent).toMatchObject(expectedAgent);

    const file = savedFlat(dir);
    expect(file.agent).toEqual({ preferences: "Keep these preferences.", ...patch.agent });
    if (patch.server) expect(file.port).toBe(patch.server.port);
  });
});

function snapshotEnv<K extends string>(keys: readonly K[]): Record<K, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<
    K,
    string | undefined
  >;
}

function restoreEnvSnapshot(snapshot: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(snapshot)) {
    restoreEnv(key, value);
  }
}

function restoreEnv(key: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

test("settings config: Personal agent's route is saved on its own, and null puts it back on the default", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: {
        default: { model: "work/gpt-5.5", reasoningEffort: "medium", modelFallbacks: [{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }] },
        providers: { work: { type: "openai", apiKey: "sk-openai" }, backup: { type: "anthropic", apiKey: "sk-anthropic" } }
      }
    }));
    const post = (agent: Record<string, unknown>) => app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent })
    });
    const before = await (await app.request("/api/settings/config")).json();
    expect(before.agent.personalModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "medium" });
    expect(before.agent.personalModelFallbacks).toEqual([{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }]);
    expect(before.agent.modelOverrides.personal).toBe(false);

    const saved = await post({
      personalModel: { model: "backup/claude-opus-4-7", reasoningEffort: "high" },
      personalModelFallbacks: [{ model: "work/gpt-5.5", reasoningEffort: "high" }]
    });
    expect(saved.status).toBe(200);
    const body = await saved.json();
    expect(body.agent.personalModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "high" });
    expect(body.agent.personalModelFallbacks).toEqual([{ model: "work/gpt-5.5", reasoningEffort: "high" }]);
    expect(body.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: true, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    // The manager's is untouched.
    expect(body.agent.managerModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "medium" });
    const file = savedFlat(dir);
    expect(file.agent.personalModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "high" });

    const cleared = await (await post({ personalModel: null, personalModelFallbacks: null })).json();
    expect(cleared.agent.modelOverrides.personal).toBe(false);
    expect(cleared.agent.personalModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "medium" });
    expect(Object.hasOwn(savedFlat(dir).agent, "personalModel")).toBe(false);
  });
});

test("settings config: saving the personal agent's model, even the default's, makes it a route of its own", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: { default: { model: "work/gpt-5.5", reasoningEffort: "medium" }, providers: { work: { type: "openai", apiKey: "sk-openai" } } }
    }));
    const res = await app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: { personalModel: { model: "work/gpt-5.5", reasoningEffort: "medium" } } })
    });
    expect((await res.json()).agent.modelOverrides.personal).toBe(true);
  });
});

test("settings config: the dream's and memory extraction's routes are saved on their own, and null puts them back on the default", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: {
        default: { model: "work/gpt-5.5", reasoningEffort: "medium", modelFallbacks: [{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }] },
        providers: { work: { type: "openai", apiKey: "sk-openai" }, backup: { type: "anthropic", apiKey: "sk-anthropic" } }
      }
    }));
    const post = async (agent: Record<string, unknown>) => (await app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent })
    })).json();
    const fileAgent = () => savedFlat(dir).agent ?? {};
    const defaultFirst = { model: "work/gpt-5.5", reasoningEffort: "medium" };
    const before = await (await app.request("/api/settings/config")).json();
    for (const route of ["dream", "extraction"] as const) {
      expect(before.agent[`${route}Model`]).toEqual(defaultFirst);
      expect(before.agent[`${route}ModelFallbacks`]).toEqual([{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }]);
    }

    const dream = await post({ dreamModel: { model: "backup/claude-opus-4-7", reasoningEffort: "medium" }, dreamModelFallbacks: [] });
    expect(dream.agent.dreamModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "medium" });
    expect(dream.agent.dreamModelFallbacks).toStrictEqual([]);
    expect(dream.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: true, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    // The extraction's is untouched.
    expect(dream.agent.extractionModel).toEqual(defaultFirst);

    const both = await post({
      extractionModel: { model: "work/gpt-5.5", reasoningEffort: "low" },
      extractionModelFallbacks: [{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }]
    });
    expect(both.agent.extractionModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "low" });
    expect(both.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: true, extraction: true, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    expect(fileAgent().dreamModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "medium" });
    expect(fileAgent().extractionModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "low" });

    const cleared = await post({ dreamModel: null, dreamModelFallbacks: null, extractionModel: null, extractionModelFallbacks: null });
    expect(cleared.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    expect(cleared.agent.dreamModel).toEqual(defaultFirst);
    expect(["dreamModel", "dreamModelFallbacks", "extractionModel", "extractionModelFallbacks"].filter((key) => Object.hasOwn(fileAgent(), key))).toStrictEqual([]);
  });
});

test("settings config: a route whose keys the file holds as null follows the default, also in a save's answer", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: { default: { model: "work/gpt-5.5", reasoningEffort: "medium" }, providers: { work: { type: "openai", apiKey: "sk-openai" } } },
      agent: {
        managerModel: null, managerModelFallbacks: null, workerModel: null, workerModelFallbacks: null, personalModel: null, personalModelFallbacks: null,
        dreamModel: null, dreamModelFallbacks: null, extractionModel: null, extractionModelFallbacks: null,
        subagentModel: null, subagentModelFallbacks: null
      }
    }));
    // A save of something else answers with the routes as they are.
    const res = await app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: { preferences: "Short replies." } })
    });
    expect((await res.json()).agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: false, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
  });
});

test("settings config: the subagent route is saved on its own; unset it reads as not set, with the default's chain, and null unsets it", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: {
        default: { model: "work/gpt-5.5", reasoningEffort: "medium", modelFallbacks: [{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }] },
        providers: { work: { type: "openai", apiKey: "sk-openai" }, backup: { type: "anthropic", apiKey: "sk-anthropic" } }
      }
    }));
    const post = async (agent: Record<string, unknown>) => (await app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent })
    })).json();
    const fileAgent = () => savedFlat(dir).agent ?? {};
    const before = await (await app.request("/api/settings/config")).json();
    expect(before.agent.modelOverrides.subagent).toBe(false);
    // Where switching it on starts: the default's chain.
    expect(before.agent.subagentModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "medium" });
    expect(before.agent.subagentModelFallbacks).toEqual([{ model: "backup/claude-sonnet-4-6", reasoningEffort: "low" }]);

    const own = await post({ subagentModel: { model: "backup/claude-opus-4-7", reasoningEffort: "high" }, subagentModelFallbacks: [] });
    expect(own.agent.subagentModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "high" });
    expect(own.agent.subagentModelFallbacks).toStrictEqual([]);
    expect(own.agent.modelOverrides).toEqual({ manager: false, worker: false, personal: false, voiceAssistant: false, dream: false, extraction: false, subagent: true, page: false, skillReview: false, managerRequestCheck: false, managerStopCheck: false, memoryRepeatCheck: false, toolReviewScreen: false, toolReviewSecondLook: false });
    expect(fileAgent().subagentModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "high" });
    expect(fileAgent().subagentModelFallbacks).toStrictEqual([]);

    const cleared = await post({ subagentModel: null, subagentModelFallbacks: null });
    expect(cleared.agent.modelOverrides.subagent).toBe(false);
    expect(cleared.agent.subagentModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "medium" });
    expect(["subagentModel", "subagentModelFallbacks"].filter((key) => Object.hasOwn(fileAgent(), key))).toStrictEqual([]);
  });
});

test("settings config: the page updates' route is saved on its own, apart from the subagents', and null unsets it", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: {
        default: { model: "work/gpt-5.5", reasoningEffort: "medium" },
        providers: { work: { type: "openai", apiKey: "sk-openai" }, backup: { type: "anthropic", apiKey: "sk-anthropic" } }
      }
    }));
    const post = async (agent: Record<string, unknown>) => (await app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent })
    })).json();
    const fileAgent = () => savedFlat(dir).agent ?? {};
    const before = await (await app.request("/api/settings/config")).json();
    expect([before.agent.modelOverrides.page, before.agent.pageModel]).toEqual([false, { model: "work/gpt-5.5", reasoningEffort: "medium" }]);
    const own = await post({ pageModel: { model: "backup/claude-opus-4-7", reasoningEffort: "high" }, pageModelFallbacks: [] });
    expect(own.agent.pageModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "high" });
    expect([own.agent.modelOverrides.page, own.agent.modelOverrides.subagent]).toEqual([true, false]);
    expect(fileAgent().pageModel).toEqual({ model: "backup/claude-opus-4-7", reasoningEffort: "high" });
    const cleared = await post({ pageModel: null, pageModelFallbacks: null });
    expect(cleared.agent.modelOverrides.page).toBe(false);
    expect(["pageModel", "pageModelFallbacks"].filter((key) => Object.hasOwn(fileAgent(), key))).toStrictEqual([]);
  });
});

test("settings config: a subagent route saved as the default's own chain is still set, in the save's answer and on the next read", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: { default: { model: "work/gpt-5.5", reasoningEffort: "medium" }, providers: { work: { type: "openai", apiKey: "sk-openai" } } }
    }));
    const res = await app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: { subagentModel: { model: "work/gpt-5.5", reasoningEffort: "medium" }, subagentModelFallbacks: [] } })
    });
    expect((await res.json()).agent.modelOverrides.subagent).toBe(true);
    // A subagent runs on it, not on the asking agent's route: the next read says so too.
    const read = await (await app.request("/api/settings/config")).json();
    expect(read.agent.modelOverrides.subagent).toBe(true);
    expect(read.agent.subagentModel).toEqual({ model: "work/gpt-5.5", reasoningEffort: "medium" });
  });
});

// --- Web search ---------------------------------------------------------

const writeConfig = (dir: string, value: Record<string, unknown>) => fs.writeFileSync(path.join(dir, "config.json"), configJson(value));
const readConfigFile = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
const postWebSearch = (app: Hono, webSearch: unknown) =>
  app.request("/api/settings/config", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ webSearch }) });

test("web search: every kind is listed with its fields, and a key is never sent", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    writeConfig(dir, {
      models: { providers: {
        p: { type: "openai", apiKey: "sk-test-provider", models: [{ id: "m1" }] },
        a: { type: "anthropic", apiKey: "sk-test-anthropic", models: [{ id: "c1" }] },
        k: { type: "kilo", apiKey: "kk", models: [{ id: "x" }] }
      } },
      webSearch: { use: "tavily", kinds: { tavily: { apiKey: "tvly-secret-key" } } }
    });
    const text = await (await app.request("/api/settings/config")).text();
    expect(text).not.toContain("tvly-secret-key");
    const body = JSON.parse(text);
    expect(body.webSearch.use).toBe("tavily");
    expect(body.webSearch.kinds.map((k: { id: string; label: string }) => [k.id, k.label])).toEqual([["model", "Model search"], ["tavily", "Tavily"], ["exa", "Exa"], ["searxng", "SearXNG"]]);
    const [model, tavily, exa, searxng] = body.webSearch.kinds;
    expect([tavily.setUp, tavily.description, tavily.fields]).toEqual([true, "Tavily's search API.", [{ key: "apiKey", type: "secret", label: "API key", required: true, value: "", configured: true }]]);
    expect([exa.setUp, exa.fields[0].configured]).toEqual([false, false]);
    expect(searxng.fields).toEqual([{ key: "address", type: "url", label: "Address", required: true, value: "", placeholder: "https://search.example.com" }]);
    expect(model.fields[0]).toMatchObject({ key: "model", type: "model", label: "Model", description: "Only models on the Responses or Messages API can search.", value: "" });
    expect(model.fields[0].options).toEqual([{ value: "p/m1", label: "p/m1 · Responses" }, { value: "a/c1", label: "a/c1 · Messages" }]);
    expect(model.fields[1]).toMatchObject({ key: "api", type: "choice", label: "API", value: "model" });
    expect(model.fields[1].options.map((o: { label: string }) => o.label)).toEqual(["As the model is set", "Responses", "Messages"]);
    expect(model.fields[2]).toMatchObject({ key: "effort", type: "choice", label: "Reasoning effort", value: "low" });
  });
});

test("web search: a saved model no longer listed stays the first option, as it is", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    writeConfig(dir, { models: { providers: { p: { type: "openai", apiKey: "k", models: [{ id: "m1" }] } } }, webSearch: { use: "model", kinds: { model: { model: "p/old" } } } });
    const body = await (await app.request("/api/settings/config")).json();
    expect(body.webSearch.kinds[0].fields[0].options).toEqual([{ value: "p/old", label: "p/old" }, { value: "p/m1", label: "p/m1 · Responses" }]);
  });
});

test("web search: a use this build lacks reads as off and keeps its values", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    writeConfig(dir, { webSearch: { use: "retired", kinds: { retired: { key: "v" } } } });
    const body = await (await app.request("/api/settings/config")).json();
    expect(body.webSearch.use).toBe("off");
    expect((await postWebSearch(app, { kinds: { exa: { apiKey: "ex" } } })).status).toBe(200);
    expect(readConfigFile(dir).webSearch.kinds.retired).toEqual({ key: "v" });
  });
});

test("web search: each kind's setup is kept across choices; a blank key keeps the key, null removes it", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    expect((await postWebSearch(app, { use: "exa", kinds: { exa: { apiKey: " ex-key " } } })).status).toBe(200);
    expect(readConfigFile(dir).webSearch).toEqual({ use: "exa", kinds: { exa: { apiKey: "ex-key" } } });
    expect((await postWebSearch(app, { use: "searxng", kinds: { searxng: { address: "https://s.test" } } })).status).toBe(200);
    expect(readConfigFile(dir).webSearch).toEqual({ use: "searxng", kinds: { exa: { apiKey: "ex-key" }, searxng: { address: "https://s.test" } } });
    await postWebSearch(app, { kinds: { exa: { apiKey: "" } } });
    expect(readConfigFile(dir).webSearch.kinds.exa).toEqual({ apiKey: "ex-key" });
    const body = await (await postWebSearch(app, { kinds: { exa: { apiKey: null } } })).json();
    expect(readConfigFile(dir).webSearch.kinds.exa).toBeUndefined();
    expect(body.webSearch.kinds.find((k: { id: string }) => k.id === "exa").fields[0].configured).toBe(false);
    await postWebSearch(app, { kinds: { searxng: { address: "" } } });
    await postWebSearch(app, { use: "off" });
    expect(fs.existsSync(path.join(dir, "config.json")) ? readConfigFile(dir).webSearch : undefined).toBeUndefined();
  });
});

test("web search: an unknown kind, an unknown field, a bad address and a bad choice are refused", async () => {
  await withSettingsApp(async ({ app }) => {
    for (const [patch, error] of [
      [{ use: "bing" }, "webSearch.use is not supported"],
      [{ kinds: { bing: { apiKey: "x" } } }, "bing is not supported"],
      [{ kinds: { exa: { region: "cn" } } }, "region is not supported"],
      [{ kinds: { searxng: { address: "ftp://s.test" } } }, "Address must be an http or https address"],
      [{ kinds: { model: { effort: "huge" } } }, "effort is not supported"],
      [{ kinds: { exa: { apiKey: 7 } } }, "apiKey must be a string"]
    ] as const) {
      const res = await postWebSearch(app, patch);
      expect([res.status, (await res.json()).error]).toEqual([400, error]);
    }
  });
});

// Kilo's per-model tags are internal: a listing hands them to the registry and
// they stay out of every Settings answer, a check's cached listing included.
test("settings provider models: Kilo's tags stay out of the answer after a check fills the catalog", async () => {
  const handed: Array<[string, Record<string, string>]> = [];
  await withSettingsApp(async ({ app }) => {
    const saved = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: { providers: { kilo: { type: "kilo", apiKey: "sk-kilo", models: [{ id: "vendor/claude-x", input: ["text"] }] } } } })
    });
    expect(saved.status).toBe(200);
    expect((await checkProxy(app, {}, "kilo")).body.result).toBe("ready");
    const body = await (await app.request("/api/settings/providers/kilo/models")).json();
    expect(body.models.map((m: { id: string }) => m.id)).toContain("vendor/claude-x");
    expect("kiloApis" in body).toBe(false);
    // Both the check and a fresh listing hand the tags to the registry.
    await app.request("/api/settings/providers/kilo/models?refresh=1");
    expect(handed).toEqual([["kilo", { "vendor/claude-x": "messages" }], ["kilo", { "vendor/claude-x": "messages" }]]);
  }, {}, {
    httpClient: { fetch: async () => Response.json({ data: [{ id: "vendor/claude-x", opencode: { ai_sdk_provider: "anthropic" } }] }) },
    onKiloModelApis: (connection, apis) => { handed.push([connection, Object.fromEntries(apis)]); }
  });
});

// A Kilo list depends on the organisation: a listing for the old one that
// lands after the organisation changed is never served for the new one.
test("settings provider models: a Kilo listing for the old organisation that lands after a change is never served", async () => {
  let releaseFirst: (() => void) | null = null;
  let calls = 0;
  const saveKilo = async (app: Hono, organizationId: string) => {
    const res = await app.request("/api/settings/config", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ models: { providers: { kilo: { type: "kilo", apiKey: "sk-kilo", organizationId, models: [{ id: "vendor/model-x", input: ["text"] }] } } } })
    });
    expect(res.status).toBe(200);
  };
  await withSettingsApp(async ({ app }) => {
    await saveKilo(app, "org-one");
    const first = app.request("/api/settings/providers/kilo/models");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await saveKilo(app, "org-two");
    releaseFirst!();
    await first;
    const body = await (await app.request("/api/settings/providers/kilo/models")).json();
    expect(body.models.map((m: { id: string }) => m.id)).toContain("model-for-org-two");
    expect(body.models.map((m: { id: string }) => m.id)).not.toContain("model-for-org-one");
  }, {}, { httpClient: { fetch: async (_url, init) => {
    calls += 1;
    const org = new Headers(init?.headers).get("x-kilocode-organizationid") ?? "";
    const answer = () => Response.json({ data: [{ id: `model-for-${org}` }] });
    if (calls === 1) return new Promise<Response>((resolve) => { releaseFirst = () => resolve(answer()); });
    return answer();
  } } });
});

test("settings config: idle compaction round-trips, is kept on a save, and is refused out of range", async () => {
  await withSettingsApp(async ({ dir, app }) => {
    const get = async () => (await (await app.request("/api/settings/config")).json()).agent;
    const post = (agent: Record<string, unknown>) => app.request("/api/settings/config", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent })
    });
    expect(await get()).toMatchObject({ idleCompactionEnabled: true, idleCompactionLeadMinutes: 5, idleCompactionMinTokens: 200000 });
    expect((await post({ idleCompactionEnabled: false, idleCompactionLeadMinutes: 10, idleCompactionMinTokens: 150000 })).status).toBe(200);
    expect((await post({ preferences: "Prefer short replies." })).status).toBe(200);
    const saved = savedFlat(dir).agent;
    expect(saved).toMatchObject({ idleCompactionEnabled: false, idleCompactionLeadMinutes: 10, idleCompactionMinTokens: 150000 });
    expect(await get()).toMatchObject({ idleCompactionEnabled: false, idleCompactionLeadMinutes: 10, idleCompactionMinTokens: 150000 });
    for (const bad of [
      { idleCompactionLeadMinutes: 0 }, { idleCompactionLeadMinutes: 60 }, { idleCompactionMinTokens: 999 },
      // Whole numbers only, no coercion.
      { idleCompactionLeadMinutes: true }, { idleCompactionLeadMinutes: "10" }, { idleCompactionLeadMinutes: [10] },
      { idleCompactionLeadMinutes: 7.5 }, { idleCompactionMinTokens: 150000.5 }, { idleCompactionMinTokens: "150000" }
    ]) {
      expect((await post(bad)).status).not.toBe(200);
    }
  });
});

// --- ChatGPT sign-in ------------------------------------------------------

const signingKey = await generateKeyPair("RS256");
const signingJwk = { ...(await exportJWK(signingKey.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };

/** OpenAI's side of Sign in with ChatGPT: discovery, keys, the code
 *  exchange, revocation and the plan's model list. Any other GET answers with
 *  the keys, since the discovery answer may be cached from an earlier test. */
function chatGptAuthServer(options: {
  onRevoke?: (form: URLSearchParams) => Response;
  /** The nonce of the sign-in whose code is exchanged. */
  nonce?: () => string;
  models?: string[];
}): HttpClient {
  return {
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const form = new URLSearchParams(method === "POST" ? String(init?.body ?? "") : "");
      if (url === `${CHATGPT_AUTH_ISSUER}/.well-known/openid-configuration`) {
        return Response.json({ issuer: CHATGPT_AUTH_ISSUER, jwks_uri: `${CHATGPT_AUTH_ISSUER}/jwks.json`, revocation_endpoint: `${CHATGPT_AUTH_ISSUER}/oauth/revoke` });
      }
      if (url === CHATGPT_TOKEN_URL && form.get("grant_type") === "authorization_code") {
        const idToken = await new SignJWT({ nonce: options.nonce?.() ?? "", email: "plan@example.test" })
          .setProtectedHeader({ alg: "RS256", kid: "test-key" })
          .setIssuer(CHATGPT_AUTH_ISSUER)
          .setAudience(form.get("client_id") ?? "")
          .setSubject("user-plan")
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(signingKey.privateKey);
        return Response.json({
          access_token: "plan-access", refresh_token: "plan-refresh", id_token: idToken, expires_in: 3600,
          scope: `openid profile email offline_access resource.invoke ${CHATGPT_PLAN_SCOPE}`
        });
      }
      if (method === "POST" && form.get("token_type_hint") === "refresh_token") {
        return options.onRevoke?.(form) ?? new Response(null, { status: 200 });
      }
      if (url === "https://api.openai.com/v1/models") {
        return Response.json({ models: (options.models ?? []).map((slug) => ({ slug, visibility: "list" })) });
      }
      if (method === "GET") return Response.json({ keys: [signingJwk] });
      throw new Error(`unexpected request: ${method} ${url}`);
    }
  };
}

/** A whole browser sign-in through Settings, its callback answered as
 *  ChatGPT's redirect would; the config file afterwards and the login's status. */
async function signInThroughSettings(fileConfig: JsonObject, models: string[]) {
  const configStore = new MemoryJsonStore<JsonObject>(fileConfig);
  let nonce = "";
  const service = new SettingsService({
    configStore,
    codexAuthStore: new MemoryJsonStore<AuthStoreFile>({}),
    opener: { openUrl: () => true },
    httpClient: chatGptAuthServer({ nonce: () => nonce, models }),
    codexCallbackPort: 0
  });
  const login = await service.startCodexLogin({ providerName: "codex" });
  const authorize = new URL(login.url);
  nonce = authorize.searchParams.get("nonce") ?? "";
  const callback = (query: Record<string, string>) => {
    const url = new URL(authorize.searchParams.get("redirect_uri") ?? "");
    url.search = new URLSearchParams({ state: authorize.searchParams.get("state") ?? "", ...query }).toString();
    return loopbackGet(url);
  };
  try {
    expect(await callback({ code: "code-1", client_id: "app_issued" })).toBe(200);
  } finally {
    // No callback listener outlives the test.
    if (service.getCodexLoginStatus(login.requestId)?.status === "pending") await callback({ error: "access_denied" }).catch(() => 0);
  }
  return { file: configStore.read() as Record<string, any>, status: service.getCodexLoginStatus(login.requestId) };
}

/** The test's global fetch refuses every request: the callback listener is
 *  reached over the loopback directly, as a browser would. */
function loopbackGet(url: URL): Promise<number> {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    }).on("error", reject);
  });
}

// The listed models go back to the page with the sign-in's status; the page
// decides what to save, so the server writes nothing to config.json.
test("settings sign-in: a sign-in through Settings carries the listed models in its status and leaves config.json as it was", async () => {
  for (const before of [
    { models: { providers: { codex: { type: "codex" } } } },
    { models: { default: { model: "codex/mine" }, providers: { codex: { type: "codex", models: [{ id: "mine" }] } } } }
  ]) {
    const { file, status } = await signInThroughSettings(structuredClone(before), ["gpt-5.5", "gpt-5.4"]);
    expect(status).toMatchObject({ status: "authenticated", email: "plan@example.test", accountId: "user-plan", models: ["gpt-5.5", "gpt-5.4"] });
    expect(file).toEqual(before);
  }
});

// A ChatGPT sign-in's models (models.planModels) are merged into the file as
// it is when the save lands: the sign-in can take minutes, and anything saved
// meanwhile stays.
describe("settings config: a ChatGPT sign-in's models", () => {
  const service = (file: JsonObject) => {
    const store = new MemoryJsonStore<JsonObject>(file);
    const svc = new SettingsService({ configStore: store, reloadConfig: () => loadConfig(undefined, store) });
    return { store, svc };
  };
  const saved = (store: MemoryJsonStore<JsonObject>) => flatFromFile(store.read()) as Record<string, any>;
  const plan = (models: string[], provider = "codex") => ({ models: { planModels: { provider, models } } });

  test("a ChatGPT plan with no models takes them, and the first becomes the empty default", () => {
    const { store, svc } = service({ models: { providers: { codex: { type: "codex" } } } });
    svc.updateConfig(plan(["gpt-5.5", " gpt-5.4 ", "gpt-5.5"]));
    expect(saved(store).models.providers.codex.models).toEqual([
      { id: "gpt-5.5", input: ["text", "image"], supportsReasoning: true },
      { id: "gpt-5.4", input: ["text", "image"], supportsReasoning: true }
    ]);
    expect(saved(store).models.default.model).toBe("codex/gpt-5.5");
  });

  test("a default already set stays", () => {
    const { store, svc } = service({ models: { default: { model: "work/gpt-5" }, providers: { codex: { type: "codex" }, work: { type: "openai", apiKey: "sk-x", models: [{ id: "gpt-5" }] } } } });
    svc.updateConfig(plan(["gpt-5.5"]));
    expect(saved(store).models.providers.codex.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.5"]);
    expect(saved(store).models.default.model).toBe("work/gpt-5");
  });

  test("a plan that has models, a provider of another type and a missing one are left as they are", () => {
    const file = { models: { providers: {
      codex: { type: "codex", models: [{ id: "gpt-5.4" }] },
      work: { type: "openai", apiKey: "sk-x" }
    } } };
    const { store, svc } = service(structuredClone(file));
    svc.updateConfig(plan(["gpt-5.5"]));
    svc.updateConfig(plan(["gpt-5.5"], "work"));
    svc.updateConfig(plan(["gpt-5.5"], "gone"));
    expect(saved(store).models.providers.codex.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.4"]);
    expect(saved(store).models.providers.work.models).toBeUndefined();
    expect(saved(store).models.providers.gone).toBeUndefined();
    expect(saved(store).models.default?.model ?? "").toBe("");
  });

  test("saves made while the sign-in ran stay", () => {
    const { store, svc } = service({ models: { providers: { codex: { type: "codex" } } } });
    // Another tab adds a provider; Routing chooses a default.
    svc.updateConfig({ models: { providers: { codex: { type: "codex" }, work: { type: "openai", apiKey: "sk-x", models: [{ id: "gpt-5" }] } } } });
    svc.updateConfig({ models: { default: { model: "work/gpt-5" } } });
    svc.updateConfig(plan(["gpt-5.5"]));
    expect(Object.keys(saved(store).models.providers).sort()).toEqual(["codex", "work"]);
    expect(saved(store).models.providers.codex.models.map((m: { id: string }) => m.id)).toEqual(["gpt-5.5"]);
    expect(saved(store).models.default.model).toBe("work/gpt-5");
  });

  test("a malformed one is refused", () => {
    const { svc } = service({ models: { providers: { codex: { type: "codex" } } } });
    expect(() => svc.updateConfig({ models: { planModels: "gpt-5.5" } })).toThrow("models.planModels must be an object");
    expect(() => svc.updateConfig(plan(["gpt-5.5"], "bad name"))).toThrow("models.planModels.provider is invalid");
    expect(() => svc.updateConfig({ models: { planModels: { provider: "codex", models: ["", 3] } } })).toThrow("models.planModels.models must be model ids");
  });
});
