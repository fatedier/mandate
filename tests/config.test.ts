import { runnableProviderConfigs } from "../src/server/runtime/agent-provider-config.js";
import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig, modelSupportsInput } from "../src/server/config.js";
import type { RetentionConfig } from "../src/server/config/types.js";
import { ConfigFileError } from "../src/server/config/file-check.js";
import { fileFromFlat } from "../src/server/config/file-layout.js";
import { tempDir } from "./helpers/temp.js";

function withCleanEnv(fn) {
  const keys = [
    "PORT",
    "MANDATE_POLL_INTERVAL_MS",
    "MANDATE_CAPTURE_LINES",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "GOOGLE_API_KEY",
    "MANDATE_AGENT_LOG_REQUESTS",
    "MANDATE_LOG_LEVEL",
    "MANDATE_DEBUG",
    "MANDATE_HOST",
    "MANDATE_LOG_STACKS",
    "MANDATE_LLM_STREAM_TRACE",
    "MANDATE_SCHEDULES_DISABLED",
    "MANDATE_SKILLS_DIR"
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) {
    delete process.env[key];
  }

  try {
    return fn();
  } finally {
    for (const key of keys) {
      if (previous.get(key) === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous.get(key);
      }
    }
  }
}

function withTempConfig(config, fn) {
  return withCleanEnv(() => {
    const dir = tempDir("mandate-config-");
    if (config) {
      // Written as the file groups it; the fixtures name the app's flat keys.
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(fileFromFlat(config)), "utf8");
    }
    return fn(dir);
  });
}

// Each row writes a retention block into config.json and reads back the fields
// it names. toMatchObject compares numbers strictly, so a quoted "2500" read
// back as a string fails its row.
const retentionCases: { name: string; retention: unknown; expected: Partial<RetentionConfig> }[] = [
  {
    // Unspecified fields must fall back to their defaults rather than
    // becoming undefined -- retention needs the same field-by-field merge
    // memory and voice already get, not a whole-object replace.
    name: "loadConfig deep-merges a partial retention override with the defaults",
    retention: { chatRetentionDays: 30 },
    expected: { chatRetentionDays: 30, chatMaxTableBytes: 2 * 1024 * 1024 * 1024, chatToolResultHeadChars: 2000 }
  },
  {
    // A key set to null is one the file leaves out.
    name: "loadConfig reads a null retention value as the default",
    retention: { chatToolResultHeadChars: null },
    expected: { chatToolResultHeadChars: 2000 }
  },
  {
    // The floors must not swallow legitimate tuning: a week-long window, a small
    // but usable head, and a 64 MB ceiling are all things a user may mean.
    name: "loadConfig keeps retention values that are merely unusual",
    retention: { chatRetentionDays: 7, chatToolResultHeadChars: 500, chatMaxTableBytes: 64 * 1024 * 1024 },
    expected: { chatRetentionDays: 7, chatToolResultHeadChars: 500, chatMaxTableBytes: 64 * 1024 * 1024 }
  },
];

test.each(retentionCases)("$name", ({ retention, expected }) => {
  withTempConfig({ retention }, (dir) => {
    expect(loadConfig(dir).retention).toMatchObject(expected);
  });
});

test("loadConfig resolves models.default and provider credentials", () => {
  withTempConfig(
    {
      models: {
        default: {
          model: "main/gpt-4.1"
        },
        providers: {
          main: {
            type: "openai",
            apiKey: "openai-key",
            baseURL: "https://openai.example/v1",
            models: [
              { id: "gpt-4.1", input: ["text", "image", "audio", "video", "document"] },
              { id: "gpt-4.1-mini", input: ["text"] }
            ]
          }
        }
      }
    },
    (dir) => {
      const config = loadConfig(dir);
      expect(config.models.default.model).toBe("main/gpt-4.1");
      expect(config.models.providers.main.type).toBe("openai");
      expect(config.models.providers.main.models).toEqual([
        { id: "gpt-4.1", input: ["text", "image", "audio", "video", "document"] },
        { id: "gpt-4.1-mini", input: ["text"] }
      ]);
      expect(modelSupportsInput(config, "main/gpt-4.1", "text")).toBe(true);
      expect(modelSupportsInput(config, "main/gpt-4.1", "image")).toBe(true);
      expect(modelSupportsInput(config, "main/gpt-4.1", "audio")).toBe(true);
      expect(modelSupportsInput(config, "main/gpt-4.1-mini", "text")).toBe(true);
      expect(modelSupportsInput(config, "main/gpt-4.1-mini", "image")).toBe(false);
      expect(config.agent.worker).toMatchObject({
        providerName: "main",
        provider: "openai",
        model: "gpt-4.1",
        apiKey: "openai-key"
      });
    }
  );
});

// The personal agent's, the dream's and memory extraction's routes each read the same
// way; setting one leaves every other route on the default's.
const ownRoutes: { name: string; route: "personal" | "dream" | "fast" }[] = [
  { name: "Personal agent's route is the default when unset or null, and its own when set", route: "personal" },
  { name: "the dream's route is the default when unset or null, and its own when set", route: "dream" },
  { name: "fast tasks' route is the default when unset or null, and its own when set", route: "fast" }
];

test.each(ownRoutes)("$name", ({ route }) => {
  const models = {
    default: { model: "main/gpt-5.5", reasoningEffort: "high", modelFallbacks: [{ model: "backup/gpt-5.5" }] },
    providers: {
      main: { type: "openai", apiKey: "main-key" },
      backup: { type: "custom", apiKey: "backup-key", baseURL: "https://backup.example/v1" }
    }
  };
  const defaultFirst = { model: "main/gpt-5.5", reasoningEffort: "high" } as const;
  // Unset, though the manager has a route of its own: the default's, not the manager's.
  withTempConfig({ models, agent: { managerModel: "backup/gpt-5.5", managerModelFallbacks: [] } }, (dir) => {
    const agent = loadConfig(dir).agent;
    expect(agent[`${route}Model`]).toEqual(defaultFirst);
    expect(agent[route]).toEqual(expect.objectContaining({ providerName: "main", model: "gpt-5.5", modelRef: "main/gpt-5.5" }));
    expect(agent[`${route}ModelFallbacks`]).toEqual([{ model: "backup/gpt-5.5", reasoningEffort: "provider-default" }]);
    expect(agent[`${route}Fallbacks`]).toEqual([expect.objectContaining({ providerName: "backup", modelRef: "backup/gpt-5.5" })]);
  });
  withTempConfig({ models, agent: { [`${route}Model`]: null, [`${route}ModelFallbacks`]: null } }, (dir) => {
    expect(loadConfig(dir).agent[`${route}Model`]).toEqual(defaultFirst);
  });
  withTempConfig({ models, agent: {
    [`${route}Model`]: { model: "backup/gpt-5.5", reasoningEffort: "low" },
    [`${route}ModelFallbacks`]: [{ model: "main/gpt-5.5", reasoningEffort: "low" }]
  } }, (dir) => {
    const agent = loadConfig(dir).agent;
    expect(agent[`${route}Model`]).toEqual({ model: "backup/gpt-5.5", reasoningEffort: "low" });
    expect(agent[route]).toEqual(expect.objectContaining({ providerName: "backup", modelRef: "backup/gpt-5.5", reasoningEffort: "low" }));
    // Its own fallbacks, not the default's.
    expect(agent[`${route}ModelFallbacks`]).toEqual([{ model: "main/gpt-5.5", reasoningEffort: "low" }]);
    expect(agent[`${route}Fallbacks`]).toEqual([expect.objectContaining({ modelRef: "main/gpt-5.5" })]);
    // The other routes stay the default's.
    for (const other of ["manager", "personal", "dream", "fast"] as const) {
      if (other !== route) expect(agent[`${other}Model`]).toEqual(defaultFirst);
    }
  });
});

test("a route with no model has nothing to run Dream & Skills on", () => {
  withTempConfig({}, (dir) => {
    expect(runnableProviderConfigs(loadConfig(dir), "dream")).toEqual([]);
  });
  const models = { default: { model: "main/gpt-5.5", reasoningEffort: "high", modelFallbacks: [] }, providers: { main: { type: "openai", apiKey: "main-key" } } };
  withTempConfig({ models }, (dir) => {
    expect(runnableProviderConfigs(loadConfig(dir), "dream").map((c) => c.model)).toEqual(["gpt-5.5"]);
  });
});

// A value the server cannot use as written stops it; so does a file that is
// not JSON, or not an object.
test("loadConfig refuses a config.json it cannot use, naming the file and each problem", () => {
  const caught = (write: (file: string) => void) => {
    const dir = tempDir("mandate-config-bad-");
    write(path.join(dir, "config.json"));
    try {
      loadConfig(dir);
    } catch (error) {
      return { dir, error: error as ConfigFileError };
    }
    throw new Error("loadConfig took the file");
  };
  const invalid = caught((file) => fs.writeFileSync(file, JSON.stringify({ server: { port: "4777" } })));
  expect(invalid.error).toBeInstanceOf(ConfigFileError);
  expect([invalid.error.file, invalid.error.problems]).toEqual([path.join(invalid.dir, "config.json"), ['server.port: must be a whole number from 0 to 65535 (it is "4777")']]);
  const syntax = caught((file) => fs.writeFileSync(file, '{ "port": 4777, }'));
  expect(syntax.error.message).toStartWith(`${path.join(syntax.dir, "config.json")} is not valid JSON: `);
  const list = caught((file) => fs.writeFileSync(file, "[]"));
  expect(list.error.message).toBe(`${path.join(list.dir, "config.json")} must hold a JSON object`);
});
