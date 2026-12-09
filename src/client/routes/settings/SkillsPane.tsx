import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Plus, RefreshCw, X } from "lucide-react";
import { NavButton } from "@/components/NavButton";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ViewState";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api-paths";
import { cn } from "@/lib/utils";
import { SettingsSection } from "./SettingsSection";
import { SettingRow } from "./SettingRow";
import { TextField } from "./settings-fields";
import { SettingsConfigContext, useSaveUnit } from "./settings-config";
import type { SkillsResponse, SkillSummaryDto } from "@shared/api-contracts";
import { errorText } from "@shared/error-text";

/** Skills pane: installed registry listing plus editable extra skill directories. */
export function SkillsPane() {
  const settingsStore = useContext(SettingsConfigContext);
  const [skills, setSkills] = useState<SkillSummaryDto[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>("");
  const abortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (force = false) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    try {
      const url = force ? api.skillsRefresh : api.skills;
      const res = await fetch(url, {
        method: force ? "POST" : "GET",
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = (await res.json()) as SkillsResponse;
      setSkills(payload.skills);
      setError("");
    } catch (err) {
      if ((err as Error)?.name === "AbortError") return;
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);

  const savedExtraDirsKey = settingsStore?.config
    ? JSON.stringify(settingsStore.config.skills?.extraDirs ?? [])
    : null;
  const prevExtraDirsKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (savedExtraDirsKey === null) return;
    if (prevExtraDirsKeyRef.current === null) {
      prevExtraDirsKeyRef.current = savedExtraDirsKey;
      return;
    }
    if (prevExtraDirsKeyRef.current !== savedExtraDirsKey) {
      prevExtraDirsKeyRef.current = savedExtraDirsKey;
      void load(true);
    }
  }, [savedExtraDirsKey, load]);

  if (error) {
    return <InlineError detail={error} onRetry={() => void load()}>Couldn't load skills.</InlineError>;
  }

  if (skills === null) return <SkillsSkeleton />;

  return (
    <div className="flex flex-col gap-4">
      <SettingsSection
        title="Installed skills"
        description={
          skills.length === 0
            ? "None loaded."
            : `${skills.length} skill${skills.length === 1 ? "" : "s"} available to agents.`
        }
        rows
        headerSlot={
          <Button variant="outline" size="xs" onClick={() => void load(true)} disabled={loading}>
            <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
            <span className="ml-1.5">Rescan</span>
          </Button>
        }
      >
        {skills.length === 0 ? (
          <div className="px-4 py-6 text-center text-sm text-muted-foreground">
            No skills loaded.
          </div>
        ) : (
          skills.map((skill) => <SkillRow key={skill.name} skill={skill} />)
        )}
      </SettingsSection>

      {settingsStore && <ExtraSkillDirsBlock />}

      <p className="px-1 text-2xs leading-relaxed text-chrome">
        Drop your own in{" "}
        <code className="font-mono text-muted-foreground">~/.mandate/skills/&lt;name&gt;/SKILL.md</code>.
        The registry rescans every 5 minutes. A user skill sharing a built-in&apos;s name overrides
        it.
      </p>
      <p className="px-1 text-2xs leading-relaxed text-chrome">
        Skills agents learn are on the{" "}
        <NavButton to="/memory?view=skills" className="inline text-muted-foreground underline underline-offset-2 hover:text-foreground">Memory page, under Skills</NavButton>.
      </p>
    </div>
  );
}

function ExtraSkillDirsBlock() {
  const [draftDir, setDraftDir] = useState("");
  const unit = useSaveUnit({
    derive: (config) => ({ extraDirs: [...(config.skills?.extraDirs ?? [])] }),
    buildPatch: (form) => ({ skills: { extraDirs: form.extraDirs } })
  });
  const form = unit.form;
  if (!form) return null;

  const addDraft = () => {
    const trimmed = draftDir.trim();
    if (!trimmed) return;
    unit.setForm((prev) => (
      prev.extraDirs.includes(trimmed)
        ? prev
        : { extraDirs: [...prev.extraDirs, trimmed] }
    ));
    setDraftDir("");
  };

  return (
    <SettingsSection
      title="Extra directories"
      description="Additional folders scanned for SKILL.md files. Supports ~/ and absolute paths."
      rows
      footer={unit.footer}
    >
      <SettingRow
        anchor="skills-extra-dirs"
        label="Directories"
        description="Saving rescans the skill registry immediately."
        stacked
      >
        <div className="flex flex-col gap-2">
          {form.extraDirs.length > 0 && (
            <ul className="flex flex-col gap-1.5">
              {form.extraDirs.map((dir) => (
                <li
                  key={dir}
                  className="flex items-center justify-between gap-2 rounded-md border border-border-soft bg-background px-3 py-1.5 text-xs"
                >
                  <span className="min-w-0 truncate font-mono text-foreground" title={dir}>{dir}</span>
                  <button
                    type="button"
                    className="hit relative shrink-0 rounded-xs p-0.5 text-chrome hover:text-foreground"
                    aria-label={`Remove ${dir}`}
                    disabled={unit.footer.saving}
                    onClick={() => unit.setForm((prev) => ({ extraDirs: prev.extraDirs.filter((item) => item !== dir) }))}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <TextField
                ariaLabel="Extra skill directory"
                value={draftDir}
                placeholder="~/team-skills"
                mono
                disabled={unit.footer.saving}
                onChange={setDraftDir}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addDraft();
                  }
                }}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={unit.footer.saving || !draftDir.trim()}
              onClick={addDraft}
            >
              <Plus className="h-3.5 w-3.5" />
              <span className="ml-1">Add</span>
            </Button>
          </div>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

/**
 * The source path is the row's tooltip, not a line of its own: it is
 * near-identical down the whole list and three times the length of the name,
 * so shown under every row it would read as the primary content while being
 * the least distinguishing field.
 */
function SkillRow({ skill }: { skill: SkillSummaryDto }) {
  return (
    <div className="px-4 py-2.5" title={skill.sourcePath}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate font-mono text-xs font-medium">{skill.name}</span>
        <SourceBadge source={skill.source} />
        <div className="flex-1" />
        <span className="shrink-0 text-2xs text-chrome">{skill.scope.join(", ")}</span>
      </div>
      <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
        {skill.description}
      </p>
    </div>
  );
}

/** The registry's source identifiers, said as words. */
const SOURCE_LABEL: Record<SkillSummaryDto["source"], string> = {
  builtin: "Built-in",
  user: "User",
  extra: "Extra"
};

function SourceBadge({ source }: { source: SkillSummaryDto["source"] }) {
  // Built-in is the default and by far the most common — it gets no colour, so
  // the badges that do stand for something you did.
  const cls = {
    builtin: "border-border-soft text-chrome",
    user: "border-phase-done/40 text-phase-done bg-phase-done/5",
    extra: "border-status-review/40 text-status-review bg-status-review/5"
  }[source];
  return (
    <span
      data-slot="skill-source"
      className={cn(
        "inline-flex shrink-0 items-center rounded-xs border px-1.5 text-2xs font-medium",
        cls
      )}
    >
      {SOURCE_LABEL[source]}
    </span>
  );
}

function SkillsSkeleton() {
  return (
    <div className="overflow-hidden rounded-lg border border-border-soft bg-panel">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-7 w-20" />
      </div>
      <div className="divide-y divide-border-soft border-t border-border-soft">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="flex flex-col gap-2 px-4 py-3">
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-3 w-full max-w-md" />
          </div>
        ))}
      </div>
    </div>
  );
}
