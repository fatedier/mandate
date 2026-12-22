import { describe, expect, it } from "bun:test";
import { SETTINGS_NAV_GROUPS, SETTINGS_SECTION_IDS } from "@/routes/settings/settings-nav";

describe("settings-nav", () => {
  it("groups cover every section exactly once", () => {
    const ids = SETTINGS_NAV_GROUPS.flatMap((g) => g.items.map((i) => i.id));
    expect([...ids].sort()).toEqual([...SETTINGS_SECTION_IDS].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });
});
