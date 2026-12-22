---
name: tmux-pane
description: How to inspect and control Mandate worker terminal panes. Load before opening coding CLIs, starting dev servers or watchers, or manipulating tmux panes.
scope: [worker]
---

# Mandate Terminal Panes

Worker panes are user-visible terminals. Use `panes` (`send_keys`) only for:
- interactive terminal apps and coding CLIs (`codex`, `claude`, `aider`, editors)
- local dev servers, watchers, or other processes that keep running
- interactive prompts or commands the user explicitly asks to watch live

Everything else (tests, builds, linters, git, package managers, file inspection) runs through `bash` by default (use `run_in_background` for slow commands).

## Choosing & Managing Panes

1. Inspect panes first (`panes` `list`, then `read` or `status`) when the right pane is not obvious.
2. Prefer an existing idle shell in the worker's working directory, or continue in a pane already running the relevant tool.
3. Call `panes` (`spawn`) only when the user asks for a new pane or no suitable pane exists (max 6 panes per worker). Always set a short stable `name` and purpose `description` (`spawn` or `set_metadata`) when creating or repurposing a pane.
4. Never use raw `tmux` to create, resize, or kill Mandate-managed panes (use `panes` `spawn`/`set_metadata`/`send_keys`/`read`/`status`/`list`/`kill`). Raw `tmux` is only for read-only diagnostics Mandate tools cannot answer, targeting explicit pane/window/session IDs.

## Sending Input & Waiting

`panes` (`send_keys`) adds `-t <paneId>` automatically (never include `-t`/`--target-pane` before `--`). Always include a concise `description` summarizing what the keys do:
- Type literal command: `panes({ "action": "send_keys", "paneId": "%123", "args": ["-l", "git status"], "description": "Type git status command" })`
- Submit: `panes({ "action": "send_keys", "paneId": "%123", "args": ["Enter"], "description": "Run git status" })`
- Interrupt / EOF: `args: ["C-c"]` or `args: ["C-d"]`

For interactive coding agents (`codex`, `claude`, `aider`):
- Send literal instructions in one call (`["-l", "..."]`) and submit in a second call (`["Enter"]`), unless the user asked only to type without submitting.
- Reuse a finished agent pane by exiting (`C-c` / `C-d`) and restarting for an unrelated task; close finished panes you no longer need with `panes` (`kill`).
- After starting long-running work in a pane, register a pane monitor with `monitor` (`register`, `pane: { paneId }`) instead of polling `panes` (`read`) in a loop. After quick commands, read the pane once before reporting state; never invent unseen output.

## Safety

A high-risk step needs the user's word: follow saved preferences if they cover it; otherwise ask via `update_plan` (`openQuestions`) and wait. Before interrupting a pane that is already running something important, read it and explain its state first.
