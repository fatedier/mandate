import { Fragment, useMemo, useRef, useState, type DragEvent, type Ref } from "react";
import { ArrowDown, ArrowRight, Check, ChevronDown, ChevronLeft, ChevronRight, Plus, X } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { markLetter } from "./provider-display";
import { ProviderMark } from "./ProviderMark";
import {
  formatModelRefLabel,
  isDecisionModelRef,
  modelMenuGroups,
  moveStep,
  providerDisplayLabel,
  stepTakesTier,
  tierKept,
  withoutTier,
  type ModelMenuGroup,
  type RouteStep
} from "./routing-form";
import { REASONING_EFFORT_OPTIONS, SERVICE_TIER_OPTIONS, serviceTierOptionsFor, serviceTierTaken, type AcpPreset, type ProviderType, type ReasoningEffort, type ServiceTier, type SettingsConfigResponse } from "@shared/settings";

/** From this many fallbacks on, the chain says what a long one costs. */
const LONG_CHAIN_FALLBACKS = 4;

/** The editor's anchor before its card has mounted. */
const EMPTY_RECT = { getBoundingClientRect: () => new DOMRect() };

/**
 * A route drawn as the chain it is tried in: a card per step, left to right
 * (top to bottom when narrow), joined by "fails" arrows, then "+". A card
 * opens its editor; cards drag onto each other's place to reorder; a card's
 * × (on pointer or focus, always on a touch screen) removes its step, asking
 * first, as the editor's Remove does. Every change goes to `onChange`: the
 * route decides whether it is saved at once. A decision model's step has no
 * effort: it does not reason as a chat model does, and no service tier. A
 * step of a chat model whose provider's API has a service tier has one to
 * set, and loses it with that model.
 */
export function RouteChain({
  steps,
  config,
  routeLabel,
  decisions = false,
  allowAcp = false,
  onChange
}: {
  steps: RouteStep[];
  config: SettingsConfigResponse;
  /** The route as a removal names it: "the default route", "Personal agent's route". */
  routeLabel: string;
  /** A route that makes decisions: its menus list decision models too. */
  decisions?: boolean;
  /** Whether ACP CLI providers may be selected on this route. */
  allowAcp?: boolean;
  onChange: (steps: RouteStep[]) => void;
}) {
  // The step being edited, by its model: a route never holds a model twice,
  // so the editor stays with its step wherever it moves, and closes when a
  // save's answer replaces the chain without it.
  const [editingModel, setEditingModel] = useState<string | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  // The step whose removal is being asked, by its model, as the editor's.
  const [confirmingModel, setConfirmingModel] = useState<string | null>(null);
  // Where focus goes back when the dialog closes. Kept: to the control that
  // asked (the ×), else to the step's card (the editor's Remove is gone with
  // the editor). Removed: to the card now in its place, or the last one.
  // A card is found by its place: a × at that place may be another step's.
  const chainRef = useRef<HTMLDivElement>(null);
  const askedFrom = useRef<{ control: HTMLElement | null; index: number; removed: boolean } | null>(null);
  // `control`: the × pressed (a press need not focus it, as in Safari), or
  // none for the editor's Remove, which closes with the editor.
  const askRemoval = (model: string, index: number, control: HTMLElement | null) => {
    askedFrom.current = { control, index, removed: false };
    setConfirmingModel(model);
  };
  const giveFocusBack = () => {
    const from = askedFrom.current;
    askedFrom.current = null;
    if (!from) return;
    if (!from.removed && from.control?.isConnected) {
      from.control.focus();
      return;
    }
    const cards = Array.from(chainRef.current?.querySelectorAll<HTMLElement>("[data-step]") ?? []);
    cards[Math.min(from.index, cards.length - 1)]?.focus();
  };
  // One editor for the chain, anchored to the card it edits: moving a step
  // moves the anchor and keeps the editor open, focus and all.
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const anchorRef = useMemo(() => ({ current: anchor ?? EMPTY_RECT }), [anchor]);
  const interactedOutside = useRef(false);
  const used = new Set(steps.map((step) => step.model));
  const addGroups = modelMenuGroups(config, used, undefined, { decisions, allowAcp });
  const shared = sharedRouteShortNames(config, steps);
  const canAdd = addGroups.some((group) => group.models.some((model) => !model.used));
  const found = editingModel === null ? -1 : steps.findIndex((step) => step.model === editingModel);
  if (editingModel !== null && found < 0) setEditingModel(null);
  const editing = found < 0 ? null : found;
  const editingStep = editing === null ? undefined : steps[editing];
  const confirming = confirmingModel === null ? -1 : steps.findIndex((step) => step.model === confirmingModel);
  if (confirmingModel !== null && confirming < 0) setConfirmingModel(null);

  const update = (index: number, next: RouteStep) => {
    const kept = tierKept(config, next);
    onChange(steps.map((step, i) => (i === index ? kept : step)));
    setEditingModel(next.model);
  };
  const move = (from: number, to: number) => onChange(moveStep(steps, from, to));
  // Its editor closes with it: the model is no longer on the route.
  const remove = (index: number) => onChange(steps.filter((_, i) => i !== index));

  return (
    <div className="flex flex-col gap-2">
      <Popover open={editingStep !== undefined} onOpenChange={(open) => { if (!open) setEditingModel(null); }}>
        <PopoverAnchor virtualRef={anchorRef} />
        {editing !== null && editingStep ? (
          <PopoverContent
            className="w-80 max-w-[calc(100vw-2rem)] p-3.5"
            align="start"
            onInteractOutside={(event) => {
              // A press on the card being edited is its toggle, not a dismissal.
              if (anchor?.contains(event.target as Node)) event.preventDefault();
              else interactedOutside.current = true;
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (!interactedOutside.current) anchor?.focus();
              interactedOutside.current = false;
            }}
          >
            <StepEditor
              step={editingStep}
              index={editing}
              count={steps.length}
              config={config}
              groups={modelMenuGroups(config, used, editingStep.model, { decisions, allowAcp })}
              shared={shared}
              decision={isDecisionModelRef(config, editingStep.model)}
              tier={stepTakesTier(config, editingStep.model)}
              tierOptions={(() => {
                const ref = splitRef(config, editingStep.model);
                return serviceTierOptionsFor(ref.providerType, ref.acpPreset);
              })()}
              onChange={(next) => update(editing, next)}
              onMove={(to) => move(editing, to)}
              onRemove={() => askRemoval(editingStep.model, editing, null)}
              onDone={() => setEditingModel(null)}
            />
          </PopoverContent>
        ) : null}
      </Popover>
      <div
        ref={chainRef}
        className="flex flex-wrap items-stretch gap-1.5 rounded-lg @max-[34rem]:flex-col @max-[34rem]:flex-nowrap"
      >
        {steps.map((step, index) => (
          <Fragment key={index}>
            {index > 0 ? <StepArrow /> : null}
            <StepCard
              ref={editing === index ? setAnchor : null}
              step={step}
              index={index}
              config={config}
              open={editing === index}
              dragging={dragFrom === index}
              removable={steps.length > 1}
              onRemove={(control) => askRemoval(step.model, index, control)}
              onClick={() => setEditingModel((prev) => (prev === step.model ? null : step.model))}
              onDragStart={(event) => {
                setDragFrom(index);
                event.dataTransfer?.setData("text/plain", String(index));
              }}
              onDragOver={(event) => {
                if (dragFrom !== null) event.preventDefault();
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragFrom !== null) move(dragFrom, index);
                setDragFrom(null);
              }}
              onDragEnd={() => setDragFrom(null)}
            />
          </Fragment>
        ))}
        <AddStep groups={addGroups} shared={shared} disabled={!canAdd} onPick={(model) => onChange([...steps, { model, reasoningEffort: "provider-default" }])} />
      </div>
      <Dialog open={confirming >= 0} onOpenChange={(open) => { if (!open) setConfirmingModel(null); }}>
        <DialogContent
          className="sm:max-w-md"
          // Opened from a card, not a trigger: Radix has nothing to return to.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            giveFocusBack();
          }}
        >
          <DialogHeader>
            <DialogTitle>Remove step</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            Remove <span className="font-mono text-foreground">{steps[confirming]?.model ? formatModelRefLabel(config, steps[confirming]!.model) : ""}</span> from {routeLabel}?
            {confirming === 0 ? " The next step becomes the first choice." : ""}
          </DialogDescription>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setConfirmingModel(null)}>Cancel</Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                if (confirming >= 0) remove(confirming);
                if (askedFrom.current) askedFrom.current.removed = true;
                setConfirmingModel(null);
              }}
            >
              Remove
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {steps.length - 1 >= LONG_CHAIN_FALLBACKS ? (
        <p data-slot="route-long" className="text-xs text-chrome">
          Each step is tried in turn, so a long chain waits longer before a call gives up.
        </p>
      ) : null}
      {/* Disabled says nothing on its own: every model set up is already
          on this route, so the way to another step is another model. */}
      {!canAdd ? (
        <span data-slot="fallback-hint" className="block text-xs text-chrome">
          No other model to fall back to. Add one in{" "}
          <NavButton to="/settings?tab=providers" className="inline underline underline-offset-2 hover:text-foreground">Providers</NavButton>.
        </span>
      ) : null}
    </div>
  );
}

/** A route that follows the default: the chain it follows, in a line. */
export function FollowsDefault({ steps, config }: { steps: RouteStep[]; config: SettingsConfigResponse }) {
  const named = steps.filter((step) => step.model);
  const shared = sharedRouteShortNames(config, named);
  return (
    <p data-slot="route-follows" className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <span>{named.length > 0 ? "Follows the default:" : "Follows the default."}</span>
      {named.map((step, index) => {
        const { provider, providerName, modelId } = splitRef(config, step.model);
        const label = modelId || step.model;
        const displayRef = formatModelRefLabel(config, step.model);
        const showProvider = Boolean(provider && shared.has(shortName(label)));
        return (
          <Fragment key={index}>
            {index > 0 ? <ArrowRight className="size-3 text-faint" aria-hidden /> : null}
            <span
              title={displayRef}
              className={cn(
                "inline-grid min-w-0 max-w-full items-center rounded-sm bg-sel px-1.5 py-0.5 font-mono text-2xs text-foreground",
                showProvider ? "grid-cols-[minmax(0,1fr)_minmax(0,max-content)]" : "grid-cols-[minmax(0,1fr)]"
              )}
            >
              <span className="min-w-0 truncate">{label}</span>
              {showProvider ? (
                <span className="max-w-48 truncate whitespace-pre font-sans text-muted-foreground">{" · "}{providerName}</span>
              ) : null}
            </span>
          </Fragment>
        );
      })}
    </p>
  );
}

/** A route in a row's few words: each named step's model and, when set,
 *  its effort, in the order they are tried. */
export function RouteSummary({ steps, config }: { steps: RouteStep[]; config: SettingsConfigResponse }) {
  const named = steps.filter((step) => step.model);
  if (named.length === 0) return <span className="text-xs text-muted-foreground">No model yet</span>;
  const shared = sharedRouteShortNames(config, named);
  return (
    <>
      {named.map((step, index) => {
        const { provider, providerName, modelId } = splitRef(config, step.model);
        const label = modelId || step.model;
        const displayRef = formatModelRefLabel(config, step.model);
        const showProvider = Boolean(provider && shared.has(shortName(label)));
        return (
          <Fragment key={index}>
            {index > 0 ? <ArrowRight className="size-3 text-faint" aria-hidden /> : null}
            <span data-slot="summary-step" title={displayRef} className="inline-flex min-w-0 items-center gap-1">
              <span
                className={cn(
                  "inline-grid min-w-0 max-w-full items-center rounded-sm bg-sel px-1.5 py-0.5 font-mono text-2xs text-foreground",
                  showProvider ? "grid-cols-[minmax(0,1fr)_minmax(0,max-content)]" : "grid-cols-[minmax(0,1fr)]"
                )}
              >
                <span className="min-w-0 truncate">{label}</span>
                {showProvider ? (
                  <span className="max-w-48 truncate whitespace-pre font-sans text-muted-foreground">{" · "}{providerName}</span>
                ) : null}
              </span>
              {effortShown(config, step) ? (
                <span data-slot="summary-effort" className="text-2xs text-muted-foreground">{effortText(step.reasoningEffort)}</span>
              ) : null}
              {tierText(config, step) ? (
                <span data-slot="summary-tier" className="text-2xs text-muted-foreground">
                  {effortShown(config, step) ? `· ${tierText(config, step)}` : tierText(config, step)}
                </span>
              ) : null}
            </span>
          </Fragment>
        );
      })}
    </>
  );
}

function StepCard({
  ref,
  step,
  index,
  config,
  open,
  dragging,
  removable,
  onRemove,
  ...props
}: {
  ref: Ref<HTMLButtonElement>;
  step: RouteStep;
  index: number;
  config: SettingsConfigResponse;
  open: boolean;
  dragging: boolean;
  /** The route has another step: this one can go. */
  removable: boolean;
  /** With the × that was pressed. */
  onRemove: (control: HTMLElement) => void;
  onDragStart: (event: DragEvent<HTMLButtonElement>) => void;
  onDragOver: (event: DragEvent<HTMLButtonElement>) => void;
  onDrop: (event: DragEvent<HTMLButtonElement>) => void;
  onDragEnd: () => void;
  onClick: () => void;
}) {
  const { provider, providerName, modelId } = splitRef(config, step.model);
  const role = index === 0 ? "First choice" : "Then";
  // A decision model has no effort: its card says what it is instead.
  const decision = isDecisionModelRef(config, step.model);
  const effort = decision ? "decision model" : effortText(step.reasoningEffort);
  const tier = tierText(config, step);
  // A fresh install's route has no model yet: the card asks for one.
  const named = Boolean(step.model);
  const displayRef = named ? formatModelRefLabel(config, step.model) : "";
  return (
    // The card is its frame: the step's button and, beside it (never over
    // it, so their touch areas stay apart), its ×.
    <div
      data-slot="step-card"
      data-state={open ? "open" : "closed"}
      className={cn(
        "group/step flex min-w-36 max-w-60 flex-1 basis-0 items-start rounded-lg border border-border-soft bg-background transition-[border-color,box-shadow] hover:border-border has-[[data-step]:focus-visible]:ring-[3px] has-[[data-step]:focus-visible]:ring-ring/30 data-[state=open]:border-status-review/80 data-[state=open]:ring-[3px] data-[state=open]:ring-status-review/20 @max-[34rem]:min-w-0 @max-[34rem]:max-w-none @max-[34rem]:basis-auto",
        index === 0 && "border-border",
        dragging && "opacity-50"
      )}
    >
    <button
      ref={ref}
      type="button"
      data-step={index}
      data-state={open ? "open" : "closed"}
      aria-haspopup="dialog"
      aria-expanded={open}
      title={displayRef}
      aria-label={`${role}: ${displayRef || "no model"}, ${effort}${tier ? `, ${tier}` : ""}`}
      draggable
      className="flex min-w-0 flex-1 flex-col items-stretch gap-1 self-stretch rounded-lg px-2.5 py-2 text-left outline-none"
      {...props}
    >
      <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5">
        <span className="shrink-0 text-2xs text-faint">{role}</span>
        {named && provider ? (
          <span data-slot="step-provider" className="max-w-full truncate rounded bg-sel px-1.5 py-0.5 text-2xs font-medium text-muted-foreground">
            {providerName}
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 items-center gap-1.5">
        {named ? <ProviderMark letter={markLetter(providerName || modelId)} size="sm" /> : null}
        {named ? (
          <span className="min-w-0 truncate font-mono text-xs text-foreground">{modelId || step.model}</span>
        ) : (
          <span className="min-w-0 truncate text-xs text-chrome">Choose a model</span>
        )}
      </span>
      <span className="truncate rounded-sm text-2xs text-muted-foreground">
        {named ? `${decision ? "Decision model" : effort}${tier ? ` · ${tier}` : ""}` : effort}
      </span>
    </button>
    {removable ? (
      <button
        type="button"
        aria-label={`Remove ${displayRef || "this step"}`}
        title="Remove"
        onClick={(event) => onRemove(event.currentTarget)}
        className="m-1 flex size-5 shrink-0 items-center justify-center rounded text-chrome opacity-0 outline-none transition-opacity hover:bg-sel hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/30 group-hover/step:opacity-100 group-focus-within/step:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
      >
        <X className="size-3.5" />
      </button>
    ) : null}
    </div>
  );
}

function StepArrow() {
  return (
    <span data-slot="step-arrow" aria-hidden className="flex shrink-0 items-center self-center text-faint">
      <span className="flex flex-col items-center gap-px text-[10px] @max-[34rem]:hidden">
        <ArrowRight className="size-3" />
        fails
      </span>
      <span className="hidden items-center gap-1 py-0.5 pl-4 text-[10px] @max-[34rem]:flex">
        <ArrowDown className="size-3" />
        if it fails
      </span>
    </span>
  );
}

function AddStep({
  groups,
  shared,
  disabled,
  onPick
}: {
  groups: ModelMenuGroup[];
  shared: ReadonlySet<string>;
  disabled: boolean;
  onPick: (model: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Add a step"
          title="Add a step"
          disabled={disabled}
          className="flex min-h-11 shrink-0 items-center justify-center rounded-lg border border-dashed border-border text-chrome outline-none transition-colors hover:bg-sel hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/30 disabled:opacity-40 @min-[34rem]:w-9 @min-[34rem]:pointer-coarse:w-11"
        >
          <Plus className="size-4" />
        </button>
      </DropdownMenuTrigger>
      <ModelMenu groups={groups} shared={shared} onPick={onPick} />
    </DropdownMenu>
  );
}

/** The models set up in Providers, under their provider; one already on the
 *  route is shown but can't be picked. */
function ModelMenu({
  groups,
  shared,
  current,
  onPick
}: {
  groups: ModelMenuGroup[];
  shared: ReadonlySet<string>;
  current?: string;
  onPick: (model: string) => void;
}) {
  return (
    <DropdownMenuContent align="start" className="max-w-[min(26rem,calc(100vw-2rem))]">
      {groups.map((group, index) => (
        <Fragment key={group.provider}>
          {index > 0 ? <DropdownMenuSeparator /> : null}
          <DropdownMenuGroup>
            <DropdownMenuLabel data-slot="model-menu-group">{group.providerName}</DropdownMenuLabel>
            {group.models.map((model) => (
              <DropdownMenuItem key={model.ref} data-ref={model.ref} title={`${group.providerName}/${model.modelId}`} textValue={`${model.modelId} ${group.providerName}`} disabled={model.used} onSelect={() => onPick(model.ref)} className="group">
                <ProviderMark letter={markLetter(group.providerName)} size="sm" />
                <span className="min-w-0 flex-1 break-words font-mono text-xs">{model.modelId}</span>
                {shared.has(shortName(model.modelId)) ? (
                  <span data-slot="model-provider-badge" className="max-w-[50%] shrink-0 truncate rounded border border-border-soft bg-sel px-1.5 py-0.5 text-2xs text-muted-foreground group-focus:text-foreground group-data-[highlighted]:text-foreground">
                    {group.providerName}
                  </span>
                ) : null}
                {model.used ? <span className="shrink-0 text-2xs text-faint">in this route</span> : null}
                {model.ref === current ? <Check className="size-3.5 shrink-0" aria-hidden /> : null}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </Fragment>
      ))}
    </DropdownMenuContent>
  );
}

function StepEditor({
  step,
  index,
  count,
  config,
  groups,
  shared,
  decision,
  tier,
  tierOptions,
  onChange,
  onMove,
  onRemove,
  onDone
}: {
  step: RouteStep;
  index: number;
  count: number;
  config: SettingsConfigResponse;
  groups: ModelMenuGroup[];
  shared: ReadonlySet<string>;
  /** The step's model is a decision model: it has no effort. */
  decision: boolean;
  /** The step's provider's API has a service tier: it has one to set. */
  tier: boolean;
  /** The tiers its provider has, as configured (a provider with no models listed included). */
  tierOptions: ReadonlyArray<{ value: string; label: string }>;
  onChange: (next: RouteStep) => void;
  onMove: (to: number) => void;
  onRemove: () => void;
  onDone: () => void;
}) {
  const { providerName } = splitRef(config, step.model);
  const displayRef = step.model ? formatModelRefLabel(config, step.model) : "";
  return (
    <div data-slot="step-editor" className="flex flex-col gap-3">
      <span className="text-sm font-semibold">{index === 0 ? "First choice" : `Fallback ${index}`}</span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Model"
            title={displayRef || undefined}
            className="flex h-9 min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2.5 text-left outline-none pointer-coarse:h-11 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/20"
          >
            {step.model ? <ProviderMark letter={markLetter(providerName || step.model)} size="sm" /> : null}
            {step.model ? (
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{displayRef}</span>
            ) : (
              <span className="min-w-0 flex-1 truncate text-xs text-chrome">Choose a model</span>
            )}
            <ChevronDown className="size-3.5 text-chrome" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <ModelMenu groups={groups} shared={shared} current={step.model} onPick={(model) => onChange({ ...step, model })} />
      </DropdownMenu>
      {decision ? null : (
      <div className="flex flex-col gap-1.5">
        <span className="text-2xs text-faint">Reasoning effort</span>
        <ToggleGroup
          type="single"
          spacing={1}
          aria-label="Reasoning effort"
          className="grid w-full grid-cols-4"
          value={step.reasoningEffort}
          onValueChange={(value) => { if (value) onChange({ ...step, reasoningEffort: value as ReasoningEffort }); }}
        >
          {REASONING_EFFORT_OPTIONS.map((option) => (
            <ToggleGroupItem
              key={option.value}
              value={option.value}
              className="h-7 min-w-0 rounded-sm border border-border-soft px-1 text-2xs pointer-coarse:h-11 data-[state=on]:border-status-review/70 data-[state=on]:bg-status-review/10"
            >
              {option.value === "provider-default" ? "Default" : option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      )}
      {tier ? (
      <div className="flex flex-col gap-1.5">
        <span className="text-2xs text-faint">Service tier</span>
        <ToggleGroup
          type="single"
          spacing={1}
          aria-label="Service tier"
          className={tierOptions.length > 3 ? "grid w-full grid-cols-4" : "grid w-full grid-cols-3"}
          value={step.serviceTier || NO_TIER}
          onValueChange={(value) => {
            if (value) onChange(value === NO_TIER ? withoutTier(step) : { ...step, serviceTier: value as ServiceTier });
          }}
        >
          {tierOptions.map((option) => (
            <ToggleGroupItem
              key={option.value}
              value={option.value || NO_TIER}
              className="h-7 min-w-0 rounded-sm border border-border-soft px-1 text-2xs pointer-coarse:h-11 data-[state=on]:border-status-review/70 data-[state=on]:bg-status-review/10"
            >
              {option.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5 pointer-coarse:gap-y-4">
        <Button variant="outline" size="xs" disabled={index === 0} onClick={() => onMove(index - 1)}>
          <ChevronLeft className="size-3.5" />
          Earlier
        </Button>
        <Button variant="outline" size="xs" disabled={index === count - 1} onClick={() => onMove(index + 1)}>
          <ChevronRight className="size-3.5" />
          Later
        </Button>
        <Button variant="ghost" size="xs" className="text-destructive hover:text-destructive" disabled={count === 1} onClick={onRemove}>
          Remove
        </Button>
        <span className="flex-1" />
        <Button size="xs" onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}

/** The model's bare name, after its last "/": "x-ai/grok-4.7" → "grok-4.7",
 *  used to detect the same model across different providers. */
function shortName(ref: string): string {
  return ref.slice(ref.lastIndexOf("/") + 1) || ref;
}

/** Short model names offered by two or more providers across provider lists,
 *  configured routes, or the shown route steps, so summaries and menus name the
 *  provider where the model id alone would be ambiguous across providers. */
function sharedRouteShortNames(config: SettingsConfigResponse, steps: readonly RouteStep[] = []): ReadonlySet<string> {
  const providersByShort = new Map<string, Set<string>>();
  const add = (provider: string, modelId: string) => {
    if (!provider || !modelId) return;
    const short = shortName(modelId);
    if (!short) return;
    let providers = providersByShort.get(short);
    if (!providers) {
      providers = new Set<string>();
      providersByShort.set(short, providers);
    }
    providers.add(provider);
  };
  const addRef = (ref: string | undefined) => {
    if (!ref) return;
    const { provider, modelId } = splitRef(config, ref);
    add(provider, modelId);
  };
  for (const [provider, settings] of Object.entries(config.models.providers)) {
    for (const model of settings.models) add(provider, model.id);
  }
  addRef(config.models.default?.model);
  for (const fallback of config.models.default?.modelFallbacks ?? []) addRef(fallback.model);
  if (config.agent) {
    for (const value of Object.values(config.agent)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item === "object" && "model" in item && typeof item.model === "string") addRef(item.model);
        }
      } else if (value && typeof value === "object" && "model" in value && typeof value.model === "string") {
        addRef(value.model);
      }
    }
  }
  for (const step of steps) addRef(step.model);
  const shared = new Set<string>();
  for (const [short, providers] of providersByShort) {
    if (providers.size > 1) shared.add(short);
  }
  return shared;
}

function splitRef(
  config: SettingsConfigResponse,
  ref: string
): { provider: string; providerName: string; modelId: string; providerType: ProviderType; acpPreset?: AcpPreset } {
  const slash = ref.indexOf("/");
  const provider = slash > 0 ? ref.slice(0, slash) : "";
  const providers = config.models?.providers;
  const cfg = providers && provider && Object.hasOwn(providers, provider) ? providers[provider] : undefined;
  return {
    provider,
    providerName: providerDisplayLabel(config, provider),
    modelId: ref.slice(slash + 1),
    providerType: cfg?.type ?? "openai-compatible",
    acpPreset: cfg?.acp?.preset
  };
}

/** The toggle's value for no tier: a toggle group reads "" as nothing chosen. */
const NO_TIER = "default";

/** Whether a row's summary names the step's effort: one that is set, on a model that reasons. */
function effortShown(config: SettingsConfigResponse, step: RouteStep): boolean {
  return step.reasoningEffort !== "provider-default" && !isDecisionModelRef(config, step.model);
}

/** The step's tier in words, when it has one and its provider's API takes it. */
function tierText(config: SettingsConfigResponse, step: RouteStep): string {
  const ref = splitRef(config, step.model);
  if (!step.serviceTier || !stepTakesTier(config, step.model) || !serviceTierTaken(ref.providerType, step.serviceTier, ref.acpPreset)) return "";
  return SERVICE_TIER_OPTIONS.find((option) => option.value === step.serviceTier)?.label ?? "";
}

function effortText(effort: ReasoningEffort): string {
  if (effort === "provider-default") return "default effort";
  return REASONING_EFFORT_OPTIONS.find((option) => option.value === effort)?.label ?? effort;
}
