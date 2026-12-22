import { describe, expect, test } from "bun:test";
import { SETTINGS_SECTION_IDS } from "@/routes/settings/settings-nav";
import {
  SETTINGS_SEARCH_INDEX,
  searchSettings,
  type SettingsSearchEntry
} from "@/routes/settings/settings-search";

const index = (entries: Partial<SettingsSearchEntry>[]): SettingsSearchEntry[] =>
  entries.map((entry) => ({
    section: "general",
    group: "Group",
    label: "Label",
    ...entry
  })) as SettingsSearchEntry[];

describe("settings search index", () => {
  test("every section is reachable from search", () => {
    const covered = new Set(SETTINGS_SEARCH_INDEX.map((e) => e.section));
    for (const id of SETTINGS_SECTION_IDS) expect(covered.has(id)).toBe(true);
  });

});

describe("searchSettings", () => {
  test("matching is case-insensitive and searches the group name too", () => {
    const custom = index([{ label: "Idle timeout", group: "Session" }]);
    expect(searchSettings("IDLE", { desktop: true, index: custom })).toHaveLength(1);
    expect(searchSettings("session", { desktop: true, index: custom })).toHaveLength(1);
  });

});
