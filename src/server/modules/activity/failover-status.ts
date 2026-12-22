import type { Database } from "bun:sqlite";
import type {
  ActivityPausedModelNoticeDto,
  ModelHealthStatus,
  ModelStatusDto,
  StickyFallbackThreadDto
} from "../../../shared/api/activity.js";
import { modelSwitchOf } from "../../../shared/model-switch.js";
import { supportsAcpQuota } from "../../../shared/settings.js";
import type { Config, ResolvedProviderConfig } from "../../config/types.js";
import { listedChatModelRef } from "../../config/model-resolution.js";
import type { ModelPauses } from "../llm/model-pauses.js";
import { resolveThreadLabel, resolveThreadLink } from "./failover-store.js";

const STATUS_RANK: Record<ModelHealthStatus, number> = {
  paused: 0,
  checking: 1,
  degraded: 2,
  healthy: 3
};

/** Splits a canonical `providerId/model` ref into provider id and model id. */
export function splitModelRef(ref: string): { providerId: string; model: string } | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { providerId: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

/** Resolves a canonical `providerId/model` ref to `providerDisplayName/model`. */
export function formatFailoverModelLabel(
  ref: string,
  resolveProviderName: (providerId: string | null | undefined, fallback?: string | null) => string
): string {
  const parts = splitModelRef(ref);
  if (!parts) return ref;
  const display = resolveProviderName(parts.providerId, parts.providerId);
  return `${display}/${parts.model}`;
}

function refOfResolved(target: ResolvedProviderConfig | undefined): string | null {
  if (!target) return null;
  if (target.modelRef?.trim()) return target.modelRef.trim();
  if (target.providerName?.trim() && target.model?.trim()) {
    return `${target.providerName.trim()}/${target.model.trim()}`;
  }
  return null;
}

function collectConfiguredRoutes(config: Pick<Config, "models" | "agent">): Map<string, string[]> {
  const routesByRef = new Map<string, string[]>();
  const addChain = (label: string, primary: ResolvedProviderConfig | undefined, fallbacks: readonly ResolvedProviderConfig[]) => {
    const chain = [primary, ...fallbacks];
    const seenInChain = new Set<string>();
    let position = 0;
    for (const entry of chain) {
      const ref = refOfResolved(entry);
      if (!ref || seenInChain.has(ref)) continue;
      seenInChain.add(ref);
      position += 1;
      const list = routesByRef.get(ref) ?? [];
      list.push(`${label} #${position}`);
      routesByRef.set(ref, list);
    }
  };

  addChain("Personal", config.agent.personal, config.agent.personalFallbacks);
  addChain("Manager", config.agent.manager, config.agent.managerFallbacks);
  addChain("Worker", config.agent.worker, config.agent.workerFallbacks);
  addChain("Voice", config.agent.voiceAssistant, config.agent.voiceAssistantFallbacks);
  if (config.agent.fastRouteSet) {
    addChain("Fast tasks", config.agent.fast, config.agent.fastFallbacks);
  }
  addChain("Dream", config.agent.dream, config.agent.dreamFallbacks);
  if (config.agent.judgementLlm.model?.trim()) {
    addChain("Judgement", config.agent.judgementLlm, config.agent.judgementLlmFallbacks);
  }
  if (config.agent.decision.model?.trim()) {
    addChain("Decision", config.agent.decision, []);
  }
  return routesByRef;
}

function supportsQuotaProbeForRef(config: Pick<Config, "models">, ref: string): boolean {
  const parts = splitModelRef(ref);
  if (!parts) return false;
  const provider = config.models.providers[parts.providerId];
  if (!provider) return false;
  if (provider.type === "acp") {
    return supportsAcpQuota(provider.acp) && Boolean(provider.acp?.command.trim());
  }
  if (provider.type === "opencode-go") {
    return Boolean(provider.apiKey?.trim());
  }
  return provider.type === "cindy";
}

export function buildPausedModelNotices(input: {
  modelPauses?: ModelPauses;
  resolveProviderName: (providerId: string | null | undefined, fallback?: string | null) => string;
}): ActivityPausedModelNoticeDto[] {
  if (!input.modelPauses) return [];
  return input.modelPauses
    .pausedEntries()
    .sort((a, b) => a.until - b.until || a.ref.localeCompare(b.ref))
    .map((entry) => ({
      ref: entry.ref,
      label: formatFailoverModelLabel(entry.ref, input.resolveProviderName),
      until: new Date(entry.until).toISOString(),
      kind: entry.kind,
      ...(entry.reason ? { reason: entry.reason } : {})
    }));
}

export function buildModelStatusList(input: {
  config?: Pick<Config, "models" | "agent">;
  modelPauses?: ModelPauses;
  resolveProviderName: (providerId: string | null | undefined, fallback?: string | null) => string;
}): ModelStatusDto[] {
  const routesByRef = input.config ? collectConfiguredRoutes(input.config) : new Map<string, string[]>();
  const liveByRef = new Map(
    (input.modelPauses?.snapshot() ?? []).map((entry) => [entry.ref, entry])
  );
  const orderedRefs: string[] = [];
  const seen = new Set<string>();
  const addRef = (ref: string) => {
    if (seen.has(ref)) return;
    seen.add(ref);
    orderedRefs.push(ref);
  };
  for (const ref of routesByRef.keys()) addRef(ref);
  for (const ref of liveByRef.keys()) addRef(ref);

  const indexOf = new Map(orderedRefs.map((ref, idx) => [ref, idx]));
  const items: ModelStatusDto[] = orderedRefs.map((ref) => {
    const live = liveByRef.get(ref);
    const label = formatFailoverModelLabel(ref, input.resolveProviderName);
    const routes = routesByRef.get(ref) ?? [];
    if (!live) {
      return { ref, label, status: "healthy", routes };
    }
    if (live.status === "paused") {
      return {
        ref,
        label,
        status: "paused",
        routes,
        kind: live.kind,
        ...(live.until !== null ? { pausedUntil: new Date(live.until).toISOString() } : {}),
        ...(live.pausedAt !== null ? { pausedAt: new Date(live.pausedAt).toISOString() } : {}),
        ...(live.reason ? { reason: live.reason } : {}),
        ...(live.kind === "quota" && input.config && supportsQuotaProbeForRef(input.config, ref)
          ? { quotaProbing: true }
          : {}),
        ...(live.quotaGuarded ? { quotaGuarded: true } : {})
      };
    }
    if (live.status === "checking") {
      return {
        ref,
        label,
        status: "checking",
        routes,
        kind: live.kind,
        ...(live.reason ? { reason: live.reason } : {})
      };
    }
    return {
      ref,
      label,
      status: "degraded",
      routes,
      failureCount: live.failureCount,
      failureThreshold: live.failureThreshold,
      ...(live.reason ? { reason: live.reason } : {})
    };
  });

  items.sort((a, b) => {
    const rankDiff = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rankDiff !== 0) return rankDiff;
    return (indexOf.get(a.ref) ?? 0) - (indexOf.get(b.ref) ?? 0);
  });
  return items;
}

interface StickyThreadRow {
  thread_id: string;
  sticky_model_ref: string;
  sticky_from_ref: string | null;
  active_fallback_ref: string | null;
  updated_at: number;
  thread_scope: string;
  thread_title: string | null;
  model_override: string | null;
  worker_id: string | null;
  worker_name: string | null;
  worker_owner: string | null;
}

function routeRefsForScope(config: Pick<Config, "models" | "agent">, scope: string): string[] {
  const pair: [ResolvedProviderConfig | undefined, readonly ResolvedProviderConfig[]] =
    scope === "personal" || scope === "side_chat"
      ? [config.agent.personal, config.agent.personalFallbacks]
      : scope === "worker"
        ? [config.agent.worker, config.agent.workerFallbacks]
        : [config.agent.manager, config.agent.managerFallbacks];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [pair[0], ...pair[1]]) {
    const ref = refOfResolved(item);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
  }
  return out;
}

function findStickySwitchNotice(
  db: Database,
  threadId: string,
  stickyRef: string
): { fromRef: string; reason: string; lockedAt: string } | null {
  const row = db
    .prepare(
      `select content, created_at
         from agent_messages indexed by idx_agent_messages_model_switch
        where thread_id = ?
          and source = 'model-switch'
          and json_valid(content) = 1
          and json_extract(content, '$.metadata.modelSwitch.sticky') = 1
          and coalesce(json_extract(content, '$.metadata.modelSwitch.returned'), 0) = 0
          and json_extract(content, '$.metadata.modelSwitch.toRef') = ?
        order by seq desc
        limit 1`
    )
    .get(threadId, stickyRef) as { content: string; created_at: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.content);
    const notice = modelSwitchOf(parsed);
    if (notice && notice.sticky && !notice.returned && notice.toRef === stickyRef) {
      return { fromRef: notice.fromRef, reason: notice.reason, lockedAt: row.created_at };
    }
  } catch {
    // Ignore malformed historical notice JSON.
  }
  return null;
}

export function listStickyFallbackThreads(input: {
  db: Database;
  config?: Pick<Config, "models" | "agent">;
  threadModels?: {
    state(threadId: string): {
      default: { ref: string };
      override?: { ref: string } | null;
      stickyFallback?: { ref: string } | null;
    } | null;
  };
  personalAgentName?: string;
  resolveProviderName: (providerId: string | null | undefined, fallback?: string | null) => string;
}): StickyFallbackThreadDto[] {
  const rows = input.db
    .prepare(
      `select s.thread_id, s.sticky_model_ref, s.sticky_from_ref, s.active_fallback_ref, s.updated_at,
              t.scope as thread_scope, t.title as thread_title, t.model_override as model_override,
              wk.id as worker_id, wk.name as worker_name, wk.owner_thread_id as worker_owner
         from agent_thread_fallback_state s
         join agent_threads t on t.id = s.thread_id
         left join workers wk on t.scope = 'worker' and wk.id = t.scope_id
        where s.sticky_model_ref is not null
          and t.archived_at is null
          and (t.scope != 'worker' or (wk.id is not null and wk.archived_at is null))
          and t.scope in ('personal', 'manager', 'worker', 'side_chat')
        order by s.updated_at desc`
    )
    .all() as StickyThreadRow[];

  const out: StickyFallbackThreadDto[] = [];
  for (const row of rows) {
    let routePrimaryRef: string | null = null;
    if (input.threadModels) {
      const modelState = input.threadModels.state(row.thread_id);
      if (
        !modelState ||
        modelState.override != null ||
        !modelState.stickyFallback ||
        modelState.stickyFallback.ref !== row.sticky_model_ref
      ) {
        continue;
      }
      routePrimaryRef = modelState.default.ref || null;
    } else if (input.config) {
      if (
        row.model_override &&
        listedChatModelRef(input.config, row.model_override, { allowAcp: true }) !== null
      ) {
        continue;
      }
      const refs = routeRefsForScope(input.config, row.thread_scope);
      const idx = refs.indexOf(row.sticky_model_ref);
      // Only honor sticky refs that remain a fallback step (index > 0) in the active route.
      if (idx <= 0) continue;
      routePrimaryRef = refs[0] ?? null;
    } else if (row.model_override) {
      continue;
    }

    const switchNotice = findStickySwitchNotice(input.db, row.thread_id, row.sticky_model_ref);
    // Prefer the thread's active route primary (what "Reset to Default" returns to),
    // falling back to the sticky switch notice or stored sticky_from_ref only when
    // distinct from sticky_model_ref (temporary API bridges overwrite sticky_from_ref = B).
    const fromRef =
      (routePrimaryRef && routePrimaryRef !== row.sticky_model_ref ? routePrimaryRef : null) ??
      (switchNotice?.fromRef && switchNotice.fromRef !== row.sticky_model_ref ? switchNotice.fromRef : null) ??
      (row.sticky_from_ref && row.sticky_from_ref !== row.sticky_model_ref ? row.sticky_from_ref : null);

    const title = resolveThreadLabel(row, null, input.personalAgentName) ?? row.thread_id;
    out.push({
      threadId: row.thread_id,
      title,
      scope: row.thread_scope as StickyFallbackThreadDto["scope"],
      link: resolveThreadLink({
        thread_id: row.thread_id,
        thread_scope: row.thread_scope,
        worker_id: row.worker_id,
        worker_owner: row.worker_owner
      }),
      fromRef,
      fromLabel: fromRef ? formatFailoverModelLabel(fromRef, input.resolveProviderName) : null,
      toRef: row.sticky_model_ref,
      toLabel: formatFailoverModelLabel(row.sticky_model_ref, input.resolveProviderName),
      updatedAt: switchNotice?.lockedAt ?? new Date(row.updated_at).toISOString(),
      reason: switchNotice?.reason ?? null
    });
  }
  return out;
}
