import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FILTERS,
  activeChips,
  entriesQuery,
  filtersFromParams,
  paramsForFilters,
  type MemoryFilters
} from "@/routes/memory/memory-filters";

const params = (s: string) => new URLSearchParams(s);
const filters = (over: Partial<MemoryFilters> = {}): MemoryFilters => ({
  ...DEFAULT_FILTERS,
  ...over
});

describe("filtersFromParams", () => {
  // Browse lists live memories only; an old link's status is not
  // a filter any more, and the read still asks for live ones.
  test("an old link's status=archived opens the live list", () => {
    const f = filtersFromParams(params("status=archived&type=knowledge"));
    expect(f).toEqual({ ...DEFAULT_FILTERS, type: "knowledge" });
    expect(entriesQuery(f, { limit: 50, offset: 0 }).get("status")).toBe("available");
    expect(activeChips(f).map((c) => c.label)).toEqual(["knowledge"]);
  });
});

describe("paramsForFilters", () => {
  test("the source filter is written to the URL and sent to the server", () => {
    const next = paramsForFilters(params("view=browse"), filters({ source: "user" }));
    expect(next.get("source")).toBe("user");
    expect(entriesQuery(filters({ source: "extraction" }), { limit: 50, offset: 0 }).get("source")).toBe("extraction");
    expect(entriesQuery(filters({}), { limit: 50, offset: 0 }).has("source")).toBe(false);
  });
});

describe("entriesQuery", () => {
  test("passes the type and trims the search term", () => {
    const q = entriesQuery(filters({ type: "knowledge", q: "  canvas  " }), { limit: 10, offset: 20 });
    expect(q.get("type")).toBe("knowledge");
    expect(q.get("q")).toBe("canvas");
    expect(q.get("offset")).toBe("20");
  });
});

// Task records left memory: a link that still says type=task filters nothing.
test("type=task in the address is no filter", () => {
  expect(filtersFromParams(new URLSearchParams("type=task")).type).toBe("all");
});
