import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../src/server/config.js";
import {
  resolveModelSelection
} from "../src/server/config/model-resolution.js";
import { applySettingsConfigPatch } from "../src/server/modules/settings/config-schema.js";
import { buildSettingsConfigPayload } from "../src/server/modules/settings/settings-payload.js";
import { tempDir } from "./helpers/temp.js";

// A model's kind: a decision model answers typed questions over OpenRouter's
// Decisions API instead of chatting. Only a custom provider can serve one.

const providerPatch = (type: string, models: unknown[]) => ({
  models: { providers: { gw: { type, baseURL: "https://gw.example/v1", apiKey: "sk-test", models } } }
});
const JUDGE = { id: "vendor/judge-1", input: ["text"], kind: "decision" };
const EMBED = { id: "text-embedding-3-small", input: ["text"], kind: "embedding" };

function loadFile(raw: unknown) {
  const dir = tempDir("md-model-kind-");
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(raw));
  return loadConfig(dir);
}

test("a kind other than decision is refused", () => {
  expect(() => applySettingsConfigPatch({}, providerPatch("custom", [{ ...JUDGE, kind: "chatty" }])))
    .toThrow(/models\[\]\.kind must be decision/);
});

test("embedding models keep kind on supporting providers and drop it on unsupported providers", () => {
  for (const type of ["openai", "custom", "google", "cindy", "opencode-go", "opencode"] as const) {
    const raw = applySettingsConfigPatch({}, providerPatch(type, [EMBED, { id: "chat-1", input: ["text"] }]));
    const config = loadFile(raw);
    expect(config.models.providers.gw!.models.map((m) => m.kind)).toStrictEqual(["embedding", undefined]);
    expect(resolveModelSelection(config, { model: "gw/text-embedding-3-small", reasoningEffort: "medium" }).kind).toBe("embedding");
    const payload = buildSettingsConfigPayload(false, { config });
    expect(payload.models.providers.gw!.models[0]!.kind).toBe("embedding");
  }

  for (const type of ["kilo", "codex"] as const) {
    const raw = applySettingsConfigPatch({}, providerPatch(type, [EMBED])) as {
      models: { providers: { gw: { models: Array<Record<string, unknown>> } } };
    };
    expect("kind" in raw.models.providers.gw.models[0]!).toBe(false);
    const config = loadFile({ models: { providers: { gw: { type, apiKey: "sk-test", models: [EMBED] } } } });
    expect(config.models.providers.gw!.models[0]!.kind).toBeUndefined();
  }
});
