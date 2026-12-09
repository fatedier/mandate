import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadConfig } from "../src/server/config/load-config.js";
import { createAgentRuntimeProviders } from "../src/server/runtime/agent-providers.js";
import { candidateImageSupport } from "../src/server/runtime/agent-scopes.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

// The dream's and a skill review's models say, as an agent's do, whether
// each takes an image: as input, by its provider's list, and inside a tool
// result on its route.
test("candidateImageSupport reads each model's image input from its provider's list", () => {
  const dir = tempDir("md-loop-images-");
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: {
      default: { model: "main/gpt-5.5", modelFallbacks: [{ model: "backup/vision-1" }] },
      providers: {
        main: { type: "openai", apiKey: "main-key", models: [{ id: "gpt-5.5", input: ["text"] }] },
        backup: { type: "openai-compatible", apiKey: "backup-key", baseURL: "https://backup.example/v1", models: [{ id: "vision-1", input: ["text", "image"] }] }
      }
    },
    agent: {}
  }));
  const config = loadConfig(dir);
  const candidates = createAgentRuntimeProviders(config).workerProvider.candidates;
  expect(candidates.map((candidate) => candidateImageSupport(config, candidate))).toEqual([
    { supportsImageInput: false, supportsToolResultImages: true },
    { supportsImageInput: true, supportsToolResultImages: true }
  ]);
});
