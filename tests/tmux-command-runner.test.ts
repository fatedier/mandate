import { expect, test } from "bun:test";
import {
  tmuxKillPane
} from "../src/server/platform/tmux/tmux.js";
import type { CommandResult, CommandRunner } from "../src/server/platform/process/command-runner.js";

function fakeRunner(
  handler: (...call: Parameters<CommandRunner["run"]>) => CommandResult
): { runner: CommandRunner; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = [];
  return {
    calls,
    runner: {
      async run(command, args, options) {
        calls.push({ command, args });
        return handler(command, args, options);
      }
    }
  };
}

test("tmux helpers surface runner failures", async () => {
  const { runner } = fakeRunner(() => ({
    status: 1,
    signal: null,
    stdout: "",
    stderr: "pane missing"
  }));

  expect(() => tmuxKillPane("%404", { socketArgs: [], runner })).toThrow("pane missing");
});
