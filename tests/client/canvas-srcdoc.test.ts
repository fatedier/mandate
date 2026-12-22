import { expect, test } from "bun:test";
import { buildCanvasSrcDoc } from "@/routes/canvas/canvas-srcdoc";

const ASSETS = "http://127.0.0.1:4100/api/canvas/cnv_1/assets/";

test("page content is wrapped in the skeleton with the theme stamped", () => {
  const doc = buildCanvasSrcDoc("<title>Pool</title><main>Hi</main>", { canvasId: "cnv_1", theme: "dark", assetsBaseUrl: ASSETS });
  expect(doc.startsWith('<!doctype html><html data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta http-equiv="Content-Security-Policy"')).toBe(true);
  expect(doc).toContain(":root{color-scheme:light;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)}");
  expect(doc).toContain("body{margin:0;font:14px/1.5");
  expect(doc).toContain("img{max-width:100%}[hidden]{display:none!important}");
  // Its scrollbars are the viewer's: thin, a grey that reads on a light or a
  // dark page, over the page's own ground once the bridge has read it. As
  // faint as the app's own (a grey at 14% lifts white or a dark ground by
  // about as much as the app's thumb does). In a cascade layer that comes
  // before anything of the page's, so whatever the page says of its own
  // scrollbars wins. In the same layer, a picture keeps its proportions in a
  // box that has others (a flex item stretched to its row, a width and a
  // height both set) unless the page says how it fits, in a layer or not.
  expect(doc).toContain("@layer{:root{scrollbar-color:rgb(128 128 128/.14) var(--mandate-ground,transparent)}*{scrollbar-width:thin}img{object-fit:contain}}");
  expect(doc.indexOf("@layer{")).toBeLessThan(doc.indexOf("<body>"));
  const body = doc.slice(doc.indexOf("<body>"));
  expect(body.startsWith("<body><title>Pool</title><main>Hi</main>")).toBe(true);
  expect(body.indexOf("data-mandate-bridge")).toBeGreaterThan(body.indexOf("</main>"));
  expect(body.endsWith("</body></html>")).toBe(true);
  // The CSP names cdn.tailwindcss.com (allowed); nothing loads Tailwind by itself.
  expect(doc).not.toMatch(/<script[^>]*tailwind/i);
});

test("a head script of the viewer's sits after the runtime, before the page and </head>; the CSP is unchanged", () => {
  const plain = buildCanvasSrcDoc("<script>page()</script>", { canvasId: "agent-page", theme: "light", assetsBaseUrl: ASSETS });
  const doc = buildCanvasSrcDoc("<script>page()</script>", { canvasId: "agent-page", theme: "light", assetsBaseUrl: ASSETS, headScript: "<script data-mandate-page>window.mandate = {};</script>" });
  const at = doc.indexOf("data-mandate-page");
  expect(at).toBeGreaterThan(doc.indexOf("data-mandate-runtime"));
  expect(at).toBeLessThan(doc.indexOf("</head>"));
  expect(at).toBeLessThan(doc.indexOf("page()"));
  const csp = (d: string) => d.match(/Content-Security-Policy" content="([^"]*)"/)![1];
  expect(csp(doc)).toBe(csp(plain));
  expect(doc.replace("<script data-mandate-page>window.mandate = {};</script>", "")).toBe(plain);
});
