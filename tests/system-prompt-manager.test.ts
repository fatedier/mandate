import { expect, test } from "bun:test";
import {
  buildManagerInitialContext, buildManagerRuntimeContext, buildManagerSystemPrompt, type ManagerPromptInput
} from "../src/server/modules/agent/system-prompt.js";
import { withTempDataDir } from "./helpers/fixtures.js";
import { emptyPlan } from "../src/shared/api/plans.js";

const input: ManagerPromptInput = {
  projects: [
    {
      id: "p1",
      name: "alpha",
      workerCount: 2
    }
  ],
  workers: [
    {
      id: "f1",
      projectName: "alpha",
      name: "login",
      mode: "new-branch-new-worktree",
      branch: "feat/login",
      baseRef: "main"
    }
  ]
};

test("buildManagerInitialContext: includes sandbox, active projects when provided, and preferences", () => {
  const { restore } = withTempDataDir();
  try {
    const out = buildManagerInitialContext({
      managerDir: "/tmp/manager-dir",
      projects: input.projects,
      agentPreferences: "Prefer Claude for planning and Codex for implementation."
    });
    expect(out).toMatch(/\/tmp\/manager-dir/);
    expect(out).toMatch(/## Active projects/);
    expect(out).toContain("- alpha (id p1)");
    expect(out).toMatch(/## Agent preferences/);
    expect(out).toMatch(/Prefer Claude for planning and Codex for implementation/);

    const withoutProjects = buildManagerInitialContext({ managerDir: "/tmp/manager-dir" });
    expect(withoutProjects).not.toMatch(/## Active projects/);
    const emptyProjects = buildManagerInitialContext({ managerDir: "/tmp/manager-dir", projects: [] });
    expect(emptyProjects).toContain("## Active projects\n\nNo active projects.");
  } finally {
    restore();
  }
});

test("buildManagerRuntimeContext: limits worker detail to plan freshness and recent workers", () => {
  const { restore } = withTempDataDir();
  try {
    const workers = Array.from({ length: 14 }, (_, index) => ({
      id: `f${index}`,
      projectId: "p1",
      projectName: "alpha",
      name: `worker-${index}`,
      mode: "new-branch-new-worktree",
      branch: `feat/${index}`,
      baseRef: "main",
      workingDir: `/repos/alpha/.wt/${index}`,
      updatedAt: `2026-05-${String(index + 1).padStart(2, "0")}T00:00:00.000Z`,
      plan: index === 0
        ? { ...emptyPlan(`f${index}`), conclusion: "Recently refreshed plan.", updatedAt: "2026-05-31T00:00:00.000Z" }
        : null
    }));

    const out = buildManagerRuntimeContext({
      ...input,
      workers
    });

    expect(out).toMatch(/worker-0/);
    expect(out).toMatch(/worker-13/);
    expect(out).not.toContain("worker-1 (id f1)");
    expect(out).toMatch(/\(\+2 more; call workers list for all\)/);
  } finally {
    restore();
  }
});

test("buildManagerSystemPrompt: duty threads omit user-facing secretary and multi-thread instructions", () => {
  const ordinary = buildManagerSystemPrompt();
  const duty = buildManagerSystemPrompt({ duty: true });

  expect(ordinary).toContain("the user's secretary");
  expect(ordinary).toContain("pass the rest to the user");
  expect(ordinary).toContain("The user talks to you in several threads");

  expect(duty).toContain("## Your role: duty manager");
  expect(duty).not.toContain("the user's secretary");
  expect(duty).not.toContain("pass the rest to the user");
  expect(duty).not.toContain("The user talks to you in several threads");
  expect(duty).not.toContain("tell the user what stopped");
});
