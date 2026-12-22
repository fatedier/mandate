import { expect, test } from "bun:test";
import {
  projectSessionNameForDataDir, resolveCollision
} from "../src/server/platform/naming/names.js";

const dataDir = "/tmp/mandate-prod";
test("projectSessionNameForDataDir: throws on empty / pure-symbol input", () => {
  expect(() => projectSessionNameForDataDir("", dataDir)).toThrow(/empty/);
  expect(() => projectSessionNameForDataDir("   ", dataDir)).toThrow(/empty/);
  expect(() => projectSessionNameForDataDir("---", dataDir)).toThrow(/empty/);
});

test("resolveCollision: appends -2, -3 ... until free", () => {
  const taken = new Set(["md-foo", "md-foo-2"]);
  expect(resolveCollision("md-foo", (n) => taken.has(n))).toBe("md-foo-3");
});
