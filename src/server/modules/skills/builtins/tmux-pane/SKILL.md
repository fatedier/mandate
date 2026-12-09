---
name: tmux-pane
description: How to inspect and control Mandate worker terminal panes. Load before opening coding CLIs, starting dev servers or watchers, or manipulating tmux panes.
scope: [worker]
---

# Mandate Terminal Panes

Worker panes are user-visible terminals. Use them for work the user should
watch or drive: interactive coding agents, dev servers, watchers and other
processes that keep running. Ordinary project commands default to the `bash`
tool — it executes in the user's login shell environment (same PATH and env
as their terminal) and returns output directly, without the send-keys/read-pane
round trip. A long one runs with bash's `run_in_background`, which wakes you
when it ends.

## Choosing Bash Or A Pane

Use a pane via `panes` (`send_keys`) for:

- terminal apps and coding CLIs such as `codex`, `claude`, `aider`, or editors
- local dev servers, watchers and other processes that keep running
- interactive programs that will prompt for input while running
- commands the user explicitly asks to run in the terminal or watch live

Everything else — tests, builds, linters, formatters, package managers, git,
file inspection — runs through `bash` by default, long ones with
`run_in_background`. Move a command into a pane
when the user asks to see it or when you expect to interact with it while it
runs.

## First Choose A Pane

1. Inspect current panes before acting when the right pane is not obvious.
   Use `panes` (`list`) for all panes and `panes` (`read` or `status`)
   for the relevant pane.
2. Prefer an existing idle shell in the worker's working directory.
3. If a pane already runs the relevant tool, continue in that pane instead of
   creating another one.
4. Use `panes` (`spawn`) only when the user explicitly asks for a new pane, or no
   suitable pane exists.

`panes` (`spawn`) creates a shell pane. It does not accept a command. To run a
command in the new pane, call `panes` (`send_keys`) with the returned `paneId`.
When creating or repurposing a pane, provide or update its `name` and
`description` with `panes` (`spawn` or `set_metadata`); these labels help the UI,
analysis, and future agent turns understand the pane's purpose.

## Pane Lifecycle

Mandate owns the lifecycle of worker panes. Do not use raw `tmux` commands to
create, identify, resize, or destroy Mandate-managed panes. Use the Mandate
`panes` tool instead:

- create panes with `panes` (`action: "spawn"`)
- label panes with `panes` (`action: "set_metadata"`)
- send input with `panes` (`action: "send_keys"`)
- inspect panes with `panes` (`action: "read"`, `"status"`, or `"list"`)
- terminate panes with `panes` (`action: "kill"`)

Raw `tmux` is only appropriate for read-only diagnostics that Mandate tools
cannot answer. If you do use raw `tmux` for diagnostics, target the exact
pane/window/session explicitly. Never depend on tmux's current client context to
infer which pane belongs to this worker.

## Running Commands In A Pane

`panes` (`action: "send_keys"`) maps directly to `tmux send-keys -t <paneId> ...args`.
Mandate supplies the target pane, so do not include `-t` or `--target-pane`
before a `--` terminator.

Use raw tmux `send-keys` arguments:

- literal shell command, preserving spaces:
  `panes({ "action": "send_keys", "paneId": "%123", "args": ["-l", "git status"] })`
- submit the typed command:
  `panes({ "action": "send_keys", "paneId": "%123", "args": ["Enter"] })`
- interrupt:
  `panes({ "action": "send_keys", "paneId": "%123", "args": ["C-c"] })`
- end input:
  `panes({ "action": "send_keys", "paneId": "%123", "args": ["C-d"] })`

## Working With Interactive Agents

- A new task for an agent goes to a pane where that agent has finished: exit it
  there (`C-c`, again if it asks, or `C-d`) and start it again, unless the task
  follows on from what it just did. Open another agent pane only when every one
  holds work still running or still needed.
- When an agent's work is done and you will not come back to it, take what you
  need from its pane, then close it with `panes` (`action: "kill"`).

When interacting with terminal agents such as `codex`, `claude`, or `aider`,
distinguish typing from submitting:

- If the user asks you to send a complete instruction, send the literal text in
  one argument and then submit in a second call:
  - `panes({ "action": "send_keys", "paneId": "%123", "args": ["-l", "your instruction with spaces"] })`
  - `panes({ "action": "send_keys", "paneId": "%123", "args": ["Enter"] })`
- If the user explicitly asks you to only type text without submitting, omit
  the second `Enter` call.
- After submitting, read the pane again before reporting that the agent has
  started or completed the task.

After sending a command that should produce useful output, read the pane again
before reporting success or failure. If the command is still running, say that
you started it and report the latest visible state instead of inventing a
result.

## Safety

A high-risk step — one where a mistake would cost much and could not easily be
put right — needs the user's word: when their saved preferences already decide
it, act on them; otherwise ask, and wait. If the terminal is already running
something important, read the pane and explain the state before interrupting it.
