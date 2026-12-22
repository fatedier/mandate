## The page contract

What the viewer does with the page, and what it will not do.

**What you write**: Page content only — start with `<title>` and `<style>`, omitting `<!DOCTYPE>`, `<html>`, `<head>`, `<body>` (a whole doc still renders as the browser merges tags into the skeleton, but publish warns). Viewer head adds charset, `viewport-fit=cover`, `:root` `color-scheme: light` + top/bottom safe-area padding, zero `body` margin, 14px system font, off-white ground, thin scrollbars in neutral grey for light/dark, `img{max-width:100%;object-fit:contain}`, and `[hidden]{display:none!important}` (toggle via `el.hidden`; `style.display` cannot unhide). Keep `:root` padding; pad fixed bars by `env(safe-area-inset-top, 0px)` / `env(safe-area-inset-bottom, 0px)` and set sticky headers to `top: env(safe-area-inset-top, 0px)`.

**The name** (reports only): `<title>` (read from the first 8KB at each publish; `title` param stands in until set) names the report in Reports and the viewer bar. Use 2–4 words (or a few CJK chars) in the user's language, specific to the subject, no subtitle after dash/colon; keep it stable across publishes.

**What loads**:
- External scripts only (no CSS/images/XHR from them): `https://cdnjs.cloudflare.com` (first), `https://cdn.jsdelivr.net/npm/`, `https://unpkg.com`, `https://cdn.tailwindcss.com`, `https://code.jquery.com`. Load pinned UMD builds before inline scripts (e.g. `react/18.3.1/umd/react.production.min.js`, then `react-dom`).
- External stylesheets/fonts: `https://fonts.googleapis.com` alone (`https://fonts.gstatic.com` font files); always declare a fallback family.
- Everything else is silently blocked (`esm.sh`, `fetch()`, XHR, WebSockets); inline all data.
- Sibling files beside `index.html` load by relative path for images, media, CSS, and classic `<script src>`, NOT fonts or ES modules (`type="module"`) due to sandbox CORS — embed local fonts as `data:` URIs in `@font-face`.
- Links to sibling files (PDF or second HTML) open a tightly sandboxed tab where the PDF may come up blank and the HTML page will not run its scripts; keep what the reader needs in the page.

**Links & frame limits** (sandboxed frame):
- `https://…` opens a new tab; `mailto:`/`tel:`/`sms:` may silently no-op (print selectable text + copy). Downloads (`<a download>`, `data:`/`blob:`, scripted saves), `alert()`/`confirm()`/`prompt()`, and `window.print()` do nothing (no Print/PDF button).
- Forms cannot submit externally: handle `submit` with `preventDefault()`, no external/`mailto:` `action`.
- Copy via `navigator.clipboard.writeText` in click handlers; `navigator.clipboard` may be absent (plain HTTP) or reject — test/catch and fall back to text selection. Clipboard cannot be read.
- No device APIs (location, camera, mic, screen capture, Web Share), no `<iframe>`/`<object>`/`<embed>`, no service workers or WebRTC. Fullscreen works on desktop clicks only (handle mobile refusal); sound needs a user gesture (muted autoplay ok); a Web Worker starts only from a `blob:` URL; `localStorage`/`sessionStorage` are in-memory and lost on close.

**Size & width**: Max 16MB including `data:` URIs (sibling files excluded). Readable from ~400px phone to desktop with no horizontal body scroll: full viewer width (no page/main `max-width`; cap running prose at `65–75ch` if needed), `>=16px` side padding on `body`/wrapper (vertical via `padding-block`), wrapping flex/grid, `max-width:100%` on images/`aspect-ratio`, no wide `min-width`, `overflow-x: auto` boxes for wide tables/diagrams/code. Only when reflowing ruins the page, use `<meta name="viewport" content="width=1280">` (600 to 2560).

**Light and dark** (reports only): Viewer sets `data-theme="light"`, `data-theme="dark"`, or neither (`prefers-color-scheme`). Declare every color as a custom property on bare `:root` (light), then override properties only in two separate blocks: inside `@media (prefers-color-scheme: dark)` under `:root:not([data-theme="light"])`, and outside the media query under `:root[data-theme="dark"]`. Set `color-scheme: dark` in both dark blocks (or on `:root` for dark-first/dark-only). Never define a token only in dark blocks; set `body` background from a token. Single-theme pages may omit dark blocks if all colors and background are explicit.

**Content & editing** (reports only): Read in 1–2 min: answer + pending decisions first, evidence below, long material in closed `<details>` (or omit), rewrite as things stand on change. Write in the user's language (keep code/identifiers intact). Edit `sourcePath` with file tools; `canvas` `outline` + `remove_section` trim large pages before one `publish` (fix warnings once).
