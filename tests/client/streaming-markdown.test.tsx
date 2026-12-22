import { afterEach, expect, spyOn, test } from "bun:test";
import { splitMarkdownBlocks } from "@/components/streaming-markdown";
import { MarkdownView } from "@/components/MarkdownView";
import { AssistantMessage } from "@/routes/window/chat/AssistantMessage";
import * as assistantDisplay from "@/routes/window/chat/assistant-display";
import { runOpenKey, type ToolResultSpec } from "@/routes/window/chat/tool-run-summary";
import type { AgentMessage } from "@/store/agent-chat";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { mount } from "../helpers/mount.js";

afterEach(() => {
  runCleanups();
});

test("splitMarkdownBlocks splits safe top-level blocks while preserving fences, loose lists, and reference links", () => {
  const longDoc = [
    "First paragraph with enough prose to pass the minimum length threshold so streaming block splitting activates cleanly across paragraphs.",
    "",
    "```ts",
    "function demo() {",
    "  const a = 1;",
    "",
    "  return a + 1;",
    "}",
    "```",
    "",
    "1. First ordered item",
    "",
    "2. Second ordered item",
    "",
    "  indented continuation paragraph",
    "",
    "Trailing active streaming paragraph."
  ].join("\n");

  const blocks = splitMarkdownBlocks(longDoc);
  expect(blocks).toHaveLength(4);
  expect(blocks[0]).toStartWith("First paragraph");
  expect(blocks[1]).toContain("const a = 1;\n\n  return a + 1;");
  expect(blocks[2]).toContain("1. First ordered item\n\n2. Second ordered item");
  expect(blocks[2]).toContain("indented continuation paragraph");
  expect(blocks[3]).toBe("Trailing active streaming paragraph.");

  // Reference link definitions (including no-space and blockquote-nested) fall back to single-pass parsing.
  const withRef = `${longDoc}\n\nSee [docs][1].\n\n[1]: https://example.com`;
  expect(splitMarkdownBlocks(withRef)).toEqual([withRef]);

  const withCompactRef = `${longDoc}\n\nSee [docs][id].\n\n[id]:https://example.com`;
  expect(splitMarkdownBlocks(withCompactRef)).toEqual([withCompactRef]);

  const withQuotedRef = `${longDoc}\n\nSee [docs][q].\n\n> [q]: https://example.com`;
  expect(splitMarkdownBlocks(withQuotedRef)).toEqual([withQuotedRef]);

  const withIndentedListRef = `${longDoc}\n\nSee [docs][id].\n\n1. Item\n\n    [id]: https://example.com`;
  expect(splitMarkdownBlocks(withIndentedListRef)).toEqual([withIndentedListRef]);

  const withMultilineRef = `${longDoc}\n\nSee [docs][multi\nline].\n\n[multi\nline]: https://example.com`;
  expect(splitMarkdownBlocks(withMultilineRef)).toEqual([withMultilineRef]);

  // Footnote definitions also fall back to single-pass parsing.
  const withFootnote = `${longDoc}\n\nNote[^1].\n\n[^1]: Footnote body`;
  expect(splitMarkdownBlocks(withFootnote)).toEqual([withFootnote]);

  // Multiline HTML blocks (e.g. <pre>, <!-- -->) keep blank lines intact via single-pass fallback.
  const withHtmlBlock = `${longDoc}\n\n<pre>\n\n**literal text**\n\n</pre>`;
  expect(splitMarkdownBlocks(withHtmlBlock)).toEqual([withHtmlBlock]);

  const withHtmlComment = `${longDoc}\n\n<!--\n\n**comment**\n\n-->`;
  expect(splitMarkdownBlocks(withHtmlComment)).toEqual([withHtmlComment]);

  // HTML type 6/7 blocks (e.g. <details>) can consume fences before a blank line; fall back.
  const withDetailsFence = `${longDoc}\n\n<details>\n\`\`\`\n</details>\n\n\`\`\`\nreal code\n\nmore code\n\`\`\``;
  expect(splitMarkdownBlocks(withDetailsFence)).toEqual([withDetailsFence]);

  // List-contained fences (same-line or indented beneath a list item) fall back conservatively.
  const withListFence = `${longDoc}\n\n- \`\`\`\n  inside list\n  \`\`\`\n\n\`\`\`\nsecond\n\nblock\n\`\`\``;
  expect(splitMarkdownBlocks(withListFence)).toEqual([withListFence]);

  const withIndentedListFence = `- Example\n  \`\`\`\n  nested\n\nOutside list\n\n\`\`\`\n${'print("example")\n'.repeat(14)}\nlast_line\n\`\`\``;
  expect(splitMarkdownBlocks(withIndentedListFence)).toEqual([withIndentedListFence]);

  // Top-level indented code blocks (both leading and mid-doc) fall back to single-pass parsing.
  const withTrailingSpaces = `${"Intro text. ".repeat(20)}\n\n    printf hello   \n\n2. Next step`;
  expect(splitMarkdownBlocks(withTrailingSpaces)).toEqual([withTrailingSpaces]);

  const withLeadingIndentedCode = `    printf hello\n\n2. Next step\n\n${"Explanation text. ".repeat(15)}`;
  expect(splitMarkdownBlocks(withLeadingIndentedCode)).toEqual([withLeadingIndentedCode]);

  const withHeadingIndentedCode = `${"Intro text. ".repeat(20)}\n\n# Commands\n    echo hi\n\n2. Next step`;
  expect(splitMarkdownBlocks(withHeadingIndentedCode)).toEqual([withHeadingIndentedCode]);

  const withThematicBreakCode = `${"Intro text. ".repeat(20)}\n\n- item\n---\n    code\n    \n    \nAfter`;
  expect(splitMarkdownBlocks(withThematicBreakCode)).toEqual([withThematicBreakCode]);

  const withIndentedListLikeCode = `${"Intro. ".repeat(30)}\n\n    - item\n        \n\nAfter`;
  expect(splitMarkdownBlocks(withIndentedListLikeCode)).toEqual([withIndentedListLikeCode]);

  // Bare carriage returns fall back to single-pass parsing.
  const withBareCr = `${"alpha ".repeat(40)}\r\r\`\`\`\ncode\n\nmore\n\`\`\`\n\nafter`;
  expect(splitMarkdownBlocks(withBareCr)).toEqual([withBareCr]);
});

test("MarkdownView streaming mode preserves a single markdown container and equivalent markup", () => {
  const text = [
    "Paragraph one with plenty of words so that streaming block-split rendering splits this reply into multiple top-level blocks without changing DOM structure.",
    "",
    "Paragraph two with **bold** and `inline`.",
    "",
    "Paragraph three trailing."
  ].join("\n");

  const normal = mount(<MarkdownView text={text} />);
  const streaming = mount(<MarkdownView text={text} streaming />);

  expect(streaming.host.querySelectorAll('[data-slot="markdown"]')).toHaveLength(1);
  expect(streaming.host.innerHTML.replace(/>\n</g, "><")).toBe(normal.host.innerHTML.replace(/>\n</g, "><"));
});

test("AssistantMessage skips re-rendering when unrelated transcript maps/sets change and updates for its own calls", () => {
  const msg: AgentMessage = {
    id: "m_hist",
    threadId: "thr_1",
    seq: 2,
    role: "assistant",
    source: "self",
    sourceThreadId: null,
    wakeId: "w_1",
    createdAt: "2026-12-21T10:00:00.000Z",
    content: {
      type: "assistant",
      text: "Checked the file.",
      toolCalls: [{ toolCallId: "tc_own", toolName: "read_file", args: { path: "README.md" } }]
    }
  };
  const ownResult: ToolResultSpec = { result: "ok", isError: false, createdAt: "2026-12-21T10:00:01.000Z" };
  const spy = spyOn(assistantDisplay, "prepareAssistantDisplay");
  onCleanup(() => spy.mockRestore());
  const onToggle = () => {};

  const map1 = new Map<string, ToolResultSpec>([["tc_own", { ...ownResult }]]);
  const exp1 = new Set<string>();
  const elsewhere1 = new Set<string>();

  const { rerender } = mount(
    <AssistantMessage
      message={msg}
      toolResultsByCallId={map1}
      activeToolCallId={null}
      expandedToolIds={exp1}
      onToolExpandedChange={onToggle}
      callsShownElsewhere={elsewhere1}
    />
  );
  const initialCalls = spy.mock.calls.length;
  expect(initialCalls).toBe(1);

  // New unrelated tool result, unrelated active call, and unrelated expanded key -> memo bails out.
  const map2 = new Map<string, ToolResultSpec>([
    ["tc_own", { ...ownResult }],
    ["tc_other", { result: "new", isError: false, createdAt: "2026-12-21T10:01:00.000Z" }]
  ]);
  const exp2 = new Set<string>([runOpenKey("tc_other")]);
  const elsewhere2 = new Set<string>(["tc_other"]);
  rerender(
    <AssistantMessage
      message={msg}
      toolResultsByCallId={map2}
      activeToolCallId="tc_other"
      expandedToolIds={exp2}
      onToolExpandedChange={onToggle}
      callsShownElsewhere={elsewhere2}
    />
  );
  expect(spy.mock.calls.length).toBe(initialCalls);

  // Expanding THIS message's own tool call triggers a re-render.
  const exp3 = new Set<string>([runOpenKey("tc_other"), runOpenKey("tc_own")]);
  rerender(
    <AssistantMessage
      message={msg}
      toolResultsByCallId={map2}
      activeToolCallId="tc_other"
      expandedToolIds={exp3}
      onToolExpandedChange={onToggle}
      callsShownElsewhere={elsewhere2}
    />
  );
  expect(spy.mock.calls.length).toBe(initialCalls + 1);
});
