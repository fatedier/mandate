import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import { useProjectsStore, type Project } from "@/store/projects";
import { useManagerThreadsStore } from "@/store/manager-threads";
import type { ArchivedThreadDto, ManagerThreadDto } from "@shared/api/agents";
import type { ToolRunRow } from "../tool-run-summary";
import { NO_NAMES, type ToolNames } from "./names";

/** The names the transcript around a call recorded, provided by the message
 *  list. Outside one, no names: every id shows as itself. */
export const ToolNamesContext = createContext<ToolNames>(NO_NAMES);

/** The monitors the thread still waits on, by id, provided by the message
 *  list: their rows read in the present. Outside one, none. */
export const PendingMonitorsContext = createContext<ReadonlySet<string>>(new Set());

export interface NameLookup {
  /** The name the pane a call acted on had when the call was made (see
   *  ToolNames). */
  pane(callId: string): string | null;
  worker(id: string): string | null;
  canvas(id: string): string | null;
  /** For a read of a saved tool output, the call that output came from. */
  savedOutput(callId: string): ToolRunRow | null;
  monitorPending(monitorId: string): boolean;
  schedule(id: string): string | null;
  task(taskId: string): string | null;
  thread(id: string): string | null;
  project(id: string): string | null;
}

interface LiveEntityNames {
  liveProjects: ReadonlyMap<string, string>;
  liveWorkers: ReadonlyMap<string, string>;
  liveThreads: ReadonlyMap<string, string>;
}

function mapsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

let lastProjectsRef: readonly Project[] | null = null;
let lastOpenThreadsRef: ReadonlyMap<string, ManagerThreadDto> | null = null;
let lastArchivedThreadsRef: readonly ArchivedThreadDto[] | null = null;
let cachedLiveNames: LiveEntityNames = {
  liveProjects: new Map(),
  liveWorkers: new Map(),
  liveThreads: new Map()
};

/** Computes the shared live name lookup once across all mounted `<ToolRun>`s
 *  and keeps referential identity whenever only non-name fields (such as
 *  `lastActivityAt`, `lastVisibleSeq`, or `seenSeq`) change. */
function getLiveEntityNamesSnapshot(): LiveEntityNames {
  const projects = useProjectsStore.getState().projects;
  const { threads: openThreads, archived: archivedThreads } = useManagerThreadsStore.getState();
  if (
    projects === lastProjectsRef
    && openThreads === lastOpenThreadsRef
    && archivedThreads === lastArchivedThreadsRef
  ) {
    return cachedLiveNames;
  }

  let nextProjects = cachedLiveNames.liveProjects;
  let nextWorkers = cachedLiveNames.liveWorkers;
  if (projects !== lastProjectsRef) {
    const builtProjects = new Map<string, string>();
    const builtWorkers = new Map<string, string>();
    for (const project of projects) {
      if (project.name?.trim()) builtProjects.set(project.id, project.name.trim());
      for (const worker of project.workers) if (worker.name) builtWorkers.set(worker.id, worker.name);
    }
    if (!mapsEqual(builtProjects, nextProjects)) nextProjects = builtProjects;
    if (!mapsEqual(builtWorkers, nextWorkers)) nextWorkers = builtWorkers;
  }

  let nextThreads = cachedLiveNames.liveThreads;
  if (openThreads !== lastOpenThreadsRef || archivedThreads !== lastArchivedThreadsRef) {
    const builtThreads = new Map<string, string>();
    for (const thread of archivedThreads) if (thread.title?.trim()) builtThreads.set(thread.id, thread.title.trim());
    for (const thread of openThreads.values()) if (thread.title?.trim()) builtThreads.set(thread.id, thread.title.trim());
    if (!mapsEqual(builtThreads, nextThreads)) nextThreads = builtThreads;
  }

  lastProjectsRef = projects;
  lastOpenThreadsRef = openThreads;
  lastArchivedThreadsRef = archivedThreads;

  if (
    nextProjects !== cachedLiveNames.liveProjects
    || nextWorkers !== cachedLiveNames.liveWorkers
    || nextThreads !== cachedLiveNames.liveThreads
  ) {
    cachedLiveNames = {
      liveProjects: nextProjects,
      liveWorkers: nextWorkers,
      liveThreads: nextThreads
    };
  }
  return cachedLiveNames;
}

const liveNameListeners = new Set<() => void>();
let unsubProjects: (() => void) | null = null;
let unsubThreads: (() => void) | null = null;

function notifyIfLiveNamesChanged(): void {
  const before = cachedLiveNames;
  const after = getLiveEntityNamesSnapshot();
  if (after !== before) {
    for (const listener of liveNameListeners) listener();
  }
}

function subscribeLiveEntityNames(listener: () => void): () => void {
  if (liveNameListeners.size === 0) {
    unsubProjects = useProjectsStore.subscribe(notifyIfLiveNamesChanged);
    unsubThreads = useManagerThreadsStore.subscribe(notifyIfLiveNamesChanged);
  }
  liveNameListeners.add(listener);
  return () => {
    liveNameListeners.delete(listener);
    if (liveNameListeners.size === 0) {
      unsubProjects?.();
      unsubThreads?.();
      unsubProjects = null;
      unsubThreads = null;
    }
  };
}

/** Pane names only as the transcript recorded them (see collectToolNames).
 *  Worker, thread and project ids are never reused, so their names can also
 *  come from the live stores — current rather than as-of-the-call, which for
 *  a name is what the reader wants — with the transcript's for ones no longer
 *  listed. */
export function useNameLookup(): NameLookup {
  const names = useContext(ToolNamesContext);
  const pendingMonitors = useContext(PendingMonitorsContext);
  const { liveProjects, liveWorkers, liveThreads } = useSyncExternalStore(
    subscribeLiveEntityNames,
    getLiveEntityNamesSnapshot,
    getLiveEntityNamesSnapshot
  );
  return useMemo(() => ({
    pane: (callId) => names.paneOfCall.get(callId) ?? null,
    worker: (id) => liveWorkers.get(id) ?? names.workers.get(id) ?? null,
    canvas: (id) => names.canvases.get(id) ?? null,
    savedOutput: (callId) => {
      const source = names.savedOutputOfRead.get(callId);
      return source ? { call: source.call, result: source.result, isRunning: false } : null;
    },
    monitorPending: (monitorId) => pendingMonitors.has(monitorId),
    schedule: (id) => names.schedules.get(id) ?? null,
    task: (taskId) => names.tasks.get(taskId) ?? null,
    thread: (id) => liveThreads.get(id) ?? names.threads.get(id) ?? null,
    project: (id) => liveProjects.get(id) ?? names.projects.get(id) ?? null
  }), [names, pendingMonitors, liveProjects, liveWorkers, liveThreads]);
}
