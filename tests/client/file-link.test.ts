import { expect, test } from "bun:test";
import { fileRoute, fileTargetOf, fileTargetOfSearch } from "@/lib/file-link";

// Which links in an agent's text are files: an absolute path that is none of
// the app's pages, or a file:// address; a line after #L, or after a colon.

test("a file:// address names its path, decoded; one on another host does not", () => {
  expect(fileTargetOf("file:///tmp/a%20b.md")).toEqual({ path: "/tmp/a b.md" });
  expect(fileTargetOf("file://localhost/tmp/x.md#L3")).toEqual({ path: "/tmp/x.md", line: 3 });
  expect(fileTargetOf("file://server/share/x.md")).toBeNull();
  expect(fileTargetOf("/tmp/%E4%B8%AD%E6%96%87.md")).toEqual({ path: "/tmp/中文.md" });
});

test("lines: #L42, #L42-L60, a :42 ending; any other fragment is dropped", () => {
  expect(fileTargetOf("/a/b.ts#L42")).toEqual({ path: "/a/b.ts", line: 42 });
  expect(fileTargetOf("/a/b.ts#L42-L60")).toEqual({ path: "/a/b.ts", line: 42, end: 60 });
  expect(fileTargetOf("/a/b.ts#L42-60")).toEqual({ path: "/a/b.ts", line: 42, end: 60 });
  expect(fileTargetOf("/a/b.ts:42")).toEqual({ path: "/a/b.ts", line: 42 });
  expect(fileTargetOf("/a/b.ts:42:7")).toEqual({ path: "/a/b.ts", line: 42 });
  expect(fileTargetOf("/a/notes.md#intro")).toEqual({ path: "/a/notes.md" });
  expect(fileTargetOf("/a/b.ts#L0")).toEqual({ path: "/a/b.ts" });
});

test("a file's page address carries its path and lines, and reads back", () => {
  const target = { path: "/tmp/a b/中文.md", line: 42, end: 60 };
  const route = fileRoute(target);
  expect(route.startsWith("/file?")).toBe(true);
  expect(fileTargetOfSearch(route.slice("/file".length))).toEqual(target);
  expect(fileTargetOfSearch(fileRoute({ path: "/tmp/x.md" }).slice(5))).toEqual({ path: "/tmp/x.md" });
  expect(fileTargetOfSearch("?path=relative.md")).toBeNull();
  expect(fileTargetOfSearch("")).toBeNull();
});
