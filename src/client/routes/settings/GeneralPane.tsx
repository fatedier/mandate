import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Monitor, Moon, RotateCcw, Sun } from "lucide-react";
import type { StorageCleanupResponse, StorageStatusResponse } from "@shared/api-contracts";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { InlineError } from "@/components/ViewState";
import { api } from "@/lib/api-paths";
import { isDesktopRuntime, isTauriRuntime } from "@/lib/runtime";
import { ZOOM_STEPS, formatZoom } from "@/lib/desktop-zoom";
import { CHAT_FONT_SIZES, formatChatFontSize } from "@/lib/chat-font-size";
import { SimpleSelect } from "@/components/ui/select";
import { useUIStore, type Theme } from "@/store/ui";
import {
  buildAgentsPatch,
  buildBackgroundTasksPatch,
  buildWebAccessPatch,
  compressionThresholdError,
  deriveAgentsUnit,
  deriveBackgroundTasksUnit,
  deriveWebAccessUnit,
  idleMinTokensError,
  idleMinTokensFieldError,
  tokenDigits
} from "./general-form";
import { readJson } from "./settings-api";
import { useSaveUnit, useSettingsConfig } from "./settings-config";
import { TextField } from "./settings-fields";
import { SettingRow, SettingSubGroup } from "./SettingRow";
import { Switch } from "@/components/ui/switch";
import { SettingsSection } from "./SettingsSection";
import {
  DEFAULT_COMPRESSION_THRESHOLD_TOKENS,
  DEFAULT_IDLE_COMPACTION_MIN_TOKENS,
  TOOL_REVIEW_UNAVAILABLE
} from "@shared/settings";
import { toolReviewAvailable } from "./routing-form";
import { errorText } from "@shared/error-text";
import { DEFAULT_PERSONAL_AGENT_NAME, displayPersonalAgentName } from "@shared/personal-agent-name";

/** General settings pane: Personal agent, Appearance, Agents, Background tasks, Web Access (desktop), Storage. */
export function GeneralPane() {
  return (
    <div className="flex flex-col gap-4">
      <PersonalAgentBlock />
      <AppearanceBlock />
      <AgentsBlock />
      <BackgroundTasksBlock />
      {isDesktopRuntime() && <WebAccessBlock />}
      <StorageBlock />
    </div>
  );
}

/** The personal agent's name. A name cleared here
 *  saves "Mandate", as a blank Start does: after Start the guide never
 *  returns. */
function PersonalAgentBlock() {
  const unit = useSaveUnit({
    derive: (config) => ({ name: config.agent.personalAgentName }),
    buildPatch: (form) => ({ agent: { personalAgentName: form.name.trim() || DEFAULT_PERSONAL_AGENT_NAME } })
  });
  const form = unit.form;
  if (!form) return null;
  const shown = displayPersonalAgentName(form.name.trim());
  return (
    <SettingsSection title="Personal agent" rows footer={unit.footer}>
      <SettingRow
        anchor="personal-agent-name"
        label="Name"
        description={`Shown in the sidebar and outgoing messages ("via ${shown}").`}
      >
        <TextField
          ariaLabel="Personal agent's name"
          value={form.name}
          placeholder="Mandate"
          onChange={(name) => unit.setForm((prev) => ({ ...prev, name }))}
        />
      </SettingRow>
    </SettingsSection>
  );
}

const ZOOM_OPTIONS = ZOOM_STEPS.map((step) => ({ value: String(step), label: formatZoom(step) }));
const CHAT_FONT_SIZE_OPTIONS = CHAT_FONT_SIZES.map((size) => ({ value: String(size), label: formatChatFontSize(size) }));

/** Theme, chat font size (and, in the desktop shell, zoom) live in local UI
 *  state, not server config — no save unit, no footer. */
function AppearanceBlock() {
  const theme = useUIStore((s) => s.theme);
  const setTheme = useUIStore((s) => s.setTheme);
  const chatFontSize = useUIStore((s) => s.chatFontSize);
  const setChatFontSize = useUIStore((s) => s.setChatFontSize);
  const zoom = useUIStore((s) => s.interfaceZoom);
  const setZoom = useUIStore((s) => s.setInterfaceZoom);
  return (
    <SettingsSection title="Appearance" rows>
      <SettingRow
        anchor="theme"
        label="Theme"
        description="Saved on this device only."
        fit="auto"
      >
        <ToggleGroup
          type="single"
          value={theme}
          onValueChange={(value) => value && setTheme(value as Theme)}
          variant="outline"
          size="sm"
        >
          <ToggleGroupItem value="system" aria-label="System theme">
            <Monitor className="h-4 w-4" />
            <span className="ml-1.5">System</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="dark" aria-label="Dark theme">
            <Moon className="h-4 w-4" />
            <span className="ml-1.5">Dark</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="light" aria-label="Light theme">
            <Sun className="h-4 w-4" />
            <span className="ml-1.5">Light</span>
          </ToggleGroupItem>
        </ToggleGroup>
      </SettingRow>
      <SettingRow
        anchor="chat-font-size"
        label="Chat font size"
        description="Only affects conversation text. Saved on this device."
      >
        <SimpleSelect
          aria-label="Chat font size"
          value={String(chatFontSize)}
          options={CHAT_FONT_SIZE_OPTIONS}
          onValueChange={(next) => setChatFontSize(Number(next))}
        />
      </SettingRow>
      {isTauriRuntime() && (
        <SettingRow
          anchor="interface-zoom"
          label="Interface zoom"
          description="⌘+ / ⌘− to zoom, ⌘0 to reset."
        >
          <SimpleSelect
            aria-label="Interface zoom"
            value={String(zoom)}
            options={ZOOM_OPTIONS}
            onValueChange={(next) => setZoom(Number(next))}
          />
        </SettingRow>
      )}
    </SettingsSection>
  );
}

function AgentsBlock() {
  const { config } = useSettingsConfig();
  const unit = useSaveUnit({ derive: deriveAgentsUnit, buildPatch: buildAgentsPatch });
  const form = unit.form;
  if (!form) return null;
  const thresholdError = compressionThresholdError(form.compressionThresholdTokens);
  const minTokensError = idleMinTokensFieldError(form);
  // It holds calls back only on a second look: with no model for one it
  // cannot be on, and says where to set one.
  const reviewAvailable = config ? toolReviewAvailable(config) : false;
  const reviewOn = form.toolReviewEnabled && reviewAvailable;
  return (
    <SettingsSection
      title="Agents"
      rows
      footer={{ ...unit.footer, disabled: !unit.footer.dirty || Boolean(thresholdError || minTokensError) }}
    >
      <SettingRow
        anchor="agent-preferences"
        label="Delegation preferences"
        description="Soft guidance for delegating planning, coding, and review."
        stacked
      >
        <textarea
          className="min-h-24 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50"
          value={form.preferences}
          aria-label="Delegation preferences"
          placeholder="Prefer Claude for planning and Codex for implementation."
          autoCapitalize="sentences"
          autoCorrect="on"
          spellCheck
          onChange={(event) =>
            unit.setForm((prev) => ({ ...prev, preferences: event.target.value }))
          }
        />
      </SettingRow>
      <SettingRow
        anchor="context-compression"
        label={<label htmlFor="compression-threshold">Context compression threshold</label>}
        description="Summarize history at this size or 90% of the model window, whichever is smaller."
      >
        <TokenCountField
          id="compression-threshold"
          name="threshold"
          value={form.compressionThresholdTokens}
          defaultValue={DEFAULT_COMPRESSION_THRESHOLD_TOKENS}
          check={compressionThresholdError}
          showError={unit.footer.dirty}
          disabled={unit.footer.saving}
          onChange={(compressionThresholdTokens) => unit.setForm((prev) => ({ ...prev, compressionThresholdTokens }))}
        />
      </SettingRow>
      <SettingRow
        anchor="idle-compaction"
        label={<label htmlFor="idle-compaction-switch">Compact idle threads</label>}
        description="Summarize long idle threads before prompt cache expires."
        fit="auto"
      >
        <Switch
          id="idle-compaction-switch"
          checked={form.idleCompactionEnabled}
          aria-label="Compact idle threads"
          disabled={unit.footer.saving}
          onCheckedChange={(idleCompactionEnabled) => unit.setForm((prev) => ({ ...prev, idleCompactionEnabled }))}
        />
      </SettingRow>
      {form.idleCompactionEnabled ? (
        <SettingRow
          anchor="idle-compaction-min-tokens"
          label={<label htmlFor="idle-compaction-min-tokens">Smallest context to compact</label>}
          description="Only compact idle threads at or above this size."
          className="border-l-2 border-l-primary/40 bg-background/45 pl-5"
        >
          <TokenCountField
            id="idle-compaction-min-tokens"
            name="idle-min-tokens"
            ariaLabel="Smallest context to compact"
            resetAriaLabel="Reset smallest context to compact to default"
            value={form.idleCompactionMinTokens}
            defaultValue={DEFAULT_IDLE_COMPACTION_MIN_TOKENS}
            check={idleMinTokensError}
            showError={unit.footer.dirty}
            disabled={unit.footer.saving}
            onChange={(idleCompactionMinTokens) => unit.setForm((prev) => ({ ...prev, idleCompactionMinTokens }))}
          />
        </SettingRow>
      ) : null}
      <SettingRow
        anchor="tool-call-review"
        label={<label htmlFor="tool-call-review-switch">Review tool calls</label>}
        description="Have another model screen commands, terminal input, and external writes before running."
        hint={reviewAvailable ? undefined : TOOL_REVIEW_UNAVAILABLE}
        fit="auto"
      >
        <Switch
          id="tool-call-review-switch"
          checked={reviewOn}
          aria-label="Review tool calls"
          disabled={unit.footer.saving || !reviewAvailable}
          onCheckedChange={(toolReviewEnabled) => unit.setForm((prev) => ({ ...prev, toolReviewEnabled }))}
        />
      </SettingRow>
      {reviewOn ? (
        <SettingSubGroup label="Tool-call review">
          <label className="flex min-w-0 flex-col gap-1 text-sm">
            <span className="label-micro text-chrome">Your rules</span>
            <textarea
              className="min-h-24 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-sm leading-relaxed outline-none focus:border-ring focus:ring-[3px] focus:ring-ring/20 disabled:cursor-not-allowed disabled:opacity-50"
              value={form.toolReviewRules}
              aria-label="Your rules"
              placeholder="Agents may push their own feature branches. Always ask me before anything touches production."
              autoCapitalize="sentences"
              autoCorrect="on"
              spellCheck
              disabled={unit.footer.saving}
              onChange={(event) => unit.setForm((prev) => ({ ...prev, toolReviewRules: event.target.value }))}
            />
            <span className="text-xs leading-relaxed text-chrome">What agents may do automatically vs. ask first. Shared with agents and the reviewer.</span>
          </label>
        </SettingSubGroup>
      ) : null}
    </SettingsSection>
  );
}

function WebAccessBlock() {
  const unit = useSaveUnit({
    derive: deriveWebAccessUnit,
    buildPatch: buildWebAccessPatch,
    restartReason: "Server address"
  });
  const form = unit.form;
  if (!form) return null;
  return (
    <SettingsSection
      title="Web Access"
      restartPill
      rows
      footer={unit.footer}
    >
      <SettingRow
        anchor="web-host"
        label="Listen address"
        description="127.0.0.1 for local only. Use 0.0.0.0 only on a trusted network or behind an authenticated proxy."
      >
        <TextField
          ariaLabel="Listen address"
          value={form.host}
          mono
          onChange={(host) => unit.setForm((prev) => ({ ...prev, host }))}
        />
      </SettingRow>
      <SettingRow anchor="web-port" label="Port" description="Use 0 to pick one automatically.">
        <TextField
          ariaLabel="Port"
          value={form.port}
          mono
          onChange={(port) => unit.setForm((prev) => ({ ...prev, port }))}
        />
      </SettingRow>
    </SettingsSection>
  );
}

/**
 * The database's on-disk size and a manual cleanup trigger.
 *
 * `databaseBytes` / `bytesBefore` / `bytesAfter` are whole-file sizes
 * (page_count * page_size), not a sum over chat content — a VACUUM can move
 * the former but not the latter, so the row is labelled "Database" rather
 * than "Chat history" and the description explains what shrinks it.
 *
 * Cleanup holds bun:sqlite's synchronous lock while it runs, seconds on a
 * large database, stalling every agent on the server and not just this request — the description says so
 * up front, and the button shows a pending state instead of clicking silently.
 *
 * Both halves of that are foreground work, which is why the wait is not the
 * VACUUM's alone: shortening the tool results takes as long as the VACUUM
 * behind it.
 */
function StorageBlock() {
  const [bytes, setBytes] = useState<number | null>(null);
  const [cleaning, setCleaning] = useState(false);
  // What failed (the size read or a cleanup), and the server's text.
  const [error, setError] = useState<{ message: string; detail: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(api.storageStatus);
        const payload = await readJson<StorageStatusResponse>(res);
        // readJson already throws on `{ ok: false }`, so this branch is
        // unreachable at runtime — it only narrows the union for the compiler.
        if ("error" in payload) throw new Error(payload.error);
        if (!cancelled) setBytes(payload.databaseBytes);
      } catch (err) {
        if (!cancelled) setError({ message: "Couldn't read the database size.", detail: errorText(err) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const cleanup = async () => {
    setCleaning(true);
    setError(null);
    try {
      // No body to send; the header is what forces a CORS preflight, which is
      // what stops a page the user happens to be visiting from firing this.
      // The server rejects the request without it.
      const res = await fetch(api.storageCleanup, {
        method: "POST",
        headers: { "content-type": "application/json" }
      });
      const payload = await readJson<StorageCleanupResponse>(res);
      if ("error" in payload) throw new Error(payload.error);
      setBytes(payload.bytesAfter);
    } catch (err) {
      setError({ message: "Couldn't clean up the database.", detail: errorText(err) });
    } finally {
      setCleaning(false);
    }
  };

  // "Calculating size…" next to an error hint reads as still-loading, and the
  // GET is never retried, so it would say that forever.
  const sizeText = bytes !== null
    ? `${formatMegabytes(bytes)} stored.`
    : error ? "Size unavailable." : "Calculating size…";

  return (
    <SettingsSection title="Storage" rows>
      <SettingRow
        anchor="storage-cleanup"
        label="Database"
        description={`${sizeText} Trims old tool outputs and pauses agents for ~20s.`}
        hint={error ? <InlineError detail={error.detail}>{error.message}</InlineError> : undefined}
        fit="auto"
      >
        <Button variant="outline" size="xs" disabled={cleaning} onClick={() => void cleanup()}>
          {cleaning ? "Cleaning up…" : "Clean up now"}
        </Button>
      </SettingRow>
    </SettingsSection>
  );
}

function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function BackgroundTasksBlock() {
  const unit = useSaveUnit({ derive: deriveBackgroundTasksUnit, buildPatch: buildBackgroundTasksPatch });
  const form = unit.form;
  if (!form) return null;
  return (
    <SettingsSection title="Background tasks" rows footer={unit.footer}>
      <SettingRow
        anchor="schedules-enabled"
        label="Run scheduled checks"
        description="Run duty checks on schedule. Turn off to pause all."
        fit="auto"
      >
        <Switch
          aria-label="Run scheduled checks"
          checked={form.schedulesEnabled}
          disabled={unit.footer.saving}
          onCheckedChange={(schedulesEnabled) => unit.setForm((prev) => ({ ...prev, schedulesEnabled }))}
        />
      </SettingRow>
      <SettingRow
        anchor="dream-enabled"
        label="Dream maintenance"
        description="Merges and prunes memories after 1h idle, at most every 6h per scope."
        fit="auto"
      >
        <div className="flex items-center gap-2.5 pointer-coarse:gap-3">
          <Button variant="outline" size="xs" asChild>
            <NavButton to="/memory?view=activity">
              <span>View history</span>
              <ArrowUpRight className="ml-0.5 size-3.5" />
            </NavButton>
          </Button>
          <Switch
            aria-label="Enable dream maintenance"
            checked={form.dreamEnabled}
            disabled={unit.footer.saving}
            onCheckedChange={(dreamEnabled) => unit.setForm((prev) => ({ ...prev, dreamEnabled }))}
          />
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

function TokenCountField({
  id,
  name,
  ariaLabel,
  resetAriaLabel,
  value,
  defaultValue,
  check,
  showError,
  disabled,
  onChange
}: {
  id: string;
  /** Names the hint and error ids and the Reset button. */
  name: "threshold" | "idle-min-tokens";
  ariaLabel?: string;
  resetAriaLabel?: string;
  value: string;
  defaultValue: number;
  /** The field's rule: why `raw` is refused, or "" — the same one Save uses. */
  check: (raw: string) => string;
  showError: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // Where the selection stood in the grouped value when focus arrived. The
  // swap to plain digits resets it (a value set on a focused input puts the
  // caret at the end), so Tab's select-all was lost and typing appended:
  // 170000250000, which no rule refuses. Put back after the swap.
  const selectionAtFocus = useRef<{ all: boolean; digitsBefore: number } | null>(null);
  useLayoutEffect(() => {
    const at = selectionAtFocus.current;
    const el = input.current;
    selectionAtFocus.current = null;
    if (!editing || !at || !el || document.activeElement !== el) return;
    if (at.all) {
      el.select();
      return;
    }
    let caret = 0;
    for (let digits = 0; caret < el.value.length && digits < at.digitsBefore; caret++) {
      if (/\d/.test(el.value[caret]!)) digits++;
    }
    el.setSelectionRange(caret, caret);
  }, [editing]);
  const refusal = check(value);
  const error = showError ? refusal : "";
  const count = refusal ? null : Number(tokenDigits(value));
  return (
    <div>
      <div
        className="flex h-9 items-center overflow-hidden rounded-md border border-border bg-background focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/20 data-[invalid=true]:border-destructive"
        data-invalid={Boolean(error) || undefined}
      >
        <input
          ref={input}
          id={id}
          aria-label={ariaLabel}
          className="h-full min-w-0 flex-1 bg-transparent px-3 text-[13px] tabular-nums outline-none disabled:cursor-not-allowed disabled:opacity-50"
          aria-describedby={`${name}-hint ${name}-error`}
          aria-invalid={Boolean(error)}
          inputMode="numeric"
          autoComplete="off"
          spellCheck={false}
          value={editing || count === null ? value : count.toLocaleString("en-US")}
          disabled={disabled}
          onFocus={(event) => {
            const el = event.currentTarget;
            const start = el.selectionStart ?? el.value.length;
            const end = el.selectionEnd ?? start;
            selectionAtFocus.current = {
              all: el.value.length > 0 && start === 0 && end === el.value.length,
              digitsBefore: el.value.slice(0, start).replace(/\D/g, "").length
            };
            setEditing(true);
          }}
          onBlur={() => {
            setEditing(false);
            if (count !== null && String(count) !== value) onChange(String(count));
          }}
          onChange={(event) => onChange(event.target.value)}
        />
        <span className="border-l border-border px-2.5 text-xs text-chrome">tokens</span>
      </div>
      <div id={`${name}-hint`} className="mt-1.5 flex items-center justify-between gap-3 text-xs text-chrome pointer-coarse:mt-4">
        <span>Default: {defaultValue.toLocaleString("en-US")}</span>
        <button
          type="button"
          className="hit relative inline-flex items-center gap-1 text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
          aria-label={resetAriaLabel ?? `Reset ${name} to default`}
          disabled={disabled || count === defaultValue}
          onClick={() => onChange(String(defaultValue))}
        >
          <RotateCcw className="h-3 w-3" />
          <span>Reset</span>
        </button>
      </div>
      <p id={`${name}-error`} className="mt-1.5 text-xs text-destructive empty:hidden" role="status">
        {error}
      </p>
    </div>
  );
}
