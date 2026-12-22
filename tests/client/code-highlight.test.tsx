import { afterEach, expect, test } from "bun:test";
import { HighlightedCode } from "@/components/code-highlight";
import { arrayMove } from "@/lib/array-move";
import { runCleanups } from "../helpers/cleanup.js";
import { mountAsync, settleUntil } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
});

test("HighlightedCode loads shell and its embedded bash grammar before highlighting console blocks", async () => {
  const { host } = await mountAsync(
    <pre><code><HighlightedCode language="console" code={'$ echo "hello"'} /></code></pre>
  );

  await settleUntil(() => host.querySelector(".hljs-string") !== null, "console bash highlight");

  expect(host.querySelector(".hljs-meta")?.textContent?.trim()).toBe("$");
  expect(host.querySelector(".hljs-built_in")?.textContent).toBe("echo");
  expect(host.querySelector(".hljs-string")?.textContent).toBe('"hello"');
});

test("HighlightedCode loads typescript with embedded xml grammar for tsx blocks", async () => {
  const { host } = await mountAsync(
    <pre><code><HighlightedCode language="tsx" code={"const el = <Card title=\"hi\" />;"} /></code></pre>
  );

  await settleUntil(() => host.querySelector(".hljs-tag") !== null, "tsx xml highlight");

  expect(host.querySelector(".hljs-keyword")?.textContent).toBe("const");
  expect(host.querySelector(".hljs-tag")?.textContent).toContain("Card");
});

test("arrayMove moves an item without mutating the input array", () => {
  const input = ["a", "b", "c", "d"];
  expect(arrayMove(input, 0, 2)).toEqual(["b", "c", "a", "d"]);
  expect(arrayMove(input, 3, 1)).toEqual(["a", "d", "b", "c"]);
  expect(arrayMove(input, 0, -1)).toEqual(["b", "c", "d", "a"]);
  expect(input).toEqual(["a", "b", "c", "d"]);
});
