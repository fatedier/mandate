---
name: canvas-design
description: How to make a Mandate design canvas — UI screens (or other fixed-size visuals) as artboards at real sizes, for the user to compare and choose. Load before creating or revising a design canvas.
scope: [manager, worker, personal]
---

# Design canvases

A design canvas is a pan-and-zoom surface holding artboards at real sizes for comparing or approving UI proposals (distinct options, phone + desktop, before + after).

Every artboard follows the page contract below except the `(reports only)` sections: each renders at its board's fixed size with one fixed look (no viewer theme reaches it — draw light/dark as separate artboards with explicit colours).

## Creating

1. Call `canvas` (`action: "create"`, `kind: "design"`) with a real `title` (never "Design" or "Untitled"). `sourcePath` is `canvas.json`; artboards and assets live in that folder.
2. Decide direction before writing: the screens' job, existing product styles to match (read repo components/tokens first; see `craft.md`), and how options differ (`questions.md` for when/how to ask). Pick static vs interactive, name one look, and state assumptions in one line.
3. Write `canvas.json` and each artboard `.html`, then publish once (`canvas` `action: "publish"`). Summarize what you made and assumed in one line.
4. **Do not visually self-check unless asked**: no rendering, screenshots, opening, or re-reading files to verify sizes. Fix publish warnings and publish once more.

## Files & `canvas.json` (full schema + starter: `format.md` via `skill`)

- **`canvas.json`** index:
  `{"v":3,"title":"Checkout redesign","launch":{"view":"canvas"},"pages":[],"boards":{"Main.html":{"x":0,"y":0,"w":390,"h":844,"title":"Cart"},"Checkout.html":{"x":470,"y":0,"w":390,"h":844,"title":"Checkout"}},"order":["Main.html","Checkout.html"],"notes":{}}`
  - `boards`: keyed by relative `.html` path (`[A-Za-z0-9_][A-Za-z0-9_.-]*` segments joined by `/`, no spaces). `x`, `y`, `w`, `h` (`40..8000` CSS px; `80px` gap in a row, `120px` between rows). Optional: `title`, `page`, `expand: "fill"` (fills window and scrolls when focused), `is_interactive: true` (▶ badge), `radius`.
  - `order`: back-to-front paths; name the first `Main.html`.
  - `launch`: `{"view":"canvas"}` (optional `"page"`) or `{"view":"focused","file":"Main.html"}`.
  - Optional `pages` (<=40) and `notes` (<=200; `title1` group headings `>=223px` above rows, or stickies): load `format.md` via `skill` when needed.
  - Keep untouched keys/entries when editing `canvas.json`. Co-located assets load by relative path. Publish rejects missing files, invalid paths/JSON, or `canvas.json` + artboard HTML > 16 MB (sibling assets excluded).

## Artboard rules

Write page content + `<style>` only (no skeleton, no `<title>` — `boards[path].title` names the frame; starter in `format.md`). Avoid silent pitfalls:
- Root element matches board `w`×`h` (overflow clips — size tall enough or use `expand: "fill"` for scrolling single pages).
- Write every colour explicitly; never use `prefers-color-scheme`, `light-dark()`, `color-scheme: dark`, scheme `matchMedia`, or Tailwind `dark:` (publish warns).
- Space sibling groups with flex/grid `gap`; use semantic controls (`<button>`, `<a href>`, `<input>`+`<label>`); draw inline stroke SVGs for icons (no emoji); no `<iframe>`/`<object>`/`<embed>` or global `document`/`window` key listeners.
- Links: `<a href="Checkout.html">` switches focused artboard (style `<a>` itself, never nest `<button>`); leading `/` resolves from canvas folder; `#id` scrolls inside artboard; `https://…` opens new tab. Keep shared state inside one artboard.
- Typical sizes: phone `390×844`, desktop `1280–1440` wide. Prototypes set `"is_interactive": true`. Single-page designs use one artboard with `{"launch":{"view":"focused","file":"Main.html"}}`, `"expand": "fill"`, and fluid root width.

## Revising & craft (`craft.md`, `questions.md` via `skill`)

- **Revising**: read `canvas.json` and edited artboards from disk; leave untouched files alone. Adding/removing an artboard updates file, `boards`, and `order`. End with one publish.
- **Craft**: zero filler copy (use `[YOUR PRICE]`); keep rationales in your reply; match repo tokens/components when available; 1–3 purposeful typefaces, tinted grounds, `<=2` accents, `>=44px` phone targets, no painted status bars/keyboards, `4.5:1` contrast (`3:1` at `>=24px`), distinct named options that keep their names across turns.
