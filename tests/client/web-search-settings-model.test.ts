import { expect, test } from "bun:test";
import type { SettingsConfigResponse, WebSearchSettingsConfig } from "@shared/settings";
import { webSearchStatus } from "@/routes/settings/web-search-settings-model";

const config = (webSearch: WebSearchSettingsConfig) => ({ webSearch }) as unknown as SettingsConfigResponse;
const SECTION: WebSearchSettingsConfig = {
  use: "exa",
  kinds: [
    { id: "exa", label: "Exa", description: "Exa's search API.", setUp: true, fields: [{ key: "apiKey", type: "secret", label: "API key", required: true, value: "", configured: true }] },
    { id: "searxng", label: "SearXNG", description: "d", setUp: false, fields: [{ key: "address", type: "url", label: "Address", required: true, value: "https://s.test" }] }
  ]
};

test("the status is read from what is saved", () => {
  expect(webSearchStatus(config({ ...SECTION, use: "off" }))).toEqual({ tone: "idle", label: "Off" });
  expect(webSearchStatus(config({ ...SECTION, use: "gone" }))).toEqual({ tone: "idle", label: "Off" });
  expect(webSearchStatus(config(SECTION))).toEqual({ tone: "ready", label: "Ready" });
  expect(webSearchStatus(config({ ...SECTION, use: "searxng" }))).toEqual({ tone: "attention", label: "Not set up" });
});
