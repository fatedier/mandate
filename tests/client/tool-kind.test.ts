import { expect, test } from "bun:test";
import { toolKind } from "../../src/client/routes/window/chat/tool-kind.js";

test("a name the map does not own is a plain tool, even one every object inherits", () => {
  expect(["constructor", "toString", "__proto__", "hasOwnProperty"].map(toolKind)).toEqual(["tool", "tool", "tool", "tool"]);
});
