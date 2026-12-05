import { expect, test } from "bun:test";
import {
  terminalDimension,
  terminalScaleDimension,
  paneTerminalGeometry,
  terminalInitialHistoryRows,
  terminalWebSocketUrl,
  TERMINAL_DESKTOP_HISTORY_ROWS,
  TERMINAL_MOBILE_HISTORY_ROWS
} from "../src/client/lib/terminal-helpers.js";

test("terminalDimension: clamps within range", () => {
  expect(terminalDimension(50, 100, 20, 300)).toBe(50);
  expect(terminalDimension(10, 100, 20, 300)).toBe(20);
  expect(terminalDimension(500, 100, 20, 300)).toBe(300);
  expect(terminalDimension(undefined, 100, 20, 300)).toBe(100);
  expect(terminalDimension(NaN, 100, 20, 300)).toBe(100);
});

test("terminalScaleDimension: same idea, fractional allowed", () => {
  expect(terminalScaleDimension(8.4, 10, 5, 18)).toBe(8.4);
  expect(terminalScaleDimension(2, 10, 5, 18)).toBe(5);
  expect(terminalScaleDimension(99, 10, 5, 18)).toBe(18);
  expect(terminalScaleDimension(undefined, 10, 5, 18)).toBe(10);
});

test("paneTerminalGeometry uses pane dimensions with sane defaults", () => {
  expect(paneTerminalGeometry({ paneWidth: 80, paneHeight: 24 })).toEqual({ cols: 80, rows: 24 });
  expect(paneTerminalGeometry({})).toEqual({ cols: 100, rows: 32 });
  expect(paneTerminalGeometry(null)).toEqual({ cols: 100, rows: 32 });
});

test("terminalWebSocketUrl: names the pane's pid when one is given, and only then", () => {
  expect(new URL(terminalWebSocketUrl("%5", 80, 24, 1000, { pid: 4242 }), "ws://x").searchParams.get("pid")).toBe("4242");
  expect(new URL(terminalWebSocketUrl("%5", 80, 24), "ws://x").searchParams.has("pid")).toBe(false);
});

test("terminalWebSocketUrl: builds ws path with paneId/cols/rows as query", () => {
  const url = terminalWebSocketUrl("%5", 80, 24);
  // URLSearchParams encodes "%" as "%25", giving paneId=%255
  expect(url).toMatch(/\/api\/terminal\?/);
  expect(url).toMatch(/paneId=%255/);
  expect(url).not.toMatch(/projectId=/);
  expect(url).toMatch(/cols=80/);
  expect(url).toMatch(/rows=24/);
  expect(url).toMatch(new RegExp(`historyRows=${TERMINAL_DESKTOP_HISTORY_ROWS}`));
});

test("terminalWebSocketUrl: marks initial web fit when requested", () => {
  const url = terminalWebSocketUrl("%5", 120, 50, TERMINAL_DESKTOP_HISTORY_ROWS, { fit: true });
  expect(url).toMatch(/fit=1/);
});

test("terminalInitialHistoryRows: uses 500 rows on mobile viewports and 1000 on desktop", () => {
  const original = globalThis.matchMedia;
  try {
    globalThis.matchMedia = ((query: string) => ({
      matches: query === "(max-width: 760px)",
      media: query
    })) as unknown as typeof globalThis.matchMedia;
    expect(TERMINAL_MOBILE_HISTORY_ROWS).toBe(500);
    expect(terminalInitialHistoryRows()).toBe(500);

    globalThis.matchMedia = ((query: string) => ({
      matches: false,
      media: query
    })) as unknown as typeof globalThis.matchMedia;
    expect(terminalInitialHistoryRows()).toBe(1000);
  } finally {
    globalThis.matchMedia = original;
  }
});
