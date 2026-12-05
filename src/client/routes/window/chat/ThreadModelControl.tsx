import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { VisuallyHidden } from "radix-ui";
import type { ModelChoiceDto, ThreadModelDto } from "@shared/api-contracts";
import { useApi } from "@/hooks/useApi";
import { useIsMobile } from "@/hooks/useIsMobile";
import { api } from "@/lib/api-paths";
import { cn } from "@/lib/utils";
import { BottomSheet, BottomSheetTitle } from "@/components/ui/bottom-sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { AcpQuotaMenuBadge, AcpQuotaToolbarPill } from "@/components/AcpQuota";
import { ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS, useAcpQuotaStore } from "@/store/acp-quotas";
import { useThreadModelsStore } from "@/store/thread-models";
import { useWakeModelStore } from "@/store/wake-models";
import { choiceName, defaultChoiceParts, modelLabelParts, ownSettingsLabel, pausedNote, sharedModelShortNames, shortModelName } from "./thread-model";
import { RunsAt, ThreadModelSettingsMenu, ThreadModelSettingsPanel, type ThreadModelSettingsChange } from "./ThreadModelSettings";

const TITLE = "Model for this thread";

/** The thread's model, read from the server: again when the server says it
 *  changed, and on demand (a menu opening: Settings may have moved Default). */
function useThreadModel(threadId: string) {
  const request = useApi();
  const state = useThreadModelsStore((s) => s.byThread.get(threadId) ?? null);
  const revision = useThreadModelsStore((s) => s.revision.get(threadId) ?? 0);
  // Each answer is kept only when no later request's answer is shown (the
  // store's tickets); a read waits for the thread's writes on their way.
  const read = useCallback(async () => {
    await useThreadModelsStore.getState().afterWrites(threadId);
    const ticket = useThreadModelsStore.getState().ticket(threadId);
    const r = await request<{ model: ThreadModelDto }>("GET", api.agentThreadModel(threadId));
    if (r) useThreadModelsStore.getState().put(threadId, r.model, ticket);
  }, [request, threadId]);
  useEffect(() => { void read(); }, [read, revision]);
  // A thread's writes go one at a time.
  const change = useCallback((changes: { model?: string | null } & ThreadModelSettingsChange) => useThreadModelsStore.getState().queueWrite(threadId, async () => {
    const ticket = useThreadModelsStore.getState().ticket(threadId);
    const r = await request<{ model: ThreadModelDto }>("PUT", api.agentThreadModel(threadId), changes);
    if (r) useThreadModelsStore.getState().put(threadId, r.model, ticket);
  }), [request, threadId]);
  return { state, read, change };
}

/** The composer's model: the one the thread's turn calls now, else its pick,
 *  else its Default, named in the toolbar; it opens the thread's choices — a
 *  menu, a sheet on a phone. `wakeId`: the thread's running turn, if any. */
export function ThreadModelControl({ threadId, wakeId }: { threadId: string; wakeId: string | null }) {
  const { state, read, change } = useThreadModel(threadId);
  const live = useWakeModelStore((s) => (wakeId ? s.byWake.get(wakeId) ?? null : null));
  const isMobile = useIsMobile();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  // The selected model's effort and tier, open under its row: open again
  // each time the choices open and each time another model is picked.
  const [settingsOpen, setSettingsOpen] = useState(true);
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The model last asked for while its write is on its way: the rows still
  // check the one before, and a press on that one must not be taken as a
  // press on the picked model.
  const asked = useRef<{ ref: string } | null>(null);
  const typedAt = useRef(-Infinity);
  // With many models the selected one may sit below the fold: it and its
  // settings are brought into view as they appear (the choices opening, a
  // pick), once laid out; a sheet mounts after its open is asked for.
  const selectedRef = useCallback((node: HTMLDivElement | null) => {
    if (node) requestAnimationFrame(() => node.scrollIntoView?.({ block: "nearest" }));
  }, []);
  const acpQuotaProviders = useMemo(
    () => (state ? new Set(state.choices.filter((group) => group.acpQuota).map((group) => group.providerName)) : null),
    [state]
  );
  const hasAcpQuota = Boolean(acpQuotaProviders && acpQuotaProviders.size > 0);
  const activeProviderName = state ? (live ?? state.override ?? state.default).providerName : "";
  const prevWakeRef = useRef<{ wakeId: string | null; providerName: string }>({
    wakeId,
    providerName: activeProviderName
  });
  useEffect(() => {
    if (!hasAcpQuota) return;
    void useAcpQuotaStore.getState().ensureLoaded();
  }, [hasAcpQuota]);
  useEffect(() => {
    const prev = prevWakeRef.current;
    prevWakeRef.current = { wakeId, providerName: activeProviderName };
    if (prev.wakeId !== null && wakeId === null && acpQuotaProviders?.has(prev.providerName)) {
      void useAcpQuotaStore.getState().refreshProvider(prev.providerName, {
        minAgeMs: ACP_QUOTA_AUTO_REFRESH_COOLDOWN_MS
      });
    }
  }, [wakeId, activeProviderName, acpQuotaProviders]);
  if (!state) return null;
  const ask = (changes: { model?: string | null } & ThreadModelSettingsChange) => {
    if (changes.model === undefined) return void change(changes);
    const mine = { ref: changes.model ?? "" };
    asked.current = mine;
    void change(changes).finally(() => { if (asked.current === mine) asked.current = null; });
  };
  const choose = (ref: string | null) => { setSettingsOpen(true); ask({ model: ref }); };
  // The thread's settings are its first model's: a fallback running now
  // runs at its route step's.
  const onFallback = live !== null && live.ref !== (state.override ?? state.default).ref;
  const own = onFallback ? null : ownSettingsLabel(state);
  const shared = sharedModelShortNames(state, live);
  const parts = modelLabelParts(state, live, shared);
  const label = [parts.name, parts.provider, own].filter(Boolean).join(" · ");
  const picked = state.override?.ref ?? "";
  /** The model the thread is on once its writes on their way are taken. */
  const pickedNow = () => asked.current?.ref ?? picked;
  const defaultParts = defaultChoiceParts(state, shared);
  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      data-slot="thread-model"
      aria-label={`${TITLE}: ${label}`}
      title={(live ?? state.override ?? state.default).ref}
      onClick={isMobile ? () => { void read(); if (hasAcpQuota) void useAcpQuotaStore.getState().ensureLoaded(); setSettingsOpen(true); setSheetOpen(true); } : undefined}
      // Its touch area grows past it (hit), as the toolbar's other buttons'
      // do: a taller button would make the composer taller on a touch screen.
      className="hit relative flex h-7 min-w-0 max-w-[16rem] items-center gap-0.5 rounded-md px-1.5 text-2xs text-muted-foreground transition-colors hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <span
        data-slot="thread-model-name"
        className={cn(
          "grid min-w-0 items-center",
          parts.provider ? "grid-cols-[minmax(0,1fr)_minmax(0,max-content)]" : "grid-cols-[minmax(0,1fr)]"
        )}
      >
        <span className="min-w-0 truncate">{parts.name}</span>
        {parts.provider ? (
          <span className="max-w-48 truncate whitespace-pre">{" · "}{parts.provider}</span>
        ) : null}
      </span>
      {own ? <span data-slot="thread-model-settings" className="shrink-0 whitespace-pre">{" · "}{own}</span> : null}
      <ChevronDown className="size-3 shrink-0" aria-hidden />
    </button>
  );

  // Each settings change names its model: one sent behind a pick that then
  // fails must not change the model the thread stayed on.
  const panel = settingsOpen ? <ThreadModelSettingsPanel state={state} onChange={(settings) => ask({ model: pickedNow() || null, ...settings })} /> : null;
  const chipLabel = `Reasoning effort and service tier: ${label}`;

  const showQuotaPill = Boolean(activeProviderName && acpQuotaProviders?.has(activeProviderName));

  if (isMobile) {
    // A pick keeps the sheet open: the model's settings are under it.
    const pick = (ref: string | null) => choose(ref);
    // Every row in the same wrapper: a row picked keeps its element, and the
    // focus it has.
    const withSettings = (checked: boolean, row: ReactNode) => (
      <div ref={checked ? selectedRef : undefined} className="flex flex-col">
        <div className={cn("flex items-center gap-1 rounded-lg", checked && "bg-sel")}>
          {row}
          {checked ? <button
            type="button"
            data-slot="thread-model-settings-toggle"
            aria-expanded={settingsOpen}
            aria-label={chipLabel}
            onClick={() => setSettingsOpen((open) => !open)}
            className="mr-1.5 flex h-8 shrink-0 items-center gap-1 rounded-md border border-border bg-popover px-2.5 text-xs"
          >
            <RunsAt state={state} />
            <ChevronDown className={cn("size-3 text-faint transition-transform", settingsOpen && "rotate-180")} aria-hidden />
          </button> : null}
        </div>
        {checked ? panel : null}
      </div>
    );
    return (
      <>
        {trigger}
        {showQuotaPill ? <AcpQuotaToolbarPill providerName={activeProviderName} /> : null}
        <BottomSheet
          open={sheetOpen}
          onOpenChange={(open) => { setSheetOpen(open); if (open) setSettingsOpen(true); }}
          slot="thread-model-sheet"
          // Full height at once: at half a sheet cannot scroll, and the
          // selected model and its settings may sit far down a long list.
          fullOnly
          // The name opened it without being its trigger: focus goes back there.
          returnFocus={() => triggerRef.current}
          bodyClassName="px-2 pb-3"
          header={
            <>
              <VisuallyHidden.Root><BottomSheetTitle>{TITLE}</BottomSheetTitle></VisuallyHidden.Root>
              <div className="flex h-8 shrink-0 items-center px-4 text-xs text-muted-foreground">{TITLE}</div>
            </>
          }
        >
          {/* A menu, as on a desktop. One tab stop (the checked choice); the
              arrows, Home and End move among them. */}
          <div role="menu" aria-label={TITLE} onKeyDown={moveAmongChoices} className="flex flex-col">
            {withSettings(picked === "", <SheetChoice checked={picked === ""} onPick={() => pick(null)} name="Default" note={<DefaultNote parts={defaultParts} />} />)}
            {state.choices.map((group) => (
              <Fragment key={group.providerName}>
                <div data-slot="sheet-group-separator" aria-hidden className="mx-2 my-1 h-px bg-border" />
                <div role="group" aria-label={group.providerName} className="flex flex-col">
                  <div aria-hidden className="flex items-center gap-2 px-2 pt-2 pb-1 text-2xs font-semibold text-muted-foreground">
                    <span>{group.providerName}</span>
                    {group.acpQuota ? <AcpQuotaMenuBadge providerName={group.providerName} /> : null}
                  </div>
                  {group.models.map((model) => {
                    const name = choiceName(model);
                    const badge = model.providerName && shared.has(shortModelName(name)) ? model.providerName : undefined;
                    return (
                      <Fragment key={model.ref}>
                        {withSettings(picked === model.ref, <SheetChoice checked={picked === model.ref} onPick={() => pick(model.ref)} name={name} badge={badge} note={pausedNote(model) ?? undefined} />)}
                      </Fragment>
                    );
                  })}
                </div>
              </Fragment>
            ))}
          </div>
        </BottomSheet>
      </>
    );
  }

  const keepOpen = (event: Event) => event.preventDefault();
  // A Space while a name is being typed is part of it (the menu's typeahead,
  // which forgets after a second without a key), not a press.
  const typing = (event: React.KeyboardEvent) => event.timeStamp - typedAt.current < 1000;
  const noteTyping = (event: React.KeyboardEvent) => {
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && (event.key !== " " || typing(event))) typedAt.current = event.timeStamp;
  };
  /** A choice's row: a press picks it (the menu stays open), and beside it,
   *  on a hover or the right arrow, its effort and tier. */
  const row = (value: string, choice: ModelChoiceDto, title: string, textValue: string, content: ReactNode, badged = false) => {
    const checked = picked === value;
    const pick = () => { if (pickedNow() !== value) choose(value || null); };
    return (
      <DropdownMenuSub key={value || "default"}>
        <DropdownMenuSubTrigger
          ref={checked ? selectedRef : undefined}
          // A choice among the models, with its settings beside it.
          role="menuitemradio"
          aria-checked={checked}
          title={title}
          textValue={textValue}
          onClick={pick}
          onKeyDown={(event) => { if (event.key === "Enter" || (event.key === " " && !typing(event))) pick(); }}
          className="group relative pl-8"
        >
          <span className="pointer-events-none absolute left-2 flex size-4 items-center justify-center">
            {checked ? <Check className="size-4" /> : null}
          </span>
          {content}
          {/* A row with a provider badge has no room for it: the composer's button says it. */}
          {checked && !badged ? <span data-slot="thread-model-runs-at" className="shrink-0 whitespace-nowrap text-2xs"><RunsAt state={state} /></span> : null}
        </DropdownMenuSubTrigger>
        {/* No wider than the room on its side: a narrow window stacks its columns. */}
        <DropdownMenuSubContent sideOffset={6} className="max-w-(--radix-dropdown-menu-content-available-width)">
          <ThreadModelSettingsMenu
            state={state}
            choice={choice}
            onChange={(settings) => ask({ model: value || null, ...settings })}
            keepOpen={keepOpen}
          />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  };

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={(open) => { setMenuOpen(open); if (open) { void read(); if (hasAcpQuota) void useAcpQuotaStore.getState().ensureLoaded(); } }}>
        <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" onKeyDown={noteTyping} className="min-w-64 max-w-[min(28rem,calc(100vw-2rem))]">
          <DropdownMenuLabel>{TITLE}</DropdownMenuLabel>
          {row("", state.default, state.default.ref, "Default", (
            <>
              <span className="shrink-0">Default</span>
              <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end text-right text-2xs text-faint">
                <DefaultNote parts={defaultParts} />
              </span>
            </>
          ))}
          <DropdownMenuSeparator />
          {state.choices.map((group, index) => (
            <Fragment key={group.providerName}>
              {index > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuGroup>
                <DropdownMenuLabel className={group.acpQuota ? "flex items-center gap-2" : undefined}>
                  <span>{group.providerName}</span>
                  {group.acpQuota ? <AcpQuotaMenuBadge providerName={group.providerName} /> : null}
                </DropdownMenuLabel>
                {group.models.map((model) => {
                  const name = choiceName(model);
                  const showProvider = Boolean(model.providerName && shared.has(shortModelName(name)));
                  const paused = pausedNote(model);
                  const badge = showProvider ? (
                    <span data-slot="model-provider-badge" className="max-w-[50%] shrink-0 truncate rounded border border-border-soft bg-sel px-1.5 py-0.5 text-2xs text-muted-foreground group-focus:text-foreground group-data-[highlighted]:text-foreground">
                      {model.providerName}
                    </span>
                  ) : null;
                  return row(model.ref, model, model.ref, `${name} ${model.providerName}`, showProvider && paused ? (
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 flex-1 break-words">{name}</span>
                        {badge}
                      </span>
                      <span className="text-2xs text-faint">{paused}</span>
                    </span>
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 break-words">{name}</span>
                      {badge}
                      {paused ? <span className="shrink-0 whitespace-nowrap text-2xs text-faint">{paused}</span> : null}
                    </>
                  ), showProvider);
                })}
              </DropdownMenuGroup>
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {showQuotaPill ? <AcpQuotaToolbarPill providerName={activeProviderName} /> : null}
    </>
  );
}
/** The arrows, Home and End move focus among a menu's choices. */
function moveAmongChoices(event: React.KeyboardEvent<HTMLElement>): void {
  const choices = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
  const at = choices.indexOf(document.activeElement as HTMLElement);
  const last = choices.length - 1;
  const next = event.key === "ArrowDown" ? (at + 1) % choices.length
    : event.key === "ArrowUp" ? (at <= 0 ? last : at - 1)
    : event.key === "Home" ? 0
    : event.key === "End" ? last
    : -1;
  if (next < 0) return;
  event.preventDefault();
  choices[next]?.focus();
}

function DefaultNote({ parts }: { parts: { name: string; provider: string | null; paused: string | null } }) {
  return (
    <>
      <span className="min-w-0 break-words">{parts.name}</span>
      {parts.provider ? (
        <span data-slot="default-model-provider" className="max-w-full shrink-0 truncate whitespace-pre text-muted-foreground">{" · "}{parts.provider}</span>
      ) : null}
      {parts.paused ? <span className="shrink-0 whitespace-pre">{" · "}{parts.paused}</span> : null}
    </>
  );
}

function SheetChoice({ checked, onPick, name, badge, note }: { checked: boolean; onPick: () => void; name: string; badge?: string; note?: ReactNode }) {
  const badgeEl = badge ? (
    <span
      data-slot="model-provider-badge"
      className={cn(
        "max-w-[50%] shrink-0 truncate rounded border border-border-soft bg-sel px-1.5 py-0.5 text-2xs",
        checked ? "text-foreground" : "text-muted-foreground"
      )}
    >
      {badge}
    </span>
  ) : null;
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      tabIndex={checked ? 0 : -1}
      onClick={onPick}
      className={cn("flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 py-2 text-left text-sm", checked && "bg-sel")}
    >
      <span className="w-4 shrink-0 text-center" aria-hidden>{checked ? "✓" : ""}</span>
      {badgeEl && note ? (
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 break-words">{name}</span>
            {badgeEl}
          </span>
          <span className="text-xs text-faint">{note}</span>
        </span>
      ) : (
        <>
          <span className="min-w-0 flex-1 break-words">{name}</span>
          {badgeEl}
          {note ? <span className="flex max-w-[68%] min-w-0 flex-wrap items-center justify-end text-right text-xs text-faint">{note}</span> : null}
        </>
      )}
    </button>
  );
}
