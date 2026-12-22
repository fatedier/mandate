import { expect, test } from "bun:test";
import { apiPath, apiWebSocketPath } from "../src/client/lib/api-base.js";
import { api } from "../src/client/lib/api-paths.js";

test("API paths encode provider names and terminal IDs", () => {
  expect(api.settingsProviderModels("open router")).toBe("/api/settings/providers/open%20router/models");
  expect(api.paneById("%12")).toBe("/api/panes/%2512");
  expect(api.paneSplit("%12")).toBe("/api/panes/%2512/split");
  expect(api.terminalWindow("@12")).toBe("/api/terminals/windows/%4012");
});

test("API queries carry refresh flags, filters and encoded values", () => {
  expect(api.settingsProviderModels("proxy", { refresh: true })).toBe("/api/settings/providers/proxy/models?refresh=1");
  expect(api.settingsAcpQuotas({ refreshStale: true })).toBe("/api/settings/acp/quotas?refreshStale=1");
  expect(api.taskBoardTasks({ deleted: true })).toBe("/api/task-board/tasks?deleted=1");
  expect(api.calendar(1000, 2000)).toBe("/api/calendar?from=1000&to=2000");
  expect(api.codexAuthStatus("req 1")).toBe("/api/settings/auth/codex/status?requestId=req%201");
  expect(api.activitySummary(30)).toBe("/api/activity/summary?days=30");
  expect(api.activitySummary(30, "purpose", { tz: "Asia/Singapore" })).toBe("/api/activity/summary?days=30&group=purpose&tz=Asia%2FSingapore");
});

test("api base: desktop injection prefixes HTTP and WebSocket paths", () => {
  // bun:test runs without a DOM, so api-base's `typeof window === "undefined"`
  // guard short-circuits. Stub globalThis.window for this case so we can
  // exercise the desktop-config branch.
  const g = globalThis as unknown as {
    window?: { __MANDATE_DESKTOP__?: { apiBaseUrl?: string } };
  };
  const previous = g.window;
  try {
    g.window = { __MANDATE_DESKTOP__: { apiBaseUrl: "http://127.0.0.1:49152/" } };
    expect(apiPath("/api/state")).toBe("http://127.0.0.1:49152/api/state");
    expect(apiWebSocketPath("/api/terminal?paneId=p1")).toBe(
      "ws://127.0.0.1:49152/api/terminal?paneId=p1"
    );
  } finally {
    if (previous === undefined) delete g.window;
    else g.window = previous;
  }
});
