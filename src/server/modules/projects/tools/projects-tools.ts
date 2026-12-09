import type { z } from "zod";
import type { ToolDefinition } from "../../agent/tool-registry.js";
import { archiveProjectCascade, createProjectWithMaterialization } from "../project-service.js";
import type { ProjectsStore } from "../projects-store.js";
import type { WorkersStore } from "../../workers/workers-store.js";
import type { LifecyclePublisher } from "../../../runtime/events.js";
import type { TmuxClient } from "../../../platform/tmux/tmux.js";
import type { GitClient } from "../../../platform/git/git.js";
import { projectsParams } from "./projects-tools-schema.js";

const DESCRIPTION = [
  "Manage local projects registered in this Mandate instance. Actions:",
  "- list: list all active projects with their working directories, git metadata, and worker counts.",
  "- create: register a new local project (`name`, `workingDir`) and create a tmux session for its windows.",
  "- archive: archive a project (`projectId`) and cascade-archive all its workers; set `killTmux: true` to also kill its tmux session."
].join("\n");

/** A value the model gave, or undefined for a blank or null one. */
const given = (value: string | null | undefined): string | undefined => (value?.trim() ? value.trim() : undefined);

export interface ProjectSummary {
  id: string;
  name: string;
  /** URL-safe identifier: the project's part of a page address. */
  slug: string;
  workingDir: string;
  isGit: boolean;
  gitRemote: string | null;
  ownership: "app" | "adopted";
  workerCount: number;
}

export type ProjectsToolResult =
  | { projects: ProjectSummary[] }
  | {
    ok?: true;
    projectId?: string;
    projectName?: string;
    /** URL-safe project identifier: the project's part of a page address. */
    projectSlug?: string;
    error?: string;
  };

export interface ProjectsToolDeps {
  projectsStore: ProjectsStore;
  workersStore: WorkersStore;
  tmuxClient: TmuxClient;
  gitClient?: GitClient;
  sessionDataDir?: string;
  broadcast: LifecyclePublisher;
}

export function buildProjectsTool(deps: ProjectsToolDeps): ToolDefinition<z.infer<typeof projectsParams>, ProjectsToolResult> {
  return {
    name: "projects",
    description: DESCRIPTION,
    parameters: projectsParams,
    handler: async (args) => {
      switch (args.action) {
        case "list": {
          const projects = deps.projectsStore.listActive();
          const out = projects.map((p) => {
            const workers = deps.workersStore.listActiveByProject(p.id);
            return {
              id: p.id,
              name: p.name,
              slug: p.tmuxSessionName,
              workingDir: p.workingDir,
              isGit: p.isGit,
              gitRemote: p.gitRemote,
              ownership: p.ownership,
              workerCount: workers.length
            };
          });
          return { projects: out };
        }
        case "create": {
          const name = given(args.name);
          const workingDir = given(args.workingDir);
          if (!name) return { error: "name is required" };
          if (!workingDir) return { error: "workingDir is required" };
          const r = await createProjectWithMaterialization(
            { name, workingDir },
            {
              projects: deps.projectsStore,
              workers: deps.workersStore,
              tmuxClient: deps.tmuxClient,
              gitClient: deps.gitClient,
              sessionDataDir: deps.sessionDataDir
            }
          );
          if (!r.ok) return { error: r.error };
          deps.broadcast({ type: "projectCreated", data: r.project });
          return {
            ok: true,
            projectId: r.project.id,
            projectName: r.project.name,
            projectSlug: r.project.tmuxSessionName
          };
        }
        case "archive": {
          const projectId = given(args.projectId);
          if (!projectId) return { error: "projectId is required" };
          const r = await archiveProjectCascade(
            { id: projectId, killTmux: args.killTmux ?? false },
            {
              projects: deps.projectsStore,
              workers: deps.workersStore,
              tmuxClient: deps.tmuxClient,
              sessionDataDir: deps.sessionDataDir
            }
          );
          if (!r.ok) return { error: r.error };
          deps.broadcast({ type: "projectArchived", data: { id: projectId } });
          return { ok: true, projectId };
        }
      }
    }
  };
}
