import { expect, test } from "bun:test";
import { buildModelOptions } from "@/routes/activity/logs/model-options";

// Activity names the API a call spoke, as recorded with the call, and offers
// the log's model filter by the provider's name from Settings.

test("buildModelOptions: every model the log has, most recently used first, then any the loaded rows add", () => {
  const row = (id: string, providerName: string, model: string) =>
    ({ id, provider: "openai-compatible", providerName, model }) as never;
  const options = buildModelOptions(
    [row("a", "gateway", "vendor/new"), row("b", "gateway", "vendor/fast")],
    "mirror", "vendor/fast",
    [{ provider: "gateway", model: "vendor/fast" }, { provider: "gateway", model: "vendor/old" }, { provider: "mirror", model: "vendor/fast" }]
  );
  // The chosen one leads, then the server's list in its order, then what only the rows hold.
  expect(options.map((o) => o.label)).toEqual([
    "Any model",
    "mirror / vendor/fast",
    "gateway / vendor/fast",
    "gateway / vendor/old",
    "gateway / vendor/new"
  ]);
});
