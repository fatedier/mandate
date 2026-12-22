import { create } from "zustand";
import { api } from "@/lib/api-paths";
import type {
  LearnedSkillsResponse,
  LearnedSkillSummaryDto,
  SkillsResponse,
  SkillSummaryDto
} from "@shared/api-contracts";

export type MentionSkillScope = "personal" | "manager" | "worker";

/** Mirrors `SkillRegistry.reads(scope, entry)` on the server: the personal
 *  agent also reads non-built-in manager skills. */
export function fileSkillReadable(skill: SkillSummaryDto, scope: MentionSkillScope): boolean {
  return skill.scope.includes(scope) || (scope === "personal" && skill.source !== "builtin" && skill.scope.includes("manager"));
}

const CACHE_TTL_MS = 30_000;
const ALL_LEARNED_SKILLS_URL = api.learnedSkills(new URLSearchParams());

interface SkillMentionsState {
  fileSkills: SkillSummaryDto[];
  learnedSkills: LearnedSkillSummaryDto[];
  loaded: boolean;
  fetchedAt: number;
  ensureLoaded: (force?: boolean) => void;
}

let inflight: Promise<void> | null = null;
let resetGen = 0;

export const useSkillMentionsStore = create<SkillMentionsState>((set, get) => ({
  fileSkills: [],
  learnedSkills: [],
  loaded: false,
  fetchedAt: 0,
  ensureLoaded: (force = false) => {
    const state = get();
    if (!force && state.loaded && Date.now() - state.fetchedAt < CACHE_TTL_MS) return;
    if (inflight) return;
    const gen = resetGen;
    inflight = (async () => {
      try {
        const [fileRes, learnedRes] = await Promise.allSettled([
          fetch(api.skills).then((r) => (r.ok ? (r.json() as Promise<Partial<SkillsResponse>>) : null)),
          fetch(ALL_LEARNED_SKILLS_URL).then((r) => (r.ok ? (r.json() as Promise<Partial<LearnedSkillsResponse>>) : null))
        ]);
        if (gen !== resetGen) return;
        const fileOk = fileRes.status === "fulfilled" && Array.isArray(fileRes.value?.skills);
        const learnedOk = learnedRes.status === "fulfilled" && Array.isArray(learnedRes.value?.skills);
        const fileSkills = fileOk ? fileRes.value!.skills! : get().fileSkills;
        const learnedSkills = learnedOk ? learnedRes.value!.skills! : get().learnedSkills;
        // Only cache the timestamp when at least one endpoint answered so a
        // transient network failure retries the next time `@` opens.
        set({
          fileSkills,
          learnedSkills,
          loaded: true,
          fetchedAt: fileOk || learnedOk ? Date.now() : 0
        });
      } catch {
        if (gen !== resetGen) return;
        set((curr) => ({ ...curr, loaded: true, fetchedAt: 0 }));
      } finally {
        if (gen === resetGen) inflight = null;
      }
    })();
  }
}));

// Re-validate cached skills after an SSE reconnect in case skills were added,
// edited, or archived while this window was away.
if (typeof window !== "undefined") {
  window.addEventListener("mandate:sse-open", () => {
    const state = useSkillMentionsStore.getState();
    if (state.loaded) {
      useSkillMentionsStore.setState({ fetchedAt: 0 });
      state.ensureLoaded(true);
    }
  });
}

/** Clears cached skills between tests so no test leaks into the next. */
export function resetSkillMentions(): void {
  resetGen += 1;
  inflight = null;
  useSkillMentionsStore.setState({ fileSkills: [], learnedSkills: [], loaded: false, fetchedAt: 0 });
}
