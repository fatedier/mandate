import { spawn, type ChildProcess } from "node:child_process";

export interface ExternalOpener {
  openUrl(url: string): boolean | Promise<boolean>;
}

const IMMEDIATE_EXIT_CHECK_MS = 150;

export interface SystemOpenerDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  which?: (command: string) => string | null;
  spawnProc?: (command: string, args: string[]) => ChildProcess;
  waitMs?: number;
}

export function createSystemExternalOpener(deps: SystemOpenerDeps = {}): ExternalOpener {
  return {
    openUrl(url) {
      const platform = deps.platform ?? process.platform;
      if (
        platform === "linux"
        && !(deps.env ?? process.env).DISPLAY
        && !(deps.env ?? process.env).WAYLAND_DISPLAY
      ) {
        return false;
      }
      const command = platform === "darwin"
        ? "open"
        : platform === "win32"
          ? "cmd"
          : "xdg-open";
      const which = deps.which ?? ((cmd) => Bun.which(cmd));
      if (!which(command)) {
        return false;
      }
      const args = platform === "win32" ? ["/c", "start", "", url] : [url];
      let child: ChildProcess;
      try {
        child = deps.spawnProc
          ? deps.spawnProc(command, args)
          : spawn(command, args, {
              detached: true,
              stdio: "ignore"
            });
      } catch {
        return false;
      }
      const waitMs = deps.waitMs ?? IMMEDIATE_EXIT_CHECK_MS;
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.off("error", onError);
          child.off("exit", onExit);
          if (ok) {
            try {
              child.unref();
            } catch {
              // Ignore unref failures on custom test doubles.
            }
          }
          resolve(ok);
        };
        const onError = () => finish(false);
        const onExit = (code: number | null) => finish(code === 0);
        child.once("error", onError);
        child.once("exit", onExit);
        const timer = setTimeout(() => finish(true), waitMs);
      });
    }
  };
}

export const systemExternalOpener: ExternalOpener = createSystemExternalOpener();
