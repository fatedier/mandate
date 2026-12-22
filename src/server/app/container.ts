import { ModelPauses } from "../modules/llm/model-pauses.js";
import { FailoverEventStore } from "../modules/activity/failover-store.js";
import { formatFailoverModelLabel } from "../modules/activity/failover-status.js";
import path from "node:path";
import { PageStore } from "../modules/page/page-store.js";
import { prepareSite } from "../modules/page/page-site.js";
import { PAGE_CHANGE_BUILTINS, pageChangeDigest, PageUpdateManager } from "../modules/page/page-updates.js";
import { readBuiltin, type PageBuiltinDeps } from "../modules/page/page-builtins.js";
import { PagePublisher } from "../modules/page/page-publisher.js";
import { PageSourceManager } from "../modules/page/page-sources.js";
import { PageAnswers, PAGE_ANSWERS_LISTED } from "../modules/page/page-answers.js";
import { monitorRunnerFrom } from "../modules/agent/command-monitor-manager.js";
import { nodeShellCommandRunner } from "../platform/process/shell-command-runner.js";
import { PAGE_RUN_FAILURE } from "../../shared/page-run-failure.js";
import { personalAgentDir } from "../platform/fs/resources.js";
import fs from "node:fs";
import { Analyzer } from "../modules/analysis/analyzer.js";
import { AgentSseEmitter } from "../modules/sse/sse-events.js";
import { loadConfig, modelSupportsInput, providerDisplayName, type Config, type ProviderConfig, type ResolvedProviderConfig } from "../config.js";
import { configPath, secureConfigFile } from "../config/config-store.js";
import { resolveDataDir } from "../platform/fs/data-dir.js";
import {
  isDataDirLockedByCurrentProcess,
  isDataDirLockFor,
  lockDataDir,
  type DataDirLock
} from "../platform/fs/data-dir-lock.js";
import { SecretStore } from "../modules/secrets/secret-store.js";
import { SecretRequests } from "../modules/secrets/secret-requests.js";
import { McpStore } from "../modules/mcp/mcp-store.js";
import { McpOAuthManager, McpOAuthStore } from "../modules/mcp/mcp-oauth.js";
import { McpClientManager } from "../modules/mcp/mcp-client-manager.js";
import { McpService } from "../modules/mcp/mcp-service.js";
import { SettingsService } from "../modules/settings/settings-service.js";
import { DecisionScreenCalibrationStore } from "../modules/manager-checks/screen-calibration.js";
import type { KiloApi } from "../config/kilo-model-apis.js";
import type { OpenCodeWireApi } from "../config/opencode-model-apis.js";
import { SECRETS_DIR } from "../../shared/secrets.js";
import type { AppDeps } from "./deps.js";
import { buildAgentRuntime } from "../runtime/agent-runtime.js";
import { BroadcastCenter } from "../runtime/broadcast-center.js";
import { candidateImageSupport } from "../runtime/agent-scopes.js";
import { publishTo } from "../runtime/events.js";
import { TmuxRuntime } from "../runtime/runtimes/tmux-runtime.js";
import { bootstrapSkills, resolveSkillsDirs } from "../runtime/skills-bootstrap.js";
import { TmuxPoller } from "../runtime/tmux-poller.js";
import { DEFAULT_TMUX } from "../platform/tmux/tmux.js";
import { DEFAULT_GIT } from "../platform/git/git.js";
import { logError } from "../platform/logger.js";
import { reloadOrKeep } from "./config-reload.js";
import { createBackgroundJobsStarter } from "./background-jobs.js";
import { createAppStores } from "./stores.js";
import { createVoiceCallFactory, reconcileAbandonedVoiceCalls } from "./voice.js";
import type { VoiceCallOrchestrator } from "../modules/voice/voice-call-orchestrator.js";
import { VoiceCallStore } from "../modules/voice/voice-call-store.js";
import { closeInterruptedDreamRuns, MemoryDreamer } from "../modules/memory/dream.js";
import { MemoryDreamJob } from "../modules/memory/dream-job.js";
import { AgentLlmCallRecorder } from "../modules/activity/llm-call-recorder.js";
import { AcpClientManager } from "../modules/acp/acp-client-manager.js";
import { MandateMcpServer } from "../modules/acp/mandate-mcp-server.js";
import { AcpTaskRunner } from "../modules/acp/acp-task-runner.js";
import { createAgentProvider } from "../modules/agent/llm-provider.js";
import {
  agentProviderConfigFromResolved,
  buildProviderConfigs,
  runnableRouteSteps
} from "../runtime/agent-provider-config.js";
import { createAgentRuntimeMemoryManager, createUncountedMemoryManager, warmAgentMemoryVectors } from "../runtime/agent-memory.js";
import { BACKGROUND_TASKS_PAGE, SSE_EVENTS } from "../../shared/api-contracts.js";
import { ManagerThreadService, startManagerThreadBroadcast, threadDisplayTitle } from "../modules/agent/manager-threads.js";
import { ThreadLabels } from "../modules/agent/thread-labels.js";
import { ThreadArchive } from "../modules/agent/thread-archive.js";
import { archivedProjectsByThread } from "../modules/agent/thread-delete.js";
import { WorkerService } from "../modules/workers/worker-service.js";
import { PersonalAgentService, startPersonalAgentBroadcast, publishQueueChange } from "../modules/personal/personal-agent-service.js";
import { createStatusHolder, startThreadStatusBroadcast } from "../modules/personal/thread-status-broadcast.js";
import { threadStatusSnapshot } from "../modules/personal/thread-status.js";
import { TaskBoardService } from "../modules/task-board/task-board-service.js";
import { StickyNotesService } from "../modules/sticky-notes/sticky-notes-service.js";
import { BookmarksService } from "../modules/bookmarks/bookmarks-service.js";
import { projectIdsOfThread, workRanIn } from "../modules/task-board/work-ran-in.js";
import { LearnedSkillStore } from "../modules/skills/learned-skill-store.js";
import { resolveReviewTarget } from "../modules/skills/review-target.js";
import { createSkillReviewJob, type SkillReviewJob } from "../modules/skills/skill-review-job.js";
import { createSkillTidy } from "../modules/skills/skill-tidy.js";
import { reviewLookupTools } from "../modules/skills/skill-review-tools.js";
import { createUnusedSkillsRule } from "../modules/skills/learned-skill-rule.js";
import { createSkillScopeActivityCounter } from "../modules/skills/skill-activity.js";
import { buildChatHistoryTools } from "../modules/agent/tools/chat-history.js";
import type { ReviewCandidate } from "../modules/skills/skill-review-run.js";
import { buildMemoryTools } from "../modules/memory/tools/memory.js";
import { learnedSkillRouteDeps } from "../modules/skills/skill-routes.js";
import { watchTaskThreads } from "../modules/task-board/thread-watch.js";
import { createTaskNotify, type TaskNotify } from "../modules/task-board/task-notify.js";
import { localTimeZone } from "../platform/time/agent-time.js";
import { displayPersonalAgentName } from "../../shared/personal-agent-name.js";
import type { ThreadDot } from "../../shared/thread-dot.js";
import { createKiloModelApisRefresher } from "../modules/llm/kilo-model-apis-refresh.js";
import { createOpenCodeModelApisRefresher } from "../modules/llm/opencode-model-apis-refresh.js";
import { createQuotaPauseUnlocker } from "../modules/llm/quota-pause-unlock.js";
import { createQuotaGuard, type QuotaGuard } from "../modules/llm/quota-guard.js";
import { warmCindyModelApis } from "../modules/cindy/cindy-auth-store.js";
import { PriceData } from "../modules/pricing/price-data.js";
import { ActivityFill } from "../modules/activity/slice-fill.js";
import { PricingPass } from "../modules/pricing/pricing-pass.js";
import { globalHttpClient } from "../platform/http/http-client.js";
import { NotificationService } from "../modules/notifications/notification-service.js";
import { NotificationStore } from "../modules/notifications/notification-store.js";
import { PresenceBook } from "../modules/notifications/presence.js";
import { startNotificationWatch } from "../modules/notifications/safety-net.js";
import { listsMatter } from "../modules/notifications/waiting-match.js";
import type { WaitingEntryDto } from "../../shared/api/thread-status.js";
import { startBackgroundCheckpoints } from "../platform/db/checkpoint-away.js";
import { DEFAULT_SCHEDULE_CLOCK } from "../modules/schedules/schedule-manager.js";


interface AppContainer {
  config: Config;
  acpTaskRunner: AcpTaskRunner;
  httpDeps(): AppDeps;
  startBackgroundJobs(): void;
  dispose(): Promise<void>;
}

export interface CreateAppContainerOptions {
  /** Directory lock acquired by the caller (e.g. server.ts). When omitted,
   *  createAppContainer acquires a non-blocking lock on the resolved data dir
   *  itself and releases it on dispose() so ad-hoc callers cannot open a live
   *  server's database concurrently. */
  dataDirLock?: DataDirLock;
}

export async function createAppContainer(options?: CreateAppContainerOptions): Promise<AppContainer> {
  // Validate config.json before creating mandate.db or data directories so an
  // invalid config file fails fast without side effects in dataDir.
  loadConfig();
  const dataDir = resolveDataDir();
  let ownedLock: DataDirLock | null = null;
  if (options?.dataDirLock !== undefined) {
    if (!isDataDirLockFor(options.dataDirLock, dataDir)) {
      throw new Error(`createAppContainer received a DataDirLock that does not match "${dataDir}".`);
    }
  } else if (!isDataDirLockedByCurrentProcess(dataDir)) {
    ownedLock = await lockDataDir(dataDir, { waitMs: 0 });
    if (!ownedLock) {
      throw new Error(
        `Data directory "${dataDir}" is locked by another Mandate process. ` +
        "Set MANDATE_DATA_DIR to a separate directory or stop the running Mandate server first."
      );
    }
  }
  try {
    return await buildAppContainer(ownedLock);
  } catch (error) {
    ownedLock?.release();
    throw error;
  }
}

async function buildAppContainer(ownedLock: DataDirLock | null): Promise<AppContainer> {
  // It holds API keys: one written before (or by hand) others could read.
  secureConfigFile();
  const {
    dbDir,
    store,
    projectsStore,
    workersStore,
    agentStore,
    canvasStore,
    workStore,
    paneMetadataStore,
    planStore,
    workerRecordStore,
    providerStore,
    appSettingsStore
  } = createAppStores();
  const loadRuntimeConfig = (): Config => {
    const dbProvidersAuthoritative = appSettingsStore.isProvidersManaged() || providerStore.count() > 0;
    const dbOverlay = appSettingsStore.toFlatOverlay(
      dbProvidersAuthoritative ? providerStore.toConfigRecord() : undefined,
      dbProvidersAuthoritative ? providerStore.orderedIds() : undefined
    );
    return loadConfig(undefined, undefined, { dbOverlay, dbProvidersAuthoritative });
  };
  warmCindyModelApis(resolveDataDir());
  let config: Config;
  try {
    config = loadRuntimeConfig();
  } catch (error) {
    store.db.close();
    throw error;
  }
  // The user's secrets, one file each: agents' commands read them.
  const secretStore = new SecretStore({ db: store.db, dir: path.join(resolveDataDir(), SECRETS_DIR) });
  // User-configured external MCP servers (`stdio` and Streamable HTTP + OAuth 2.1).
  const mcpStore = new McpStore(store.db);
  const mcpOAuth = new McpOAuthManager(mcpStore, new McpOAuthStore(store.db), { secretStore });
  const mcpService = new McpService(
    mcpStore,
    new McpClientManager({ secretStore, oauthManager: mcpOAuth }),
    mcpOAuth
  );
  // Dream runs the last process left in flight: nothing resumes them.
  closeInterruptedDreamRuns(store.db);

  const sse = new AgentSseEmitter();
  // Where the personal agent's notices go; its escalation ticker starts with the
  // background jobs.
  const notifications = new NotificationService({
    store: new NotificationStore(store.db),
    presence: new PresenceBook(),
    sse,
    getConfig: () => config,
    http: globalHttpClient,
    owners: (workerId) => workersStore.getById(workerId)?.ownerThreadId ?? null,
    listed: (matterKey) => listsMatter(waitingNow(), matterKey)
  });
  let stopNotifications: (() => void) | null = null;
  // What "Waiting on you" lists now: read once the status broadcast exists.
  let waitingNow: () => readonly WaitingEntryDto[] = () => [];
  const broadcaster = new BroadcastCenter({
    sse,
    projectsStore,
    workersStore,
    tmuxClient: DEFAULT_TMUX,
    getWorkerPlan: (workerId) => planStore.get(workerId)
  });
  const publishLifecycle = publishTo((event) => broadcaster.lifecycle(event));

  const builtinSkillsDir = path.resolve(import.meta.dirname, "..", "modules", "skills", "builtins");
  let activeExtraSkillsDirs = resolveSkillsDirs({
    builtinSkillsDir,
    dataDir: resolveDataDir(),
    extraDirs: config.skills.extraDirs
  }).extraSkillsDirs;
  const skills = await bootstrapSkills({
    builtinSkillsDir,
    userSkillsDir: path.join(resolveDataDir(), "skills"),
    extraSkillsDirs: activeExtraSkillsDirs
  });
  // Learned skills: kept in the database, listed and loaded through the
  // registry beside the file skills (a file skill's name wins).
  const fileSkillNames = () => new Set(skills.registry.listAll().map((s) => s.name));
  const learnedSkills = new LearnedSkillStore(store.db, fileSkillNames);
  // A review or a tidy a stop cut short ends failed; the queued reviews wait
  // for the job, the tidy for when it is due again.
  learnedSkills.closeInterruptedReviews();
  learnedSkills.closeInterruptedTidies();
  // Made once the runtime is (its background tasks name a conversation's subagents).
  let skillReviewJob: SkillReviewJob | null = null;
  skills.registry.attachLearned({
    store: learnedSkills,
    projectName: (id) => projectsStore.getById(id)?.name ?? null,
    projectIdsOfThread: projectIdsOfThread({ workersStore }),
    projectIdByName: (name) => projectsStore.listActive().find((project) => project.name === name)?.id ?? null,
    notify: (request) => { void notifications.notify(request); },
    reviewTarget: (requesterThreadId, ref) => resolveReviewTarget({ agentStore, workersStore, store: learnedSkills }, requesterThreadId, ref),
    reviewRequested: () => skillReviewJob?.kick()
  });

  const analyzer = new Analyzer();
  const poller = new TmuxPoller({
    store,
    analyzer,
    broadcaster,
    tmuxClient: DEFAULT_TMUX,
    captureLines: config.captureLines,
    paneMetadata: paneMetadataStore
  });

  // A window whose geometry changed (a fit applied or released, a resize) is
  // polled at once rather than at the next poll interval.
  const tmuxRuntime = new TmuxRuntime({
    tmuxClient: DEFAULT_TMUX,
    projectsStore,
    workersStore,
    onWindowChanged: (windowId) => {
      void poller.poll({ forceWindowIds: [windowId] });
    }
  });

  await tmuxRuntime.init();

  // The one way a thread is archived, from its dialog and by the personal
  // agent. Made before the runtime, whose scopes are given it; what it needs
  // of the runtime and of the thread service it reads when it archives.
  const threadArchive: ThreadArchive = new ThreadArchive({
    agentStore,
    workerStore: workersStore,
    workers: new WorkerService({
      projects: projectsStore,
      workers: workersStore,
      tmuxClient: DEFAULT_TMUX,
      gitClient: DEFAULT_GIT,
      tmuxRuntime,
      agentStore,
      broadcast: publishLifecycle,
      beforeWorkerArchive: (workerId) => runtime.beforeWorkerArchive(workerId),
      refreshTmux: () => { void poller.poll({}); }
    }),
    wakes: {
      getRunningWakeForThread: (threadId) => runtime.wakeScheduler.getRunningWakeForThread(threadId),
      cancelWake: (wakeId) => runtime.wakeScheduler.cancelWake(wakeId)
    },
    releaseThreadResources: (threadId) => runtime.releaseThreadResources(threadId),
    beforeThreadArchive: (threadId) => runtime.beforeThreadArchive(threadId),
    broadcast: publishLifecycle,
    publishThread: (threadId) => managerThreads.publish(threadId)
  });
  // Personal agent's page: the folder it edits, its data sources (run in the
  // user's shell, from the personal agent's working directory), and what publishes
  // it when its writer ends.
  const pageStore = new PageStore(store.db);
  // A page subagent a restart cut short: its write failed. Its run ends
  // interrupted when the subagents recover, after which the next one starts.
  pageStore.markRunningWritesFailed(PAGE_RUN_FAILURE.interrupted);
  const pageDir = path.join(personalAgentDir(), "page");
  fs.mkdirSync(pageDir, { recursive: true });
  // A page folder that cannot be made ready leaves the page as it is, not Mandate stopped.
  try {
    prepareSite(pageDir);
  } catch (err) {
    logError("page: site/ could not be made ready in the page folder", err);
  }
  // A page subagent the page's own machinery starts (a scheduled update, a
  // look into a failing source): null while there is no personal agent.
  const startPageRun = (title: string, task: string) => {
    const thread = agentStore.openPersonalThread();
    return thread ? runtime.subagents.start({ parentThreadId: thread.id, title, task, type: "page" }).task.id : null;
  };
  const pageSources = new PageSourceManager({
    db: store.db,
    runner: monitorRunnerFrom(nodeShellCommandRunner),
    pageDir,
    defaultCwd: personalAgentDir(),
    store: pageStore,
    sse,
    startFix: startPageRun
  });
  // The page's scheduled updates: each a page subagent at its times, unless
  // nothing the page draws from, nor the personal agent's notes, changed.
  // Its runs start once the runtime is up (startBackgroundJobs).
  const pageUpdates = new PageUpdateManager({
    db: store.db,
    pageDir,
    store: pageStore,
    sse,
    timeZone: localTimeZone,
    startRun: startPageRun,
    runOpen: (taskId) => {
      const status = runtime.backgroundTasks.get(taskId)?.status;
      return status === "queued" || status === "running";
    },
    changeDigest: () => pageChangeDigest({
      data: async () => {
        const builtins: Array<[typeof PAGE_CHANGE_BUILTINS[number], unknown]> = [];
        for (const name of PAGE_CHANGE_BUILTINS) {
          // Yield between synchronous built-in reads so the hourly digest does
          // not coalesce into a single long event-loop stall.
          await new Promise<void>((resolve) => setImmediate(resolve));
          builtins.push([name, await readBuiltin(name, pageBuiltins)]);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        const sources = pageSources.list().map((source) => [source.name, pageSources.data(source.name)?.value ?? null]);
        return { builtins, sources };
      },
      notesDir: path.join(personalAgentDir(), "notes")
    })
  });
  const pagePublisher = new PagePublisher({
    store: pageStore,
    agentStore,
    pageDir,
    personalThreadId: () => agentStore.openPersonalThread()?.id ?? null,
    applySources: () => pageSources.applyFile(),
    sourcesFile: () => pageSources.fileText(),
    applyUpdates: () => pageUpdates.applyFile(),
    updatesFile: () => pageUpdates.fileText(),
    scheduledEnded: (taskId, end) => pageUpdates.runEnded(taskId, end.status, end.error),
    sse
  });
  const pageAnswers = new PageAnswers({ store: pageStore, agentStore, sse });
  let resolveRuntimeReady!: () => void;
  const runtimeReady = new Promise<void>((resolve) => { resolveRuntimeReady = resolve; });
  // Built before the runtime, attached once the threads are: the runtime
  // pokes it.
  const threadStatus = createStatusHolder();
  // A schedule change republishes its thread's row. Bound once the thread
  // service exists: the schedules may change while the runtime is built.
  let publishDutyThread: ((threadId: string) => void) | null = null;
  // The owner's task board, built before the runtime: the personal agent's
  // tool writes through it.
  let taskDots: () => ReadonlyMap<string, ThreadDot> = () => new Map();
  // Its notifications: In review, and 09:00's due notice (started with the
  // background jobs).
  let taskNotify: TaskNotify | null = null;
  // Where threads' work ran: a task's automatic labels, a thread's projects.
  const ranIn = workRanIn({ workersStore, projectsStore });
  const threadProjects = (threadId: string) => ranIn([threadId]);
  const taskBoard = new TaskBoardService({
    db: store.db, agentStore, sse, threadDots: () => taskDots(),
    workRanIn: ranIn,
    threadLabelSpelling: (name) => agentStore.threadLabelSpelling(name),
    onStatusChanged: (task, from, by) => taskNotify?.onStatusChanged(task, from, by),
    onRemoved: (id) => taskNotify?.onRemoved(id),
    onOpened: (id) => taskNotify?.onOpened(id)
  });
  // The personal agent's sticky notes: before the runtime, which gives the agent its tool.
  // What a note is about is named as it is now; a thread or task gone since keeps the note's own copy.
  const stickyNotes = new StickyNotesService({
    db: store.db, sse,
    about: (ref) => {
      if (ref.kind === "thread") return agentStore.getThreadById(ref.id) ? threadDisplayTitle(agentStore, ref.id) : null;
      return taskBoard.detail(ref.id)?.title ?? null;
    }
  });
  const bookmarks = new BookmarksService({
    db: store.db,
    sse,
    agentStore,
    canvasStore,
    taskBoard,
    workersStore,
    personalAgentName: () => displayPersonalAgentName(config.agent.personalAgentName)
  });
  // Threads and tasks share their labels' names: each asks the other for the
  // spelling already in use.
  const threadLabels = new ThreadLabels({
    agentStore,
    publish: (threadId) => { managerThreads.publish(threadId); },
    taskLabelSpelling: (name) => taskBoard.labelSpelling(name)
  });
  taskNotify = createTaskNotify({
    notifications, taskBoard, clock: DEFAULT_SCHEDULE_CLOCK, timeZone: localTimeZone,
    agentName: () => displayPersonalAgentName(config.agent.personalAgentName)
  });
  // One for the server: a model that keeps failing is skipped by every call
  // that has another model left, until it answers again.
  const modelPauses = new ModelPauses({ log: (line) => console.log(`[mandate] ${line}`) });
  const failoverEvents = new FailoverEventStore(store.db);
  const labelForModelRef = (ref: string) =>
    formatFailoverModelLabel(ref, (providerId, fallback) =>
      providerId ? providerDisplayName(config, providerId) : (fallback ?? "")
    );
  modelPauses.onEvent((event) => {
    try {
      failoverEvents.recordPauseEvent(event, labelForModelRef);
    } catch (err) {
      logError("failover-event", err);
    }
  });
  let pauseExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  const clearPauseExpiryTimer = () => {
    if (pauseExpiryTimer !== null) {
      clearTimeout(pauseExpiryTimer);
      pauseExpiryTimer = null;
    }
  };
  const schedulePauseExpiryBroadcast = () => {
    clearPauseExpiryTimer();
    const now = Date.now();
    let earliest: { ref: string; until: number } | null = null;
    for (const entry of modelPauses.pausedEntries()) {
      // Quota-guarded models recover only when a fresh quota reading clears
      // the guard (not on timer expiry).
      if (entry.quotaGuarded || entry.until <= now) continue;
      if (!earliest || entry.until < earliest.until) {
        earliest = { ref: entry.ref, until: entry.until };
      }
    }
    if (!earliest) return;
    const delayMs = Math.min(Math.max(1, earliest.until - now + 50), 2_147_000_000);
    const targetRef = earliest.ref;
    pauseExpiryTimer = setTimeout(() => {
      pauseExpiryTimer = null;
      sse.emit(SSE_EVENTS.modelPausesChanged, { ref: targetRef });
      schedulePauseExpiryBroadcast();
    }, delayMs);
    pauseExpiryTimer.unref?.();
  };
  modelPauses.onAvailabilityChanged((ref) => {
    sse.emit(SSE_EVENTS.modelPausesChanged, { ref });
    schedulePauseExpiryBroadcast();
  });
  modelPauses.onFallback((event) => {
    try {
      failoverEvents.record({
        kind: "switch",
        group: "switch",
        modelRef: event.toRef,
        modelLabel: labelForModelRef(event.toRef),
        fromRef: event.fromRef,
        fromLabel: labelForModelRef(event.fromRef),
        reason: event.reason,
        detail: "API chain",
        sticky: false,
        scopeType: event.scopeType ?? null,
        scopeId: event.scopeId ?? null,
        scopeLabel: event.scopeLabel ?? null,
        dedupeWindowMs: 5 * 60_000
      });
    } catch (err) {
      logError("failover-event", err);
    }
  });
  // An answer wakes its conversation, and a cross-thread withdrawal checks
  // whether the target thread runs a turn; both are bound once the runtime exists.
  let wakeForSecret: (threadId: string) => void = () => {};
  let isBusyForSecret: (threadId: string) => boolean = () => false;
  let notifySecretChanged: (threadId: string) => void = () => threadStatus.poke();
  const secretRequests = new SecretRequests({
    db: store.db, store: secretStore, agentStore,
    sse,
    isBusy: (threadId) => isBusyForSecret(threadId),
    wake: (threadId) => wakeForSecret(threadId),
    onChanged: (threadId) => notifySecretChanged(threadId)
  });
  const acpClientManager = new AcpClientManager();
  const mandateMcpServer = new MandateMcpServer();
  const acpTaskRunner = new AcpTaskRunner({
    clientManager: acpClientManager,
    mcpServer: mandateMcpServer,
    compressionThresholdTokens: () => config.agent.compressionThresholdTokens
  });
  let reloadSettingsConfig: () => Config = () => config;
  let renameSettingsProvider: (providerId: string, nextName: string) => Config = () => config;
  let reorderSettingsProviders: (ids: readonly string[], pinnedEmbeddingModel?: string | null) => Config = () => config;
  let acceptKiloModelApis: ((connection: string, apis: ReadonlyMap<string, KiloApi>) => void) | undefined;
  let acceptOpenCodeModelApis:
    | ((connection: string, apis: ReadonlyMap<string, OpenCodeWireApi>, provider?: ProviderConfig) => void)
    | undefined;
  let quotaGuard: QuotaGuard | undefined;
  const settingsService = new SettingsService({
    db: store.db,
    providerStore,
    appSettingsStore,
    reloadConfig: () => reloadSettingsConfig(),
    onProviderRenamed: (providerId, nextName) => renameSettingsProvider(providerId, nextName),
    onProvidersReordered: (ids, pinnedEmbeddingModel) => reorderSettingsProviders(ids, pinnedEmbeddingModel),
    onSettingsChanged: (event) => sse.emit(SSE_EVENTS.settingsChanged, event),
    onQuotaUpdated: (entry) => {
      if (entry.providerId) quotaGuard?.reconcileProvider(entry.providerId, entry);
      sse.emit(SSE_EVENTS.acpQuotaUpdated, { entry });
    },
    onPinnedModelsChanged: (pinned) => sse.emit(SSE_EVENTS.pinnedModelsChanged, { pinned }),
    httpClient: globalHttpClient,
    onKiloModelApis: (connection, apis) => acceptKiloModelApis?.(connection, apis),
    onOpenCodeModelApis: (connection, apis, provider) => acceptOpenCodeModelApis?.(connection, apis, provider)
  });
  store.onLlmCallFinished(({ providerId }) => {
    void settingsService.noteProviderActivity(providerId).catch(() => {});
  });
  const decisionCalibration = new DecisionScreenCalibrationStore(store.db);
  const runtime = buildAgentRuntime({
    decisionCalibration,
    acpClientManager,
    mandateMcpServer,
    acpTaskRunner,
    secrets: { store: secretStore, requests: secretRequests },
    mcp: mcpService,
    settings: { service: settingsService, appSettingsStore },
    modelPauses,
    failoverEvents,
    taskBoard,
    stickyNotes,
    bookmarks,
    threadProjects,
    threadLabels,
    // Read once at start: an agent that rewrites config.json cannot undo it
    // before a restart.
    schedulesDisabled: !config.schedules.enabled,
    onScheduleChanged: (threadId) => publishDutyThread?.(threadId),
    status: threadStatus,
    notifications,
    // What the user has in front of them now is not told to the personal agent.
    ownerInThread: (threadId) => notifications.userInThread(threadId),
    config,
    ready: runtimeReady,
    store,
    projectsStore,
    workersStore,
    agentStore,
    workStore,
    planStore,
    workerRecordStore,
    canvasStore,
    sessionDataDir: dbDir,
    analyzer,
    sse,
    publishLifecycle,
    skillRegistry: skills.registry,
    getSnapshot: () => poller.getSnapshot(),
    tmuxClient: DEFAULT_TMUX,
    gitClient: DEFAULT_GIT,
    tmuxRuntime,
    paneMetadata: paneMetadataStore,
    threadArchive,
    page: { dir: pageDir, publisher: pagePublisher, answers: pageAnswers }
  });

  // The answer is kept by then: a wake the database refuses is tried again, not the answer's error.
  wakeForSecret = (threadId) => { runtime.wakeScheduler.wakeForMail(threadId, "user"); };
  isBusyForSecret = (threadId) => Boolean(
    runtime.wakeScheduler.isThreadBusy(threadId) || runtime.wakeScheduler.getRunningWakeForThread(threadId)
  );
  const managerThreads = new ManagerThreadService({
    agentStore,
    sse,
    isRunning: (threadId) => Boolean(runtime.wakeScheduler.getRunningWakeForThread(threadId)),
    dutySummary: runtime.dutySummary,
    projects: threadProjects
  });
  publishDutyThread = (threadId) => { managerThreads.publish(threadId); };
  const stopManagerThreadBroadcast = startManagerThreadBroadcast({ sse, service: managerThreads, agentStore, workers: workersStore });
  const personalAgent = new PersonalAgentService({
    agentStore,
    handoffs: runtime.handoffs,
    config,
    heldBack: runtime.threadActivity.heldBack,
    secretAsks: (threadId) => secretRequests.openLines(threadId),
    emit: (agent) => sse.emit(SSE_EVENTS.personalAgentUpdated, { agent })
  });
  notifySecretChanged = (threadId) => {
    threadStatus.poke();
    if (agentStore.getThreadById(threadId)?.scope === "personal") personalAgent.publish();
  };
  const stopPersonalAgentBroadcast = startPersonalAgentBroadcast({ sse, service: personalAgent, agentStore });
  const statusBroadcast = startThreadStatusBroadcast({
    sse,
    scopeOf: (threadId) => agentStore.getThreadScope(threadId),
    compute: () => threadStatusSnapshot({
      agentStore, workersStore, projectsStore, workStore, planStore, managerThreads,
      isBusy: runtime.threadActivity.isBusy,
      waitKind: runtime.threadActivity.waitKind,
      waitKinds: runtime.threadActivity.waitKinds,
      heldBack: runtime.threadActivity.heldBack,
      heldBackByThread: runtime.threadActivity.heldBackByThread,
      verdictOf: (threadId) => runtime.managerStopCheck.current(threadId),
      secretAsks: (threadId) => secretRequests.openLines(threadId),
      secretAsksByThread: () => secretRequests.openLinesByThread(),
      agentQuestions: () => {
        const personal = agentStore.openPersonalThread();
        return personal ? [...agentStore.openQuestions(personal.id).map((q) => q.question), ...secretRequests.openLines(personal.id)] : [];
      },
      agentHeldBack: () => {
        const personal = agentStore.openPersonalThread();
        const held = personal ? runtime.threadActivity.heldBack(personal.id) : null;
        return personal && held ? { threadId: personal.id, held } : null;
      }
    })
  });
  threadStatus.attach(statusBroadcast);
  // The board's threads' dots are the status broadcast's, bound once it exists.
  taskDots = () => new Map(statusBroadcast.current().threads.map((t) => [t.threadId, t.state] as const));
  // A linked thread's turn ended, its dot moved or a worker left or joined
  // it: its tasks are sent again.
  const stopTaskThreadWatch = watchTaskThreads(sse, taskBoard, workersStore);
  waitingNow = () => statusBroadcast.current().waiting;
  // The system's own notices when the personal agent is stuck, and matters settling.
  const stopNotificationWatch = startNotificationWatch({
    sse, service: notifications, agentStore, getConfig: () => config, current: () => statusBroadcast.current()
  });
  // An answer taken in behind a running turn closes its question at once:
  // the conversation's state is published then, not when the message lands.
  const stopQueueBroadcast = runtime.onUserQueueChanged(publishQueueChange({ managerThreads, agentStore, personalAgent, status: statusBroadcast }));

  const refreshSkills = () => skills.registry.maybeRefresh(60_000);
  let memoryDreamJob = buildMemoryDreamJob(config, {
    store,
    agentStore,
    projectsStore,
    workersStore,
    workerRecordStore,
    learnedSkills,
    refreshSkills,
    modelPauses,
    acpTaskRunner
  });
  // Memory as the reviews and the tidy read it: every project's, reading only.
  const reviewMemoryTools = () => buildMemoryTools({
    memory: createUncountedMemoryManager({ config, store }),
    scope: "manager",
    records: workerRecordStore,
    agentStore,
    projectsStore,
    readOnly: true
  });
  const skillReviewCandidates = () =>
    backgroundRouteCandidates(config, store, acpTaskRunner, runnableRouteSteps(config, "dream"));
  const skillScopeActivity = createSkillScopeActivityCounter(store.db);
  const skillTidy = createSkillTidy({
    store: learnedSkills,
    modelPauses,
    candidates: skillReviewCandidates,
    // Memory only: the tidy reads no conversation.
    lookupTools: () => reviewLookupTools({ memoryTools: reviewMemoryTools(), historyTools: [] }),
    projects: () => projectsStore.listActive().map((p) => ({ id: p.id, name: p.name })),
    projectName: (id) => projectsStore.getById(id)?.name ?? null,
    activeDaysSince: skillScopeActivity.activeDaysSince,
    notify: (request) => { void notifications.notify(request); }
  });
  skillReviewJob = createSkillReviewJob({
    store: learnedSkills,
    modelPauses,
    agentStore,
    workersStore,
    projectsStore,
    backgroundTasks: runtime.backgroundTasks,
    projectIdsOfThread: projectIdsOfThread({ workersStore }),
    fileSkillNames,
    // Read at each run, so a reloaded config's models and embedder are used.
    lookupTools: () => reviewLookupTools({
      memoryTools: reviewMemoryTools(),
      historyTools: buildChatHistoryTools({ db: store.db, scope: "manager" })
    }),
    candidates: skillReviewCandidates,
    notify: (request) => { void notifications.notify(request); },
    tidy: {
      due: () => learnedSkills.tidyDue({ activeDaysSince: skillScopeActivity.activeDaysSince }),
      run: () => skillTidy.run()
    }
  });

  // Prices: the copies saved by earlier downloads; none ship with Mandate.
  const priceData = new PriceData({ dataDir: resolveDataDir(), http: globalHttpClient, autoUpdate: () => config.models.prices.autoUpdate });
  void priceData.load().catch((e) => logError("price-data", e, "the saved price data could not be read; it is downloaded again when needed"));

  // Kilo's per-model API tags: the saved copy, then each Kilo connection's
  // own list, at start (with the background jobs) and once a day. A changed
  // tag reloads the config, so later steps build the model on its new API.
  const kiloModelApis = createKiloModelApisRefresher({
    dataDir: resolveDataDir(),
    http: globalHttpClient,
    providers: () => config.models.providers,
    onChange: () => reloadRuntimeConfig()
  });

  const opencodeModelApis = createOpenCodeModelApisRefresher({
    dataDir: resolveDataDir(),
    http: globalHttpClient,
    providers: () => config.models.providers,
    onChange: () => reloadRuntimeConfig()
  });

  const quotaPauseUnlocker = createQuotaPauseUnlocker({
    modelPauses,
    config: () => config,
    fetchQuotaEntry: async (providerId) => {
      const res = await settingsService.listAcpQuotas({ providerName: providerId, refresh: true });
      return res.providers[0] ?? null;
    },
    log: (line) => console.log(`[mandate] ${line}`)
  });

  quotaGuard = createQuotaGuard({
    modelPauses,
    config: () => config,
    getCachedQuotas: async () => (await settingsService.listAcpQuotas({ cachedOnly: true })).providers,
    refreshProviderIfStale: (providerId) => {
      void settingsService.listAcpQuotas({ providerName: providerId, refreshStale: true }).catch(() => {});
    }
  });
  void quotaGuard.reconcileAll({ source: "quota_guard", fetchMissing: false }).catch(() => {});

  const pricingPass = new PricingPass({ db: store.db, data: priceData, providers: () => config.models.providers });
  const backgroundJobs = createBackgroundJobsStarter({
    config,
    poller,
    onInitialPollComplete: resolveRuntimeReady,
    memoryDreamJob: () => memoryDreamJob,
    skillReviewJob,
    unusedSkillsRule: createUnusedSkillsRule({
      store: learnedSkills,
      activeDaysSince: skillScopeActivity.activeDaysSince,
      notify: (request) => notifications.notify(request)
    }),
    directChats: runtime.directChats,
    busyScratchThreadIds: () => runtime.busyScratchThreadIds(),
    db: store.db,
    priceData,
    pricingPass,
    activityFill: new ActivityFill({
      db: store.db,
      catalog: () => priceData.catalog(),
      providers: () => config.models.providers,
      pricingIdle: () => pricingPass.idle()
    }),
    checkpoints: (db) => startBackgroundCheckpoints(db, { intervalMs: config.runtime.checkpointEveryMs }),
    memoryVectors: { warm: () => warmAgentMemoryVectors({ config, store }) }
  });

  const voiceCallStore = new VoiceCallStore(store.db);
  reconcileAbandonedVoiceCalls({ callStore: voiceCallStore, agentStore });
  const activeVoiceCalls = new Set<VoiceCallOrchestrator>();

  const buildVoiceCall = createVoiceCallFactory({
    config,
    runtime,
    agentStore,
    callStore: voiceCallStore,
    sse,
    waiting: () => statusBroadcast.current().waiting,
    modelPauses,
    llmCallStore: store,
    onCallCreated: (call) => {
      activeVoiceCalls.add(call);
      call.onEnded(() => { activeVoiceCalls.delete(call); });
    }
  });

  const reloadRuntimeConfig = () => {
    // A file the server would refuse leaves the running config as it is.
    const next = reloadOrKeep(() => loadRuntimeConfig(), (error) => {
      console.error(`[mandate] config not reloaded, the running one kept: ${error.message}`);
    });
    if (!next) return config;
    replaceConfigInPlace(config, next);
    const nextExtraSkillsDirs = resolveSkillsDirs({
      builtinSkillsDir,
      dataDir: resolveDataDir(),
      extraDirs: config.skills.extraDirs
    }).extraSkillsDirs;
    if (
      nextExtraSkillsDirs.length !== activeExtraSkillsDirs.length
      || nextExtraSkillsDirs.some((dir, index) => dir !== activeExtraSkillsDirs[index])
    ) {
      activeExtraSkillsDirs = nextExtraSkillsDirs;
      void skills.updateExtraDirs(nextExtraSkillsDirs).catch((err: unknown) => {
        logError("skills: failed to reload extraDirs", err);
      });
    }
    poller.updateConfig({ captureLines: config.captureLines });
    runtime.reloadConfig(config);
    void quotaGuard?.reconcileAll({ source: "settings_saved", fetchMissing: true }).catch(() => {});
    memoryDreamJob = buildMemoryDreamJob(config, {
      store,
      agentStore,
      projectsStore,
      workersStore,
      workerRecordStore,
      learnedSkills,
      refreshSkills,
      modelPauses,
      acpTaskRunner
    });
    backgroundJobs.refreshPollInterval();
    // A rename reaches every tab.
    personalAgent.publish();
    // The manager stop check switched off (or on) shows at once, its blue gone.
    statusBroadcast.poke();
    return config;
  };

  /** Rename-only fast path: updates the provider's display name in place without
   *  evicting ACP sessions, resetting cache seals, or clearing model pauses. */
  const onProviderRenamed = (providerId: string, nextName: string) => {
    if (Object.hasOwn(config.models.providers, providerId)) {
      config.models.providers[providerId]!.name = nextName;
    }
    return config;
  };
  /** Order-only fast path: updates the providers' key order (and any bare
   *  embedding model pinned to its current provider) in place without evicting
   *  ACP sessions, resetting cache seals, or clearing model pauses. */
  const onProvidersReordered = (ids: readonly string[], pinnedEmbeddingModel?: string | null) => {
    const nextProviders: typeof config.models.providers = {};
    const nextOrder: string[] = [];
    for (const id of ids) {
      if (Object.hasOwn(config.models.providers, id)) {
        nextProviders[id] = config.models.providers[id]!;
        nextOrder.push(id);
      }
    }
    for (const [id, provider] of Object.entries(config.models.providers)) {
      if (!Object.hasOwn(nextProviders, id)) {
        nextProviders[id] = provider;
        nextOrder.push(id);
      }
    }
    config.models.providers = nextProviders;
    config.models.providerOrder = nextOrder;
    if (pinnedEmbeddingModel) {
      config.memory.embedding.model = pinnedEmbeddingModel;
    }
    return config;
  };
  reloadSettingsConfig = reloadRuntimeConfig;
  renameSettingsProvider = onProviderRenamed;
  reorderSettingsProviders = onProvidersReordered;
  acceptKiloModelApis = (connection, apis) => kiloModelApis.accept(connection, apis);
  acceptOpenCodeModelApis = (connection, apis, provider) => opencodeModelApis.accept(connection, apis, provider);

  // What the page's built-in sources read: its routes, and what a
  // scheduled update compares to tell whether anything changed.
  const pageBuiltins: PageBuiltinDeps = {
    db: store.db,
    agentStore,
    managerThreads,
    canvasStore,
    workersStore,
    projectsStore,
    workStore,
    planStore,
    isBusy: runtime.threadActivity.isBusy,
    waitKind: runtime.threadActivity.waitKind,
    heldBack: runtime.threadActivity.heldBack,
    statusSnapshot: () => statusBroadcast.current(),
    answers: () => pageAnswers.list(PAGE_ANSWERS_LISTED),
    schedules: { store: runtime.scheduleStore, now: DEFAULT_SCHEDULE_CLOCK.now },
    tasks: () => taskBoard.list()
  };

  return {
    config,
    acpTaskRunner,
    httpDeps() {
      return {
        sse,
        modelPauses,
        failoverEvents,
        getSnapshot: () => poller.getSnapshot(),
        getSnapshotError: () => poller.getLastError(),
        getProjectsState: () => broadcaster.getProjectsStateSnapshot(),
        getProjectsStateNow: () => broadcaster.projectsStateNow(),
        getWorkerPlans: () => planStore.pagePlansOfActive(),
        managerThreads,
        getManagerThreads: () => managerThreads.list(),
        getThreadStatus: () => statusBroadcast.current(),
        personalAgent,
        getPersonalAgent: () => personalAgent.state(),
        notifications,
        pageStore,
        pageSources,
        pageUpdates,
        pageAnswers,
        pageBuiltins,
        schedules: runtime.schedules,
        sideChats: runtime.sideChats,
        getSideChats: () => runtime.sideChats.list(),
        taskBoard,
        threadLabels,
        threadProjects,
        archivedThreadProjects: (threadIds) => archivedProjectsByThread(store.db, threadIds),
        getTaskBoard: () => taskBoard.list(),
        stickyNotes,
        getStickyNotes: () => stickyNotes.list(),
        bookmarks,
        getBookmarks: () => bookmarks.list(),
        secrets: { store: secretStore, requests: secretRequests },
        mcp: mcpService,
        calendar: runtime.calendar,
        dutyReportsFor: (ids) => runtime.scheduleStore.reportsFor(ids),
        heartbeatMs: config.runtime.sseHeartbeatMs,
        priceData,
        projects: projectsStore,
        workers: workersStore,
        canvasStore,
        sessionDataDir: dbDir,
        tmuxClient: DEFAULT_TMUX,
        gitClient: DEFAULT_GIT,
        agentStore,
        workStore,
        planStore,
        workerRecordStore,
        wakeScheduler: runtime.wakeScheduler,
        compaction: runtime.compaction,
        isThreadWorking: runtime.isThreadWorking,
        cacheSealPauses: runtime.cacheSealPauses,
        threadArchive,
        backgroundTasks: {
          get: (taskId) => runtime.backgroundTasks.get(taskId),
          detailOf: (taskId) => {
            const brief = runtime.backgroundTasks.taskText(taskId);
            return brief === null ? null : { brief, reply: runtime.backgroundTasks.replyOf(taskId) };
          },
          pageForThread: (threadId, before) => runtime.backgroundTasks.pageForThread(threadId, { before, limit: BACKGROUND_TASKS_PAGE }),
          changedSince: (threadId, since) => runtime.backgroundTasks.changedSince(threadId, since),
          // Each kind by its own service.
          stop: (taskId) => (runtime.backgroundTasks.get(taskId)?.kind === "command" ? runtime.commands.stop(taskId, "user") : runtime.subagents.stop(taskId, "user")),
          commandOutput: (taskId) => {
            const task = runtime.backgroundTasks.get(taskId);
            const tail = task?.kind === "command" ? runtime.commands.tail(taskId) : null;
            return task && tail ? { ...tail, path: task.outputPath ?? "" } : null;
          }
        },
        pendingMonitors: runtime.pendingMonitors,
        threadModels: runtime.threadModels,
        supportsInputForThread: runtime.supportsInputForThread,
        allPendingMonitors: runtime.allPendingMonitors,
        beforeWorkerArchive: runtime.beforeWorkerArchive,
        userMessageQueue: runtime.userMessageQueue,
        scopes: runtime.scopes,
        broadcast: publishLifecycle,
        poller,
        store,
        providerStore,
        appSettingsStore,
        settingsService,
        decisionCalibration,
        config,
        // Onboarding is complete once either config.json or SQLite settings/providers exist.
        configFileExists: () => fs.existsSync(configPath()) || appSettingsStore.hasAny() || providerStore.count() > 0,
        reloadConfig: reloadRuntimeConfig,
        onProviderRenamed,
        onProvidersReordered,
        onSettingsChanged: (event) => sse.emit(SSE_EVENTS.settingsChanged, event),
        kiloModelApis,
        opencodeModelApis,
        pollTmux: (opts) => poller.poll(opts),
        tmuxRuntime,
        paneMetadata: paneMetadataStore,
        skills: { list: skills.list, refresh: skills.refresh },
        skillRegistry: skills.registry,
        learnedSkills: learnedSkillRouteDeps({
          store: learnedSkills,
          projectsStore,
          agentStore,
          workersStore,
          activeDaysSince: skillScopeActivity.activeDaysSince
        }),
        buildVoiceCall,
        voiceCallStore,
        memoryDreamJob: () => memoryDreamJob
      };
    },
    startBackgroundJobs: () => {
      backgroundJobs.start();
      pageUpdates.start();
      stopNotifications ??= notifications.start();
      taskNotify?.start();
      quotaPauseUnlocker.start();
      void kiloModelApis.load().then(() => kiloModelApis.start());
      void opencodeModelApis.load().then(() => opencodeModelApis.start());
    },
    async dispose() {
      try {
        clearPauseExpiryTimer();
        backgroundJobs.stop();
        quotaPauseUnlocker.stop();
        stopNotifications?.();
        taskNotify?.stop();
        stopNotificationWatch();
        if (activeVoiceCalls.size > 0) {
          // Allow committed provider transcriptions (up to 5 s) to reach SQLite
          // before process exit, while capping optional summary LLM latency separately.
          await Promise.race([
            Promise.allSettled([...activeVoiceCalls].map((call) => call.endCall("server-shutdown", undefined, { summaryBudgetMs: 1_500 }))),
            new Promise((resolve) => setTimeout(resolve, 7_500))
          ]);
        }
        kiloModelApis.dispose();
        opencodeModelApis.dispose();
        pageSources.dispose();
        pageUpdates.dispose();
        stopManagerThreadBroadcast();
        stopPersonalAgentBroadcast();
        stopTaskThreadWatch();
        statusBroadcast.stop();
        stopQueueBroadcast();
        decisionCalibration.shutdown();
        runtime.dispose();
        void acpClientManager.dispose();
        void mandateMcpServer.dispose();
        await Promise.race([
          mcpService.dispose(),
          new Promise((resolve) => setTimeout(resolve, 1_500))
        ]);
        await Promise.race([
          tmuxRuntime.dispose(),
          new Promise((resolve) => setTimeout(resolve, 500))
        ]);
      } finally {
        ownedLock?.release();
      }
    }
  };
}

/** The dream's models in order: its own route, else the default's. */
export function memoryDreamProviderConfigs(config: Config) {
  return buildProviderConfigs(config, "dream");
}

/** A route's runnable models in order (native and ACP), each with a recorder
 *  of its calls: the dream's and the skill review's. */
function backgroundRouteCandidates(
  config: Config,
  store: ReturnType<typeof createAppStores>["store"],
  acpTaskRunner: AcpTaskRunner,
  steps: readonly ResolvedProviderConfig[]
): ReviewCandidate[] {
  return steps.map((resolved): ReviewCandidate => {
    if (resolved.providerType === "acp") {
      const ref = `${resolved.providerName}/${resolved.model}`;
      const supportsImage = modelSupportsInput(config, ref, "image");
      return {
        kind: "acp",
        provider: "acp",
        modelName: resolved.model,
        target: resolved,
        runner: acpTaskRunner,
        supportsImageInput: supportsImage,
        supportsToolResultImages: supportsImage,
        recorder: new AgentLlmCallRecorder({
          store,
          provider: "acp",
          providerType: "acp",
          providerId: resolved.providerName,
          providerName: resolved.providerName,
          providerDisplayName: () => providerDisplayName(config, resolved.providerName),
          requestedServiceTier: resolved.serviceTier || undefined,
          model: resolved.model,
          baseURL: "",
          apiMode: "acp"
        })
      };
    }
    const candidate = createAgentProvider(agentProviderConfigFromResolved(resolved));
    return {
      model: candidate.model,
      provider: candidate.meta.provider,
      modelName: candidate.meta.model,
      reasoningEffort: candidate.meta.reasoningEffort,
      supportsReasoning: candidate.meta.supportsReasoning,
      ...candidateImageSupport(config, candidate),
      recorder: new AgentLlmCallRecorder({
        store,
        provider: candidate.meta.provider,
        providerId: candidate.meta.providerName,
        providerName: candidate.meta.providerName,
        providerDisplayName: () => providerDisplayName(config, candidate.meta.providerName),
        api: candidate.meta.api,
        requestedServiceTier: candidate.meta.serviceTier,
        providerType: candidate.meta.providerType,
        model: candidate.meta.model,
        baseURL: candidate.meta.baseURL || "",
        apiMode: "streamText"
      })
    };
  });
}

function buildMemoryDreamJob(
  config: Config,
  input: {
    store: ReturnType<typeof createAppStores>["store"];
    agentStore: ReturnType<typeof createAppStores>["agentStore"];
    projectsStore: ReturnType<typeof createAppStores>["projectsStore"];
    workersStore: ReturnType<typeof createAppStores>["workersStore"];
    workerRecordStore: ReturnType<typeof createAppStores>["workerRecordStore"];
    learnedSkills: LearnedSkillStore;
    refreshSkills: () => Promise<void>;
    modelPauses: ModelPauses;
    acpTaskRunner: AcpTaskRunner;
  }
): MemoryDreamJob | null {
  const steps = config.memory.dream.enabled ? runnableRouteSteps(config, "dream") : [];
  if (steps.length === 0) return null;
  const candidates = backgroundRouteCandidates(config, input.store, input.acpTaskRunner, steps);

  const memoryDreamer = new MemoryDreamer({
    db: input.store.db,
    records: input.workerRecordStore,
    memory: createAgentRuntimeMemoryManager({ config, store: input.store }),
    agentStore: input.agentStore,
    projectsStore: input.projectsStore,
    workersStore: input.workersStore,
    learnedSkills: input.learnedSkills,
    refreshSkills: input.refreshSkills,
    candidates,
    modelPauses: input.modelPauses,
    contextLimitTokens: config.agent.compressionThresholdTokens
  });
  return new MemoryDreamJob({
    db: input.store.db,
    dreamer: memoryDreamer,
    activeProjectIds: () => input.projectsStore.listActive().map((p) => p.id),
    partitionIntervalMs: 6 * 60 * 60 * 1000
  });
}

function replaceConfigInPlace(target: Config, source: Config): void {
  for (const key of Object.keys(target) as Array<keyof Config>) {
    delete target[key];
  }
  Object.assign(target, source);
}
