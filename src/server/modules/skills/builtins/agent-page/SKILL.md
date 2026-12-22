---
name: agent-page
description: The rules of your page beside the conversation. Read before you edit the page yourself.
scope: [personal]
---

# The page

The page lives in `page/site/` (inside the personal agent's working directory): `index.html` is the entry page and other `.html` files are subpages. Mandate renders it beside the chat in a sandboxed frame (~400–1000px wide) matching the user's light/dark theme.

## Colors and fonts
Mandate injects CSS variables that track theme changes and sets default background, text, and font. Use them so the page blends with the app:
- Surface/text: `--mandate-bg`, `--mandate-panel`, `--mandate-fg`, `--mandate-muted`, `--mandate-faint`, `--mandate-border`, `--mandate-code-bg`.
- Accents: `--mandate-link`, `--mandate-blue`, `--mandate-green`, `--mandate-amber`, `--mandate-red`, `--mandate-violet`.
- Type: `--mandate-font`, `--mandate-mono`; sizes `--mandate-size-small` (12px), `--mandate-size-body` (14px), `--mandate-size-title` (16px).

## Frame rules
- Load local assets from `site/` via relative paths (`style.css`, `img/logo.png`); nothing outside `site/` loads. Keep helper scripts for data sources outside `site/`.
- External scripts load only from `cdnjs.cloudflare.com` (preferred), `cdn.jsdelivr.net/npm/`, `unpkg.com`, `cdn.tailwindcss.com`, `code.jquery.com` (pinned to exact versions; use these for charts), and fonts from Google Fonts. `fetch()`, form submits, iframes, `alert()`, and `print` are blocked.
- Relative links (`<a href="mr.html">`) navigate within the frame (add your own navigation; `window.mandate` and CSS vars load on every page). Give every form field an `id` so unsent input survives updates.

## Data-driven rendering & `window.mandate`
Render threads, workers, waiting items, and canvases from built-in sources so updates appear automatically; hand-write only judgment/editorial content.
- `mandate.data(name)` resolves to `{ value, at, error }` (latest value, timestamp, last error or `null`).
- `mandate.onData(name, fn)` calls `fn` immediately and on every update.
- `mandate.submit(value)` sends up to 8 KB JSON to the personal agent as a note on its next turn; resolves once saved.
- `mandate.open(path)` opens app routes (`/threads/<id>`, `/threads/<id>?worker=<id>`, `/canvas/<id>`, `/tasks`, `/tasks/<id>`, `/projects`, `/agent`, `/home`); regular links to these paths do the same, external links open in a new tab.

## Quoting
Add `data-quote` to items the user might reference (cards, rows, list items). Picking one with Quote inserts a single line (the attribute text, or element text if empty, max 500 chars) into chat — write self-contained attribute text with enough context to identify the item.

## Built-in sources
- threads: [{ id, title, state, lastActivityAt, link }]; state: working, watching, needs_you, decision, result, failed, idle.
- workers: [{ id, name, threadId, state, line, link }]; `line` = worker's one-line status.
- waiting: [{ waiting, title, text, link }], most urgent first; `waiting`: failed, stopped, input, decision, result.
- usage: { days: [{ day, inputTokens, outputTokens, cacheReadTokens, calls }] } (last 14 days).
- canvases: [{ id, title, kind, updatedAt, link }], newest first.
- questions: [{ id, question, askedAt }] (unanswered personal-agent questions).
- answers: [{ id, value, at, read }], newest first (`read` once delivered to personal agent).
- on_duty: [{ id, name, threadId, threadTitle, link, status, cronText, nextDueAt, lastOutcome, runs7d, wakes7d }].
- tasks: [{ id, title, status, dueDate, dueTime, marks: { needsYou, failed, quiet }, threads: [{ title, dot }], labels, lastComment, result, link }]; open tasks only; status is todo, in progress or in review; labels are names, automatic ones included.

## Custom sources (`sources.json`)
`page/sources.json`: `[{ "name": "…", "run": "<shell cmd>", "every": "5m", "cwd": "<optional dir>" }]`. Interval `1m`–`24h`, timeout `60s`, max output `64 KB` (JSON parsed if valid, else text). Failures keep the last value and set `error`; 3 consecutive failures with no success in 30m spawns a page subagent (max once/day per source). Names: `[A-Za-z0-9_-]`, max 20 sources. Test commands with `bash` first; user pauses/deletes are synced back.

## Scheduled updates (`updates.json`)
`page/updates.json`: `[{ "name": "…", "when": "<5-field local cron>", "task": "…" }]` (at most hourly; max 10 updates; task <=2000 chars; names `[A-Za-z0-9_-]`). Skipped when neither page data nor notes changed since last run. Use for hand-written sections that need periodic refresh.

## Publishing
Mandate publishes `site/` (when changed) and applies `sources.json`/`updates.json` when the editor finishes (subagent exit or personal-agent turn end). Limits: max 200 files, 16 MB total, requires `index.html`, dot-prefixed files are ignored.
