import { API_PATHS, API_ROUTES } from "../../shared/api-contracts";
import type { ActivityGroupKey, LlmCallQuery } from "../../shared/api-contracts";
import { apiPath, apiWebSocketPath } from "./api-base";

function llmCallQuery(params: LlmCallQuery): string {
  const query = new URLSearchParams();
  if (params.limit != null) query.set("limit", String(params.limit));
  if (params.before) query.set("before", params.before);
  if (params.beforeId) query.set("beforeId", params.beforeId);
  if (params.status) query.set("status", params.status);
  if (params.purpose) query.set("purpose", params.purpose);
  if (params.provider !== null && params.provider !== undefined) query.set("provider", params.provider);
  if (params.model) query.set("model", params.model);
  if (params.scopeType) query.set("scopeType", params.scopeType);
  if (params.day) query.set("day", params.day);
  if (params.fallback) query.set("fallback", params.fallback);
  if (params.q) query.set("q", params.q);
  if (params.agent) query.set("agent", params.agent);
  if (params.view) query.set("view", params.view);
  if (params.days != null) query.set("days", String(params.days));
  if (params.tz) query.set("tz", params.tz);
  return query.toString();
}

export const api = {
  events: apiPath(API_ROUTES.events),
  info: apiPath(API_ROUTES.info),
  settingsConfig: apiPath(API_ROUTES.settingsConfig),
  settingsDecisionCalibration: apiPath(API_ROUTES.settingsDecisionCalibration),
  settingsDecisionCalibrationReset: apiPath(API_ROUTES.settingsDecisionCalibrationReset),
  settingsPinnedModels: apiPath(API_ROUTES.settingsPinnedModels),
  settingsProviders: apiPath(API_ROUTES.settingsProviders),
  settingsProvider: (providerId: string) => apiPath(API_PATHS.settingsProvider(providerId)),
  settingsProviderOrder: apiPath(API_ROUTES.settingsProviderOrder),
  settingsWebSearchCheck: apiPath(API_ROUTES.settingsWebSearchCheck),
  settingsVoiceCheck: apiPath(API_ROUTES.settingsVoiceCheck),
  settingsVoicePreview: apiPath(API_ROUTES.settingsVoicePreview),
  settingsMcp: apiPath(API_ROUTES.settingsMcp),
  settingsMcpServer: (id: string) => apiPath(API_PATHS.settingsMcpServer(id)),
  settingsMcpTest: (id: string) => apiPath(API_PATHS.settingsMcpTest(id)),
  settingsMcpOAuthStart: (id: string) => apiPath(API_PATHS.settingsMcpOAuthStart(id)),
  settingsMcpOAuthLogout: (id: string) => apiPath(API_PATHS.settingsMcpOAuthLogout(id)),
  settingsMcpOAuthStatus: (requestId: string) =>
    apiPath(`${API_ROUTES.settingsMcpOAuthStatus}?requestId=${encodeURIComponent(requestId)}`),
  settingsMcpOAuthComplete: apiPath(API_ROUTES.settingsMcpOAuthComplete),
  settingsMcpOAuthCancel: apiPath(API_ROUTES.settingsMcpOAuthCancel),
  notificationsTest: apiPath(API_ROUTES.notificationsTest),
  notificationsTelegramConnect: apiPath(API_ROUTES.notificationsTelegramConnect),
  setupStatus: apiPath(API_ROUTES.setupStatus),
  codexAuthStart: apiPath(API_ROUTES.codexAuthStart),
  codexAuthStatus: (requestId: string) =>
    apiPath(`${API_ROUTES.codexAuthStatus}?requestId=${encodeURIComponent(requestId)}`),
  codexAuthComplete: apiPath(API_ROUTES.codexAuthComplete),
  codexAuthCancel: apiPath(API_ROUTES.codexAuthCancel),
  codexAuthLogout: apiPath(API_ROUTES.codexAuthLogout),
  cindyAuthProviders: (realm: string, providerName?: string) => {
    const params = new URLSearchParams({ realm });
    if (providerName) params.set("providerName", providerName);
    return apiPath(`${API_ROUTES.cindyAuthProviders}?${params}`);
  },
  cindyAuthPhoneSend: apiPath(API_ROUTES.cindyAuthPhoneSend),
  cindyAuthPhoneVerify: apiPath(API_ROUTES.cindyAuthPhoneVerify),
  cindyAuthSsoDiscover: apiPath(API_ROUTES.cindyAuthSsoDiscover),
  cindyAuthBrowserStart: apiPath(API_ROUTES.cindyAuthBrowserStart),
  cindyAuthBrowserStatus: (requestId: string) =>
    apiPath(`${API_ROUTES.cindyAuthBrowserStatus}?requestId=${encodeURIComponent(requestId)}`),
  cindyAuthBrowserCancel: apiPath(API_ROUTES.cindyAuthBrowserCancel),
  cindyAuthSelectAccount: apiPath(API_ROUTES.cindyAuthSelectAccount),
  cindyAuthSsoVerify: apiPath(API_ROUTES.cindyAuthSsoVerify),
  cindyAuthLogout: apiPath(API_ROUTES.cindyAuthLogout),
  cindyBalance: (providerName: string) =>
    apiPath(`${API_ROUTES.cindyBalance}?providerName=${encodeURIComponent(providerName)}`),
  settingsProviderModels: (providerName: string, opts: { refresh?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (opts.refresh) params.set("refresh", "1");
    const qs = params.toString();
    const path = API_PATHS.settingsProviderModels(providerName);
    return apiPath(qs ? `${path}?${qs}` : path);
  },
  settingsProviderProbeModels: apiPath(API_ROUTES.settingsProviderProbeModels),
  settingsProviderCheck: (providerName: string) => apiPath(API_PATHS.settingsProviderCheck(providerName)),
  settingsAcpQuotas: (opts: { provider?: string; refresh?: boolean; cachedOnly?: boolean; refreshStale?: boolean } = {}) => {
    const params = new URLSearchParams();
    if (opts.provider) params.set("provider", opts.provider);
    if (opts.refresh) params.set("refresh", "1");
    if (opts.cachedOnly) params.set("cachedOnly", "1");
    if (opts.refreshStale) params.set("refreshStale", "1");
    const qs = params.toString();
    return apiPath(qs ? `${API_ROUTES.settingsAcpQuotas}?${qs}` : API_ROUTES.settingsAcpQuotas);
  },
  windowInspect: apiPath(API_ROUTES.windowInspect),
  projects: apiPath(API_ROUTES.projects),
  projectReorder: apiPath(API_ROUTES.projectReorder),
  projectById: (id: string) => apiPath(API_PATHS.projectById(id)),
  projectCanvases: (id: string, limit: number) => apiPath(API_PATHS.projectCanvases(id, limit)),
  workerById: (id: string) => apiPath(API_PATHS.workerById(id)),
  workerPanes: (id: string) => apiPath(API_PATHS.workerPanes(id)),
  workerChanges: (workerId: string, compare: "head" | "branch") =>
    apiPath(`${API_PATHS.workerChanges(workerId)}?compare=${compare}`),
  workerChangesFile: (workerId: string, filePath: string, compare: "head" | "branch") =>
    apiPath(`${API_PATHS.workerChangesFile(workerId, filePath)}&compare=${compare}`),
  tmuxSessions: apiPath(API_ROUTES.tmuxSessions),
  terminals: apiPath(API_ROUTES.terminals),
  terminalImages: apiPath(API_ROUTES.terminalImages),
  terminalPins: apiPath(API_ROUTES.terminalPins),
  terminalPinsOrder: apiPath(API_ROUTES.terminalPinsOrder),
  terminalPin: (paneId: string) => apiPath(API_PATHS.terminalPin(paneId)),
  terminalSnapshots: (id?: string) =>
    apiPath(id ? `${API_ROUTES.terminalSnapshots}?id=${encodeURIComponent(id)}` : API_ROUTES.terminalSnapshots),
  terminalSnapshotsRestore: apiPath(API_ROUTES.terminalSnapshotsRestore),
  terminalRestoreHint: (paneId: string, pid?: number) =>
    apiPath(pid ? `${API_PATHS.terminalRestoreHint(paneId)}?pid=${encodeURIComponent(String(pid))}` : API_PATHS.terminalRestoreHint(paneId)),
  paneById: (paneId: string) => apiPath(API_PATHS.paneById(paneId)),
  paneSplit: (paneId: string) => apiPath(API_PATHS.paneSplit(paneId)),
  terminalWindow: (windowId: string) => apiPath(API_PATHS.terminalWindow(windowId)),
  projectReconcile: (projectId: string) =>
    apiPath(API_PATHS.projectReconcile(projectId)),
  agentActiveWakes: apiPath(API_ROUTES.agentActiveWakes),
  agentPendingMonitors: apiPath(API_ROUTES.agentPendingMonitors),
  agentPersonal: apiPath(API_ROUTES.agentPersonal),
  agentPersonalHandoffs: (ids: readonly string[]) =>
    apiPath(`${API_ROUTES.agentPersonalHandoffs}?ids=${ids.map(encodeURIComponent).join(",")}`),
  agentPersonalSeen: apiPath(API_ROUTES.agentPersonalSeen),
  personalThreadTabs: apiPath(API_ROUTES.agentPersonalThreadTabs),
  personalThreadTab: (threadId: string) => apiPath(API_PATHS.agentPersonalThreadTab(threadId)),
  agentWakeCancel: (wakeId: string) => apiPath(API_PATHS.agentWakeCancel(wakeId)),
  agentThreadModel: (threadId: string) => apiPath(API_PATHS.agentThreadModel(threadId)),
  agentWakeRetry: (wakeId: string) => apiPath(API_PATHS.agentWakeRetry(wakeId)),
  canvases: (opts: { q?: string; kind?: "report" | "design"; projectId?: string; limit?: number; offset?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.q?.trim()) params.set("q", opts.q.trim());
    if (opts.kind) params.set("kind", opts.kind);
    if (opts.projectId) params.set("projectId", opts.projectId);
    if (opts.limit !== undefined) params.set("limit", String(opts.limit));
    if (opts.offset !== undefined && opts.offset > 0) params.set("offset", String(opts.offset));
    const qs = params.toString();
    return apiPath(qs ? `${API_ROUTES.canvases}?${qs}` : API_ROUTES.canvases);
  },
  canvasById: (id: string) => apiPath(API_PATHS.canvasById(id)),
  canvasTitles: (ids: readonly string[]) => apiPath(API_PATHS.canvasTitles(ids)),
  canvasMentions: (query: string, limit: number) => apiPath(API_PATHS.canvasMentions(query, limit)),
  canvasAssetsBase: (id: string) => apiPath(API_PATHS.canvasAssetsBase(id)),
  agentPage: apiPath(API_ROUTES.agentPage),
  agentPageVersion: (revision: number) => apiPath(API_PATHS.agentPageVersion(revision)),
  agentPageFilesBase: (revision: number) => apiPath(API_PATHS.agentPageFilesBase(revision)),
  agentPageData: (name: string) => apiPath(API_PATHS.agentPageData(name)),
  agentPageAnswers: apiPath(API_ROUTES.agentPageAnswers),
  agentPageSources: apiPath(API_ROUTES.agentPageSources),
  agentPageSource: (name: string) => apiPath(API_PATHS.agentPageSource(name)),
  agentPageUpdates: apiPath(API_ROUTES.agentPageUpdates),
  agentPageUpdate: (name: string) => apiPath(API_PATHS.agentPageUpdate(name)),
  workerCanvases: (id: string) => apiPath(API_PATHS.workerCanvases(id)),
  threadCanvases: (threadId: string) => apiPath(API_PATHS.agentManagerThreadCanvases(threadId)),
  threadReplyTabs: (threadId: string) => apiPath(API_PATHS.agentThreadReplyTabs(threadId)),
  threadReplyTab: (threadId: string, tabId: string) => apiPath(API_PATHS.agentThreadReplyTab(threadId, tabId)),
  workerPlan: (id: string) => apiPath(API_PATHS.workerPlan(id)),
  /** Paginated earlier goals and completed steps, newest goal first. */
  workerPlanHistory: (id: string, opts: { before?: string | null; limit?: number } = {}) => {
    const query = new URLSearchParams();
    if (opts.before) query.set("before", opts.before);
    if (opts.limit !== undefined) query.set("limit", String(opts.limit));
    const qs = query.toString();
    return apiPath(qs ? `${API_PATHS.workerPlanHistory(id)}?${qs}` : API_PATHS.workerPlanHistory(id));
  },
  workerRecord: (id: string) => apiPath(API_PATHS.workerRecord(id)),
  activityCalls: (params: LlmCallQuery) => apiPath(`${API_ROUTES.activityCalls}?${llmCallQuery(params)}`),
  activityCall: (id: string) => apiPath(API_PATHS.activityCall(id)),
  pricingProvider: (name: string) => apiPath(API_PATHS.pricingProvider(name)),
  pricingMatch: (provider: string, model: string) => apiPath(`${API_ROUTES.pricingMatch}?${new URLSearchParams({ provider, model }).toString()}`),
  pricingCatalog: (q: string) => apiPath(`${API_ROUTES.pricingCatalog}?${new URLSearchParams({ q }).toString()}`),
  pricingStatus: apiPath(API_ROUTES.pricingStatus),
  // `group` is one of a closed set rather than free text, which is what makes
  // interpolating it straight into the query safe: every member is url-safe,
  // and widening the parameter is the change that would stop being true.
  activitySummary: (
    days: number,
    group?: ActivityGroupKey,
    options: { tz?: string | null; day?: string | null; provider?: string | null; model?: string | null } = {}
  ) => {
    const query = new URLSearchParams({ days: String(days) });
    if (group) query.set("group", group);
    if (options.day) query.set("day", options.day);
    if (options.tz) query.set("tz", options.tz);
    if (options.provider !== null && options.provider !== undefined) query.set("provider", options.provider);
    if (options.model) query.set("model", options.model);
    return apiPath(`${API_ROUTES.activitySummary}?${query}`);
  },
  activityFilterOptions: apiPath(API_ROUTES.activityFilterOptions),
  activityFailover: (
    options: {
      days?: number;
      type?: "all" | "switch" | "status";
      model?: string | null;
      limit?: number;
      before?: string | null;
      beforeId?: string | null;
    } = {}
  ) => {
    const query = new URLSearchParams();
    if (options.days) query.set("days", String(options.days));
    if (options.type && options.type !== "all") query.set("type", options.type);
    if (options.model) query.set("model", options.model);
    if (options.limit !== undefined) query.set("limit", String(options.limit));
    if (options.before) query.set("before", options.before);
    if (options.beforeId) query.set("beforeId", options.beforeId);
    const qs = query.toString();
    return apiPath(qs ? `${API_ROUTES.activityFailover}?${qs}` : API_ROUTES.activityFailover);
  },
  activityFailoverPauses: apiPath(API_ROUTES.activityFailoverPauses),
  activityFailoverResume: apiPath(API_ROUTES.activityFailoverResume),
  memoryBriefs: apiPath(API_ROUTES.memoryBriefs),
  memoryDreamRuns: apiPath(API_ROUTES.memoryDreamRuns),
  memoryDreamRun: (id: string) => apiPath(API_PATHS.memoryDreamRun(id)),
  memoryEntries: (params: URLSearchParams | string = "") => {
    const qs = params instanceof URLSearchParams ? params.toString() : params;
    return apiPath(qs ? `${API_ROUTES.memoryEntries}?${qs}` : API_ROUTES.memoryEntries);
  },
  memoryEntryHistory: (id: string) => apiPath(API_PATHS.memoryEntryHistory(id)),
  memoryStats: apiPath(API_ROUTES.memoryStats),
  skills: apiPath(API_ROUTES.skills),
  skillsRefresh: apiPath(API_ROUTES.skillsRefresh),
  learnedSkills: (params: URLSearchParams) => {
    const qs = params.toString();
    return apiPath(qs ? `${API_ROUTES.learnedSkills}?${qs}` : API_ROUTES.learnedSkills);
  },
  learnedSkill: (id: string) => apiPath(API_ROUTES.learnedSkill.replace(":id", encodeURIComponent(id))),
  learnedSkillRevision: (id: string, revision: number) =>
    apiPath(API_ROUTES.learnedSkillRevision.replace(":id", encodeURIComponent(id)).replace(":revision", String(revision))),
  skillReviews: apiPath(API_ROUTES.skillReviews),
  /** The voice socket: every session is the personal agent's. `activation`
   *  names the turn-on, so a reconnect continues it. */
  voiceWs: (activation?: string | null) =>
    apiWebSocketPath(API_ROUTES.voiceWs) + (activation ? `?activation=${encodeURIComponent(activation)}` : ""),
  settingsVoiceTestWs: (opts: { provider: string; voice?: string; model?: string }) => {
    const params = new URLSearchParams({ provider: opts.provider });
    if (opts.voice?.trim()) params.set("voice", opts.voice.trim());
    if (opts.model?.trim()) params.set("model", opts.model.trim());
    return `${apiWebSocketPath(API_ROUTES.settingsVoiceTestWs)}?${params.toString()}`;
  },
  workItems: (opts: { workerId?: string; limit?: number } = {}) => {
    // workerId is a direct 1:1 lookup, so it stands alone: a list limit
    // means nothing beside it.
    if (opts.workerId) return apiPath(`${API_ROUTES.workItems}?workerId=${encodeURIComponent(opts.workerId)}`);
    return apiPath(opts.limit ? `${API_ROUTES.workItems}?limit=${opts.limit}` : API_ROUTES.workItems);
  },
  workItemAcknowledge: (id: string) => apiPath(API_PATHS.workItemAcknowledge(id)),
  workerPin: (id: string) => apiPath(API_PATHS.workerPin(id)),
  workerArchiveCheck: (id: string) => apiPath(API_PATHS.workerArchiveCheck(id)),
  storageStatus: apiPath(API_ROUTES.storageStatus),
  storageCleanup: apiPath(API_ROUTES.storageCleanup),
  taskBoardTasks: (opts: { deleted?: boolean } = {}) => apiPath(API_PATHS.taskBoardTasks(opts)),
  taskBoardTask: (id: string) => apiPath(API_PATHS.taskBoardTask(id)),
  taskBoardRestore: (id: string) => apiPath(API_PATHS.taskBoardRestore(id)),
  taskBoardForever: (id: string) => apiPath(API_PATHS.taskBoardForever(id)),
  taskBoardComments: (id: string) => apiPath(API_PATHS.taskBoardComments(id)),
  taskBoardComment: (id: string, entryId: string) => apiPath(API_PATHS.taskBoardComment(id, entryId)),
  taskBoardOpened: (id: string) => apiPath(API_PATHS.taskBoardOpened(id)),
  taskBoardLabels: (id: string) => apiPath(API_PATHS.taskBoardLabels(id)),
  taskBoardLabel: (id: string, name: string) => apiPath(API_PATHS.taskBoardLabel(id, name)),
  taskBoardDone: apiPath(API_PATHS.taskBoardDone()),
  stickyNotes: apiPath(API_PATHS.stickyNotes()),
  stickyNoteDone: (id: string) => apiPath(API_PATHS.stickyNoteDone(id)),
  stickyNoteRestore: (id: string) => apiPath(API_PATHS.stickyNoteRestore(id)),
  stickyNotesSeen: apiPath(API_PATHS.stickyNotesSeen()),
  bookmarks: apiPath(API_PATHS.bookmarks()),
  bookmarkById: (id: string) => apiPath(API_PATHS.bookmarkById(id)),
  calendar: (from: number, to: number) => apiPath(API_PATHS.calendar(from, to)),
  calendarPause: (id: string) => apiPath(API_PATHS.calendarPause(id)),
  calendarResume: (id: string) => apiPath(API_PATHS.calendarResume(id)),
  calendarSkip: (id: string) => apiPath(API_PATHS.calendarSkip(id)),
  calendarEntry: (id: string) => apiPath(API_PATHS.calendarEntry(id)),
  secrets: apiPath(API_PATHS.secrets()),
  secret: (name: string) => apiPath(API_PATHS.secret(name)),
  secretRequests: (threadId: string) => apiPath(API_PATHS.secretRequests(threadId)),
  secretRequest: (requestId: string) => apiPath(API_PATHS.secretRequest(requestId)),
  voiceCall: (id: string) => apiPath(API_PATHS.voiceCall(id))
} as const;
