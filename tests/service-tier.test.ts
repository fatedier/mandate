import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { generateText } from "ai";
import { loadConfig } from "../src/server/config.js";
import { createAgentProvider } from "../src/server/modules/agent/llm-provider.js";
import { setCodexServiceTier } from "../src/server/modules/settings/config-patch-helpers.js";
import { buildProviderConfigs } from "../src/server/runtime/agent-provider-config.js";
import { configJson } from "./helpers/config-file.js";
import { mockFetch } from "./helpers/fetch.js";
import { tempDir } from "./helpers/temp.js";

// A route's step may ask for a service tier. It goes out as chosen, whatever
// the model is called, on the connections whose API has the field, and
// nowhere else.

type Step = { model: string; serviceTier?: string };

/** The worker route's models, built from a config file whose default route
 *  is these steps. */
function route(providers: Record<string, Record<string, unknown>>, steps: Step[]) {
  const dir = tempDir("md-tier-");
  const [first, ...rest] = steps;
  fs.writeFileSync(path.join(dir, "config.json"), configJson({
    models: { default: { ...first, modelFallbacks: rest }, providers }
  }));
  return buildProviderConfigs(loadConfig(dir), "worker");
}

/** The body of the request a step's model sends, caught before it leaves. */
async function requestBody(cfg: ReturnType<typeof buildProviderConfigs>[number]): Promise<Record<string, unknown>> {
  let body: Record<string, unknown> = {};
  mockFetch((call) => {
    body = JSON.parse(String(call.init?.body ?? "{}"));
    return new Response("stop here", { status: 400 });
  });
  await generateText({ model: createAgentProvider(cfg).model, prompt: "hi", maxRetries: 0 }).catch(() => {});
  return body;
}

test("a Gemini step sends its tier in the field Gemini's API reads", async () => {
  const [step] = route(
    { g: { type: "google", apiKey: "not-a-real-key", models: [{ id: "gemini-3-flash" }] } },
    [{ model: "g/gemini-3-flash", serviceTier: "flex" }]
  );
  expect((await requestBody(step!)).serviceTier).toBe("flex");
});

test("a ChatGPT plan's provider-wide tier saved as Ultrafast is none", () => {
  for (const serviceTier of ["ultrafast", "Ultrafast"]) {
    const target: Record<string, unknown> = { serviceTier: "priority" };
    setCodexServiceTier(target, { serviceTier });
    expect(target).toEqual({});
  }
  const target: Record<string, unknown> = {};
  setCodexServiceTier(target, { serviceTier: "flex" });
  expect(target).toEqual({ serviceTier: "flex" });
});
