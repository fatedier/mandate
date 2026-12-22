import { expect, test } from "bun:test";
import {
  formatBindUrl,
  formatFirstRunStartupLines,
  formatListenLine,
  formatStartupModelLines,
  formatTmuxStartupLine,
  hasConfiguredModel
} from "../src/server/app/startup-log.js";
import { loadConfig, type JsonObject } from "../src/server/config.js";
import { flatConfigStore } from "./helpers/config-file.js";

// The review's line names the screen's first model and the second look's, and
// says off while it is off or has no second look to run on.
test("the startup log says how the tool-call review runs, or that it is off", () => {
  const reviewLine = (agent: JsonObject) => formatStartupModelLines(loadConfig(undefined, flatConfigStore({
    models: {
      default: { model: "codex/gpt-5.5" },
      providers: {
        codex: { type: "codex" },
        gw: { type: "custom", baseURL: "https://gw.example/v1", apiKey: "sk-test", models: [{ id: "judge-1", input: ["text"], kind: "decision" }, { id: "flash", input: ["text"] }] }
      }
    },
    agent
  }))).find((line) => line.startsWith("  Tool-call review:"));
  const quick = { decisionModel: "gw/judge-1", judgementLlmModel: "gw/flash" };
  expect(reviewLine(quick)).toBe("  Tool-call review: off");
  expect(reviewLine({ ...quick, toolReviewEnabled: true })).toBe("  Tool-call review: gw/judge-1 → gw/flash");
  expect(reviewLine({ decisionModel: "gw/judge-1", toolReviewEnabled: true })).toBe("  Tool-call review: off");
});

test("default unconfigured install logs Voice as disabled and reports hasConfiguredModel=false", () => {
  const config = loadConfig(undefined, flatConfigStore({}));
  expect(hasConfiguredModel(config)).toBe(false);
  expect(formatStartupModelLines(config).find((line) => line.startsWith("  Voice:"))).toBe("  Voice: disabled");
  expect(formatFirstRunStartupLines("0.0.0.0", 4173)).toEqual([
    "Open http://127.0.0.1:4173 in your browser to connect a model and finish setup."
  ]);
  expect(formatFirstRunStartupLines("::", 4173)).toEqual([
    "Open http://[::1]:4173 in your browser to connect a model and finish setup."
  ]);
});

test("formatBindUrl and formatListenLine bracket IPv6 hosts and add loopback URL for wildcards", () => {
  expect(formatBindUrl("127.0.0.1", 4173)).toBe("http://127.0.0.1:4173");
  expect(formatBindUrl("::1", 4173)).toBe("http://[::1]:4173");
  expect(formatBindUrl("[::1]", 4173)).toBe("http://[::1]:4173");
  expect(formatBindUrl("::", 4173)).toBe("http://[::]:4173");

  expect(formatListenLine("127.0.0.1", 4173)).toBe("Mandate listening on http://127.0.0.1:4173");
  expect(formatListenLine("::1", 4173)).toBe("Mandate listening on http://[::1]:4173");
  expect(formatListenLine("0.0.0.0", 4173)).toBe("Mandate listening on http://0.0.0.0:4173 (local: http://127.0.0.1:4173)");
  expect(formatListenLine("::", 4173)).toBe("Mandate listening on http://[::]:4173 (local: http://[::1]:4173)");
});

test("formatTmuxStartupLine stays silent when ok and prints actionable guidance when missing or broken", () => {
  expect(formatTmuxStartupLine({ ok: true })).toBeNull();
  const missing = formatTmuxStartupLine({ ok: false, notInstalled: true, error: "spawn tmux ENOENT" });
  expect(missing).toContain("tmux was not found on PATH");
  expect(missing).toContain("brew install tmux");
  expect(missing).toContain("sudo apt install tmux");
  expect(formatTmuxStartupLine({ ok: false, notInstalled: false, error: "permission denied" })).toContain(
    "tmux check failed (permission denied)"
  );
});
