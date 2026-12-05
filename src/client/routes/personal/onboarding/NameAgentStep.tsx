import { useState } from "react";
import { Link } from "react-router";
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

const ABILITIES = [
  "Ask what's going on anywhere: what needs you, or how a worker is doing.",
  "Tell a worker what to do. I'll pass it on and follow up.",
  "Hand me something new. I'll open the right thread and keep you posted."
];

const INPUT_CLASS =
  "h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground outline-none transition-colors focus:border-ring focus:ring-[3px] focus:ring-ring/20 pointer-coarse:h-11";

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

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-foreground text-balance">Hi, I'm {chosen}.</h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          I coordinate your threads, workers, tasks, and notes. Talk or type to me about anything you're working on.
        </p>
      </div>

      <ol className="flex flex-col gap-2 text-sm text-foreground">
        {ABILITIES.map((text, index) => (
          <li key={text} className="flex items-start gap-2.5">
            <span
              aria-hidden
              className="mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-[5px] bg-primary/12 text-2xs font-semibold text-primary"
            >
              {index + 1}
            </span>
            <span>{text}</span>
          </li>
        ))}
      </ol>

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
          className={INPUT_CLASS}
        />
        <span className="text-xs text-faint">You can change this later in Settings.</span>
      </div>

      {showProjectCard ? (
        <div data-slot="onboarding-project-card" className="flex flex-col gap-3 rounded-xl border border-border-soft bg-panel p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-medium text-foreground">
              Add a project <span className="ml-1 text-xs font-normal text-faint">Optional</span>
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
            <p className="text-xs leading-relaxed text-faint">
              Install tmux first to connect a project folder. You can start chatting now and add a project later from Projects.
            </p>
          ) : !projectOpen ? (
            <p className="text-xs leading-relaxed text-faint">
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
                    className={`${INPUT_CLASS} font-mono`}
                    {...DISABLE_TEXT_ASSIST_PROPS}
                  />
                </div>
              </div>
              <span className="text-xs text-faint">
                {usesTildePath
                  ? "~ expands to your home directory on the server. Mandate opens a tmux workspace for workers there."
                  : "Mandate opens a tmux workspace for workers in this directory."}
              </span>
            </>
          )}
        </div>
      ) : null}

      <div className="flex items-center gap-2 rounded-lg border border-border-soft bg-panel px-3 py-2 text-xs text-muted-foreground">
        <Mic className="size-3.5 shrink-0" aria-hidden />
        {voiceConfigured ? (
          <span>Voice is set up. Press the mic to talk.</span>
        ) : (
          <span>
            Voice isn't set up yet. You can enable live voice calls anytime in{" "}
            <Link to="/settings?tab=voice" className="text-foreground underline underline-offset-2">
              Settings › Voice
            </Link>
            .
          </span>
        )}
      </div>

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
    </div>
  );
}
