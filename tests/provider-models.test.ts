import { expect, test } from "bun:test";
import { fetchProviderModels, type ProviderModelsResult } from "../src/server/modules/settings/provider-models.js";
import type { HttpClient } from "../src/server/platform/http/http-client.js";
import { type AuthStoreFile } from "../src/server/modules/codex/codex-auth-store.js";
import { signInChatGptForTest } from "./helpers/codex.js";
import { MemoryJsonStore } from "./helpers/memory-json-store.js";

function jsonHttp(payload: unknown, opts: { status?: number; capture?: { url?: string; headers?: Record<string, string> } } = {}): HttpClient {
  return {
    async fetch(input, init) {
      if (opts.capture) {
        opts.capture.url = String(input);
        opts.capture.headers = Object.fromEntries(new Headers(init?.headers).entries());
      }
      return new Response(JSON.stringify(payload), {
        status: opts.status ?? 200,
        headers: { "content-type": "application/json" }
      });
    }
  };
}

const neverHttp: HttpClient = {
  async fetch() {
    throw new Error("fetch must not be called");
  }
};

function planStore(signedIn = true) {
  const store = new MemoryJsonStore<AuthStoreFile>({});
  if (signedIn) signInChatGptForTest("plan", store, { access_token: "plan-access" });
  return store;
}

test("a ChatGPT plan without a provider name or client keeps its configured models without a failure", async () => {
  for (const deps of [{ httpClient: neverHttp }, { providerName: "plan", authStore: planStore() }]) {
    const result = await fetchProviderModels({ type: "codex", baseURL: "", apiKey: "", models: [{ id: "gpt-5.5", input: ["text"] }] }, deps);
    expect([result.source, result.models.map((m) => m.id), result.failure]).toEqual(["configured", ["gpt-5.5"], undefined]);
  }
});

test("a ChatGPT plan whose list is refused keeps its configured models and says why", async () => {
  const result = await fetchProviderModels(
    { type: "codex", baseURL: "", apiKey: "", models: [{ id: "gpt-5.5", input: ["text"] }] },
    {
      httpClient: jsonHttp({ error: { code: "subscription_sharing_user_not_eligible", message: "This account cannot use its plan here." } }, { status: 403 }),
      providerName: "plan", authStore: planStore()
    }
  );
  expect([result.source, result.models.map((m) => m.id), result.failure]).toEqual([
    "configured", ["gpt-5.5"], { message: "403: This account cannot use its plan here.", httpStatus: 403 }
  ]);
});

const OPENROUTER_SHAPED = {
  data: [
    { id: "deepseek/deepseek-v4-pro", architecture: { input_modalities: ["text"] }, supported_parameters: ["reasoning", "tools"], context_length: 1048576 },
    { id: "tencent/hy-mt2-7b", architecture: { input_modalities: ["text"] }, supported_parameters: ["temperature"] },
    { id: "openai/gpt-6.1-sol", architecture: { input_modalities: ["text", "image", "file"] }, supported_parameters: ["include_reasoning", "tools"] }
  ]
};

test("a configured model keeps its stored values but carries the listing's declaration", async () => {
  const result = await fetchProviderModels(
    {
      type: "kilo",
      baseURL: "https://api.kilo.ai/api/gateway",
      apiKey: "k",
      models: [
        { id: "deepseek/deepseek-v4-pro", input: ["text", "image"], supportsReasoning: true },
        { id: "only-configured", input: ["text"] }
      ]
    },
    { httpClient: jsonHttp(OPENROUTER_SHAPED) }
  );
  const configured = result.models.find((m) => m.id === "deepseek/deepseek-v4-pro")!;
  expect([configured.input, configured.supportsReasoning, configured.declared, configured.contextWindowTokens]).toEqual([
    ["text", "image"],
    true,
    { image: false, reasoning: true },
    1048576
  ]);
  expect(result.models.find((m) => m.id === "only-configured")?.declared).toBeUndefined();
  expect(result.models.find((m) => m.id === "only-configured")?.contextWindowTokens).toBeUndefined();
});

test("Google live listing extracts inputTokenLimit as contextWindowTokens for chat models only", async () => {
  const result = await fetchProviderModels(
    { type: "google", baseURL: "https://generativelanguage.googleapis.com/v1beta", apiKey: "gk", models: [] },
    {
      httpClient: jsonHttp({
        models: [
          { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"], inputTokenLimit: 1_048_576, thinking: true },
          { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"], inputTokenLimit: 2048 }
        ]
      })
    }
  );
  expect(result.models.find((m) => m.id === "gemini-2.5-pro")?.contextWindowTokens).toBe(1_048_576);
  expect(result.models.find((m) => m.id === "text-embedding-004")?.contextWindowTokens).toBeUndefined();
});

function answer(response: () => Response | Promise<Response>): HttpClient {
  return { fetch: async () => response() };
}

const refused = (body: unknown) => () => new Response(JSON.stringify(body), { status: 401, statusText: "Unauthorized" });
const notFound = (body: string, contentType: string) => () =>
  new Response(body, { status: 404, statusText: "Not Found", headers: { "content-type": contentType } });
const notFoundPage = "<!DOCTYPE html><html lang=\"en\"><head><title>Not Found</title></head><body><h1>404</h1></body></html>";

// What a failed listing says. Every row also keeps the configured models as
// the catalog, as a listing that cannot be used always does.
const failedListings: { name: string; response: () => Response; failure: ProviderModelsResult["failure"] }[] = [
  { name: "a refused listing says why: the status and the provider's own message",
    response: refused({ error: { message: "Invalid API key" } }), failure: { message: "401 Unauthorized: Invalid API key", httpStatus: 401 } },
  // The same words written as a plain string, or as a message beside no error.
  { name: "a refused listing's message may be a plain string",
    response: refused({ error: "Invalid API key" }), failure: { message: "401 Unauthorized: Invalid API key", httpStatus: 401 } },
  { name: "a refused listing's message may stand beside no error",
    response: refused({ message: "Invalid API key" }), failure: { message: "401 Unauthorized: Invalid API key", httpStatus: 401 } },
  { name: "an unreachable provider says what the network said",
    response: () => { throw new Error("connect ECONNREFUSED 127.0.0.1:9"); }, failure: { message: "connect ECONNREFUSED 127.0.0.1:9" } },
  // A gateway's web page for a wrong path is not the provider's words: it came
  // through as "404 Not Found: <!DOCTYPE html><html lang=…", cut at 200.
  { name: "an HTML error page leaves only the status",
    response: notFound(notFoundPage, "text/html; charset=utf-8"), failure: { message: "404 Not Found", httpStatus: 404 } },
  { name: "a page served as text/plain, after blank lines, is still a page",
    response: notFound(`\n  ${notFoundPage}`, "text/plain"), failure: { message: "404 Not Found", httpStatus: 404 } },
  { name: "a plain-text body still says its words",
    response: notFound("route not configured", "text/plain"), failure: { message: "404 Not Found: route not configured", httpStatus: 404 } },
  { name: "a listing that is not a model list says it could not be read",
    response: () => new Response(JSON.stringify({ hello: "world" }), { status: 200, headers: { "content-type": "application/json" } }),
    failure: { message: "The provider's model list could not be read." } }
];

test.each(failedListings)("$name", async ({ response, failure }) => {
  const result = await fetchProviderModels(
    { type: "custom", baseURL: "http://127.0.0.1:9/v1", apiKey: "k", models: [{ id: "model-a", input: ["text"] }] },
    { httpClient: answer(response) }
  );
  expect([result.source, result.models.map((m) => m.id), result.failure]).toEqual(["configured", ["model-a"], failure]);
});

test("no key means no attempt: no failure is reported", async () => {
  const result = await fetchProviderModels(
    { type: "openai", baseURL: "https://api.example/v1", apiKey: "", models: [] },
    { httpClient: neverHttp }
  );
  expect([result.source, result.failure]).toEqual(["configured", undefined]);
});

test("Google lists its generateContent and embedContent models by key header, without the models/ prefix", async () => {
  const capture: { url?: string; headers?: Record<string, string> } = {};
  const result = await fetchProviderModels(
    { type: "google", baseURL: "https://generativelanguage.example/v1beta/", apiKey: "g-key", models: [] },
    { httpClient: jsonHttp({ models: [
      { name: "models/model-a", supportedGenerationMethods: ["generateContent", "countTokens"], inputTokenLimit: 1048576, thinking: true },
      { name: "models/model-b", supportedGenerationMethods: ["generateContent"], thinking: false },
      { name: "models/embedder-c", supportedGenerationMethods: ["embedContent"] },
      { name: "models/ignored-d", supportedGenerationMethods: ["countTokens"] }
    ] }, { capture }) }
  );
  expect(capture.url).toBe("https://generativelanguage.example/v1beta/models?pageSize=1000");
  expect(capture.headers?.["x-goog-api-key"]).toBe("g-key");
  expect(capture.headers?.["authorization"]).toBeUndefined();
  expect([result.source, result.listedCount]).toEqual(["live", 3]);
  expect(result.models.map((m) => [m.id, m.kind ?? null, m.declared ?? null, m.supportsReasoning ?? null])).toEqual([
    ["model-a", null, { reasoning: true }, null],
    ["model-b", null, { reasoning: false }, false],
    ["embedder-c", "embedding", { image: false, reasoning: false }, false]
  ]);
});

test("OpenAI and custom gateways tag embedding models from metadata or conservative id patterns without overriding explicit chat mode", async () => {
  const payload = {
    data: [
      { id: "gpt-5.5" },
      { id: "text-embedding-3-small" },
      { id: "custom-vec-1", mode: "embedding" },
      { id: "vendor/out-vec", architecture: { output_modalities: ["embeddings"] } },
      { id: "text-embedding-helper-chat", mode: "chat" },
      { id: "text-embedding-chat-by-modality", architecture: { output_modalities: ["text"] } }
    ]
  };
  const openai = await fetchProviderModels(
    { type: "openai", baseURL: "https://api.openai.com/v1", apiKey: "sk-o", models: [] },
    { httpClient: jsonHttp(payload) }
  );
  expect(openai.models.map((m) => [m.id, m.kind ?? null])).toEqual([
    ["gpt-5.5", null],
    ["text-embedding-3-small", "embedding"],
    ["custom-vec-1", "embedding"],
    ["vendor/out-vec", "embedding"],
    ["text-embedding-helper-chat", null],
    ["text-embedding-chat-by-modality", null]
  ]);
  const embItem = openai.models.find((m) => m.id === "text-embedding-3-small")!;
  expect([embItem.input, embItem.supportsReasoning, embItem.declared]).toEqual([
    ["text"],
    false,
    { image: false, reasoning: false }
  ]);

  // Providers without embedding support (e.g. kilo) do not tag models as embedding.
  const kilo = await fetchProviderModels(
    { type: "kilo", baseURL: "https://api.kilo.ai/api/gateway", apiKey: "k", models: [] },
    { httpClient: jsonHttp({ data: [{ id: "openai/text-embedding-3-small" }] }) }
  );
  expect(kilo.models[0]?.kind).toBeUndefined();
});
