import fs from "node:fs";
import path from "node:path";
import { AgentStore } from "../modules/agent/agent-store.js";
import { CanvasStore } from "../modules/canvas/canvas-store.js";
import { WorkersStore } from "../modules/workers/workers-store.js";
import { PaneMetadataStore } from "../modules/panes/pane-metadata-store.js";
import { PlanStore } from "../modules/plans/plan-store.js";
import { WorkerRecordStore } from "../modules/plans/record-store.js";
import { ProjectsStore } from "../modules/projects/projects-store.js";
import { ProviderStore } from "../modules/settings/provider-store.js";
import { AppSettingsStore } from "../modules/settings/app-settings-store.js";
import { WorkItemStore } from "../modules/agent/work-item-store.js";
import { WorkItemChangeEmitter } from "../modules/agent/work-item-events.js";
import { resolveDataDir } from "../platform/fs/data-dir.js";
import { personalAgentDir, personalAgentScratchDir, managerResourcesDir } from "../platform/fs/resources.js";
import { MandateStore } from "./store.js";

interface AppStores {
  dbDir: string;
  store: MandateStore;
  projectsStore: ProjectsStore;
  workersStore: WorkersStore;
  agentStore: AgentStore;
  canvasStore: CanvasStore;
  workStore: WorkItemStore;
  paneMetadataStore: PaneMetadataStore;
  planStore: PlanStore;
  workerRecordStore: WorkerRecordStore;
  providerStore: ProviderStore;
  appSettingsStore: AppSettingsStore;
}

export function createAppStores(): AppStores {
  // mandate.db lives in the data dir (~/.mandate by default), alongside
  // worktrees and memories.
  const dbDir = resolveDataDir();
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  // Manager agent's working directory: bash/write/edit tools scope writes here.
  fs.mkdirSync(managerResourcesDir(dbDir), { recursive: true });
  fs.mkdirSync(path.join(personalAgentDir(dbDir), "notes", "matters"), { recursive: true });
  fs.mkdirSync(personalAgentScratchDir(dbDir), { recursive: true });

  const store = new MandateStore(dbDir);
  const workItemChanges = new WorkItemChangeEmitter();
  return {
    dbDir,
    store,
    projectsStore: new ProjectsStore(store.db),
    workersStore: new WorkersStore(store.db, workItemChanges),
    agentStore: new AgentStore(store.db),
    canvasStore: new CanvasStore(store.db, dbDir),
    workStore: new WorkItemStore(store.db, workItemChanges),
    paneMetadataStore: new PaneMetadataStore(store.db),
    planStore: new PlanStore(store.db),
    workerRecordStore: new WorkerRecordStore(store.db),
    providerStore: new ProviderStore(store.db),
    appSettingsStore: new AppSettingsStore(store.db)
  };
}
