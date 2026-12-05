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

/** The model the composer names: the one the running turn calls now, else
 *  the thread's pick, else its Default. */
export function shownModel(state: ThreadModelDto, live: ModelRefDto | null): ModelRefDto {
  return live ?? state.override ?? state.default;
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
  add(state.override);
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
 *  the provider or pause time. */
export function defaultChoiceParts(
  state: ThreadModelDto,
  shared: ReadonlySet<string> = sharedModelShortNames(state)
): { name: string; provider: string | null; paused: string | null } {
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
