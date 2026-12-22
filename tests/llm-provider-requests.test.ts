import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { generateText } from "ai";
import { loadConfig } from "../src/server/config.js";
import { buildProviderConfigs } from "../src/server/runtime/agent-provider-config.js";
import { createAgentProvider } from "../src/server/modules/agent/llm-provider.js";
import { onCleanup } from "./helpers/cleanup.js";
import { mockFetch } from "./helpers/fetch.js";
import { tempDir } from "./helpers/temp.js";
import { configJson } from "./helpers/config-file.js";

/** Where the agent's model sends its request, and with which key header,
 *  caught before it leaves. */
async function firstRequest(candidate: ReturnType<typeof createAgentProvider>) {
  let seen = { url: "", key: "" };
  mockFetch((call) => {
    const headers = new Headers(call.init?.headers);
    seen = { url: call.url, key: headers.get("x-api-key") ? "x-api-key" : headers.get("authorization") ? "bearer" : "" };
    return new Response("stop here", { status: 400 });
  });
  await generateText({ model: candidate.model, prompt: "hi", maxRetries: 0 }).catch(() => {});
  return seen;
}

describe("a provider's base URL", () => {
  async function requestUrl(provider: "openai" | "anthropic" | "google" | "openai-compatible", baseURL: string): Promise<string> {
    return (await firstRequest(createAgentProvider({ provider, model: "some-model", apiKey: "not-a-real-key", baseURL, reasoningEffort: "provider-default" }))).url;
  }

  // Anthropic and OpenAI-compatible are covered at their exact URLs: the
  // gateway test below, and the custom provider's protocols.
  for (const provider of ["openai", "google"] as const) {
    test(`an ${provider} provider sends the agent's requests to its configured base URL`, async () => {
      const url = await requestUrl(provider, "http://127.0.0.1:9/gateway/v1");
      expect(url).toStartWith("http://127.0.0.1:9/gateway/v1/");
    });
  }

  test("an Anthropic gateway configured without its /v1 is called at /v1, as Settings lists its models", async () => {
    expect({
      bare: await requestUrl("anthropic", "http://127.0.0.1:9/gateway"),
      slash: await requestUrl("anthropic", "http://127.0.0.1:9/gateway/"),
      versioned: await requestUrl("anthropic", "http://127.0.0.1:9/gateway/v1/")
    }).toEqual({
      bare: "http://127.0.0.1:9/gateway/v1/messages",
      slash: "http://127.0.0.1:9/gateway/v1/messages",
      versioned: "http://127.0.0.1:9/gateway/v1/messages"
    });
  });
});

// A custom provider's model is reached over the API its entry names: each
// request below is caught before it leaves, at the URL and with the key
// header that API uses.
describe("a custom provider's model protocol", () => {
  test("a Messages model of a custom provider with no base URL is not configured: no key goes to Anthropic's own host", async () => {
    const previous = process.env.OPENAI_API_KEY;
    onCleanup(() => {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    });
    process.env.OPENAI_API_KEY = "an-openai-key";
    const dir = tempDir("md-protocol-");
    fs.writeFileSync(path.join(dir, "config.json"), configJson({
      models: {
        default: { model: "proxy/model-a" },
        providers: { proxy: { type: "custom", models: [{ id: "model-a", protocol: "messages" }] } }
      }
    }));
    const [candidate] = buildProviderConfigs(loadConfig(dir), "worker");
    expect(candidate!.apiKey).toBe("");
    const calls = mockFetch(() => new Response("stop here", { status: 400 }));
    await generateText({ model: createAgentProvider(candidate!).model, prompt: "hi", maxRetries: 0 }).catch(() => {});
    expect(calls).toStrictEqual([]);
  });
});
