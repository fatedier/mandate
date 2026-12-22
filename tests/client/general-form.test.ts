import { describe, expect, test } from "bun:test";
import {
  buildAgentsPatch,
  buildWebAccessPatch,
  compressionThresholdError,
  deriveAgentsUnit,
  idleMinTokensError
} from "@/routes/settings/general-form";
import type { SettingsConfigResponse } from "@shared/settings";

/** Only the fields the derive functions read; cast keeps the fixture small. */
const config = {
  ok: true,
  server: { host: "127.0.0.1", port: 4173 },
  agent: {
    preferences: "Prefer Claude for planning.", compressionThresholdTokens: 128000,
    idleCompactionEnabled: true, idleCompactionMinTokens: 150000,
    toolReviewEnabled: false, toolReviewRules: "Ask me before anything touches production."
  }
} as SettingsConfigResponse;

describe("general-form patches", () => {
  test.each(["", "999", "1,000.5", "9007199254740992"])(
    "rejects an invalid threshold before sending settings: %j",
    (compressionThresholdTokens) => {
      const error = "Enter a whole number of at least 1,000 tokens.";
      expect(compressionThresholdError(compressionThresholdTokens)).toBe(error);
      expect(() => buildAgentsPatch({
        ...deriveAgentsUnit(config),
        compressionThresholdTokens
      })).toThrow(error);
    }
  );

  test("buildWebAccessPatch rejects out-of-range and non-integer ports", () => {
    expect(() => buildWebAccessPatch({ host: "127.0.0.1", port: "70000" })).toThrow(
      "Port must be an integer between 0 and 65535."
    );
    expect(() => buildWebAccessPatch({ host: "127.0.0.1", port: "80.5" })).toThrow(
      "Port must be an integer between 0 and 65535."
    );
  });
});

describe("idle compaction fields", () => {
  test("buildAgentsPatch sends enabled and minTokens", () => {
    const patch = buildAgentsPatch(deriveAgentsUnit(config));
    expect(patch.agent?.idleCompactionEnabled).toBe(true);
    expect(patch.agent?.idleCompactionMinTokens).toBe(150000);
  });
  test.each(["999", "x"])("refuses a smallest context of %j with the threshold's words", (min) => {
    expect(idleMinTokensError(min)).toBe("Enter a whole number of at least 1,000 tokens.");
    expect(() => buildAgentsPatch({ ...deriveAgentsUnit(config), idleCompactionMinTokens: min })).toThrow("Enter a whole number of at least 1,000 tokens.");
  });
});
