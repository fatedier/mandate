import type { Database } from "bun:sqlite";
import type { Config, JsonObject } from "../../config.js";
import { hasExplicitAgentSelection } from "../../config/model-resolution.js";
import { resolveEmbeddingModel } from "../memory/embedding-provider.js";
import { SEARCH_KINDS } from "../web/kinds/index.js";

type ModelSelectionConfig = Config["agent"]["managerModel"];

/** Thrown when deleting a provider that is still referenced by active routing,
 *  memory embedding, voice, or web search configuration. */
export class ProviderInUseError extends Error {
  readonly code = "provider_in_use";
  constructor(readonly providerId: string, readonly references: string[]) {
    super(`Provider is still referenced by: ${references.join(", ")}`);
    this.name = "ProviderInUseError";
  }
}

function refUsesProvider(ref: string | undefined, providerId: string): boolean {
  if (!ref) return false;
  const slash = ref.indexOf("/");
  return slash > 0 && ref.slice(0, slash) === providerId;
}

function selectionUsesProvider(sel: ModelSelectionConfig | undefined, providerId: string): boolean {
  return Boolean(sel && refUsesProvider(sel.model, providerId));
}

function fallbacksUseProvider(fallbacks: readonly ModelSelectionConfig[] | undefined, providerId: string): boolean {
  return Boolean(fallbacks?.some((fb) => selectionUsesProvider(fb, providerId)));
}

const DEFAULT_INHERITING_ROUTES: ReadonlyArray<{
  key: string;
  label: string;
  model: (a: Config["agent"]) => ModelSelectionConfig;
  fallbacks: (a: Config["agent"]) => ModelSelectionConfig[];
}> = [
  { key: "manager", label: "Manager", model: (a) => a.managerModel, fallbacks: (a) => a.managerModelFallbacks },
  { key: "worker", label: "Worker", model: (a) => a.workerModel, fallbacks: (a) => a.workerModelFallbacks },
  { key: "personal", label: "Personal", model: (a) => a.personalModel, fallbacks: (a) => a.personalModelFallbacks },
  { key: "dream", label: "Dream", model: (a) => a.dreamModel, fallbacks: (a) => a.dreamModelFallbacks },
  { key: "extraction", label: "Extraction", model: (a) => a.extractionModel, fallbacks: (a) => a.extractionModelFallbacks }
];

const FLAGGED_ROUTES: ReadonlyArray<{
  label: string;
  isSet: (a: Config["agent"]) => boolean;
  model: (a: Config["agent"]) => ModelSelectionConfig;
  fallbacks: (a: Config["agent"]) => ModelSelectionConfig[];
}> = [
  { label: "Voice assistant", isSet: (a) => a.voiceAssistantRouteSet, model: (a) => a.voiceAssistantModel, fallbacks: (a) => a.voiceAssistantModelFallbacks },
  { label: "Subagent", isSet: (a) => a.subagentRouteSet, model: (a) => a.subagentModel, fallbacks: (a) => a.subagentModelFallbacks },
  { label: "Page updates", isSet: (a) => a.pageRouteSet, model: (a) => a.pageModel, fallbacks: (a) => a.pageModelFallbacks },
  { label: "Skill review", isSet: (a) => a.skillReviewRouteSet, model: (a) => a.skillReviewModel, fallbacks: (a) => a.skillReviewModelFallbacks },
  { label: "Decisions", isSet: () => true, model: (a) => a.decisionsModel, fallbacks: (a) => a.decisionsModelFallbacks },
  { label: "Manager request check", isSet: (a) => a.managerRequestCheckRouteSet, model: (a) => a.managerRequestCheckModel, fallbacks: (a) => a.managerRequestCheckModelFallbacks },
  { label: "Manager stop check", isSet: (a) => a.managerStopCheckRouteSet, model: (a) => a.managerStopCheckModel, fallbacks: (a) => a.managerStopCheckModelFallbacks },
  { label: "Memory repeat check", isSet: (a) => a.memoryRepeatCheckRouteSet, model: (a) => a.memoryRepeatCheckModel, fallbacks: (a) => a.memoryRepeatCheckModelFallbacks },
  { label: "Tool review screen", isSet: (a) => a.toolReviewScreenRouteSet, model: (a) => a.toolReviewScreenModel, fallbacks: (a) => a.toolReviewScreenModelFallbacks },
  { label: "Tool review second look", isSet: (a) => a.toolReviewSecondLookRouteSet, model: (a) => a.toolReviewSecondLookModel, fallbacks: (a) => a.toolReviewSecondLookModelFallbacks }
];

/** Returns human-readable labels for every configured route/feature still
 *  referencing `providerId`. Empty array means safe to delete. */
export function findProviderReferences(config: Config, providerId: string, rawAgent: JsonObject = {}): string[] {
  const refs: string[] = [];

  const defaultUsesModel = refUsesProvider(config.models.default.model, providerId);
  const defaultUsesFallbacks = fallbacksUseProvider(config.models.default.modelFallbacks, providerId);
  if (defaultUsesModel) refs.push("Default model");
  if (defaultUsesFallbacks) refs.push("Default model fallbacks");

  for (const route of DEFAULT_INHERITING_ROUTES) {
    const explicitModel = hasExplicitAgentSelection(rawAgent, `${route.key}Model`);
    const explicitFallbacks = hasExplicitAgentSelection(rawAgent, `${route.key}ModelFallbacks`);
    if (selectionUsesProvider(route.model(config.agent), providerId) && (explicitModel || !defaultUsesModel)) {
      refs.push(route.label);
    }
    if (fallbacksUseProvider(route.fallbacks(config.agent), providerId) && (explicitFallbacks || !defaultUsesFallbacks)) {
      refs.push(`${route.label} fallbacks`);
    }
  }

  for (const route of FLAGGED_ROUTES) {
    if (!route.isSet(config.agent)) continue;
    if (selectionUsesProvider(route.model(config.agent), providerId)) {
      refs.push(route.label);
    }
    if (fallbacksUseProvider(route.fallbacks(config.agent), providerId)) {
      refs.push(`${route.label} fallbacks`);
    }
  }

  const embeddingRef = config.memory.embedding.model.trim();
  if (
    refUsesProvider(embeddingRef, providerId)
    || (embeddingRef && resolveEmbeddingModel(config, embeddingRef)?.providerName === providerId)
  ) {
    refs.push("Memory embedding model");
  }

  for (const kind of SEARCH_KINDS) {
    const saved = config.webSearch.kinds[kind.id];
    if (!saved) continue;
    for (const field of kind.fields) {
      const value = saved[field.key]?.trim() ?? "";
      if (!value) continue;
      if (field.type === "model" && refUsesProvider(value, providerId)) {
        refs.push(`Web search (${kind.label})`);
      } else if (field.type === "provider" && value === providerId) {
        refs.push(`Web search (${kind.label})`);
      }
    }
  }

  return Array.from(new Set(refs));
}

function tableExists(db: Database, name: string): boolean {
  const row = db.prepare("select 1 as ok from sqlite_master where type = 'table' and name = ?").get(name) as { ok: number } | undefined;
  return Boolean(row);
}

/** Cleans up persisted thread overrides and runtime state belonging to a deleted
 *  provider. Must be called inside the same transaction as `ProviderStore.delete`.
 *  Uses byte-exact `substr(cast(col as blob), ...)` matching because provider IDs
 *  are case-sensitive (SQLite `LIKE` is ASCII case-insensitive) and
 *  `candidate_key` embeds a NUL separator (`\0`) that truncates SQLite `TEXT`
 *  `substr()`. Historical `llm_calls` rows and `agent_messages` are preserved. */
export function cleanupDeletedProviderData(db: Database, providerId: string): void {
  if (tableExists(db, "agent_threads")) {
    const prefix = Buffer.from(`${providerId}/`, "utf8");
    db.prepare(
      "update agent_threads set model_override = null where substr(cast(model_override as blob), 1, ?) = ?"
    ).run(prefix.length, prefix);
  }

  if (tableExists(db, "agent_acp_sessions")) {
    const prefix = Buffer.from(`${providerId}:`, "utf8");
    db.prepare(
      "delete from agent_acp_sessions where substr(cast(backend_key as blob), 1, ?) = ?"
    ).run(prefix.length, prefix);
  }

  if (tableExists(db, "agent_cache_seal_state")) {
    db.prepare(
      "delete from agent_cache_seal_state where connection = ?"
    ).run(providerId);
  }

  if (tableExists(db, "agent_idle_compaction_clocks")) {
    const prefix = Buffer.from(`${providerId}\0`, "utf8");
    db.prepare(
      "delete from agent_idle_compaction_clocks where substr(cast(candidate_key as blob), 1, ?) = ?"
    ).run(prefix.length, prefix);
  }
  // Note: `pricing_seen` rows (`conn:<providerId>`, `clear:...`) are deliberately
  // left intact so `PricingPass.noticeChanges()` observes the removal, enqueues
  // repricing for historical calls, and removes `conn:<providerId>` itself.
}
