import { expect, test } from "bun:test";
import { hasOwnDocumentShell, readCanvasTitle, readDeclaredViewport } from "../src/server/modules/canvas/canvas-html.js";

test("a document shell inside an attribute or a template is not the page's shell", () => {
  expect(hasOwnDocumentShell('<iframe srcdoc="<html><body>Preview</body></html>"></iframe>')).toBe(false);
  expect(hasOwnDocumentShell("<template><body>x</body></template>")).toBe(false);
  expect(hasOwnDocumentShell("<p>a < b</p><main>x</main>")).toBe(false);
  // A shell after other content: the parser has made its own <html> and
  // <body> by then and folds these tags into them.
  expect(hasOwnDocumentShell("<p>a < b</p><body>")).toBe(true);
  expect(hasOwnDocumentShell("<title>R</title><html lang=zh><main>x</main></html>")).toBe(true);
  expect(hasOwnDocumentShell("<title>R</title>\n<!DOCTYPE html>\n<p>x</p>")).toBe(true);
});

test("non-ASCII text before a tag and unquoted values read as the browser reads them", () => {
  expect(readCanvasTitle("İ<title>Rapor</title>")).toBe("Rapor");
  expect(readCanvasTitle("<title>İstanbul</title>")).toBe("İstanbul");
  expect(readDeclaredViewport('İ<meta name="viewport" content="width=1280">')).toEqual({ width: 1280 });
  expect(readDeclaredViewport("<meta name=viewport content=width=1280/>")).toEqual({ invalid: "1280/" });
  expect(readDeclaredViewport('<meta name="viewport" content="width=1280" />')).toEqual({ width: 1280 });
  expect(readCanvasTitle("<title>Cut</title")).toBeNull();
});
