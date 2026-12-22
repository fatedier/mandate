import type { AcpPresetCliAvailability } from "../../../shared/api-contracts.js";
import type { MandateModule } from "../module.js";
import { probeTmux as probeTmuxStatus, type TmuxClient } from "../../platform/tmux/tmux.js";
import { mountSetupRoutes } from "./setup-routes.js";

export async function probeTmux(client: TmuxClient): Promise<{ ok: boolean; error?: string | null }> {
  const result = await probeTmuxStatus(client);
  return result.ok ? { ok: true } : { ok: false, error: result.error };
}

export const setupModule: MandateModule = {
  id: "setup",
  mountRoutes: (app, { deps }) =>
    mountSetupRoutes(app, {
      config: deps.config,
      configFileExists: deps.configFileExists,
      projects: deps.projects,
      probeTmux: () => probeTmux(deps.tmuxClient),
      probeAcpClis
    })
};

export function probeAcpClis(): AcpPresetCliAvailability {
  const has = (cmd: string) => Boolean(Bun.which(cmd));
  return {
    codex: has("codex"),
    agy: has("agy"),
    grok: has("grok"),
    droid: has("droid")
  };
}
