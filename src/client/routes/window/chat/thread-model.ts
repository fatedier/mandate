import type { ModelRefDto, ThreadModelDto } from "@shared/api-contracts";
import { REASONING_EFFORT_OPTIONS, SERVICE_TIER_OPTIONS } from "@shared/settings";
import { formatClockMinutes } from "@/lib/format";

/** The model's bare name after its last slash ("openai/gpt-6.2-sol" →
 *  "gpt-6.2-sol"), used to spot the same model offered by different providers. */
export function shortModelName(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1);
}

/** A model's display name: its configured model id with any gateway prefix
 *  kept intact ("openai/gpt-6.2-sol" stays "openai/gpt-6.2-sol"). */
export function modelDisplayName(model: Pick<ModelRefDto, "model" | "ref">): string {
  return model.model || model.ref;
}

/** Human-facing tooltip for a model reference (`providerName/model`),
 *  avoiding raw internal provider IDs such as `prv_...` in the UI. */
export function modelTooltip(model: Pick<ModelRefDto, "providerName" | "model" | "ref">): string {
  const provider = model.providerName?.trim();
  const name = model.model?.trim();
  if (provider && name) return `${provider}/${name}`;
  return name || provider || model.ref;
}

/** The model the composer names: the one the running turn calls now, else
 *  the active fallback for a paused leading model, else an active sticky
 *  automatic fallback, else the thread's pick, else its Default. */
export function shownModel(state: ThreadModelDto, live: ModelRefDto | null): ModelRefDto {
  return live ?? state.pausedFallback ?? state.stickyFallback ?? state.override ?? state.default;
}

/** Short model names offered by two or more providers in this thread's choices
 *  (plus its Default, override, or active turn model). Comparing by short name
 *  catches gateways ("provider-1/openai/gpt-6.2-sol") alongside direct providers
 *  ("codex/gpt-6.2-sol"). */
export function sharedModelShortNames(state: ThreadModelDto, live: ModelRefDto | null = null): ReadonlySet<string> {
  const providersByShort = new Map<string, Set<string>>();
  const add = (entry: ModelRefDto | null | undefined) => {
    if (!entry?.providerName) return;
    const short = shortModelName(modelDisplayName(entry));
    if (!short) return;
    let providers = providersByShort.get(short);
    if (!providers) {
      providers = new Set<string>();
      providersByShort.set(short, providers);
    }
    providers.add(entry.providerName);
  };
  add(state.default);
  add(state.pausedFallback);
  add(state.override);
  add(state.stickyFallback);
  add(live);
  for (const group of state.choices) {
    for (const model of group.models) add(model);
  }
  const shared = new Set<string>();
  for (const [short, providers] of providersByShort) {
    if (providers.size > 1) shared.add(short);
  }
  return shared;
}

/** The composer button's model name and optional provider suffix: provider is
 *  shown whenever it differs from Default's provider or another provider offers
 *  a model with the same short name. */
export function modelLabelParts(
  state: ThreadModelDto,
  live: ModelRefDto | null,
  shared: ReadonlySet<string> = sharedModelShortNames(state, live)
): { name: string; provider: string | null } {
  const shown = shownModel(state, live);
  const name = modelDisplayName(shown);
  const showProvider = Boolean(
    shown.providerName && (shown.providerName !== state.default.providerName || shared.has(shortModelName(name)))
  );
  return { name, provider: showProvider ? shown.providerName : null };
}

/** Its name, with its provider when that is not Default's or when another
 *  provider offers a model with the same short name. */
export function modelLabel(state: ThreadModelDto, live: ModelRefDto | null): string {
  const { name, provider } = modelLabelParts(state, live);
  return provider ? `${name} · ${provider}` : name;
}

/** The Default row's secondary note split so long model ids truncate before
 *  the provider or pause time. When Default itself is currently routing to a
 *  fallback because its primary is paused, show the fallback model that will
 *  actually run. */
export function defaultChoiceParts(
  state: ThreadModelDto,
  shared: ReadonlySet<string> = sharedModelShortNames(state)
): { name: string; provider: string | null; paused: string | null } {
  if (!state.override && !state.stickyFallback && state.pausedFallback) {
    const name = modelDisplayName(state.pausedFallback);
    const provider =
      state.pausedFallback.providerName &&
      (state.pausedFallback.providerName !== state.default.providerName || shared.has(shortModelName(name)))
        ? state.pausedFallback.providerName
        : null;
    return { name, provider, paused: "fallback" };
  }
  const name = modelDisplayName(state.default);
  const provider = state.default.providerName && shared.has(shortModelName(name)) ? state.default.providerName : null;
  const paused = pausedNote(state.default);
  return { name, provider, paused };
}

/** The Default row's secondary note: full model id, plus its provider when
 *  another provider offers the same model, plus its pause time when paused. */
export function defaultChoiceNote(
  state: ThreadModelDto,
  shared: ReadonlySet<string> = sharedModelShortNames(state)
): string {
  const { name, provider, paused } = defaultChoiceParts(state, shared);
  return [name, provider, paused].filter(Boolean).join(" · ");
}

/** A choice's name in the list: its configured model id with any gateway prefix
 *  kept intact. */
export function choiceName(model: ModelRefDto): string {
  return modelDisplayName(model);
}

/** What a paused model's choice says beside its name; null when it is not paused. */
export function pausedNote(model: ModelRefDto): string | null {
  return model.pausedUntil ? `paused until ${formatClockMinutes(model.pausedUntil)}` : null;
}

const EFFORT_LABELS: ReadonlyMap<string, string> = new Map(
  REASONING_EFFORT_OPTIONS.map((option) => [option.value, option.value === "provider-default" ? "Default" : option.label])
);
const TIER_LABELS: ReadonlyMap<string, string> = new Map(SERVICE_TIER_OPTIONS.map((option) => [option.value, option.label]));

/** An effort as Routing names it ("provider-default" is "Default"). */
export function effortLabel(effort: string): string {
  return EFFORT_LABELS.get(effort) ?? effort;
}

/** A service tier as Routing names it. */
export function tierLabel(tier: string): string {
  return TIER_LABELS.get(tier) ?? tier;
}

/** What the model the thread runs first runs at, as its row's button says
 *  it: the effort, then the tier when it has one; `own` when the thread set
 *  it rather than following its route. */
export function runsAtParts(state: ThreadModelDto): Array<{ text: string; own: boolean }> {
  const parts = [{ text: effortLabel(state.reasoningEffort ?? state.routeReasoningEffort), own: state.reasoningEffort !== null }];
  const tier = state.serviceTier ?? state.routeServiceTier;
  if (state.serviceTiers.length > 0 && tier) parts.push({ text: tierLabel(tier), own: state.serviceTier !== null });
  return parts;
}

/** The effort and tier the thread set itself, as the composer's button adds
 *  them after the model's name; null when it follows its route in both. */
export function ownSettingsLabel(state: ThreadModelDto): string | null {
  const parts = [
    state.reasoningEffort === null ? null : effortLabel(state.reasoningEffort),
    state.serviceTier === null ? null : tierLabel(state.serviceTier)
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Progressive width-fitting levels for the single-line composer toolbar:
 *  0: full display (model + provider + effort/tier + full quota)
 *  1: compact quota (e.g. "74%" instead of "5h 74% · 7d 81%")
 *  2: hide effort/tier trigger from toolbar (auto-revealed inside model picker)
 *  3: hide provider suffix from toolbar (visible inside model picker)
 *  4: extreme narrow fallback — horizontal scroll rail, never mid-word ellipsis */
export type ToolbarFitLevel = 0 | 1 | 2 | 3 | 4;

/** Computes the lowest progressive-disclosure level (0..4) whose measured parts
 *  fit within `availablePx`. */
export function selectToolbarFitLevel(params: {
  availablePx: number;
  namePx: number;
  providerPx: number;
  effortPx: number;
  quotaFullPx: number;
  quotaCompactPx: number;
  hasProvider: boolean;
  hasEffort: boolean;
  hasQuota: boolean;
  isMobile: boolean;
}): ToolbarFitLevel {
  const {
    availablePx,
    namePx,
    providerPx,
    effortPx,
    quotaFullPx,
    quotaCompactPx,
    hasProvider,
    hasEffort,
    hasQuota,
    isMobile
  } = params;
  // Headless test DOMs (happy-dom) and pre-layout frames report 0px: default
  // to L0 so nothing is spuriously hidden before real geometry exists.
  if (availablePx <= 0 || namePx <= 0) return 0;

  const gap = 4;
  const provW = hasProvider ? providerPx : 0;
  const effortW = hasEffort ? effortPx + gap : 0;
  const qFullW = hasQuota ? (isMobile ? quotaCompactPx : quotaFullPx) + gap : 0;
  const qCompactW = hasQuota ? quotaCompactPx + gap : 0;

  if (namePx + provW + effortW + qFullW <= availablePx) return 0;
  if (hasQuota && !isMobile && namePx + provW + effortW + qCompactW <= availablePx) return 1;
  if (hasEffort && namePx + provW + qCompactW <= availablePx) return 2;
  if (hasProvider && namePx + qCompactW <= availablePx) return 3;
  if (namePx + qCompactW <= availablePx) return hasEffort ? 2 : 0;
  return 4;
}
