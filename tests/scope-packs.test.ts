import { expect, test } from "bun:test";
import type { ScopeRuntime } from "../src/server/runtime/scope.js";
import { buildScopesFromPacks, scopePack } from "../src/server/runtime/scope-packs.js";

function fakeScope(scope: "manager" | "worker"): ScopeRuntime {
  return {
    scope,
    verifyScopeId: () => null,
    buildSystemPrompt: () => "",
    buildToolScope: () => scope === "worker"
      ? { kind: "worker", worker: { workingDir: null }, project: { workingDir: "/tmp" } }
      : { kind: "manager", managerDir: "", projectWorkingDirs: [] },
    wrappedDispatcher: {
      registry: { tools: {} },
      dispatch: async () => ({ result: {} })
    },
    toolDefinitions: []
  };
}

test("buildScopesFromPacks rejects missing required scope", () => {
  expect(() => buildScopesFromPacks([
    scopePack("worker", () => fakeScope("worker"))
  ], ["worker", "manager"])).toThrow(/missing agent scope pack: manager/);
});
