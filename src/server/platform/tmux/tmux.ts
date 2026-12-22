export {
  DEFAULT_TMUX,
  TmuxNotInstalledError,
  isTmuxNotInstalled,
  probeTmux,
  tmuxHasSession,
  tmuxNewSession,
  tmuxKillSession,
  tmuxListSessions,
  tmuxHasWindow,
  tmuxListWindows,
  tmuxNewWindow,
  tmuxKillWindow,
  tmuxKillWindowById,
  tmuxSplitPane,
  tmuxPaneWindowId,
  tmuxKillPane,
  tmuxListSessionsWithWindows,
  tmuxPanePid,
  tmuxLivePanes,
  isTmuxPaneGoneStderr,
  tmuxCommand
} from "./tmux-commands.js";
export type { TmuxClient, TmuxProbeResult } from "./tmux-commands.js";

export { capturePanePreview, getRawTmuxState } from "./tmux-state.js";
export { buildTmuxSnapshot } from "./tmux-snapshot.js";
