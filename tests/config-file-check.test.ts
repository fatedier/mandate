import { expect, test } from "bun:test";
import { configFileProblems } from "../src/server/config/file-check.js";
// config.json as a person or an agent writes it by hand: each value the
// server cannot use as written is a line naming the key, the rule and what
// was given; anything the file leaves out, sets to null or names under a key
// the server does not know is no error.

test("model refs, providers and their models", () => {
  expect(configFileProblems({ models: { default: { model: "gpt-5", reasoningEffort: "huge" } } })).toEqual([
    'models.default.model: must be provider/model (it is "gpt-5")',
    'models.default.reasoningEffort: must be one of provider-default, none, minimal, low, medium, high, xhigh, max (it is "huge")'
  ]);
  expect(configFileProblems({ agent: { routes: { worker: { fallbacks: { model: "p/m" } } } } }))
    .toEqual(["agent.routes.worker.fallbacks: must be a list (it is an object)"]);
  expect(configFileProblems({ models: { providers: { "my proxy": { type: "openai" }, q: {} } } })).toEqual([
    'models.providers["my proxy"]: is not a provider name (letters, digits, ".", "_" and "-")',
    "models.providers.q.type: must be one of openai, custom, kilo, opencode-go, opencode, codex, cindy, google, acp (it is missing)"
  ]);
  expect(configFileProblems({ models: { providers: { p: { type: "codex", serviceTier: "ultrafast", billing: "monthly" } } } })).toEqual([
    'models.providers.p.serviceTier: must be one of "", priority, flex (it is "ultrafast")',
    'models.providers.p.billing: must be one of usage, plan, free (it is "monthly")'
  ]);
  expect(configFileProblems({
    models: { providers: { p: { type: "custom", models: [
      { id: "m", input: ["text", "smell"], protocol: "soap", kind: "judge", contextWindowTokens: 5000, supportsReasoning: "yes" },
      { id: "m" },
      { id: "" },
      { id: "n", price: { input: 1 } }
    ] } } }
  })).toEqual([
    'models.providers.p.models[0].input[1]: must be one of text, image, audio, video, document (it is "smell")',
    'models.providers.p.models[0].supportsReasoning: must be true or false (it is "yes")',
    'models.providers.p.models[0].protocol: must be one of responses, chat, messages (it is "soap")',
    'models.providers.p.models[0].kind: must be "decision" or "embedding" (it is "judge")',
    "models.providers.p.models[0].contextWindowTokens: must be a whole number from 10000 to 100000000 (it is 5000)",
    "models.providers.p.models[2].id: must be text, not empty (it is empty)",
    'models.providers.p.models[3].price: must be { as: "litellm:<model>" } or { as: "models.dev:<provider>/<model>" } or input and output prices, each a number of USD per 1M tokens, 0 or more (it is an object)',
    "models.providers.p.models[1].id: is the same as an earlier model's"
  ]);
  expect(configFileProblems({
    models: { providers: { p: { type: "openai", models: [{ id: "text-embedding-3-small", kind: "embedding" }] } } }
  })).toEqual([]);
  // Legacy type: "openai-compatible" in existing config.json files remains accepted and normalizes to "custom".
  expect(configFileProblems({
    models: { providers: { gw: { type: "openai-compatible", baseURL: "https://gw.example/v1" } } }
  })).toEqual([]);
});

test("an object where a shown value belongs is never shown: it may hold a secret", () => {
  expect(configFileProblems({
    notifications: { channels: [{ id: "c1", kind: "telegram", enabled: { botToken: "123456:ABCDEFsecret" } }] },
    models: { providers: { p: { type: { apiKey: "sk-live-abcdef" }, models: [{ id: "m", price: { input: 1 } }] } } }
  })).toEqual([
    "models.providers.p.type: must be one of openai, custom, kilo, opencode-go, opencode, codex, cindy, google, acp (it is an object)",
    'models.providers.p.models[0].price: must be { as: "litellm:<model>" } or { as: "models.dev:<provider>/<model>" } or input and output prices, each a number of USD per 1M tokens, 0 or more (it is an object)',
    "notifications.channels[0].enabled: must be true or false (it is an object)"
  ]);
});

test("a secret given the wrong type is never shown", () => {
  expect(configFileProblems({
    models: { providers: { p: { type: "openai", apiKey: 123456789 } } },
    voice: { apiKey: true },
    webSearch: { kinds: { brave: { apiKey: 42 } } },
    notifications: { channels: [{ id: "c1", kind: "telegram", values: { botToken: 987654321 } }] }
  })).toEqual([
    "models.providers.p.apiKey: must be text (it is a number)",
    "webSearch.kinds.brave.apiKey: must be text (it is a number)",
    "notifications.channels[0].values.botToken: must be text (it is a number)",
    "voice.apiKey: must be text (it is true or false)"
  ]);
});
