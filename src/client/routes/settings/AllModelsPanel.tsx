import { useState } from "react";
import { cn } from "@/lib/utils";
import { ModelKindFilterBar } from "./ModelKindFilterBar";
import { countModelKinds, matchesModelKindFilter, resolveModelKindFilter, type ModelKindFilter } from "./model-kind-filter";
import { markLetter, modelVendor } from "./provider-display";
import { formatContextWindowTag, parseContextWindowTokens, providerDisplayName, type ProviderCard } from "./provider-form";
import { ProviderMark } from "./ProviderMark";
import type { ModelProtocol, SettingsConfigResponse } from "@shared/settings";

const PROTOCOL_TAGS: Record<ModelProtocol, string> = {
  responses: "Responses",
  chat: "Chat Completions",
  messages: "Messages"
};

/**
 * Every saved model across providers, in the providers' order: where each
 * comes from and its model-level attributes. A row opens its model on its
 * provider's page; the list's search (in the rail) filters it by model or provider.
 */
export function AllModelsPanel({
  cards,
  config: _config,
  query,
  onOpenModel
}: {
  cards: ProviderCard[];
  config: SettingsConfigResponse;
  query: string;
  onOpenModel: (card: ProviderCard, modelId: string) => void;
}) {
  const [kindFilter, setKindFilter] = useState<ModelKindFilter>("all");
  const rows = cards
    .filter((card) => card.baseline !== null)
    .flatMap((card) => card.form.models.map((model) => ({ card, model })));
  const enabledCount = rows.filter(({ model }) => model.enabled !== false).length;
  const counts = countModelKinds(rows.map((row) => row.model));
  const active = resolveModelKindFilter(kindFilter, counts);
  const needle = query.trim().toLowerCase();
  const shown = rows.filter(({ card, model }) =>
    matchesModelKindFilter(model.kind, active)
    && (!needle || model.modelId.toLowerCase().includes(needle) || providerDisplayName(card.form).toLowerCase().includes(needle))
  );
  const providerCount = cards.filter((card) => card.baseline !== null).length;
  return (
    <section data-slot="all-models" className="@container overflow-hidden rounded-lg border border-border-soft bg-panel">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-border-soft px-3.5 py-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">All models</h2>
          <p className="text-2xs text-faint">
            {enabledCount < rows.length ? `${enabledCount} enabled · ` : ""}
            {rows.length} {rows.length === 1 ? "model" : "models"} across {providerCount} {providerCount === 1 ? "provider" : "providers"}
            {needle ? ` · matching “${query.trim()}”` : ""}
          </p>
        </div>
        <ModelKindFilterBar counts={counts} value={active} onChange={setKindFilter} />
      </header>
      {shown.length === 0 ? (
        <p className="px-3.5 py-4 text-xs text-chrome">{rows.length === 0 ? "No models added yet." : "No model matches."}</p>
      ) : (
        <div className="divide-y divide-border-soft">
          {shown.map(({ card, model }) => {
            const providerId = card.form.originalName;
            const ref = `${providerId}/${model.modelId.trim()}`;
            const nonChat = model.kind === "decision" || model.kind === "embedding";
            const disabled = model.enabled === false;
            const showProtocolTag = !nonChat && (
              (card.form.type === "custom" && model.protocol !== "responses")
              || card.form.type === "cindy"
            );
            const contextWindow = !nonChat && card.form.type !== "acp" ? parseContextWindowTokens(model.contextWindowTokens) : null;
            return (
              <button
                key={`${card.form.id}/${model.id}`}
                type="button"
                data-all-models-row={ref}
                data-disabled={disabled ? "true" : undefined}
                className={cn(
                  "flex min-h-11 w-full min-w-0 items-center gap-2.5 px-3.5 py-2 text-left transition-colors hover:bg-sel",
                  disabled && "opacity-60 hover:opacity-85"
                )}
                onClick={() => onOpenModel(card, model.modelId.trim())}
              >
                <ProviderMark letter={modelVendor(model.modelId, card.form.type).letter || markLetter(model.modelId)} size="sm" />
                <span className="flex min-w-0 flex-1 items-center gap-2.5 @max-[34rem]:flex-col @max-[34rem]:items-start @max-[34rem]:gap-1">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs @max-[34rem]:w-full">{model.modelId || "unnamed"}</span>
                  <span className="flex shrink-0 items-center gap-1.5 @max-[34rem]:flex-wrap">
                    <Tag>{providerDisplayName(card.form)}</Tag>
                    {model.kind === "decision" ? <Tag>Decision</Tag> : null}
                    {model.kind === "embedding" ? <Tag accent>Embedding</Tag> : null}
                    {showProtocolTag ? <Tag>{PROTOCOL_TAGS[model.protocol as ModelProtocol]}</Tag> : null}
                    {contextWindow !== null ? <Tag>{formatContextWindowTag(contextWindow)}</Tag> : null}
                    {disabled ? <Tag muted>Disabled</Tag> : null}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function Tag({ accent, muted, children }: { accent?: boolean; muted?: boolean; children: string }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded px-1.5 py-px text-2xs",
        accent
          ? "bg-status-review/15 text-status-review"
          : muted
            ? "border border-border-soft text-faint"
            : "bg-sel text-muted-foreground"
      )}
    >
      {children}
    </span>
  );
}
