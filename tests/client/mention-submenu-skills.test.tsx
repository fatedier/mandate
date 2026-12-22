import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import { ChatInput } from "@/routes/window/chat/ChatInput";
import { ChatConversation } from "@/routes/window/chat/ChatConversation";
import { UserMessage } from "@/routes/window/chat/UserMessage";
import { useAgentChatStore } from "@/store/agent-chat";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { usePersonalAgentStore } from "@/store/personal-agent";
import { useProjectsStore } from "@/store/projects";
import { useTaskBoardStore } from "@/store/task-board";
import { resetSkillMentions } from "@/store/skill-mentions";
import type { CanvasMentionDto } from "@shared/api/canvas";
import type { ProjectStateDto, WorkerDto } from "@shared/api-contracts";
import type { LearnedSkillSummaryDto, SkillSummaryDto } from "@shared/api/skills";
import type { Mention } from "@shared/mentions";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { jsonResponse, mockFetch } from "../helpers/fetch.js";
import { mountAsync, settle, settleUntil, typeInto } from "../helpers/mount.js";
import { managerThreadDto, taskDto } from "../helpers/client-builders.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";
import { stub } from "../helpers/typed.js";

beforeEach(() => {
  resetSkillMentions();
});

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
  resetSkillMentions();
  act(() => {
    useAgentChatStore.setState({ threadsByScope: new Map(), messageStreams: new Map() });
    useManagerThreadsStore.setState({ threads: new Map(), archived: [] });
    usePersonalAgentStore.setState({ agent: null });
    useProjectsStore.setState({ projects: [], loaded: false, byId: {}, bySlug: {} });
  });
});

const AT = "2026-12-20T10:00:00.000Z";

const FILE_SKILLS: SkillSummaryDto[] = [
  { name: "deploy-check", description: "Verify rollout health and rollback criteria", scope: ["manager", "worker", "personal"], source: "user", sourcePath: "/u/deploy-check/SKILL.md" },
  { name: "manager-only", description: "Built-in manager workflow", scope: ["manager"], source: "builtin", sourcePath: "/b/manager-only/SKILL.md" },
  { name: "shared-name", description: "File skill overrides learned namesake", scope: ["manager", "worker"], source: "user", sourcePath: "/u/shared-name/SKILL.md" }
];

const learnedSkill = (over: Partial<LearnedSkillSummaryDto> & Pick<LearnedSkillSummaryDto, "id" | "name" | "description">): LearnedSkillSummaryDto =>
  stub<LearnedSkillSummaryDto>({
    scope: "user",
    projectId: null,
    projectName: null,
    status: "available",
    archivedReason: null,
    revision: 1,
    referenceCount: 0,
    createdAt: AT,
    updatedAt: AT,
    lastUsedAt: AT,
    uses30: 4,
    uses90: 4,
    ...over
  });

const LEARNED_SKILLS: LearnedSkillSummaryDto[] = [
  learnedSkill({ id: "skl_global_1", name: "incident-triage", description: "Collect timeline and rollout logs", uses30: 10 }),
  learnedSkill({ id: "skl_proj_a", name: "alpha-release", description: "Deploy Alpha service safely", scope: "project", projectId: "proj_a", projectName: "Alpha", uses30: 6 }),
  learnedSkill({ id: "skl_proj_b", name: "beta-release", description: "Deploy Beta service safely", scope: "project", projectId: "proj_b", projectName: "Beta", uses30: 8 }),
  learnedSkill({ id: "skl_archived", name: "retired-skill", description: "Old procedure", status: "archived", archivedReason: "unused" }),
  learnedSkill({ id: "skl_collision", name: "shared-name", description: "Learned duplicate that must be shadowed", uses30: 99 })
];

const CANVASES: CanvasMentionDto[] = [
  { id: "cnv_deploy_1", title: "Deploy architecture overview", kind: "report", updatedAt: AT, origin: null },
  { id: "cnv_deploy_2", title: "Deploy checklist draft", kind: "design", updatedAt: AT, origin: null }
];

function mockMentionApi() {
  return mockFetch((call) => {
    const url = new URL(call.url, "http://x");
    if (url.pathname === "/api/skills") return jsonResponse({ skills: FILE_SKILLS });
    if (url.pathname === "/api/skills/learned") return jsonResponse({ skills: LEARNED_SKILLS, projects: [] });
    if (url.pathname === "/api/canvases/mentions") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const hits = CANVASES.filter((c) => c.title.toLowerCase().includes(q));
      return jsonResponse({ canvases: hits.slice(0, limit), total: hits.length });
    }
    return jsonResponse({});
  });
}

function seedStores() {
  act(() => {
    useManagerThreadsStore.setState({
      threads: new Map([
        ["thr_1", managerThreadDto("thr_1", { title: "Deploy pipeline review", lastActivityAt: AT })],
        ["thr_2", managerThreadDto("thr_2", { title: "Frontend perf audit", lastActivityAt: AT })]
      ]),
      archived: []
    });
    useTaskBoardStore.getState().replaceAll([
      taskDto("tsk_1", { title: "Deploy check 1", status: "progress", updatedAt: AT }),
      taskDto("tsk_2", { title: "Deploy check 2", status: "progress", updatedAt: AT }),
      taskDto("tsk_3", { title: "Deploy check 3", status: "todo", updatedAt: AT }),
      taskDto("tsk_4", { title: "Deploy check 4", status: "todo", updatedAt: AT }),
      taskDto("tsk_5", { title: "Deploy check 5", status: "todo", updatedAt: AT }),
      taskDto("tsk_6", { title: "Deploy check 6", status: "todo", updatedAt: AT })
    ]);
  });
}

async function mountComposer(mentions: NonNullable<React.ComponentProps<typeof ChatInput>["mentions"]>) {
  mockMentionApi();
  seedStores();
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;
  const sent: Array<{ content: string; mentions: Mention[] }> = [];
  const { host } = await mountAsync(
    <MemoryRouter>
      <ChatInput
        onSend={(content, _attachments, picked) => { sent.push({ content, mentions: picked ?? [] }); }}
        mentions={mentions}
      />
    </MemoryRouter>
  );
  const textarea = () => host.getElementsByTagName("textarea")[0]!;
  const type = async (text: string) => { await typeInto(textarea(), text, text.length, text.length); await settle(); };
  const key = async (name: string) => {
    await act(async () => {
      textarea().dispatchEvent(new window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const options = () => [...document.querySelectorAll<HTMLElement>('[data-slot="mention-list"] [role="option"]')];
  const titles = () => options().map((row) => row.querySelector('[data-slot="mention-title"]')?.textContent ?? row.textContent?.trim() ?? "");
  const selectedText = () => {
    const sel = options().find((row) => row.getAttribute("aria-selected") === "true");
    return sel?.querySelector('[data-slot="mention-title"]')?.textContent ?? sel?.textContent?.trim() ?? null;
  };
  return { textarea, type, key, options, titles, selectedText, sent };
}

test("bare @ shows Level-1 categories, drills into Level-2 Skills, filters inside it, and returns via Backspace/ArrowLeft", async () => {
  const c = await mountComposer({ excludeId: null, skillScope: "manager" });
  await c.type("@");
  await settleUntil(() => c.titles().includes("Skills"), "skills loaded into Level 1");
  expect(c.titles()).toEqual(["Skills", "Tasks", "Threads", "Canvases"]);
  expect(c.selectedText()).toBe("Skills");

  // Enter / ArrowRight opens Level-2 Skills submenu with back header.
  await c.key("ArrowRight");
  expect(document.querySelector('[data-slot="mention-back"]')?.textContent).toContain("Skills");
  // Learned skills + user skills appear, archived & shadowed duplicate excluded.
  expect(c.titles()).toContain("incident-triage");
  expect(c.titles()).toContain("deploy-check");
  expect(c.titles()).toContain("shared-name");
  expect(c.titles()).not.toContain("retired-skill");
  expect(c.titles().filter((t) => t === "shared-name")).toHaveLength(1);

  // Typing inside Level 2 filters ONLY skills (Tasks/Threads with "deploy" do not appear).
  await c.type("@deploy");
  expect(c.titles()).toEqual(["deploy-check", "beta-release", "alpha-release"]);

  // Empty search inside Level 2 stays open and Enter does not accidentally submit.
  await c.type("@zzzzz");
  expect(document.querySelector('[data-slot="mention-empty"]')?.textContent).toContain("No matching skills");
  await c.key("Enter");
  expect(c.sent).toHaveLength(0);

  // Clearing filter and pressing Backspace returns to Level 1 while keeping `@`.
  await c.type("@");
  await c.key("Backspace");
  expect(document.querySelector('[data-slot="mention-back"]') === null).toBe(true);
  expect(c.titles()).toEqual(["Skills", "Tasks", "Threads", "Canvases"]);
  expect(c.textarea().value).toBe("@");

  // Drill in and pick a skill.
  await c.key("Enter");
  await c.type("@inc");
  await c.key("Enter");
  expect(c.textarea().value).toBe("@incident-triage ");
  await c.key("Enter");
  expect(c.sent).toEqual([{ content: "@incident-triage", mentions: [{ kind: "skill", id: "incident-triage", label: "incident-triage" }] }]);
});

test("global search supports category shortcuts (@sk clears prefix into Skills) and See all drill-down keeps query", async () => {
  const c = await mountComposer({ excludeId: null, skillScope: "manager" });
  await c.type("@");
  await settleUntil(() => c.titles().includes("Skills"), "skills loaded");

  // Category shortcut: ArrowRight in the middle of `@sk|ills` must NOT intercept
  // caret navigation or delete `sk`.
  await typeInto(c.textarea(), "@skills", 3, 3);
  await settle();
  expect(c.titles()[0]).toBe("Skills");
  await c.key("ArrowRight");
  expect(c.textarea().value).toBe("@skills");
  expect(document.querySelector('[data-slot="mention-back"]') === null).toBe(true);

  // Category shortcut: @sk at token end surfaces Skills > and entering clears `sk` to `@`.
  await c.type("@sk");
  expect(c.titles()[0]).toBe("Skills");
  await c.key("Enter");
  expect(c.textarea().value).toBe("@");
  expect(document.querySelector('[data-slot="mention-back"]')?.textContent).toContain("Skills");
  expect(c.titles().length).toBeGreaterThanOrEqual(5);

  // Back to Level 1, then global search "@Deploy" finds Tasks (capped at 4 + See all 6), Skills, Threads, Canvases.
  await c.key("ArrowLeft");
  await c.type("@Deploy");
  const seeAll = document.querySelector<HTMLElement>('[data-slot="mention-see-all"][data-category="task"]');
  expect(seeAll?.textContent).toContain("See all 6 in Tasks");

  // Clicking "See all 6 in Tasks" opens Tasks Level 2 while keeping "@Deploy" and shows all 6 tasks.
  await act(async () => {
    seeAll!.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  });
  await settle();
  expect(c.textarea().value).toBe("@Deploy");
  expect(document.querySelector('[data-slot="mention-back"]')?.textContent).toContain("Tasks");
  expect(c.titles()).toHaveLength(6);
});

test("worker conversation skips Level 1, scopes skills to the worker's project, and posts skill mentions", async () => {
  const original = globalThis.getComputedStyle;
  onCleanup(() => { globalThis.getComputedStyle = original; });
  globalThis.getComputedStyle = (() => ({ lineHeight: "20px" })) as unknown as typeof globalThis.getComputedStyle;

  act(() => {
    useProjectsStore.getState().setProjects([
      stub<ProjectStateDto>({
        id: "proj_a",
        name: "Alpha",
        tmuxSessionName: "md-alpha",
        workers: [stub<WorkerDto>({ id: "wkr_a", projectId: "proj_a", name: "alpha-worker", tmuxWindowName: "alpha" })]
      })
    ]);
  });

  const calls = mockFetch((call) => {
    const url = new URL(call.url, "http://x");
    if (url.pathname === "/api/skills") return jsonResponse({ skills: FILE_SKILLS });
    if (url.pathname === "/api/skills/learned") return jsonResponse({ skills: LEARNED_SKILLS, projects: [] });
    if (call.method === "POST") {
      return jsonResponse({ threadId: "thr_worker_a", messageId: "m1", wakeId: null, queued: false }, 202);
    }
    return jsonResponse({ thread: { id: "thr_worker_a" }, messages: [], hasMore: false, contextUsage: null, activeWake: null, readAt: null });
  });

  const { host } = await mountAsync(
    <MemoryRouter>
      <ChatConversation scope={{ type: "worker", workerId: "wkr_a" }} />
    </MemoryRouter>
  );
  await settle();
  const textarea = host.querySelector("textarea")!;
  await typeInto(textarea, "@", 1);
  await settleUntil(
    () => document.querySelectorAll('[data-slot="mention-list"] [role="option"]').length > 0,
    "worker skills list opened directly"
  );

  // Skipped Level 1: no Back button, directly showing worker-readable skills only.
  expect(document.querySelector('[data-slot="mention-back"]') === null).toBe(true);
  const titles = [...document.querySelectorAll('[data-slot="mention-list"] [data-slot="mention-title"]')].map((el) => el.textContent);
  expect(titles).toContain("deploy-check");
  expect(titles).toContain("incident-triage");
  expect(titles).toContain("alpha-release");
  expect(titles).not.toContain("beta-release");
  expect(titles).not.toContain("manager-only");
  expect(titles).not.toContain("retired-skill");

  // Pick alpha-release and send to worker endpoint.
  await typeInto(textarea, "Please run @alpha", "Please run @alpha".length);
  await settle();
  await act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(textarea.value).toBe("Please run @alpha-release ");
  await act(async () => {
    textarea.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await settle();
  const post = calls.find((c) => c.method === "POST" && c.url.includes("/api/agents/workers/wkr_a/messages"));
  expect(post).toBeDefined();
  expect(JSON.parse(String(post!.init!.body))).toMatchObject({
    content: "Please run @alpha-release",
    mentions: [{ kind: "skill", id: "alpha-release", label: "alpha-release" }]
  });
});

test("sent @skill tags link file skills to Settings, learned skills to Memory detail, and drop gone skills to plain text", async () => {
  mockMentionApi();
  const mentions: Mention[] = [
    { kind: "skill", id: "deploy-check", label: "deploy-check" },
    { kind: "skill", id: "incident-triage", label: "incident-triage" },
    { kind: "skill", id: "missing-skill", label: "missing-skill" }
  ];
  const { host } = await mountAsync(
    <MemoryRouter>
      <UserMessage text="Use @deploy-check and @incident-triage not @missing-skill" status="persisted" mentions={mentions} />
    </MemoryRouter>
  );
  await settleUntil(
    () => host.querySelectorAll('[data-slot="mention-tag"]').length === 2,
    "resolved live skill tags and dropped missing skill"
  );
  const hrefs = [...host.querySelectorAll<HTMLAnchorElement>('[data-slot="mention-tag"]')].map((a) => [a.textContent, a.getAttribute("href")]);
  expect(hrefs).toEqual([
    ["deploy-check", "/settings?tab=skills"],
    ["incident-triage", "/memory?view=skills&skill=skl_global_1"]
  ]);
  expect(host.textContent).toContain("@missing-skill");
});
