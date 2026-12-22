import type { Hono } from "hono";
import { API_ROUTES, type AcpPresetCliAvailability } from "../../../shared/api-contracts.js";
import type { Config } from "../../config.js";
import type { ProjectsStore } from "../projects/projects-store.js";
import { getCodexAuthStatus } from "../codex/codex-auth-store.js";
import { getCindyAuthStatus } from "../cindy/cindy-auth-store.js";
import { buildSetupStatus } from "./setup-status.js";

interface SetupRoutesDeps {
  config: Config;
  configFileExists: () => boolean;
  projects: ProjectsStore;
  probeTmux: () => Promise<{ ok: boolean; error?: string | null }>;
  probeAcpClis?: () => AcpPresetCliAvailability;
}

export function mountSetupRoutes(app: Hono, deps: SetupRoutesDeps) {
  app.get(API_ROUTES.setupStatus, async (c) => {
    const tmux = await deps.probeTmux();
    const acpClis = deps.probeAcpClis ? deps.probeAcpClis() : undefined;
    const status = buildSetupStatus({
      config: deps.config,
      configFileExists: deps.configFileExists(),
      projectCount: deps.projects.listActive().length,
      tmuxAvailable: tmux.ok,
      tmuxError: tmux.error ?? null,
      codexAuthenticated: (providerName) =>
        getCodexAuthStatus(providerName).status === "authenticated",
      cindyAuthenticated: (providerName) =>
        getCindyAuthStatus(providerName).status === "authenticated",
      ...(acpClis ? { acpClis } : {})
    });
    return c.json(status);
  });
}
