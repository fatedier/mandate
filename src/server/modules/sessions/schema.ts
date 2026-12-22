import type { Database } from "bun:sqlite";

export function initializeSessionsSchema(db: Database): void {
  // The panes the user pinned to the Terminals page, named by id and pid:
  // tmux gives the same ids out again after its server restarts. `position`
  // is the order they were dragged into.
  db.exec(`
    create table if not exists terminal_pins (
      pane_id    text primary key,
      pane_pid   integer not null,
      pinned_at  text not null,
      position   integer not null default 0
    )
  `);

  // Periodic & manual snapshots of tmux session/window/pane layout and last
  // observed foreground commands so Mandate can rebuild workspaces without
  // depending on tmux-resurrect / tmux-continuum or auto-executing commands.
  db.exec(`
    create table if not exists tmux_snapshots (
      id                text primary key,
      created_at        text not null,
      reason            text not null default 'auto',
      fingerprint       text not null,
      session_count     integer not null,
      window_count      integer not null,
      pane_count        integer not null,
      ai_count          integer not null default 0,
      archived_ignored  integer not null default 0,
      payload_json      text not null
    )
  `);
  db.exec(`
    create index if not exists idx_tmux_snapshots_created_at
      on tmux_snapshots(created_at desc)
  `);

  // Remembers the last non-shell command observed in a pane slot even after
  // the command exits back to an idle shell.
  db.exec(`
    create table if not exists tmux_pane_last_commands (
      slot_key        text primary key,
      session_name    text not null,
      window_index    integer not null,
      pane_index      integer not null,
      cwd             text not null default '',
      last_command    text,
      resume_command  text,
      summary         text,
      command_kind    text not null default 'idle',
      last_seen_at    text not null,
      updated_at      text not null
    )
  `);

  // Passive restore hints bound to newly created (pane_id, pane_pid) pairs.
  // Shared between the offline `mandate tmux restore` CLI and the web UI.
  db.exec(`
    create table if not exists tmux_restore_hints (
      pane_id         text primary key,
      pane_pid        integer not null,
      session_name    text not null,
      window_name     text not null,
      cwd             text not null default '',
      last_command    text,
      resume_command  text,
      summary         text,
      command_kind    text not null default 'idle',
      last_seen_at    text,
      restored_at     text not null,
      dismissed_at    text
    )
  `);
}
