import { useEffect, useMemo, useState, type ReactNode } from "react";
import { BookOpen, ChevronRight, FileText, ListChecks, MessageSquare, Sparkles } from "lucide-react";
import { useTaskBoardStore } from "@/store/task-board";
import { TaskStatusContextMenuItems } from "@/routes/task-board/TaskStatusContextMenuItems";
import { TaskStatusIcon } from "@/routes/task-board/TaskStatusIcon";
import { taskHref } from "@/routes/task-board/task-links";
import { isOpen } from "@/routes/task-board/task-format";
import { useOpenTask } from "@/routes/task-board/task-open";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useCanvasTitles } from "@/store/canvas-titles";
import { fileSkillReadable, useSkillMentionsStore, type MentionSkillScope } from "@/store/skill-mentions";
import { useThreadDots } from "@/hooks/useThreadDots";
import { ThreadStateMark } from "@/shell/ThreadStateMark";
import { formatRelativeTime } from "@/lib/format";
import { threadHref } from "@/lib/worker-href";
import { api } from "@/lib/api-paths";
import { cn } from "@/lib/utils";
import { personalAgentLabel } from "@/lib/personal-agent-label";
import { useOpenCanvas } from "@/routes/canvas/canvas-opener";
import { mentionLabel, type Mention } from "@shared/mentions";
import type { CanvasMentionsResponse, LearnedSkillSummaryDto, SkillSummaryDto } from "@shared/api-contracts";
import { CanvasIcon, CanvasOption, HighlightedText, MentionTitle } from "./MentionCanvas";
import { usePinyinMatch } from "@/lib/pinyin";
import { titleHit } from "@shared/title-match";

export type { MentionSkillScope };

/** One thing an @ can name, as the composer's list shows it. */
export interface MentionOption {
  mention: Mention;
  content: ReactNode;
}

/** One selectable row in the @ popover: either a concrete mention to insert,
 *  or a category drill-down row (Level-1 category entry, category keyword
 *  shortcut, or "See all N in <Category>"). */
export type MentionMenuItem =
  | { type: "mention"; key: string; mention: Mention; content: ReactNode; attributes?: Record<`data-${string}`, string> }
  | { type: "category"; key: string; kind: string; clearQuery: boolean; sig: string; content: ReactNode; attributes?: Record<`data-${string}`, string> };

/** What a sent mention's tag does: where it leads, how a click opens it
 *  (left to the link when absent), and the mark before its words ("@" when
 *  absent). */
export interface MentionTagTarget {
  href: string;
  open?: () => void;
  icon?: ReactNode;
}

/** Category metadata for a source shown in the Level-1 @ submenu. */
interface MentionCategoryMeta {
  subtitle: string;
  icon: ReactNode;
  keywords: readonly string[];
}

interface MentionSourceAnswer {
  options: MentionOption[];
  total: number;
  /** Unfiltered item count in this source when known (used for Level-1 badges
   *  and category shortcuts while typing). */
  available?: number;
  ready?: boolean;
}

/** A kind of thing an @ can name: its group in the list, what it offers for
 *  a query (at most `limit`, how many there are in all, and `ready: false`
 *  while its answer for that query is still on its way), and what a sent
 *  mention of it does (null: it is gone, the tag is words). Both are hooks,
 *  called on every render of whatever shows them; with no query (no @ being
 *  typed) the options hook offers nothing and follows no store. A kind added
 *  later is one source here (and its entry on the server). */
export interface MentionSource {
  kind: string;
  heading: string;
  category?: MentionCategoryMeta;
  useOptions(query: string | null, excludeId: string | null, limit: number, context: MentionContext): MentionSourceAnswer;
  useTag(id: string): MentionTagTarget | null;
  /** The mention a chip of it gives a composer (its menu's Mention): what
   *  the list would write for it, or null where the list would not offer it
   *  (gone, or the conversation the composer is in). Pass `enabled = false`
   *  where no composer can accept mentions so passive lookups avoid eager
   *  network fetches. Absent: a chip of the kind offers none. */
  useMention?(id: string, excludeId: string | null, enabled?: boolean): Mention | null;
  /** Bookmark kind for a chip's context menu when the resource exists. */
  bookmarkKind?: "task" | "thread" | "canvas";
  /** Whether the resource still exists (used when `useMention` may return null
   *  for valid bookmarkable items such as archived or current threads). When
   *  omitted, `useMention(...) !== null` determines existence. */
  useExists?(id: string): boolean;
  /** Optional extra items rendered inside a chip's context menu after Mention,
   *  Open, and Bookmark (only mounted while the menu is open). */
  MenuItems?(props: { id: string }): ReactNode;
}

/** Where the @ is typed: a task's comment box offers the personal agent too,
 *  a worker's chat offers only skills scoped to that worker, and other chats
 *  filter skills to their scope. */
export interface MentionContext {
  agent: boolean;
  skillScope?: MentionSkillScope;
  projectId?: string | null;
  skillsOnly?: boolean;
}

/** How many of each kind a bare @ or global search shows, and how many a
 *  Level-2 category submenu shows. */
const BARE_LIMIT = 4;
const TYPED_LIMIT = 4;
const CATEGORY_LIMIT = 50;
/** How long the list keeps what it showed while a group's answer for what was
 *  typed is on its way: the list changes once per keystroke, not twice. */
const SETTLE_MS = 300;

const NO_THREADS: ReadonlyMap<string, never> = new Map<string, never>();
const NO_FILE_SKILLS: readonly SkillSummaryDto[] = [];
const NO_LEARNED_SKILLS: readonly LearnedSkillSummaryDto[] = [];
const NOTHING: MentionSourceAnswer = { options: [], total: 0 };

/** Skills readable in the current conversation scope: user/extra/learned skills
 *  first (most-used first), then built-in skills; file skills win on name
 *  collision. Matches name, description, and source badge (including pinyin). */
function useSkillMentionOptions(
  query: string | null,
  _excludeId: string | null,
  limit: number,
  context: MentionContext
): MentionSourceAnswer {
  const fileSkills = useSkillMentionsStore((s) => (query === null ? NO_FILE_SKILLS : s.fileSkills));
  const learnedSkills = useSkillMentionsStore((s) => (query === null ? NO_LEARNED_SKILLS : s.learnedSkills));
  const loaded = useSkillMentionsStore((s) => (query === null ? false : s.loaded));
  const pinyin = usePinyinMatch(query !== null);
  useEffect(() => {
    if (query !== null) useSkillMentionsStore.getState().ensureLoaded();
  }, [query]);
  const skillScope: MentionSkillScope = context.skillScope ?? "manager";
  const projectId = context.projectId ?? null;
  return useMemo(() => {
    if (query === null || !loaded) return NOTHING;
    const allFileNames = new Set(fileSkills.map((s) => s.name));
    type SkillItem = {
      name: string;
      description: string;
      badge: string;
      learned: boolean;
      tier: number;
      uses30: number;
      lastUsedAt: string;
    };
    const visible: SkillItem[] = [];
    for (const s of fileSkills) {
      if (!fileSkillReadable(s, skillScope)) continue;
      visible.push({
        name: s.name,
        description: s.description,
        badge: s.source === "builtin" ? "Built-in" : s.source === "extra" ? "Extra" : "User",
        learned: false,
        tier: s.source === "builtin" ? 1 : 0,
        uses30: 0,
        lastUsedAt: ""
      });
    }
    for (const s of learnedSkills) {
      if (s.status !== "available" || allFileNames.has(s.name)) continue;
      if (skillScope === "worker" && s.scope === "project" && (!projectId || s.projectId !== projectId)) continue;
      visible.push({
        name: s.name,
        description: s.description,
        badge: s.scope === "project" ? (s.projectName ? `Learned · ${s.projectName}` : "Learned · Project") : "Learned · Global",
        learned: true,
        tier: 0,
        uses30: s.uses30,
        lastUsedAt: s.lastUsedAt ?? ""
      });
    }
    const matching = visible.flatMap((item) => {
      if (query === "") {
        return [{ item, matchBucket: 0, rank: 0, nameMarks: [] as number[], descMarks: [] as number[] }];
      }
      const nameHit = titleHit(item.name, query, pinyin);
      const descHit = titleHit(item.description, query, pinyin);
      const badgeHit = titleHit(item.badge, query, pinyin);
      if (!nameHit && !descHit && !badgeHit) return [];
      const matchBucket = nameHit ? 0 : descHit ? 1 : 2;
      const rank = (nameHit ?? descHit ?? badgeHit)!.rank;
      return [{ item, matchBucket, rank, nameMarks: nameHit?.marks ?? [], descMarks: descHit?.marks ?? [] }];
    }).sort((a, b) =>
      a.matchBucket - b.matchBucket ||
      a.rank - b.rank ||
      a.item.tier - b.item.tier ||
      b.item.uses30 - a.item.uses30 ||
      b.item.lastUsedAt.localeCompare(a.item.lastUsedAt) ||
      a.item.name.localeCompare(b.item.name)
    );
    return {
      total: matching.length,
      available: visible.length,
      options: matching.slice(0, limit).map(({ item, nameMarks, descMarks }) => ({
        mention: { kind: "skill", id: item.name, label: mentionLabel(item.name) },
        content: (
          <>
            <BookOpen aria-hidden className="size-3.5 shrink-0 text-primary-soft" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <MentionTitle title={item.name} marks={nameMarks} className="font-mono" />
              {item.description && (
                <span data-slot="mention-desc" className="truncate text-2xs text-muted-foreground">
                  <HighlightedText text={item.description} marks={descMarks} />
                </span>
              )}
            </div>
            <span
              data-slot="mention-meta"
              className={cn(
                "max-w-[40%] shrink-0 truncate rounded px-1.5 py-0.5 text-[10px]",
                item.learned ? "bg-primary-soft/12 text-primary-soft" : "bg-muted text-faint"
              )}
            >
              {item.badge}
            </span>
          </>
        )
      }))
    };
  }, [fileSkills, learnedSkills, loaded, query, limit, skillScope, projectId, pinyin]);
}

const SKILL_TAG_ICON = <BookOpen aria-hidden className="mr-0.5 inline size-3 align-[-0.1em] text-primary-soft" />;

/** A skill tag opens Settings → Skills for file skills, or Memory → Skills
 *  deep-linked to that skill's detail for learned skills. Gone skills render
 *  as plain words once the skill lists have loaded. */
function useSkillMentionTag(id: string): MentionTagTarget | null {
  const file = useSkillMentionsStore((s) => s.fileSkills.find((sk) => sk.name === id) ?? null);
  const learned = useSkillMentionsStore((s) => s.learnedSkills.find((sk) => sk.name === id) ?? null);
  const loaded = useSkillMentionsStore((s) => s.loaded);
  useEffect(() => {
    useSkillMentionsStore.getState().ensureLoaded();
  }, []);
  if (file) return { href: "/settings?tab=skills", icon: SKILL_TAG_ICON };
  if (learned) return { href: `/memory?view=skills&skill=${encodeURIComponent(learned.id)}`, icon: SKILL_TAG_ICON };
  if (!loaded) return { href: "/memory?view=skills", icon: SKILL_TAG_ICON };
  return null;
}

function useSkillMention(id: string, _excludeId: string | null, enabled = true): Mention | null {
  const known = useSkillMentionsStore((s) =>
    enabled
      ? s.fileSkills.some((sk) => sk.name === id) || s.learnedSkills.some((sk) => sk.name === id && sk.status === "available")
      : false
  );
  useEffect(() => {
    if (enabled) useSkillMentionsStore.getState().ensureLoaded();
  }, [enabled]);
  return useMemo(() => (known ? { kind: "skill", id, label: mentionLabel(id) } : null), [id, known]);
}

/** Open threads (the store's list holds no archived one) whose title answers
 *  the query (titleHit: holding it, or a Chinese title by its pinyin), those
 *  holding it first, each part by newest activity, each with the sidebar's
 *  state mark and what answered marked; never the conversation typed in. Its
 *  label is the title on one line, as the server keeps it. */
function useThreadMentionOptions(query: string | null, excludeId: string | null, limit: number): MentionSourceAnswer {
  const threads = useManagerThreadsStore((s) => (query === null ? NO_THREADS : s.threads));
  const dots = useThreadDots(query !== null);
  const pinyin = usePinyinMatch(query !== null);
  return useMemo(() => {
    if (query === null) return NOTHING;
    const allOpen = [...threads.values()].filter((t) => t.id !== excludeId);
    const matching = allOpen
      .flatMap((t) => {
        const hit = titleHit(t.title, query, pinyin);
        return hit ? [{ t, hit }] : [];
      })
      .sort((a, b) => a.hit.rank - b.hit.rank || b.t.lastActivityAt.localeCompare(a.t.lastActivityAt));
    return {
      total: matching.length,
      available: allOpen.length,
      options: matching.slice(0, limit).map(({ t, hit }) => ({
        mention: { kind: "thread", id: t.id, label: mentionLabel(t.title) },
        content: (
          <>
            <ThreadStateMark dot={dots.get(t.id) ?? "idle"} />
            <MentionTitle title={t.title} marks={hit.marks} />
            <span data-slot="mention-meta" className="shrink-0 text-2xs text-faint tabular-nums">{formatRelativeTime(t.lastActivityAt)}</span>
          </>
        )
      }))
    };
  }, [threads, dots, query, excludeId, limit, pinyin]);
}

/** An open thread, as the list offers it: not the conversation typed in. */
function useThreadMention(id: string, excludeId: string | null): Mention | null {
  const title = useManagerThreadsStore((s) => s.threads.get(id)?.title ?? null);
  return useMemo(() => (title === null || id === excludeId ? null : { kind: "thread", id, label: mentionLabel(title) }), [id, excludeId, title]);
}

/** A thread open or archived leads to its page; one gone leads nowhere. */
function useThreadExists(id: string): boolean {
  return useManagerThreadsStore((s) => s.threads.has(id) || s.archived.some((t) => t.id === id));
}

function useThreadMentionTag(id: string): MentionTagTarget | null {
  const known = useThreadExists(id);
  return known ? { href: threadHref(id) } : null;
}

type CanvasAnswer = { query: string; limit: number } & CanvasMentionsResponse;

/** Canvases whose titles answer the query (holding it, or by pinyin), as
 *  the server finds and orders them (they are many; the page keeps none),
 *  what answered marked. Each says where it came from: its worker, its
 *  thread, or the agent by name. */
function useCanvasMentionOptions(query: string | null, _excludeId: string | null, limit: number): MentionSourceAnswer {
  const [answer, setAnswer] = useState<CanvasAnswer | null>(null);
  const [knownTotal, setKnownTotal] = useState<number | undefined>(undefined);
  const agentName = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const pinyin = usePinyinMatch(query !== null);
  useEffect(() => {
    if (query === null) return;
    let alive = true;
    fetch(api.canvasMentions(query, limit))
      .then((res) => (res.ok ? res.json() as Promise<CanvasMentionsResponse> : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then(
        (body) => {
          if (!alive) return;
          const total = body.total ?? 0;
          setAnswer({ query, limit, canvases: body.canvases ?? [], total });
          if (query === "") setKnownTotal(total);
        },
        // Unread: no canvases are offered for this query.
        () => {
          if (!alive) return;
          setAnswer({ query, limit, canvases: [], total: 0 });
          if (query === "") setKnownTotal(0);
        }
      );
    return () => { alive = false; };
  }, [query, limit]);
  return useMemo(() => {
    if (query === null || answer === null) return NOTHING;
    const current = answer.query === query && answer.limit === limit;
    // While the answer for what was just typed is on its way, the last
    // answer's canvases that still answer are what there is (the list shows
    // them only once it has waited long enough).
    const canvases = current ? answer.canvases : answer.canvases.filter((c) => titleHit(c.title, query, pinyin)).slice(0, limit);
    return {
      ready: current,
      total: current ? answer.total : canvases.length,
      available: query === "" && current ? answer.total : knownTotal,
      options: canvases.map((c) => ({
        mention: { kind: "canvas", id: c.id, label: mentionLabel(c.title) },
        content: <CanvasOption canvas={c} marks={titleHit(c.title, query, pinyin)?.marks ?? []} agentName={agentName} />
      }))
    };
  }, [answer, knownTotal, query, limit, agentName, pinyin]);
}

/** A canvas that is there opens over the page, as a canvas link does, its
 *  kind's icon before its title; one gone since is words. Until its title is
 *  read it is taken as there, a report. */
function useCanvasMentionTag(id: string): MentionTagTarget | null {
  const known = useCanvasTitles((s) => s.titles.get(id));
  useEffect(() => { useCanvasTitles.getState().want(id); }, [id]);
  const openCanvas = useOpenCanvas();
  if (known === null) return null;
  const href = `/canvas/${id}`;
  return {
    href,
    open: () => openCanvas(id, href),
    icon: <CanvasIcon kind={known?.kind ?? "report"} className="mr-0.5 inline size-3 align-[-0.1em] text-chrome" />
  };
}

/** A canvas that is there, once its title is read. When `enabled` is false
 *  (no composer to mention into), skips eager title fetches. */
function useCanvasMention(id: string, _excludeId: string | null, enabled = true): Mention | null {
  const title = useCanvasTitles((s) => (enabled ? s.titles.get(id)?.title ?? null : null));
  useEffect(() => {
    if (enabled) useCanvasTitles.getState().want(id);
  }, [enabled, id]);
  return useMemo(() => (title === null ? null : { kind: "canvas", id, label: mentionLabel(title) }), [id, title]);
}

/** A canvas is bookmarkable unless confirmed gone (`null`). Reads cached
 *  titles passively so named canvas links without a composer never trigger
 *  extra title fetches on mount. */
function useCanvasExists(id: string): boolean {
  return useCanvasTitles((s) => s.titles.get(id) !== null);
}

const NO_TASKS: ReadonlyMap<string, never> = new Map<string, never>();

/** The owner's tasks whose titles answer the query (holding it, or by
 *  pinyin): open ones first, then closed, each part by its latest change;
 *  each with its status. */
function useTaskMentionOptions(query: string | null, _excludeId: string | null, limit: number): MentionSourceAnswer {
  const tasks = useTaskBoardStore((s) => (query === null ? NO_TASKS : s.tasks ?? NO_TASKS));
  const pinyin = usePinyinMatch(query !== null);
  return useMemo(() => {
    if (query === null) return NOTHING;
    const allTasks = [...tasks.values()];
    const matching = allTasks
      .flatMap((t) => {
        const hit = titleHit(t.title, query, pinyin);
        return hit ? [{ t, hit }] : [];
      })
      .sort((a, b) => Number(isOpen(b.t)) - Number(isOpen(a.t)) || a.hit.rank - b.hit.rank || b.t.updatedAt.localeCompare(a.t.updatedAt));
    return {
      total: matching.length,
      available: allTasks.length,
      options: matching.slice(0, limit).map(({ t, hit }) => ({
        mention: { kind: "task", id: t.id, label: mentionLabel(t.title) },
        content: (
          <>
            <TaskStatusIcon status={t.status} />
            <MentionTitle title={t.title} marks={hit.marks} />
          </>
        )
      }))
    };
  }, [tasks, query, limit, pinyin]);
}

/** A task the board has opens where tasks open from here; one deleted for
 *  good is words. Until the board is read it is taken as there. */
function useTaskMentionTag(id: string): MentionTagTarget | null {
  const status = useTaskBoardStore((s) => (s.tasks === null ? "unknown" : s.tasks.get(id)?.status ?? (s.deleted.has(id) ? "deleted" : null)));
  const open = useOpenTask();
  if (status === null) return null;
  return {
    href: taskHref(id),
    open: () => open(id),
    ...(status !== "unknown" && status !== "deleted" ? { icon: <TaskStatusIcon status={status} className="mr-0.5 inline size-3 align-[-0.1em]" /> } : {})
  };
}

/** A task the board has (a deleted one is not on it). */
function useTaskMention(id: string): Mention | null {
  const title = useTaskBoardStore((s) => s.tasks?.get(id)?.title ?? null);
  return useMemo(() => (title === null ? null : { kind: "task", id, label: mentionLabel(title) }), [id, title]);
}

/** The personal agent, by its name, where the @ asks it to act (a task's
 *  comment box); nowhere else. */
function useAgentMentionOptions(query: string | null, _excludeId: string | null, _limit: number, context: MentionContext): MentionSourceAnswer {
  const name = usePersonalAgentStore((s) => personalAgentLabel(s.agent));
  const pinyin = usePinyinMatch(query !== null && context.agent);
  return useMemo(() => {
    if (query === null || !context.agent) return NOTHING;
    const hit = titleHit(name, query, pinyin);
    if (!hit) return NOTHING;
    return {
      total: 1,
      available: 1,
      options: [{
        mention: { kind: "agent", id: "personal", label: mentionLabel(name) },
        content: (
          <>
            <Sparkles aria-hidden className="size-3.5 shrink-0 text-status-review" />
            <MentionTitle title={name} marks={hit.marks} />
          </>
        )
      }]
    };
  }, [name, query, context.agent, pinyin]);
}

function useAgentMentionTag(): MentionTagTarget | null {
  return { href: "/agent" };
}

export const MENTION_SOURCES: readonly MentionSource[] = [
  { kind: "agent", heading: "Personal agent", useOptions: useAgentMentionOptions, useTag: useAgentMentionTag },
  {
    kind: "skill",
    heading: "Skills",
    category: {
      subtitle: "Load a built-in, user, or learned skill",
      icon: <BookOpen aria-hidden className="size-3.5 shrink-0 text-primary-soft" />,
      keywords: ["skills", "skill", "jineng", "技能"]
    },
    useOptions: useSkillMentionOptions,
    useTag: useSkillMentionTag,
    useMention: useSkillMention
  },
  {
    kind: "task",
    heading: "Tasks",
    category: {
      subtitle: "Reference a task from the board",
      icon: <ListChecks aria-hidden className="size-3.5 shrink-0 text-chrome" />,
      keywords: ["tasks", "task", "renwu", "任务"]
    },
    useOptions: useTaskMentionOptions,
    useTag: useTaskMentionTag,
    useMention: useTaskMention,
    bookmarkKind: "task",
    MenuItems: TaskStatusContextMenuItems
  },
  {
    kind: "thread",
    heading: "Threads",
    category: {
      subtitle: "Reference an open manager thread",
      icon: <MessageSquare aria-hidden className="size-3.5 shrink-0 text-chrome" />,
      keywords: ["threads", "thread", "xiancheng", "huihua", "线程", "会话"]
    },
    useOptions: useThreadMentionOptions,
    useTag: useThreadMentionTag,
    useMention: useThreadMention,
    bookmarkKind: "thread",
    useExists: useThreadExists
  },
  {
    kind: "canvas",
    heading: "Canvases",
    category: {
      subtitle: "Reference a report or design canvas",
      icon: <FileText aria-hidden className="size-3.5 shrink-0 text-chrome" />,
      keywords: ["canvases", "canvas", "huabu", "画布"]
    },
    useOptions: useCanvasMentionOptions,
    useTag: useCanvasMentionTag,
    useMention: useCanvasMention,
    bookmarkKind: "canvas",
    useExists: useCanvasExists
  }
];

export function mentionSourceOf(kind: string): MentionSource | undefined {
  return MENTION_SOURCES.find((source) => source.kind === kind);
}

/** Whether a non-empty typed query explicitly targets a category shortcut
 *  (e.g. `@sk`, `@skill`, `@task`, `@thread`, `@canv`, or Chinese names). */
function matchesCategoryKeyword(source: MentionSource, query: string): boolean {
  if (!source.category || !query) return false;
  const q = query.trim().toLowerCase();
  if (!q) return false;
  const isCjk = /[\u3400-\u9fff]/.test(q);
  if (!isCjk && q.length < 2) return false;
  return source.category.keywords.some((kw) => kw.startsWith(q));
}

function toMentionItem(option: MentionOption): MentionMenuItem {
  return {
    type: "mention",
    key: mentionOptionKey(option.mention),
    mention: option.mention,
    content: option.content
  };
}

function toCategoryItem(
  source: MentionSource,
  count: number | undefined,
  opts: { keyPrefix: string; clearQuery: boolean; query?: string; subtitle?: string }
): MentionMenuItem {
  const cat = source.category!;
  const marks = opts.query ? (titleHit(source.heading, opts.query, null)?.marks ?? []) : [];
  return {
    type: "category",
    key: `${opts.keyPrefix}-${source.kind}`,
    kind: source.kind,
    clearQuery: opts.clearQuery,
    sig: `${opts.keyPrefix}:${source.kind}:${count ?? ""}:${opts.query ?? ""}`,
    attributes: { "data-slot": "mention-category", "data-category": source.kind },
    content: (
      <>
        {cat.icon}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <MentionTitle title={source.heading} marks={marks} />
          <span className="truncate text-2xs text-muted-foreground">{opts.subtitle ?? cat.subtitle}</span>
        </div>
        <span data-slot="mention-meta" className="inline-flex shrink-0 items-center gap-1 text-2xs text-faint tabular-nums">
          {count !== undefined && <span>{count}</span>}
          <ChevronRight aria-hidden className="size-3.5 text-chrome" />
        </span>
      </>
    )
  };
}

function toSeeAllItem(source: MentionSource, total: number): MentionMenuItem {
  return {
    type: "category",
    key: `see-all-${source.kind}`,
    kind: source.kind,
    clearQuery: false,
    sig: `see-all:${source.kind}:${total}`,
    attributes: { "data-slot": "mention-see-all", "data-category": source.kind },
    content: (
      <>
        <span className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-2xs font-medium text-muted-foreground">
          See all {total} in {source.heading}
        </span>
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-chrome" />
      </>
    )
  };
}

export interface MentionMenuGroup {
  heading?: string;
  items: MentionMenuItem[];
  footer?: string;
}

export interface MentionMenuState {
  groups: MentionMenuGroup[];
  /** True when the user drilled into a Level-2 category submenu (shows Back header). */
  inSubmenu: boolean;
  /** True when only one category is permitted in this scope (e.g. Worker → Skills only). */
  isSingleCategoryScope: boolean;
  /** Active category's display heading when in Level 2 or single-category scope. */
  categoryHeading: string;
  /** Total matching count in the active category. */
  categoryCount: number;
}

const EMPTY_MENU: MentionMenuState = {
  groups: [],
  inSubmenu: false,
  isSingleCategoryScope: false,
  categoryHeading: "",
  categoryCount: 0
};

/**
 * Builds the two-level `@` mention menu for the composer:
 * - Bare `@` with multiple categories → compact Level-1 category list (plus
 *   pinned Personal agent in task comments).
 * - Bare `@` with a single available category (e.g. Worker chat → Skills only)
 *   → skips Level 1 automatically and shows that category's items directly.
 * - Level 2 (`activeCategory !== null`) → full scrollable list of that category
 *   only (up to 50 items), filtered by `query`.
 * - Direct `@query` at Level 1 → instant global search across all allowed
 *   categories, plus category keyword shortcuts (`@sk` → `Skills >`) and
 *   clickable `"See all N in <Category>"` drill-downs.
 */
export function useMentionMenu(
  query: string | null,
  excludeId: string | null,
  context: MentionContext = { agent: false },
  activeCategory: string | null = null
): MentionMenuState {
  const isSkillsOnly = context.skillsOnly === true;
  const effectiveCategory = isSkillsOnly ? "skill" : activeCategory;
  const offered = MENTION_SOURCES.map((source) => {
    const allowed = !isSkillsOnly || source.kind === "skill";
    const active = query !== null && allowed && (effectiveCategory === null || effectiveCategory === source.kind);
    const limit = effectiveCategory === source.kind
      ? CATEGORY_LIMIT
      : query === ""
        ? BARE_LIMIT
        : TYPED_LIMIT;
    // MENTION_SOURCES is a constant list: the same hooks run in the same order on every render.
    const answer = source.useOptions(active ? query : null, excludeId, limit, context);
    return { source, answer, active };
  });
  const ready = offered.every((entry) => !entry.active || entry.answer.ready !== false);

  const groups: MentionMenuGroup[] = [];
  let categoryHeading = "";
  let categoryCount = 0;

  if (query !== null) {
    if (effectiveCategory !== null) {
      const hit = offered.find((entry) => entry.source.kind === effectiveCategory);
      categoryHeading = hit?.source.heading ?? "";
      categoryCount = hit?.answer.total ?? 0;
      if (hit && hit.answer.options.length > 0) {
        const more = Math.max(0, hit.answer.total - hit.answer.options.length);
        groups.push({
          items: hit.answer.options.map(toMentionItem),
          ...(more > 0 ? { footer: `${more} more · keep typing` } : {})
        });
      }
    } else if (query === "") {
      const agent = offered.find((entry) => entry.source.kind === "agent");
      const hasAgent = Boolean(agent && agent.answer.options.length > 0);
      const nonEmptyCategories = offered.filter((entry) => entry.source.category && entry.answer.total > 0);
      if (!hasAgent && nonEmptyCategories.length === 1) {
        // Only one category currently has items: skip Level 1 so the user can pick immediately.
        const sole = nonEmptyCategories[0]!;
        const items = sole.answer.options.map(toMentionItem);
        if (sole.answer.total > sole.answer.options.length) {
          items.push(toSeeAllItem(sole.source, sole.answer.total));
        }
        groups.push({ heading: sole.source.heading, items });
      } else {
        if (hasAgent && agent) {
          groups.push({ heading: agent.source.heading, items: agent.answer.options.map(toMentionItem) });
        }
        if (nonEmptyCategories.length > 0) {
          groups.push({
            ...(hasAgent ? { heading: "Browse" } : {}),
            items: nonEmptyCategories.map((entry) =>
              toCategoryItem(entry.source, entry.answer.total, { keyPrefix: "cat", clearQuery: false })
            )
          });
        }
      }
    } else {
      // Global search across all allowed categories.
      const agent = offered.find((entry) => entry.source.kind === "agent");
      if (agent && agent.answer.options.length > 0) {
        groups.push({ heading: agent.source.heading, items: agent.answer.options.map(toMentionItem) });
      }
      const matchingCats = offered.filter((entry) => {
        if (!entry.source.category || !matchesCategoryKeyword(entry.source, query)) return false;
        // Skip categories known to be completely empty; allow canvases when
        // unfiltered count has not been fetched yet.
        return entry.answer.available === undefined || entry.answer.available > 0 || entry.answer.total > 0;
      });
      if (matchingCats.length > 0) {
        groups.push({
          heading: "Categories",
          items: matchingCats.map((entry) =>
            toCategoryItem(entry.source, entry.answer.available, {
              keyPrefix: "cat",
              clearQuery: true,
              query,
              subtitle: `Open ${entry.source.heading.toLowerCase()} submenu`
            })
          )
        });
      }
      for (const entry of offered) {
        if (!entry.source.category || entry.answer.options.length === 0) continue;
        const items = entry.answer.options.map(toMentionItem);
        if (entry.answer.total > entry.answer.options.length) {
          items.push(toSeeAllItem(entry.source, entry.answer.total));
        }
        groups.push({ heading: entry.source.heading, items });
      }
    }
  }

  const candidate: MentionMenuState = query === null
    ? EMPTY_MENU
    : {
        groups,
        inSubmenu: !isSkillsOnly && effectiveCategory !== null,
        isSingleCategoryScope: isSkillsOnly,
        categoryHeading,
        categoryCount
      };

  // Until every active source has answered what is typed (or SETTLE_MS has
  // passed), keep what was last shown so the list updates once per keystroke.
  const asked = query === null ? null : `${effectiveCategory ?? ""}:${isSkillsOnly ? "1" : "0"}:${query}`;
  const [waitedOut, setWaitedOut] = useState<string | null>(null);
  const [waitingFor, setWaitingFor] = useState<string | null>(asked);
  if (waitingFor !== asked) {
    setWaitingFor(asked);
    setWaitedOut(null);
  }
  useEffect(() => {
    if (asked === null || ready) return;
    const timer = setTimeout(() => setWaitedOut(asked), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [asked, ready]);
  const settled = asked !== null && (ready || (waitingFor === asked && waitedOut === asked));
  const [shown, setShown] = useState<MentionMenuState>(EMPTY_MENU);
  const next = asked === null ? EMPTY_MENU : settled ? candidate : shown;
  if (next !== shown && !sameMenuState(next, shown)) setShown(next);
  return next;
}

function sameMenuState(a: MentionMenuState, b: MentionMenuState): boolean {
  if (
    a.inSubmenu !== b.inSubmenu ||
    a.isSingleCategoryScope !== b.isSingleCategoryScope ||
    a.categoryHeading !== b.categoryHeading ||
    a.categoryCount !== b.categoryCount ||
    a.groups.length !== b.groups.length
  ) return false;
  return a.groups.every((group, i) => {
    const other = b.groups[i]!;
    return (
      group.heading === other.heading &&
      group.footer === other.footer &&
      group.items.length === other.items.length &&
      group.items.every((item, j) => {
        const otherItem = other.items[j]!;
        if (item.type !== otherItem.type || item.key !== otherItem.key) return false;
        return item.type === "category"
          ? item.sig === (otherItem as Extract<MentionMenuItem, { type: "category" }>).sig
          : item.content === otherItem.content;
      })
    );
  });
}

/** An option's key in the list: its kind and id. */
export const mentionOptionKey = (mention: Mention) => `${mention.kind}-${mention.id}`;
