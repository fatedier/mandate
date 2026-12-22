import { describe, expect, test } from "bun:test";
import { canvasOutline, removeCanvasBlock } from "../src/server/modules/canvas/canvas-outline.js";

/**
 * A canvas is maintained like a source file — far more `edit` calls than
 * `write` across assistant messages touching canvas paths. Inserting anchors on
 * any nearby tag; deleting means matching a whole block, so nothing is ever
 * deleted. These two functions make removal cost what insertion costs.
 *
 * The structure they address follows how canvases are written: a heading's
 * nearest ancestor is a `<div>` more often than not, so the
 * addressable level is the container's direct children rather than whatever
 * wraps a heading.
 */

const doc = (main: string, wrapper = "main") =>
  `<!doctype html><html><head><style>.a{color:red}</style></head>` +
  `<body><${wrapper}>${main}</${wrapper}></body></html>`;

describe("canvasOutline", () => {
  test("a block that is itself a heading names itself", async () => {
    const outline = await canvasOutline(doc(`<h1>Bare title</h1><section><p>x</p></section>`));
    expect(outline.blocks[0]!.label).toBe("Bare title");
  });

});

describe("removeCanvasBlock", () => {
  test("removing the last block leaves an addressable, empty canvas", async () => {
    const one = doc(`<section><h2>Only</h2></section>`);
    const result = await removeCanvasBlock(one, 1, "Only");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.outline.blocks).toHaveLength(0);
  });

});

describe("a report written as page content only (no <body>)", () => {
  test("without a single wrapper, its top-level blocks are addressed by their position among siblings", async () => {
    const flat = "<style>h2{}</style><section><h2>A</h2></section><section><h2>B</h2></section>";
    const outline = await canvasOutline(flat);
    expect(outline.container).toBe("body");
    expect(outline.blocks.map((b) => [b.index, b.label])).toEqual([[2, "A"], [3, "B"]]);
    const result = await removeCanvasBlock(flat, 3, "B");
    if (!result.ok) throw new Error(result.error);
    expect(result.html).toBe("<style>h2{}</style><section><h2>A</h2></section>");
  });
});

describe("void elements between blocks", () => {
  test("keep their place in the index, so removal takes the block the outline named", async () => {
    const page = '<title>T</title><meta name="viewport" content="width=1280"><section><h2>A</h2></section><section><h2>B</h2></section>';
    const outline = await canvasOutline(page);
    expect(outline.blocks.map((b) => [b.index, b.label])).toEqual([[3, "A"], [4, "B"]]);
    const result = await removeCanvasBlock(page, 4, "B");
    if (!result.ok) throw new Error(result.error);
    expect(result.html).toBe('<title>T</title><meta name="viewport" content="width=1280"><section><h2>A</h2></section>');
  });
});

test("an unknown index is answered with the indices that exist", async () => {
  const flat = "<style>h2{}</style><section><h2>A</h2></section><section><h2>B</h2></section>";
  const result = await removeCanvasBlock(flat, 1, "A");
  expect(result).toEqual({ ok: false, error: "no block at index 1 (addressable: 2, 3)" });
});
