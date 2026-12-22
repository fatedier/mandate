import { expect, test } from "bun:test";
import { markdownToRuns, markdownToText } from "@/lib/markdown-text";

test.each([
  ["See **[the guide](/docs)** and `samples`.", "See the guide and samples."],
  ["已确认**两处都已修复（含回归）**后提交。", "已确认两处都已修复（含回归）后提交。"],
  ["## Plan\n\n- Ship it\n- Check logs", "Plan\nShip it\nCheck logs"],
  ["> One  \n> two", "One\ntwo"],
  ["```yaml\n  retries: 3\n  timeout: 10\n```", "  retries: 3\n  timeout: 10"],
  ["| Check | Result |\n| --- | --- |\n| Build | **ok** |\n| Lint |  |", "Check · Result\nBuild · ok\nLint"],
  ["---", ""]
])("markdownToText preserves the text and line breaks in %j", (markdown, text) => {
  expect(markdownToText(markdown)).toBe(text);
});

// A worker's card draws its question as one line with its links kept: the
// same words as markdownToText, split where a link begins and ends.
test("markdownToRuns: markdownToText's words, its links kept as links, a canvas's path bare or as code among them", () => {
  const cases: Array<[string, Array<{ text: string; href?: string }>]> = [
    ["Roll out **staged** per [Rollout plan](/canvas/cnv_qwertyAsdf1), keeping `cache.ttl`?", [
      { text: "Roll out staged per " }, { text: "Rollout plan", href: "/canvas/cnv_qwertyAsdf1" }, { text: ", keeping cache.ttl?" }
    ]],
    ["See /canvas/cnv_qwertyAsdf1 now", [{ text: "See " }, { text: "/canvas/cnv_qwertyAsdf1", href: "/canvas/cnv_qwertyAsdf1" }, { text: " now" }]],
    ["`/canvas/cnv_qwertyAsdf1`", [{ text: "/canvas/cnv_qwertyAsdf1", href: "/canvas/cnv_qwertyAsdf1" }]],
    ["Follow [the plan][p] first?\n\n[p]: /canvas/cnv_qwertyAsdf1", [
      { text: "Follow " }, { text: "the plan", href: "/canvas/cnv_qwertyAsdf1" }, { text: " first?" }
    ]],
    ["Pick one:\n\n- one\n- see [the log](https://example.com/log)", [
      { text: "Pick one:" }, { text: "\n" }, { text: "one" }, { text: "\n" }, { text: "see " }, { text: "the log", href: "https://example.com/log" }
    ]]
  ];
  for (const [markdown, runs] of cases) {
    expect(markdownToRuns(markdown)).toEqual(runs);
    expect(markdownToRuns(markdown).map((run) => run.text).join("")).toBe(markdownToText(markdown));
  }
});

// Whatever the markdown holds, the runs say the same words: HTML written as a
// block among them.
test("markdownToRuns says markdownToText's words for any question: a block of HTML too", () => {
  for (const markdown of [
    "<details><summary>May I proceed?</summary></details>",
    "Ship it?\n\n<div>See the notes</div>\n\n```\nnpm run release\n```",
    "Shipped.  \nDetails are [here](https://example.com/details).",
    "| Check | Result |\n| --- | --- |\n| Build | see [the log](https://example.com/log) |\n| Lint |  |",
    "Read the [release notes](/canvas/cnv_qwertyAsdf1) before shipping?"
  ]) {
    expect(markdownToRuns(markdown).map((run) => run.text).join("")).toBe(markdownToText(markdown));
  }
});
