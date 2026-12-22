import { buildProjectsTool } from "./tools/projects-tools.js";
import type { LifecyclePublisher } from "../../runtime/events.js";
import type { WorkersStore } from "../workers/workers-store.js";
import type { ProjectsStore } from "./projects-store.js";
import { toolPack, type ToolPack } from "../../runtime/tool-packs.js";
import type { TmuxClient } from "../../platform/tmux/tmux.js";
import type { GitClient } from "../../platform/git/git.js";

export function buildProjectToolPacks(input: {
  projectsStore: ProjectsStore;
  workersStore: WorkersStore;
  tmuxClient: TmuxClient;
  gitClient: GitClient;
  sessionDataDir?: string;
  publishLifecycle: LifecyclePublisher;
  readOnly?: boolean;
}): ToolPack[] {
  return [
    toolPack("projects.catalog", ["manager"], [
      buildProjectsTool({
        projectsStore: input.projectsStore,
        workersStore: input.workersStore,
        tmuxClient: input.tmuxClient,
        gitClient: input.gitClient,
        sessionDataDir: input.sessionDataDir,
        broadcast: input.publishLifecycle,
        ...(input.readOnly ? { readOnly: true } : {})
      })
    ])
  ];
}
