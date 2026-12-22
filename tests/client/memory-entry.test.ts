import { describe, expect, test } from "bun:test";
import { entryLocation, previewText } from "../../src/client/routes/memory/memory-entry.js";
import { memoryEntry } from "../helpers/client-builders.js";

describe("entryLocation", () => {
  // The recorded names say where it was extracted; the dream can move it since.
  test("where it lives now wins over the names recorded where it was extracted", () => {
    const moved = memoryEntry({ scope: "project", projectId: "p_project4", metadata: { sourceMetadata: { projectName: "project-1", workerName: "research" } } });
    expect(entryLocation(moved, (id) => (id === "p_project4" ? "project-4" : undefined))).toBe("project-4");
    const stayed = memoryEntry({ scope: "project", projectId: "p_project1", workerId: "wkr_1", metadata: { sourceMetadata: { projectName: "project-1", workerName: "research" } } });
    expect(entryLocation(stayed, (id) => (id === "p_project1" ? "project-1" : undefined))).toBe("project-1 / research");
    // Moved into a new project of the same name: the recorded worker is the old project's.
    const sameName = memoryEntry({ scope: "project", projectId: "p_project12", workerId: null, metadata: { sourceMetadata: { projectName: "project-1", workerName: "old-release-worker" } } });
    expect(entryLocation(sameName, (id) => (id === "p_project12" ? "project-1" : undefined))).toBe("project-1");
    const mine = memoryEntry({ scope: "user", metadata: { sourceMetadata: { projectName: "project-1", workerName: "research" } } });
    expect(entryLocation(mine)).toBe("yours");
  });

  test("an unresolvable UUID is shortened rather than crowding out the content", () => {
    const uuid = "6f7a8b9c-0d1e-4f2a-9b3c-5d6e7f8a9b0c";
    expect(entryLocation(memoryEntry({ scope: "project", projectId: uuid }))).toBe("6f7a8b9c");
  });

});

// Memory's two-line previews show a memory's text with any word too long to
// read there (a hash, a path) shortened in the middle, so the sentence around
// it still shows. The memory itself is never changed.
describe("previewText", () => {
  test("characters are counted and kept whole as a person sees them", () => {
    // 29 emoji are 58 UTF-16 units: shortened by characters, none cut in half.
    expect(previewText("😀".repeat(29))).toBe(`${"😀".repeat(12)}…${"😀".repeat(12)}`);
    // 28 of them are 56 units but 28 characters: left as they are.
    expect(previewText("😀".repeat(28))).toBe("😀".repeat(28));
  });

});
