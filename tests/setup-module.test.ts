import { expect, test } from "bun:test";
import { probeTmux } from "../src/server/modules/setup/module.js";
import type { CommandRunner } from "../src/server/platform/process/command-runner.js";

test("probeTmux reports missing tmux executable", async () => {
  const runner: CommandRunner = {
    async run(command, args) {
      expect(command).toBe("tmux");
      expect(args).toEqual(["-V"]);
      return {
        status: null,
        signal: null,
        stdout: "",
        stderr: "",
        error: new Error('Executable not found in $PATH: "tmux"')
      };
    }
  };

  expect(await probeTmux({ socketArgs: [], runner })).toEqual({
    ok: false,
    error: 'Executable not found in $PATH: "tmux"'
  });
});
