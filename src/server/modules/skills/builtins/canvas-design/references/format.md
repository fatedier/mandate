# Design canvas file format & starter artboard

Load this reference when adding `pages` or `notes` to `canvas.json`, or when you want a complete starter artboard template.

## Optional `canvas.json` fields

- **`pages`**: `[{"id","name"}]` — up to 40 pages, each `id` matching `[A-Za-z0-9_-]{1,40}`. Boards and notes without a `page` key belong to the first page. `launch: {"view":"canvas","page":"<id>"}` opens directly on that page; only that page's artboards appear in view.
- **`notes`**: up to 200 entries keyed by id (`[A-Za-z0-9_-]{1,40}`), each requiring `x`, `y`, and `text`:
  - **Group heading (`kind: "title1"`)**: `{"<id>":{"x":0,"y":-300,"text":"Checkout","kind":"title1","maxW":1840}}`. Use over a group of artboards (single artboards already carry their name on the frame). Renders as a single 72px bold line shrinking to `maxW` (set `maxW` to the width of the row beneath it). Place at least `223px` above that row so it clears frame name strips.
  - **Sticky note (omit `kind`)**: give it `w`, and it grows up to `maxH` (defaults to `4/3 * w`) before scrolling. Accepts optional `fill`: `gray|red|orange|yellow|green|teal|blue|purple|pink`.
  - **Shared optional keys**: `size` (`s|m|l|xl|xxl` or px), `bold`, `italic`, `page`, `color`.

## Starter artboard (`Main.html`)

An artboard contains only its `<style>` and body content (the viewer wraps the document skeleton, and `boards["Main.html"].title` names the frame):

```html
<style>
body { margin: 0; background: #f7f3ee; color: #231d18; font: 16px/1.45 "Avenir Next", "Segoe UI", system-ui, sans-serif; }
.screen { width: 390px; height: 844px; box-sizing: border-box; padding: 24px; display: flex; flex-direction: column; gap: 16px; }
.cta { display: block; margin-top: auto; min-height: 52px; padding: 16px; border-radius: 14px; background: #2f5d50; color: #fff; text-align: center; font-weight: 700; text-decoration: none; }
</style>
<main class="screen">
  <h1 style="margin: 0; font-size: 28px">Your cart</h1>
  <p style="margin: 0">Ethiopia Guji, 250 g · ¥98</p>
  <a class="cta" href="Checkout.html">Checkout</a>
</main>
```
