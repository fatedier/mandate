import { expect, test } from "bun:test";
import { fileFromFlat, flatFromFile } from "../src/server/config/file-layout.js";

// config.json groups its keys (server, panes, agent.routes, agent.checks …);
// the app and the Settings API keep their flat keys. One table maps the two.

test("a blank or null model is a route not set, as an unset route reads", () => {
  expect(fileFromFlat({ agent: { decisionModel: "", workerModel: "  " } })).toEqual({ agent: {} });
  expect(flatFromFile({ agent: { quickJudgements: { decision: { model: null, reasoningEffort: null }, llm: { model: null, fallbacks: null } }, routes: { worker: { model: null, fallbacks: null } } } }))
    .toEqual({ agent: {} });
  // An object with an empty model is a route set to nothing, as before.
  expect(flatFromFile({ agent: { routes: { worker: { model: "" } } } })).toEqual({ agent: { workerModel: { model: "" } } });
});

test("fallbacks written as bare refs in the flat form are fallback objects in the file", () => {
  expect(fileFromFlat({ agent: { managerModelFallbacks: ["p/b", { model: "p/c" }] }, models: { default: { modelFallbacks: ["p/d"] } } })).toEqual({
    agent: { routes: { manager: { fallbacks: [{ model: "p/b" }, { model: "p/c" }] } } },
    models: { default: { fallbacks: [{ model: "p/d" }] } }
  });
});

test("fast route and judgementLlmFollowFast roundtrip between flat and grouped layouts", () => {
  const flat = {
    agent: {
      fastModel: { model: "p/fast-1", reasoningEffort: "low" },
      fastModelFallbacks: [{ model: "p/fast-2", reasoningEffort: "provider-default" }],
      judgementLlmFollowFast: true
    }
  };
  const grouped = fileFromFlat(flat);
  expect(grouped).toEqual({
    agent: {
      routes: {
        fast: {
          model: "p/fast-1",
          reasoningEffort: "low",
          fallbacks: [{ model: "p/fast-2", reasoningEffort: "provider-default" }]
        }
      },
      quickJudgements: {
        followFast: true
      }
    }
  });
  expect(flatFromFile(grouped)).toEqual(flat);
});
