import { expect, test } from "bun:test";
import { Hono } from "hono";
import { DEFAULT_CONFIG } from "../src/server/config/defaults.js";
import type { Config, JsonObject } from "../src/server/config.js";
import { ToolDispatcher, ToolRegistry, TOOL_CALL_STOPPED, type ToolDefinition } from "../src/server/modules/agent/tool-registry.js";
import { createWebTools } from "../src/server/modules/web/web-tools.js";
import { mountWebRoutes } from "../src/server/modules/web/web-routes.js";
import { applyWebSearchPatch, webSearchSettings } from "../src/server/modules/web/web-search-settings.js";
import { CHECK_QUERY, checkWebSearch, createWebSearch } from "../src/server/modules/web/web-search.js";
import { SEARCH_KINDS } from "../src/server/modules/web/kinds/index.js";
import { SearchFailure, type SearchKind } from "../src/server/modules/web/search-kind.js";
import { parseSearchText } from "../src/shared/web-tool-text.js";
import { jsonResponse, mockFetch } from "./helpers/fetch.js";
import { toolContext } from "./helpers/typed.js";

const configWith = (webSearch: Config["webSearch"]): Config => ({ ...structuredClone(DEFAULT_CONFIG), webSearch });
const toolNamed = (tools: readonly ToolDefinition[], name: string) => tools.find((t) => t.name === name)!;
/** A clock that moves on by `step` ms at each reading. */
const ticking = (step: number) => { let t = 0; return () => (t += step); };
// A kind added only here, with a field of every type: it is listed, saved
// and searched with no change outside the kind. Its searches are filed in
// `records`.
function probeKind(records: Array<{ scopeType: string; scopeId: string }> = []): SearchKind {
  return {
    id: "probe", label: "Probe", description: "A test kind.",
    fields: [
      { key: "m", type: "model", label: "M", required: true, accepts: (model) => model.provider === "openai" },
      { key: "p", type: "provider", label: "P", required: false, providerTypes: ["openai"] },
      { key: "s", type: "secret", label: "S", required: true },
      { key: "u", type: "url", label: "U", required: false, placeholder: "https://u.example" },
      { key: "c", type: "choice", label: "C", required: false, options: [{ value: "x", label: "X" }, { value: "y", label: "Y" }], defaultValue: "y" }
    ],
    describe: () => "Probe",
    search: async (setup, query, ctx) => {
      records.push(ctx.record);
      return { results: [{ title: `${setup.c}:${query}`, url: "https://p.test", excerpt: setup.s! }] };
    }
  };
}

test("a failure is an error naming the backend and the reason", async () => {
  const config = configWith({ use: "searxng", kinds: { searxng: { address: "https://s.test" } } });
  mockFetch(() => new Response("no", { status: 403, statusText: "Forbidden" }));
  const registry = new ToolRegistry();
  for (const tool of createWebTools({ getConfig: () => config, wait: async () => {} }).tools) registry.register(tool);
  expect(await new ToolDispatcher(registry).dispatch({ toolCallId: "c", toolName: "web_search", args: { query: "q" } }, toolContext({})))
    .toEqual({ isError: true, error: "Web search failed (SearXNG · s.test): the instance refused JSON output (403)." });
  // A reason that ends a sentence of its own gets no second full stop.
  mockFetch(() => { throw new TypeError("network down."); });
  expect((await new ToolDispatcher(registry).dispatch({ toolCallId: "c", toolName: "web_search", args: { query: "q" } }, toolContext({}))).error)
    .toBe("Web search failed (SearXNG · s.test): network down.");
});

test("a stopped turn aborts the search request", async () => {
  const config = configWith({ use: "exa", kinds: { exa: { apiKey: "k" } } });
  const calls = mockFetch(() => new Promise<Response>(() => {}));
  const stop = new AbortController();
  const tool = toolNamed(createWebTools({ getConfig: () => config }).tools, "web_search");
  const pending = tool.handler({ query: "q" }, toolContext({ signal: stop.signal }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  stop.abort();
  await expect(pending).rejects.toThrow(TOOL_CALL_STOPPED);
  expect((calls[0]!.init!.signal as AbortSignal).aborted).toBe(true);
});

// The check is the user's look at the search, apart from what an agent is
// given: what came back, or what a model said instead of searching.
test("the check shows the search's answer and its first three pages, or what a model said instead of searching", async () => {
  const config = configWith({ use: "found", kinds: { found: {} } });
  const pages = [1, 2, 3, 4, 5].map((i) => ({ title: `Page ${i}`, url: `https://p${i}.test/x`, excerpt: "e" }));
  const kind = (search: SearchKind["search"]): SearchKind => ({ id: "found", label: "Found", description: "", fields: [], describe: () => "Found", search });
  const check = (search: SearchKind["search"]) => checkWebSearch(createWebSearch({ getConfig: () => config, kinds: [kind(search)], now: ticking(1500) }));
  expect(await check(async () => ({ answer: "  Python 3.15.0\n  is the latest.  ", results: pages }))).toEqual({
    result: "works", count: 5, ms: 1500, answer: "Python 3.15.0 is the latest.",
    top: pages.slice(0, 3).map(({ title, url }) => ({ title, url }))
  });
  // No answer, none shown; a long one is cut to what a few lines hold.
  expect(await check(async () => ({ results: pages.slice(0, 1) }))).toEqual({ result: "works", count: 1, ms: 1500, top: [{ title: "Page 1", url: "https://p1.test/x" }] });
  const long = await check(async () => ({ answer: "word ".repeat(400), results: pages })) as { answer: string };
  expect(long.answer.length).toBeLessThanOrEqual(401);
  expect(long.answer.endsWith("…")).toBe(true);
  // A model that answered without searching: the check fails, with what it said.
  expect(await check(async () => { throw new SearchFailure("the model answered without searching", undefined, "I can't search\n  the web here."); }))
    .toEqual({ result: "failed", message: "the model answered without searching", reply: "I can't search the web here." });
  // Any other failure: its reason alone.
  expect(await check(async () => { throw new SearchFailure("401 Unauthorized", 401); })).toEqual({ result: "failed", message: "401 Unauthorized" });
  // An agent is told what it was told before: the reason, not the reply.
  const tool = toolNamed(createWebTools({ getConfig: () => config, kinds: [kind(async () => { throw new SearchFailure("the model answered without searching", undefined, "I can't search the web here."); })] }).tools, "web_search");
  await expect(tool.handler({ query: "q" }, toolContext())).rejects.toThrow("Web search failed (Found): the model answered without searching.");
});

test("the check runs one real search with a fixed query and says what came of it", async () => {
  // A question about something current, so a model that may choose not to
  // search does: a bare word got a request to say what to look up.
  expect(CHECK_QUERY).toBe("What is the latest stable version of Python?");
  const config = configWith({ use: "tavily", kinds: { tavily: { apiKey: "k" } } });
  const calls = mockFetch(() => jsonResponse({ results: [{ title: "a", url: "https://a.test", content: "x" }, { title: "b", url: "https://b.test", content: "y" }] }));
  const top = [{ title: "a", url: "https://a.test" }, { title: "b", url: "https://b.test" }];
  expect(await checkWebSearch(createWebSearch({ getConfig: () => config, now: ticking(2345) }))).toEqual({ result: "works", count: 2, ms: 2345, top });
  expect(JSON.parse(String(calls[0]!.init!.body)).query).toBe("What is the latest stable version of Python?");
  mockFetch(() => new Response(JSON.stringify({ detail: "Invalid key" }), { status: 401, statusText: "Unauthorized" }));
  expect(await checkWebSearch(createWebSearch({ getConfig: () => config }))).toEqual({ result: "failed", message: "401 Unauthorized: Invalid key" });
  expect(await checkWebSearch(createWebSearch({ getConfig: () => configWith({ use: "off", kinds: {} }) }))).toEqual({ result: "failed", message: "Not set up" });
});

// The Settings check, through its route.
const appFor = (webSearch: Config["webSearch"], now?: () => number) => {
  const app = new Hono();
  mountWebRoutes(app, { config: configWith(webSearch), store: null as never }, now ? { now } : {});
  return app;
};
const check = async (app: Hono) => (await app.request("/api/settings/web-search/check", { method: "POST" })).json();

test("the check runs one real search with the saved settings and says how many results and how long", async () => {
  let t = 0;
  const calls = mockFetch(() => jsonResponse({ results: [{ title: "a", url: "https://a.test", content: "x" }, { title: "b", url: "https://b.test", content: "y" }] }));
  expect(await check(appFor({ use: "tavily", kinds: { tavily: { apiKey: "k" } } }, () => (t += 2345)))).toEqual({
    ok: true, result: "works", count: 2, ms: 2345, top: [{ title: "a", url: "https://a.test" }, { title: "b", url: "https://b.test" }]
  });
  expect(calls).toHaveLength(1);
});

test("a kind added only here works end to end with no change outside it", async () => {
  const records: Array<{ scopeType: string; scopeId: string }> = [];
  const probe = probeKind(records);
  const config = configWith({ use: "probe", kinds: { probe: { m: "p/m1", s: "secret" } } });
  const web = createWebTools({ getConfig: () => config, kinds: [...SEARCH_KINDS, probe] });
  const tool = toolNamed(web.tools, "web_search");
  expect(tool.available!()).toBe(true);
  expect(parseSearchText(await tool.handler({ query: "q" }, toolContext({ threadId: "thr_7" })) as string)).toMatchObject({ backend: "Probe", results: [{ title: "y:q", excerpt: "secret" }] });
  expect(await checkWebSearch(web.search)).toMatchObject({ result: "works", count: 1 });
  // An agent's search is filed under its thread; the check under Settings.
  expect(records).toStrictEqual([{ scopeType: "agent_thread", scopeId: "thr_7" }, { scopeType: "settings", scopeId: "web_search" }]);
});

test("a kind added only for the test is listed with its five fields and saved, its secret never sent", () => {
  const kinds = [...SEARCH_KINDS, probeKind()];
  const root: JsonObject = {};
  applyWebSearchPatch(root, { use: "probe", kinds: { probe: { m: "p/m1", p: "p", s: "secret-value", u: "https://u.test", c: "x" } } }, kinds);
  expect(root.webSearch).toEqual({ use: "probe", kinds: { probe: { m: "p/m1", p: "p", s: "secret-value", u: "https://u.test", c: "x" } } });
  const config: Config = { ...structuredClone(DEFAULT_CONFIG), webSearch: root.webSearch as Config["webSearch"] };
  config.models.providers = { p: { type: "openai", baseURL: "", apiKey: "k", models: [{ id: "m1", input: ["text"] }] }, z: { type: "google", baseURL: "", apiKey: "k", models: [{ id: "c1", input: ["text"] }] } };
  const section = webSearchSettings(config, kinds);
  expect(section.use).toBe("probe");
  const listed = section.kinds.find((k) => k.id === "probe")!;
  expect(JSON.stringify(listed)).not.toContain("secret-value");
  expect([listed.setUp, listed.fields.map((f) => [f.key, f.type, f.value])]).toEqual([true, [["m", "model", "p/m1"], ["p", "provider", "p"], ["s", "secret", ""], ["u", "url", "https://u.test"], ["c", "choice", "x"]]]);
  expect(listed.fields[0]!.options).toEqual([{ value: "p/m1", label: "p/m1" }]);
  expect(listed.fields[1]!.options).toEqual([{ value: "p", label: "p" }]);
  expect([listed.fields[2]!.configured, listed.fields[3]!.placeholder, listed.fields[4]!.options]).toEqual([true, "https://u.example", [{ value: "x", label: "X" }, { value: "y", label: "Y" }]]);
});
