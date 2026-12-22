# Designing a report — craft details

Load this reference when building charts, inline SVG diagrams, interactive dashboards/tools, copy-heavy pages, or showcase pages that should stand out.

## Typography, colour & visual discipline

- **Type**: Choose one face with character for headings (used sparingly) and a readable face for body text; add a third for figures/captions only if needed. Load via Google Fonts (`<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=...&display=swap">`) or embed as a `data:` URI in `@font-face` — any other font host falls back silently, so always specify a fallback stack. Cap running prose paragraphs at roughly 65–75 characters on wide screens (not the whole page). Keep a small set of sizes, `text-wrap: balance` on headings, comfortable line spacing, light tracking on uppercase labels, and `font-variant-numeric: tabular-nums` in numeric columns.
- **Colour**: Pick greys that lean slightly toward the accent's hue rather than dead-neutral grey. White or near-black grounds work when chosen deliberately. Keep semantic colours (good, warning, critical) separate from the accent. Design the dark version rather than inverting the light one: re-verify contrast and accent legibility on the dark ground.
- **Boxes & devices**: A border, fill, radius, or shadow each says "this is a separate thing" — use them only where true. Putting the same rounded, shadowed card around everything says nothing. Open with big-number tiles only when those numbers are the answer. Use numbered markers, eyebrow labels, and dividers only when they express real order or structure.
- **Looks to stay away from**: Unless the user explicitly asks for them, avoid default clichés: cream ground with serif headline and terracotta accent; near-black page with a single acid-green or vermilion accent; purple-to-blue gradient banner on white; newspaper hairlines over dense columns; Inter or Space Grotesk picked by habit; an emoji before every heading; everything centred; a coloured stripe down the side of a rounded card.

## Charts & diagrams

- **Draw charts to scale**: One scale places the marks, ticks, and labels, and every label names a value the chart reaches. Chart text reads its colour from CSS tokens so it works in both themes. Ensure nothing overlaps or clips: size the SVG `viewBox` to include edge labels, and give every shape an explicit fill.
- **Pick a chart by its job**:
  - Comparing amounts: bars from one baseline.
  - Change over time: a line.
  - One series that matters among others: highlight it in the accent, keep the rest in grey.
  - A single figure: set the number large itself, not a one-bar chart.
  - More categories than a few colours distinguish: a table.
  - Never put two y-axes on one chart; draw two charts instead.
- **Diagrams**: Draw the mechanism, not just names — the path something takes, the parts the decision turns on, and the boundary it crosses. Compare options side by side so the eye immediately sees what changes. Label each arrow with what happens along it. Build as inline `<svg>` from simple shapes on a shared grid, with a responsive `viewBox`, token-driven strokes and text, and readable text-sized labels. Wrap in `<figure>` with `<figcaption>` describing what it shows, and give the `<svg>` `role="img"` and matching `aria-label`.

## Dashboards, interactive tools & libraries

- **Readable without doing anything**: Everything meant to be read must be visible on load. Entry animations are fine only if elements start visible — never wait at `opacity: 0` for scroll triggers. Size opening sections to their content, not the viewport. Interactive tools open ready to use with real user data (or clearly labelled sample data), never an empty shell.
- **Dashboards & tools**: Built to be scanned and operated rather than read top-to-bottom. Put summary before detail, encode state by shape as well as number (pill, stripe) so issues stand out, and craft small sparklines/charts carefully (area fill, faint grid, marked final point). Interactive controls must look pressable. Tabs, filters, and sortable tables work locally, but state is not persisted and never reaches back to the agent, so nothing critical should hide solely behind interaction.
- **Libraries**: Usually none. When a library does real work (charting, syntax highlighting, React), load its pinned UMD build from cdnjs in a `<script src>` ahead of inline scripts. Never paste minified library source or write a fragile stand-in. Inline any library stylesheet, as script hosts serve scripts only.

## Copy & naming

- **Words**: Write from the reader's perspective using domain terms rather than internal storage names. Use active voice. Controls state exactly what they do; errors state what failed and what to do next without apology or vagueness. Prefer specific words and short direct sentences. Drop stylistic tics: parenthetical dashes, "not this, but that", dramatic colons before reveals, scare quotes around invented labels, and filler phrases like "worth noting" or "honest caveat".
- **The name**: `<title>` is how the report appears in the list beside others — a short specific subject name or question, never a generic category or subtitle after a dash. Put explanations in the opening lines.

## When it should stand out

When the user wants a strong point of view rather than a quiet working document, commit to one real visual risk that serves the subject:

- **One strong opening idea** taken from the subject — a line, graphic, or interactive element characteristic of it.
- **Expressive typography**: a deliberate pairing with sizes, weights, and spacing that carries the page's identity.
- **Focused motion**: spend animation on one arranged moment rather than scattering small transitions.
- **Full follow-through**: rich directions require thorough execution; spare ones require exact spacing, type, and alignment.
- **Controlled boldness**: be bold in one place and quiet around it. If the accent clashes with the ground, shift it toward a neighbouring hue or lower its saturation instead of abandoning it.

Before building, test your 3-line plan against the subject: revise any line that could fit a generic page until it belongs only to this one, state in your reply what changed and why, and build strictly to that revised plan.
