---
name: canvas-artifact
description: How to design a Mandate report (a canvas). Load before creating a report or substantially redesigning one.
scope: [manager, worker, personal]
---

# Designing a report

The page contract below defines what the viewer supplies, blocks, and expects. Decide what the report is for before designing it, and let the subject shape the look rather than reusing one template.

For deeper craft guidance on charts, inline SVG diagrams, dashboards/tools, copywriting voice, clichés to avoid, or showcase pages that should stand out, load `craft.md` via `skill` (`action: "read"`, `name: "canvas-artifact"`, `path: "craft.md"`).

## What goes on the page

Write for a 1–2 minute decision read, then design around it:

- **First screen**: answer what the reader came for in a few sentences and list pending decisions (options + recommendation, or that nothing waits). Lead with numbers only when they are the answer.
- **Below it**: only the facts supporting the answer, each with its source.
- **Show rather than tell**: diagram for flows/architecture, chart for comparative/time numbers, side-by-side for options, before/after for changes, code/config verbatim; use prose when a sentence is faster.
- **Folded**: put check-only evidence (full tables/lists, raw logs, methodology, verification, standing notes) in a closed `<details>` with a clear `<summary>`.
- **Omit**: how you got there, dropped ideas, duplicate facts, or restated conclusions.
- **Long-form exception**: when a full checklist/document is the point, keep it visible while opening with what it is and what to do.
- **Revisions**: rewrite as things stand now — fold answered questions into conclusions and drop resolved items instead of appending update sections.

## How much design

Most reports are working documents (analysis, comparison, plan, status): clear hierarchy, careful spacing, restrained palette, no hero banner or decorative noise. Only showcase pieces (landing page, tool, game, shareable visual) call for a bolder concept (`craft.md`). When unsure, build the clean, plain page.

## Core design & build rules

- **Priority & subject**: user taste first, then project tokens/styles, then your choices. Ground layout, units, and terms in the real domain; zero placeholder copy or fake numbers.
- **Type & colour**: purposeful faces (Google Fonts `<link>` or `data:` URI `@font-face` + fallback stack), small scale, `text-wrap: balance` on headings, `tabular-nums` in numeric columns, optional `65–75ch` cap on prose only. Tint greys slightly toward accent; separate semantic colours (good/warning/critical).
- **Both themes**: tokenize every colour on `:root` (light) and override in both dark blocks per the contract; design dark contrast deliberately; set `body` background from a token.
- **Layout & restraint**: space siblings with flex/grid `gap` (not per-item margins); single-screen pages use `height: 100%` on `html`/`body` (not `100vh`); align repeating items, avoid orphan cells/clipped text; use borders/fills/shadows only for real boundaries; avoid clichés (unrequested cream/terracotta, purple-blue banners, side-striped cards, emoji headings, default Inter/Space Grotesk).
- **Charts, diagrams, tools & libraries**: single honest scale per chart with token colours and non-clipping SVG viewBoxes; inline `<svg>` diagrams in `<figure>` + `<figcaption>`, `role="img"`, `aria-label`; render readable content immediately (never at `opacity: 0`); prefer zero libraries or pinned cdnjs UMD builds with inlined CSS (`craft.md`).
- **Markup & a11y**: valid closed HTML, double-quoted attributes, visible keyboard focus, `prefers-reduced-motion`, labeled form controls, clean CSS specificity; use `<canvas>` for complex decorative graphics.

## Workflow & Mandate rules

1. **Before writing**: commit to a 3-line plan — palette (4–6 named hexes), typefaces/roles, layout idea in 1–2 sentences.
2. **Before publishing**: one source check (all colours tokenized in light + both dark blocks, `body` background set, `>=16px` side gutter, wide tables/code in `overflow-x: auto`, single chart scale); fix in one pass and publish. Fix any publish warnings once, then stop.
3. **In Mandate**: write in the user's language (keep code/commands/identifiers intact); workers note the report id in the matching plan step; for large edits use `canvas` `outline` + `remove_section` + `edit` instead of full rewrites.
