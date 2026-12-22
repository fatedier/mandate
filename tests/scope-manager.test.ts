import { expect, test } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { assertReadInScope, assertWriteInScope, type AgentScope } from "../src/server/modules/agent/tool-scope.js";
import { tempDir } from "./helpers/temp.js";
import { workerScope } from "./helpers/typed.js";

function withDataDir(dataDir: string): () => void {
  const old = process.env.MANDATE_DATA_DIR;
  process.env.MANDATE_DATA_DIR = dataDir;
  return () => {
    if (old === undefined) delete process.env.MANDATE_DATA_DIR;
    else process.env.MANDATE_DATA_DIR = old;
  };
}

test("worker and manager scopes allow Mandate data dir read and write", () => {
  const dataDir = path.join(os.homedir(), ".mandate-scope-test");
  const restore = withDataDir(dataDir);
  const wd = tempDir("md-wkr-");
  const managerDir = tempDir("md-manager-");
  const dataPath = path.join(dataDir, "resources", "global", "tool-output", "result.txt");
  try {
    const workerAgentScope = workerScope(wd);
    const managerScope: AgentScope = {
      kind: "manager",
      managerDir,
      projectWorkingDirs: [wd]
    };

    expect(assertReadInScope(dataPath, workerAgentScope)).toBe(path.resolve(dataPath));
    expect(assertWriteInScope(dataPath, workerAgentScope)).toBe(path.resolve(dataPath));
    expect(assertReadInScope(dataPath, managerScope)).toBe(path.resolve(dataPath));
    expect(assertWriteInScope(dataPath, managerScope)).toBe(path.resolve(dataPath));
  } finally {
    restore();
  }
});
