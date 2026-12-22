import { useRef, useState, type KeyboardEvent } from "react";
import { NavButton } from "@/components/NavButton";
import { ArrowLeft, ArrowRight, Mic } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ViewState";
import { useApi } from "@/hooks/useApi";
import { api } from "@/lib/api-paths";
import { DISABLE_TEXT_ASSIST_PROPS } from "@/lib/input-assist";
import { withTmuxInstallHint } from "@/lib/tmux-install";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useProjectsStore } from "@/store/projects";
import type { CreateProjectResponse } from "@shared/api-contracts";
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  PERSONAL_AGENT_NAME_MAX,
  normalizePersonalAgentName
} from "@shared/personal-agent-name";

const INPUT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20";

export interface NameAgentDraft {
  name: string;
  projectOpen: boolean;
  projectName: string;
  workingDir: string;
  projectCreated: boolean;
}

/** Step 2 of first-run onboarding (and the sole step when a model is already
 *  configured): name the personal agent, optionally connect a project folder,
 *  and enter chat. */
export function NameAgentStep({
  voiceConfigured,
  hasProjects,
  tmuxReady = true,
  draft,
  setDraft,
  onBack,
  onProjectCreated,
  onCompleted
}: {
  voiceConfigured: boolean;
  hasProjects: boolean;
  tmuxReady?: boolean;
  draft: NameAgentDraft;
  setDraft: (updater: NameAgentDraft | ((current: NameAgentDraft) => NameAgentDraft)) => void;
  onBack?: () => void;
  onProjectCreated?: () => void;
  onCompleted?: () => void;
}) {
  const saveName = usePersonalAgentStore((s) => s.saveName);
  const request = useApi();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ text: string; detail?: string } | null>(null);
  const nameComposingRef = useRef(false);

  const { name, projectOpen, projectName, workingDir, projectCreated } = draft;
  const chosen = normalizePersonalAgentName(name) || DEFAULT_PERSONAL_AGENT_NAME;
  const trimmedProjectName = projectName.trim();
  const trimmedWorkingDir = workingDir.trim();
  const showProjectCard = !hasProjects && !projectCreated;
  const canAddProject = showProjectCard && tmuxReady;
  const hasPartialProject = canAddProject && projectOpen && Boolean(trimmedProjectName || trimmedWorkingDir);
  const willAddProject = canAddProject && projectOpen && Boolean(trimmedProjectName && trimmedWorkingDir);
  const usesTildePath = trimmedWorkingDir === "~" || trimmedWorkingDir.startsWith("~/");

  const start = async () => {
    setError(null);
    if (canAddProject && hasPartialProject && (!trimmedProjectName || !trimmedWorkingDir)) {
      setError({ text: "Enter both a project name and working directory, or hide the optional project section." });
      return;
    }
    setSaving(true);
    try {
      if (willAddProject) {
        const created = await request<CreateProjectResponse>("POST", api.projects, {
          name: trimmedProjectName,
          workingDir: trimmedWorkingDir
        });
        const projectError = created && "error" in created ? created.error : undefined;
        if (!created || projectError) {
          setError({
            text: "Couldn't add the project.",
            detail: projectError ? withTmuxInstallHint(projectError) : "Request failed"
          });
          return;
        }
        if ("id" in created && typeof created.id === "string") {
          useProjectsStore.getState().addProject({ ...created, workers: [], tmuxStatus: "alive" });
        }
        setDraft((current) => ({ ...current, projectCreated: true }));
        onProjectCreated?.();
      }
      const result = await saveName(chosen);
      if ("error" in result) {
        setError({ text: "Couldn't save the name.", detail: result.error });
        return;
      }
      onCompleted?.();
    } finally {
      setSaving(false);
    }
  };

  const handleFieldEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (nameComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && !saving) {
      event.preventDefault();
      void start();
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground text-balance">Hi, I'm {chosen}.</h1>
        <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
          Your personal agent coordinates threads, workers, tasks, and notes.
        </p>
      </div>

      <div className="flex flex-col gap-1.5 rounded-xl border border-border-soft bg-panel p-4">
        <label htmlFor="personal-agent-name" className="text-xs font-medium text-foreground">
          What should I be called?
        </label>
        <input
          id="personal-agent-name"
          value={name}
          maxLength={PERSONAL_AGENT_NAME_MAX}
          placeholder={DEFAULT_PERSONAL_AGENT_NAME}
          onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          onCompositionStart={() => { nameComposingRef.current = true; }}
          onCompositionEnd={() => { nameComposingRef.current = false; }}
          onKeyDown={handleFieldEnter}
          className={INPUT_CLASS}
        />
        <span className="text-xs text-muted-foreground">You can change this later in Settings.</span>
      </div>

      {showProjectCard ? (
        <div data-slot="onboarding-project-card" className="flex flex-col gap-3 rounded-xl border border-border-soft bg-panel p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-medium text-foreground">
              Add a project <span className="ml-1 text-xs font-normal text-muted-foreground">Optional</span>
            </div>
            {tmuxReady ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setDraft((current) => ({ ...current, projectOpen: !current.projectOpen }))}
              >
                {projectOpen ? "Hide" : "+ Add folder"}
              </Button>
            ) : null}
          </div>
          {!tmuxReady ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Install tmux and click Re-check above to add a folder now — or start chatting and add projects later.
            </p>
          ) : !projectOpen ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Connect a local working directory so coding workers can read files and run commands there. You can also add projects later from Projects.
            </p>
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="onboarding-project-name" className="text-xs font-medium text-foreground">
                    Project name
                  </label>
                  <input
                    id="onboarding-project-name"
                    value={projectName}
                    placeholder="My App"
                    onChange={(event) => setDraft((current) => ({ ...current, projectName: event.target.value }))}
                    onCompositionStart={() => { nameComposingRef.current = true; }}
                    onCompositionEnd={() => { nameComposingRef.current = false; }}
                    onKeyDown={handleFieldEnter}
                    className={INPUT_CLASS}
                    {...DISABLE_TEXT_ASSIST_PROPS}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor="onboarding-project-dir" className="text-xs font-medium text-foreground">
                    Working directory
                  </label>
                  <input
                    id="onboarding-project-dir"
                    value={workingDir}
                    placeholder="~/projects/my-app or /path/to/repo"
                    onChange={(event) => setDraft((current) => ({ ...current, workingDir: event.target.value }))}
                    onCompositionStart={() => { nameComposingRef.current = true; }}
                    onCompositionEnd={() => { nameComposingRef.current = false; }}
                    onKeyDown={handleFieldEnter}
                    className={`${INPUT_CLASS} font-mono`}
                    {...DISABLE_TEXT_ASSIST_PROPS}
                  />
                </div>
              </div>
              <span className="text-xs text-muted-foreground">
                {usesTildePath
                  ? "~ expands to your home directory on the server. Mandate opens a tmux workspace for workers there."
                  : "Mandate opens a tmux workspace for workers in this directory."}
              </span>
            </>
          )}
        </div>
      ) : null}

      {error ? <InlineError detail={error.detail}>{error.text}</InlineError> : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        {onBack ? (
          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onBack}>
            <ArrowLeft className="size-3.5" aria-hidden />
            Back
          </Button>
        ) : (
          <span />
        )}
        <Button
          type="button"
          size="sm"
          data-slot="personal-agent-start"
          disabled={saving}
          onClick={() => void start()}
        >
          {saving ? "Starting…" : willAddProject ? "Add project & start" : "Start chatting"}
          {!saving ? <ArrowRight className="size-3.5" aria-hidden /> : null}
        </Button>
      </div>

      <p data-slot="onboarding-voice-hint" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Mic className="size-3.5 shrink-0" aria-hidden />
        {voiceConfigured ? (
          <span>Voice is ready — press the mic anytime.</span>
        ) : (
          <span>
            Want live voice calls? Set up anytime in{" "}
            <NavButton
              to="/settings?tab=voice"
              className="hit relative inline-flex items-center text-muted-foreground underline underline-offset-2 hover:text-foreground pointer-coarse:min-h-8"
            >
              Settings › Voice
            </NavButton>
            .
          </span>
        )}
      </p>
    </div>
  );
}
